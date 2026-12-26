"""``/api/v1/analyzers/\u2026`` through the real app (#284).

Bambuddy is mocked with respx from the recordings (``tests/bambuddy/recordings``), as
the print routes' tests do. Nothing here posts to Bambuddy: the analyzers only read.
"""

from __future__ import annotations

import asyncio
import json
import threading
import zipfile
from pathlib import Path
from typing import Any, cast

import httpx
import numpy as np
import pytest
import respx
import trimesh
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scadbuddy.analyzers import builtin, runner
from scadbuddy.analyzers.component import DECISIONS
from scadbuddy.analyzers.context import AnalysisContext
from scadbuddy.analyzers.decisions import PostgresDecisionStore
from scadbuddy.analyzers.gather import LIBRARY_NO_OUTPUT
from scadbuddy.analyzers.model import Analyzer, AnalyzerDiagnostic, Fix, Source, change
from scadbuddy.analyzers.repaired import REPAIR_PENDING, REPAIR_UNREAD
from scadbuddy.analyzers.sources import ACCESSED
from scadbuddy.api.accepted_fixes import analysis_request
from scadbuddy.api.analyzers import _newest_render
from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.bambuddy import print_run
from scadbuddy.bambuddy.prime_tower import slice_no_sparse, tower_overrides
from scadbuddy.bambuddy.print_run import PrintRunRequest
from scadbuddy.bambuddy.print_source import LibrarySource
from scadbuddy.bambuddy.uploads import LibraryCopy
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import ApiError
from scadbuddy.library.outputs import OutputMeta, OutputStore
from scadbuddy.render import repair
from scadbuddy.render.bambu3mf import PROJECT_SETTINGS_NAME, write_bambu_3mf
from scadbuddy.render.schema import CustomizerSchema, Parameter, ParamValue
from scadbuddy.render.split import ColourPart
from tests.analyzers.conftest import tee
from tests.api.conftest import set_fake_env, wait_for_job
from tests.api.test_events import Recorded
from tests.api.test_print_run_choices import declare_print_settings
from tests.api.test_send import BASE, configure, make_output
from tests.bambuddy.conftest import recording
from tests.conftest import write_openscad_3mf
from tests.support.operations import press
from tests.support.printers import linked_printer
from tests.support.saved_outputs import rewrite_model
from tests.test_bambu3mf import add_plate

API = f"{BASE}/api/v1"
SILK_SPOOL = 5  # "Tri Color" subtype, preset "Bambu PLA Silk" (inventory-spools.json)


@pytest.fixture
def events(app: FastAPI) -> Recorded:
    bus = getattr(app.state, STATE_ATTR).events
    seen = Recorded(bus)
    bus.add_listener(seen.record)
    return seen


def _ok(response: httpx.Response, status: int = 200) -> Any:
    assert response.status_code == status, response.text
    return response.json() if response.content else None


def bambuddy_routes(*, assignments: httpx.Response | None = None) -> dict[str, respx.Route]:
    """Only what an analysis reads of Bambuddy: printers and where its spools are, which
    places the SB spools (#6262 Task 7; `recorded_sb_spools` seeds them)."""
    return {
        "printers": respx.get(f"{API}/printers/").mock(
            return_value=httpx.Response(200, json=recording("printers.json"))
        ),
        "assignments": respx.get(f"{API}/inventory/assignments").mock(
            return_value=assignments
            or httpx.Response(200, json=recording("inventory-assignments.json"))
        ),
    }


#: The spool-first dialog's request (#335): printer 1 (the recording's H2C), the silk
#: spool in slot 1, 0.4 nozzles on both sides, and the SuperTack plate.
SILK_REQUEST: dict[str, Any] = {
    "printer_id": 1,
    "filament_plan": {"slots": [{"slot_id": 1, "spool_id": SILK_SPOOL}]},
    "choices": {
        "nozzles": [{"size": "0.4"}, {"size": "0.4"}],
        "tier": "standard",
        "bed_type": "Supertack Plate",
    },
}


def _run(client: TestClient, output_id: str, **body: Any) -> Any:
    return _ok(
        client.post("/api/v1/analyzers/run", json={"target": {"output_id": output_id}, **body})
    )


# --- catalogue ----------------------------------------------------------------------


def test_the_catalogue_lists_every_analyzer_with_its_sources(client: TestClient) -> None:
    rows = _ok(client.get("/api/v1/analyzers"))
    ids = [row["id"] for row in rows]
    assert ids == [analyzer.id for analyzer in builtin.BUILTIN]
    for row in rows:
        assert row["sources"] and all(s["url"] and s["quote"] for s in row["sources"])
    silk = next(row for row in rows if row["id"] == "SB2001")
    assert silk["fix_ids"] == ["silk-gloss"] and silk["needs"] == ["filaments"]


# --- running ------------------------------------------------------------------------


def test_without_bambuddy_the_geometry_analyzers_run_and_the_rest_say_why(
    client: TestClient, model: str
) -> None:
    output_id = make_output(client, model)
    report = _run(client, output_id, detail="advanced")
    assert report["output_id"] == output_id
    assert report["summary"]["headline"] == "Nothing to report"
    inputs = {row["name"]: row for row in report["inputs"]}
    assert inputs["geometry"]["available"] is True
    assert inputs["printer"] == {
        "name": "printer",
        "available": False,
        "reason": "Bambuddy is not configured",
    }
    assert inputs["choices"]["reason"] == "no nozzle, quality or plate was chosen"
    skipped = {row["id"] for row in report["skipped"]}
    assert {"SB2001", "SB2002", "SB3002"} <= skipped
    assert "SB1001" not in skipped
    kinds = [scope["kind"] for scope in report["scopes"]]
    assert kinds == ["global", "template", "template_version", "configuration", "print"]


def test_plate_fit_reads_the_templates_tower_and_the_runs_overrides(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    """SB4001 judges "No sparse layers" from what the send reads: the template's
    ``print_settings`` (the bundled name-keychain states it "1") and the run's process
    overrides and print sequence (`prime_tower.slice_no_sparse`)."""
    output_id = make_output(client, model)
    declare_print_settings(paths, model, {"wipe_tower_no_sparse_layers": "1"})
    seen: list[tuple[dict[str, object], dict[str, object]]] = []

    def recorded(request: Any, template: dict[str, object]) -> bool:
        seen.append((tower_overrides(request), dict(template)))
        return slice_no_sparse(request, template)

    monkeypatch.setattr("scadbuddy.analyzers.builtin.slice_no_sparse", recorded)
    request = {"process_overrides": {"timelapse_type": "0"}, "print_sequence": "by layer"}
    report = _run(client, output_id, request=request)

    assert "SB4001" not in {row["id"] for row in report["skipped"]}
    assert seen == [
        (
            {"print_sequence": "by layer", "timelapse_type": "0"},
            {"wipe_tower_no_sparse_layers": "1"},
        )
    ]


#: Two colours over 280 x 200 x 10 mm: the H2C fits it with a prime tower, but not with
#: the ~100 mm keep-out "No sparse layers" needs from objects taller than
#: ``nozzle_height`` (`render/plate.py` `tower_footprint`).
DEEP_PLATE = (280.0, 200.0, 10.0)


@pytest.mark.parametrize(
    ("request_body", "fits"),
    [
        ({}, False),
        ({"print_sequence": "by object"}, True),
        ({"process_overrides": {"wipe_tower_no_sparse_layers": "0"}}, True),
    ],
)
def test_plate_fit_refuses_a_plate_too_deep_for_the_no_sparse_layers_keep_out(
    client: TestClient,
    model: str,
    paths: DataPaths,
    fake_openscad: str,
    request_body: dict[str, Any],
    fits: bool,
) -> None:
    """#9565: SB4001 reports a plate the template's "No sparse layers" leaves no room on,
    from the real plate rules; "By object" or the run's override "0" lets it fit."""
    width, depth, height = DEEP_PLATE
    drawn = write_openscad_3mf(
        Path(fake_openscad).parent / "deep.3mf",
        [
            ("Color 1", "#FF000000", trimesh.creation.box(extents=(width - 10, depth, height))),
            (
                "Color 2",
                "#00FF0000",
                trimesh.creation.box(extents=(10, 10, height)).apply_translation((width / 2, 0, 0)),
            ),
        ],
    )
    set_fake_env(Path(fake_openscad).parent, "FAKE_3MF", str(drawn))
    _ok(client.put("/api/v1/settings", json={"default_plate": "H2C"}))
    output_id = make_output(client, model)
    declare_print_settings(paths, model, {"wipe_tower_no_sparse_layers": "1"})

    report = _run(client, output_id, request=request_body, detail="advanced")

    assert "SB4001" not in {row["id"] for row in report["skipped"]}
    found = [row for row in report["diagnostics"] if row["id"] == "SB4001"]
    if fits:
        assert found == []
        return
    [diagnostic] = found
    assert diagnostic["message"].startswith("This does not fit Bambu Lab H2C:")
    assert '100 mm from the objects as "No sparse layers" needs' in diagnostic["message"]


def test_the_report_is_built_off_the_loop(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#7256 review B-M5: the analyzers read the temporary 3MF in a thread, never on the
    event loop."""
    output_id = make_output(client, model)
    real = runner.build_report
    on_loop: list[bool] = []

    def recorded(*args: Any, **kwargs: Any) -> Any:
        try:
            asyncio.get_running_loop()
            on_loop.append(True)
        except RuntimeError:
            on_loop.append(False)
        return real(*args, **kwargs)

    monkeypatch.setattr("scadbuddy.api.analyzers.build_report", recorded)
    _run(client, output_id)
    assert on_loop == [False]


def test_a_configuration_is_judged_on_its_newest_render(client: TestClient, model: str) -> None:
    output_id = make_output(client, model)
    body: dict[str, Any] = {"target": {"slug": model, "params": {"width": 12}}}
    assert _ok(client.post("/api/v1/analyzers/run", json=body))["output_id"] == output_id
    # #4774: the output records `label` at its default, and both the sparse target above
    # and the whole one name it; another `label` does not.
    body = {"target": {"slug": model, "params": {"width": 12, "label": "hi"}}}
    assert _ok(client.post("/api/v1/analyzers/run", json=body))["output_id"] == output_id
    body = {"target": {"slug": model, "params": {"width": 12, "label": "bye"}}}
    assert _ok(client.post("/api/v1/analyzers/run", json=body))["output_id"] is None

    body = {"target": {"slug": model, "params": {"width": 13}}, "detail": "advanced"}
    report = _ok(client.post("/api/v1/analyzers/run", json=body))
    assert report["output_id"] is None
    geometry = next(row for row in report["inputs"] if row["name"] == "geometry")
    assert geometry["reason"] == "this configuration has not been rendered yet"
    assert "print" not in [scope["kind"] for scope in report["scopes"]]


def test_an_all_defaults_configuration_finds_its_render(client: TestClient, model: str) -> None:
    """#4774: a render of the defaults records them whole, so a target that leaves its
    params out (or sends none) names that output too."""
    job_id = client.post(f"/api/v1/models/{model}/render", json={}).json()["job_id"]
    wait_for_job(client, job_id)
    output_id = client.post(
        f"/api/v1/models/{model}/outputs", json={"job_id": job_id}, headers=press()
    ).json()["id"]
    for target in ({"slug": model}, {"slug": model, "params": {}}):
        report = _ok(client.post("/api/v1/analyzers/run", json={"target": target}))
        assert report["output_id"] == output_id, target


class _Outputs:
    """The two reads `_newest_render` makes of the output store, newest first."""

    def __init__(self, *rows: tuple[str, str, dict[str, ParamValue]]) -> None:
        self.rows = rows

    def list_for(self, slug: str) -> list[OutputMeta]:
        return [
            OutputMeta.model_construct(id=output_id, slug=slug, model_version=version)
            for output_id, version, _ in self.rows
        ]

    def params(self, output_id: str) -> dict[str, ParamValue]:
        return next(params for row_id, _, params in self.rows if row_id == output_id)


def _labelled(default: str) -> CustomizerSchema:
    return CustomizerSchema(
        parameters=[
            Parameter(name="width", type="number", initial=10),
            Parameter(name="label", type="string", initial=default),
        ]
    )


async def test_an_output_is_filled_at_the_defaults_of_its_own_revision() -> None:
    """#4774: an output saved before renders filled defaults records only `width`. At
    its revision `label` defaulted to "old"; it is no render of a target that names
    today's "hi", while one rendered at a revision whose default is "hi" is."""
    schemas = {"a" * 40: _labelled("old"), "b" * 40: _labelled("hi")}

    async def schema_at(version: str | None) -> CustomizerSchema | None:
        return schemas.get(version or "")

    target: dict[str, ParamValue] = {"width": 12, "label": "hi"}
    old = _Outputs(("old", "a" * 40, {"width": 12}))
    assert await _newest_render("demo", target, cast(OutputStore, old), schema_at) is None
    later = _Outputs(("new", "b" * 40, {"width": 12}), ("old", "a" * 40, {"width": 12}))
    found = await _newest_render("demo", target, cast(OutputStore, later), schema_at)
    assert found is not None and found.id == "new"


async def test_a_target_its_newest_output_records_reads_no_schema() -> None:
    """#4774: an all-defaults target whose newest output records the same params is
    found without a schema read, which could run openscad."""
    reads: list[str | None] = []

    async def schema_at(version: str | None) -> CustomizerSchema | None:
        reads.append(version)
        return _labelled("hi")

    outputs = _Outputs(("new", "b" * 40, {}), ("old", "a" * 40, {"width": 12}))
    found = await _newest_render("demo", {}, cast(OutputStore, outputs), schema_at)
    assert found is not None and found.id == "new"
    assert reads == []


@pytest.mark.parametrize(
    "target",
    [
        {},
        {"output_id": "0" * 32, "slug": "demo"},
        {"output_id": "0" * 32, "params": {}},
        {"output_id": "nope"},
    ],
)
def test_the_target_must_name_one_subject(client: TestClient, target: dict[str, Any]) -> None:
    _ok(client.post("/api/v1/analyzers/run", json={"target": target}), 422)


def test_unknown_subjects_are_404(client: TestClient) -> None:
    _ok(client.post("/api/v1/analyzers/run", json={"target": {"output_id": "0" * 32}}), 404)
    _ok(client.post("/api/v1/analyzers/run", json={"target": {"slug": "missing"}}), 404)


@pytest.mark.parametrize(
    ("route", "params", "named"),
    [
        ("run", {"width": 12, "nope": "x"}, ["nope"]),
        ("run", {"width": "wide"}, ["width"]),
        ("fixes/preview", {"nope": 1}, ["nope"]),
        ("fixes/apply", {"nope": 1}, ["nope"]),
    ],
)
def test_a_configurations_params_are_checked_as_a_render_checks_them(
    client: TestClient, model: str, route: str, params: dict[str, Any], named: list[str]
) -> None:
    """#995: a configuration the render route would refuse is refused here too, rather
    than judged and reported as "Nothing to report"."""
    body: dict[str, Any] = {"target": {"slug": model, "params": params}}
    if route != "run":
        body |= {"diagnostic_key": "SB2001", "fix_id": "silk-gloss"}
    if route == "fixes/apply":
        body["fingerprint"] = "0" * 64
    problem = _ok(client.post(f"/api/v1/analyzers/{route}", json=body), 422)
    assert problem["parameters"] == named
    render = client.post(f"/api/v1/models/{model}/render", json={"params": params})
    assert render.status_code == 422 and render.json()["parameters"] == named


@respx.mock
@pytest.mark.usefixtures("recorded_sb_spools")
def test_silk_on_supertack_is_found_from_the_plan_and_the_choices(
    client: TestClient, model: str
) -> None:
    configure(client)
    routes = bambuddy_routes()
    output_id = make_output(client, model)
    report = _run(client, output_id, request=SILK_REQUEST)

    assert report["summary"] == {
        "headline": "1 warning, 1 suggestion",
        "errors": 0,
        "warnings": 1,
        "suggestions": 1,
    }
    found = {row["key"]: row for row in report["diagnostics"]}
    assert set(found) == {"SB2001", "SB2003"}
    silk = found["SB2001"]
    assert silk["sources"][0]["url"].startswith("https://wiki.bambulab.com/")
    # Simple detail: the message, its sources and fixes, without the evidence.
    assert silk["evidence"] == [] and silk["why"] is None
    assert silk["fixes"][0]["id"] == "silk-gloss"

    # The base is what the resolver derives from the choices, on printer 1 (an H2C).
    base = report["base"]
    assert base["printer_model"] == "H2C"
    assert base["printer_preset_name"] == "Bambu Lab H2C 0.4 nozzle"
    assert base["process_preset_name"] == "0.20mm Standard @BBL H2C"
    assert base["bed_type"] == "Supertack Plate"
    scopes = [(scope["kind"], scope["key"]) for scope in report["scopes"]]
    assert ("material", "pla/tri color") in scopes and ("printer", "id:1") in scopes
    # Not uploaded, so nothing asked Bambuddy for the plate's slots.
    inputs = {row["name"]: row for row in report["inputs"]}
    assert inputs["inventory"]["reason"] == "this output has not been uploaded to Bambuddy yet"
    assert routes["assignments"].called
    assert not any(call.request.method == "POST" for call in respx.calls)


@respx.mock
@pytest.mark.usefixtures("recorded_sb_spools")
def test_a_missing_scope_is_named_as_the_reason_an_input_is_unavailable(
    client: TestClient, model: str
) -> None:
    configure(client)
    bambuddy_routes(assignments=httpx.Response(403, json={"detail": "forbidden"}))
    output_id = make_output(client, model)
    report = _run(client, output_id, request=SILK_REQUEST, detail="advanced")
    filaments = next(row for row in report["inputs"] if row["name"] == "filaments")
    assert filaments["available"] is False
    assert "Read Status" in filaments["reason"]


# --- fixes --------------------------------------------------------------------------


def test_previewing_a_diagnostic_that_is_not_reported_is_404(
    client: TestClient, model: str
) -> None:
    output_id = make_output(client, model)
    body = {"target": {"output_id": output_id}, "diagnostic_key": "SB2001", "fix_id": "x"}
    _ok(client.post("/api/v1/analyzers/fixes/preview", json=body), 404)


TIMELAPSE_SOURCE = Source(
    url="https://example.test/timelapse",
    title="A test source",
    quote="Timelapse on.",
    accessed=ACCESSED,
    supports=["SB9001", "timelapse"],
)


def _timelapse(context: AnalysisContext, analyzer: Analyzer) -> list[AnalyzerDiagnostic]:
    fix = Fix(
        id="timelapse",
        title="Record a timelapse",
        description="",
        changes=[change("print_options", "timelapse", True, sources=[TIMELAPSE_SOURCE])],
    )
    return [analyzer.diagnose(message="Record this one.", fixes=[fix])]


VERIFIED = Analyzer(
    id="SB9001",
    name="timelapse",
    title="Timelapse",
    severity="info",
    category="profile",
    description="A test rule whose fix lands in a verified target.",
    sources=(TIMELAPSE_SOURCE,),
    check=_timelapse,
    needs=frozenset({"output"}),
)


@pytest.mark.requires_postgres
@respx.mock
@pytest.mark.usefixtures("recorded_sb_spools")
def test_an_uploaded_output_is_judged_on_the_inventory_too(
    client: TestClient, model: str, app: FastAPI
) -> None:
    configure(client)
    bambuddy_routes()
    output_id = make_output(client, model)
    uploads = getattr(app.state, STATE_ATTR).uploads
    asyncio.run(uploads.record(output_id, LibraryCopy(id=41, folder_id=2, target_key="H2C")))
    respx.get(f"{API}/library/files/41/filament-requirements").mock(
        return_value=httpx.Response(
            200,
            json={
                "file_id": 41,
                "filaments": [
                    {"slot_id": 1, "type": "PLA", "color": "#FFFFFF", "used_grams": 2000}
                ],
            },
        )
    )
    respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )
    respx.get(f"{API}/printers/1").mock(
        return_value=httpx.Response(200, json=recording("printer.json"))
    )
    respx.get(f"{API}/printers/1/inventory-remain").mock(
        return_value=httpx.Response(200, json=recording("inventory-remain.json"))
    )

    report = _run(client, output_id, request=SILK_REQUEST, detail="advanced")
    found = {row["key"]: row for row in report["diagnostics"]}
    low = found["SB3002:slot-1"]
    assert low["slots"] == [1]
    assert {e["label"]: e["value"] for e in low["evidence"]}["needed per copy"] == 2000
    # Reads only: nothing is uploaded, sliced or queued.
    assert all(call.request.method == "GET" for call in respx.calls)


@pytest.mark.requires_postgres
@respx.mock
@pytest.mark.parametrize(
    ("plates", "read", "short"),
    [
        ({"all_plates": True}, [1, 2, 3], True),
        ({}, [1], False),
        ({"plate_ids": [3, 1]}, [1, 3], True),
    ],
)
@pytest.mark.usefixtures("recorded_sb_spools")
def test_an_all_plates_print_is_judged_on_every_plates_filament(
    client: TestClient,
    model: str,
    app: FastAPI,
    paths: DataPaths,
    plates: dict[str, object],
    read: list[int],
    short: bool,
) -> None:
    """The silk spool has ~965 g left: plate 1's 600 g fits, every plate's 1800 g does
    not, as the print dialog's filament step sums them for "All plates" (#198). Chosen
    plates (#3652) are judged on just theirs: plates 1 and 3's 1200 g, never plate 2's."""
    configure(client)
    routes = bambuddy_routes()
    output_id = make_output(client, model)

    def three_plates(path: Path) -> None:
        add_plate(path, 2)
        add_plate(path, 3)

    rewrite_model(client, output_id, three_plates)
    uploads = getattr(app.state, STATE_ATTR).uploads
    asyncio.run(uploads.record(output_id, LibraryCopy(id=41, folder_id=2, target_key="H2C")))
    asked: list[int] = []

    def requirements(request: httpx.Request) -> httpx.Response:
        plate = int(request.url.params["plate_id"])
        asked.append(plate)
        return httpx.Response(
            200,
            json={
                "file_id": 41,
                "plate_id": plate,
                "filaments": [{"slot_id": 1, "type": "PLA", "color": "#FFFFFF", "used_grams": 600}],
            },
        )

    respx.get(f"{API}/library/files/41/filament-requirements").mock(side_effect=requirements)
    shared = {
        "assignments": routes["assignments"],
        "printer": respx.get(f"{API}/printers/1").mock(
            return_value=httpx.Response(200, json=recording("printer.json"))
        ),
        "remain": respx.get(f"{API}/printers/1/inventory-remain").mock(
            return_value=httpx.Response(200, json=recording("inventory-remain.json"))
        ),
    }

    report = _run(client, output_id, request={**SILK_REQUEST, **plates}, detail="advanced")
    found = {row["key"]: row for row in report["diagnostics"]}
    assert sorted(asked) == read
    # Only the slots are a plate's own: the inventory is read once for every plate,
    # and the filaments input's own read of the plan is that read (#6262 Task 7).
    assert {name: route.call_count for name, route in shared.items()} == {
        "assignments": 1,
        "printer": 1,
        "remain": 1,
    }
    assert ("SB3002:slot-1" in found) is short
    if short:
        evidence = {e["label"]: e["value"] for e in found["SB3002:slot-1"]["evidence"]}
        assert evidence["needed per copy"] == 600 * len(read)


def _strip_plater_id(path: Path, index: int) -> None:
    """Plate ``index`` loses its ``plater_id``, which ``plates_of`` refuses (bambu3mf.py)."""
    with zipfile.ZipFile(path) as archive:
        entries = {name: archive.read(name) for name in archive.namelist()}
    config = entries["Metadata/model_settings.config"].decode("utf-8")
    line = f'  <metadata key="plater_id" value="{index}"/>\n'
    assert line in config
    entries["Metadata/model_settings.config"] = config.replace(line, "").encode("utf-8")
    with zipfile.ZipFile(path, "w") as archive:
        for name, payload in entries.items():
            archive.writestr(name, payload)


@pytest.mark.requires_postgres
@respx.mock
def test_an_all_plates_print_whose_plates_cannot_be_listed_says_so(
    client: TestClient, model: str, app: FastAPI, paths: DataPaths
) -> None:
    """A 3MF ``plates_of`` refuses leaves the inventory unavailable with the reason, as
    every other unreadable input does, rather than failing the whole run."""
    configure(client)
    bambuddy_routes()
    output_id = make_output(client, model)

    def two_plates(path: Path) -> None:
        add_plate(path, 2)
        _strip_plater_id(path, 2)

    rewrite_model(client, output_id, two_plates)
    uploads = getattr(app.state, STATE_ATTR).uploads
    asyncio.run(uploads.record(output_id, LibraryCopy(id=41, folder_id=2, target_key="H2C")))
    requirements = respx.get(f"{API}/library/files/41/filament-requirements").mock(
        return_value=httpx.Response(200, json={"file_id": 41, "plate_id": 1, "filaments": []})
    )

    request = {**SILK_REQUEST, "all_plates": True}
    report = _run(client, output_id, request=request, detail="advanced")
    inputs = {row["name"]: row for row in report["inputs"]}
    assert inputs["inventory"] == {
        "name": "inventory",
        "available": False,
        "reason": "the 3MF's plates cannot be read: a <plate> in the 3MF's model settings "
        "has no plater_id",
    }
    assert not requirements.called
    skipped = {row["id"]: row for row in report["skipped"]}
    assert [row["name"] for row in skipped["SB3002"]["missing"]] == ["inventory"]


def test_a_database_that_cannot_be_reached_degrades_to_a_503(
    client: TestClient, model: str, app: FastAPI, events: Recorded
) -> None:
    # Nothing listens on port 1: every connect is refused, and the store gives up
    # within its connect timeout instead of hanging the request.
    components = getattr(app.state, STATE_ATTR).components
    built = components.get(DECISIONS)
    unreachable = PostgresDecisionStore("postgresql://nobody@127.0.0.1:1/none", connect_timeout=1.0)
    components.override(DECISIONS, unreachable)
    try:
        output_id = make_output(client, model)
        report = _run(client, output_id)
        assert report["decisions_available"] is False
        assert "cannot be reached" in report["decisions_reason"]
        events.clear()
        decision = {"diagnostic_id": "SB1003", "kind": "ignore", "scope": {"kind": "global"}}
        for response in (
            client.post("/api/v1/analyzers/decisions", json=decision),
            client.get("/api/v1/analyzers/decisions"),
        ):
            problem = _ok(response, 503)
            assert problem["type"].endswith("/database-unavailable")
        events.settle()
        assert [event for event in events if event.kind == "analyzer.decision"] == []
    finally:
        unreachable.close()
        components.override(DECISIONS, built)


@respx.mock
@pytest.mark.usefixtures("recorded_sb_spools")
def test_without_choices_the_models_remembered_ones_and_printer_are_used(
    client: TestClient, model: str
) -> None:
    configure(client)
    bambuddy_routes()
    remembered = {
        "printer_id": 1,
        "nozzles": [{"size": "0.2"}, {"size": "0.2"}],
        "tier": "fine",
    }
    _ok(client.put(f"/api/v1/print/models/{model}/choices", json=remembered))
    linked_printer(client, 1)
    _ok(client.put("/api/v1/print/printers/1/bed-type", json={"bed_type": "Supertack Plate"}))
    output_id = make_output(client, model)
    request = {"filament_plan": SILK_REQUEST["filament_plan"]}
    report = _run(client, output_id, request=request, detail="advanced")
    base = report["base"]
    assert base["choices_origin"] == "remembered"
    assert base["printer_id"] == 1
    assert base["process_preset_name"] == "0.08mm High Quality @BBL H2C 0.2 nozzle"
    assert base["bed_type"] == "Supertack Plate"
    assert {row["id"] for row in report["diagnostics"]} >= {"SB2001", "SB2003"}


# --- #1753: a library file is judged as any print is -------------------------------------


def open_box_3mf(tmp_path: Path) -> bytes:
    """A 3MF whose one part is a box missing a face: its mesh has open edges."""
    box = trimesh.creation.box(extents=(20, 20, 10))
    box.apply_translation((10, 10, 5))
    box.update_faces(np.arange(len(box.faces)) > 1)
    out = tmp_path / "open.3mf"
    write_bambu_3mf([ColourPart(1, "Color 1", "#FFFFFF", box)], out, thumbnails=None)
    return out.read_bytes()


def library_routes(file_id: int, content: bytes) -> respx.Route:
    respx.get(f"{API}/library/files/{file_id}").mock(
        return_value=httpx.Response(
            200, json={"id": file_id, "filename": "bracket.3mf", "file_type": "3mf"}
        )
    )
    respx.get(f"{API}/library/files/{file_id}/filament-requirements").mock(
        return_value=httpx.Response(
            200,
            json={
                "file_id": file_id,
                "filaments": [
                    {"slot_id": 1, "type": "PLA", "color": "#FFFFFF", "used_grams": 2000}
                ],
            },
        )
    )
    respx.get(f"{API}/inventory/assignments").mock(
        return_value=httpx.Response(200, json=recording("inventory-assignments.json"))
    )
    respx.get(f"{API}/printers/1").mock(
        return_value=httpx.Response(200, json=recording("printer.json"))
    )
    respx.get(f"{API}/printers/1/inventory-remain").mock(
        return_value=httpx.Response(200, json=recording("inventory-remain.json"))
    )
    return respx.get(f"{API}/library/files/{file_id}/download").mock(
        return_value=httpx.Response(200, content=content)
    )


def _run_library(client: TestClient, file_id: int, **body: Any) -> Any:
    return _ok(
        client.post("/api/v1/analyzers/run", json={"target": {"library_file_id": file_id}, **body})
    )


@respx.mock
@pytest.mark.requires_postgres
@pytest.mark.usefixtures("recorded_sb_spools")
def test_a_library_file_is_judged_on_its_mesh_and_its_own_slots(
    client: TestClient, tmp_path: Path
) -> None:
    configure(client)
    bambuddy_routes()
    library_routes(89, open_box_3mf(tmp_path))

    report = _run_library(client, 89, request=SILK_REQUEST, detail="advanced")

    assert report["library_file_id"] == 89
    assert report["output_id"] is None and report["slug"] is None
    found = {row["key"]: row for row in report["diagnostics"]}
    # The mesh checks read the file's own 3MF, and the inventory its own slots.
    assert any(key.startswith("SB1002") for key in found)
    assert "SB3002:slot-1" in found
    assert {"SB2001", "SB2003"} <= {row["id"] for row in report["diagnostics"]}
    # Plate fit reads an output: a library file prints where its author placed it.
    [fit] = [row for row in report["skipped"] if row["id"] == "SB4001"]
    assert "author placed it" in fit["missing"][0]["reason"]
    # Its narrowest scope is its own prints; there is no template to name.
    kinds = [scope["kind"] for scope in report["scopes"]]
    assert "template" not in kinds and "configuration" not in kinds
    assert report["scopes"][-1] == {"kind": "print", "key": "library:89"}
    assert all(call.request.method == "GET" for call in respx.calls)

    decision = {
        "diagnostic_id": "SB2001",
        "kind": "ignore",
        "scope": {"kind": "print", "key": "library:89"},
    }
    _ok(client.post("/api/v1/analyzers/decisions", json=decision), 201)
    again = _run_library(client, 89, request=SILK_REQUEST, detail="advanced")
    [silk] = [row for row in again["diagnostics"] if row["id"] == "SB2001"]
    assert silk["status"] == "ignored"


@respx.mock
def test_a_library_file_that_cannot_be_read_skips_the_mesh_checks_saying_why(
    client: TestClient,
) -> None:
    configure(client)
    bambuddy_routes()
    library_routes(89, b"not a zip")
    report = _run_library(client, 89)
    geometry = next(row for row in report["inputs"] if row["name"] == "geometry")
    assert not geometry["available"] and "not a 3MF" in geometry["reason"]


def test_a_library_target_names_nothing_else(client: TestClient) -> None:
    for target in ({"library_file_id": 1, "output_id": "0" * 32}, {"library_file_id": 0}):
        _ok(client.post("/api/v1/analyzers/run", json={"target": target}), 422)


# --- the mesh the checks judge with "Repair the mesh" on (#10191) -------------------


def _speck_beside_a_cube(path: Path) -> None:
    """One part: a cube and a speck too small to print beside it (SB1006's finding,
    which the repair removes)."""
    cube = trimesh.creation.box(extents=(10, 10, 5))
    speck = trimesh.creation.box(extents=(0.05, 0.05, 0.05))
    speck.apply_translation((12, 0, -2.475))
    part = cast(trimesh.Trimesh, trimesh.util.concatenate([cube, speck]))
    write_bambu_3mf([ColourPart(1, "Color 1", "#FF0000", part)], path, thumbnails=None)


def _ids(report: Any) -> set[str]:
    return {row["id"] for row in report["diagnostics"]}


def _geometry_input(report: Any) -> Any:
    return next(row for row in report["inputs"] if row["name"] == "geometry")


def test_with_the_repair_on_the_checks_judge_the_repaired_mesh(
    client: TestClient, model: str
) -> None:
    """#10191: the slice reads the repaired copy, so the checks read it too. A finding
    the repair removes is not reported, and the report says which mesh it judged."""
    repair.forget_repairs()
    output_id = make_output(client, model)
    rewrite_model(client, output_id, _speck_beside_a_cube)

    as_found = _run(client, output_id, detail="advanced")
    off = _run(client, output_id, detail="advanced", request={"repair_mesh": False})
    on = _run(client, output_id, detail="advanced", request={"repair_mesh": True})

    assert "SB1006" in _ids(as_found) and "SB1006" in _ids(off)
    assert (as_found["mesh"], off["mesh"]) == ("as_found", "as_found")
    assert on["mesh"] == "repaired"
    assert "SB1006" not in _ids(on)
    assert _geometry_input(on)["available"] is True
    # The stored analysis is the stored file's: the repair's is not written over it.
    assert "SB1006" in _ids(_run(client, output_id, detail="advanced"))


def test_a_file_the_repair_leaves_as_found_is_judged_as_it_prints(
    client: TestClient, model: str
) -> None:
    """A file with nothing to repair prints as it is: its own analysis is the print's."""
    repair.forget_repairs()
    output_id = make_output(client, model)
    box = trimesh.creation.box(extents=(10, 10, 5))
    rewrite_model(
        client,
        output_id,
        lambda path: write_bambu_3mf(
            [ColourPart(1, "Color 1", "#FF0000", box)], path, thumbnails=None
        ),
    )
    on = _run(client, output_id, detail="advanced", request={"repair_mesh": True})
    assert on["mesh"] == "repaired"
    assert _geometry_input(on)["available"] is True


def test_a_repair_that_could_not_run_is_not_judged_as_repaired(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10218: the process's repairer cannot run the repair. The print check says
    ``skipped: unavailable``; the analyzers then say that they judged the file as
    found, with the same reason, and report its own findings."""
    repair.forget_repairs()
    output_id = make_output(client, model)
    rewrite_model(client, output_id, _speck_beside_a_cube)

    async def refuse(payload: bytes) -> tuple[bytes, repair.RepairReport]:
        raise repair.RepairUnavailableError("the mesh repair failed: ConnectTimeout")

    previous = repair.use_repairer(lambda: refuse)
    try:
        report = _run(client, output_id, detail="advanced", request={"repair_mesh": True})
    finally:
        repair.use_repairer(previous)

    assert (report["mesh"], report["mesh_skipped"]) == ("not_repaired", "unavailable")
    assert "SB1006" in _ids(report)
    assert _geometry_input(report)["available"] is True
    # A run that does not ask for the repair names no skip.
    plain = _run(client, output_id, detail="advanced")
    assert (plain["mesh"], plain["mesh_skipped"]) == ("as_found", None)


def test_while_the_repair_runs_the_mesh_checks_wait_and_say_so(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10191: a repair that outlasts the run leaves no finding of the unrepaired mesh
    in the report. The mesh checks are skipped with the reason, and a later run judges
    the repaired mesh."""
    repair.forget_repairs()
    output_id = make_output(client, model)
    rewrite_model(client, output_id, _speck_beside_a_cube)
    release = threading.Event()

    def slow(payload: bytes) -> tuple[bytes, repair.RepairReport]:
        assert release.wait(30)
        return repair.repaired_3mf(payload)

    monkeypatch.setattr(print_run, "repaired_3mf", slow)
    monkeypatch.setattr(print_run, "CHECK_REPAIR_WAIT_S", 0.05)
    try:
        early = _run(client, output_id, detail="advanced", request={"repair_mesh": True})
    finally:
        release.set()

    assert early["mesh"] == "repair_pending"
    assert "SB1006" not in _ids(early)
    assert _geometry_input(early) == {
        "name": "geometry",
        "available": False,
        "reason": REPAIR_PENDING,
    }
    skipped = {row["id"]: row for row in early["skipped"]}
    assert [row["name"] for row in skipped["SB1006"]["missing"]] == ["geometry"]

    monkeypatch.setattr(print_run, "CHECK_REPAIR_WAIT_S", 30.0)
    ready = _run(client, output_id, detail="advanced", request={"repair_mesh": True})
    assert ready["mesh"] == "repaired"
    assert "SB1006" not in _ids(ready)


def test_a_repaired_file_too_large_to_keep_leaves_no_check_a_mesh(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A repair that changed the mesh and whose file is too large to keep
    (`REPAIRED_LARGEST`): no check judges the file as found. The mesh checks and plate
    fit, which reads the output's 3MF, are skipped with the reason."""
    repair.forget_repairs()
    monkeypatch.setattr(repair, "REPAIRED_LARGEST", 1)
    output_id = make_output(client, model)
    rewrite_model(client, output_id, _speck_beside_a_cube)

    as_found = _run(client, output_id, detail="advanced")
    assert "SB1006" in _ids(as_found)
    assert "SB4001" not in {row["id"] for row in as_found["skipped"]}

    # Every run of the file: the first one's repair, then its kept report.
    for _ in range(2):
        unread = _run(client, output_id, detail="advanced", request={"repair_mesh": True})
        assert unread["mesh"] == "repair_unread"
        assert "SB1006" not in _ids(unread)
        inputs = {row["name"]: row for row in unread["inputs"]}
        for name in ("geometry", "output"):
            assert inputs[name] == {"name": name, "available": False, "reason": REPAIR_UNREAD}
        skipped = {row["id"]: row for row in unread["skipped"]}
        assert [row["name"] for row in skipped["SB1006"]["missing"]] == ["geometry"]
        assert [row["name"] for row in skipped["SB4001"]["missing"]] == ["output"]


def _speck_library_file(tmp_path: Path) -> None:
    """Library file 89 is the speck beside a cube, with the routes a print's read of
    it asks Bambuddy (`LibrarySource.load`)."""
    out = tmp_path / "speck.3mf"
    _speck_beside_a_cube(out)
    library_routes(89, out.read_bytes())
    respx.get(f"{API}/library/files/89/plates").mock(
        return_value=httpx.Response(200, json={"file_id": 89, "plates": []})
    )


def _authors_file(tmp_path: Path, author: dict[str, Any]) -> None:
    """Library file 89 on Bambuddy's path: a tee whose project states ``author``."""
    plain, path = tmp_path / "plain.3mf", tmp_path / "tee.3mf"
    write_bambu_3mf([ColourPart(1, "Color 1", "#FFFFFF", tee())], plain, thumbnails=None)
    with zipfile.ZipFile(plain) as old, zipfile.ZipFile(path, "w") as new:
        for name in old.namelist():
            content = old.read(name)
            if name == PROJECT_SETTINGS_NAME:
                content = json.dumps({**json.loads(content), **author}).encode()
            new.writestr(name, content)
    library_routes(89, path.read_bytes())


@respx.mock
def test_plate_fit_judges_no_library_file(client: TestClient, tmp_path: Path) -> None:
    """#11724: SB4001 reads an output, so it never says that a library file fits: it is
    skipped with the reason, whatever prime tower the file's author set. The print check
    judges that tower (`tests/api/test_library_file_settings.py`)."""
    configure(client)
    bambuddy_routes()
    _authors_file(
        tmp_path,
        {
            "wipe_tower_no_sparse_layers": "1",
            "different_settings_to_system": ["wipe_tower_no_sparse_layers", "", ""],
            "filament_type": ["PLA"],
        },
    )

    report = _run_library(client, 89, detail="advanced")

    [fit] = [row for row in report["skipped"] if row["id"] == "SB4001"]
    assert [(row["name"], row["reason"]) for row in fit["missing"]] == [
        ("output", LIBRARY_NO_OUTPUT)
    ]
    assert "SB4001" not in _ids(report)


@respx.mock
def test_a_library_files_own_supports_end_its_support_findings(
    client: TestClient, tmp_path: Path
) -> None:
    """The print takes the supports the file's author turned on (#11654), so no finding
    says that supports are off; with the file's settings off, it does."""
    configure(client)
    bambuddy_routes()
    _authors_file(
        tmp_path,
        {
            "enable_support": "1",
            "different_settings_to_system": ["enable_support", "", ""],
            "filament_type": ["PLA"],
        },
    )

    assert "SB1003" not in _ids(_run_library(client, 89))
    presets_alone = _run_library(client, 89, request={"file_settings": False})
    assert "SB1003" in _ids(presets_alone)


@respx.mock
def test_a_library_file_is_judged_on_its_repaired_mesh(client: TestClient, tmp_path: Path) -> None:
    """#10191 for a library file on Bambuddy's path: the repaired copy is read as the
    library file is, and the finding the repair removes is not reported."""
    repair.forget_repairs()
    configure(client)
    bambuddy_routes()
    _speck_library_file(tmp_path)

    as_found = _run_library(client, 89, detail="advanced")
    on = _run_library(client, 89, detail="advanced", request={"repair_mesh": True})

    assert as_found["mesh"] == "as_found" and "SB1006" in _ids(as_found)
    assert on["mesh"] == "repaired"
    assert "SB1006" not in _ids(on)
    assert _geometry_input(on)["available"] is True
    # The library file's cached analysis is the stored file's.
    assert "SB1006" in _ids(_run_library(client, 89, detail="advanced"))


@respx.mock
def test_a_library_files_repaired_copy_too_large_to_keep_leaves_no_check_a_mesh(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`repair_unread` for a library file: the mesh checks are skipped with the reason,
    and the output input keeps its own reason, since a library file has no output."""
    repair.forget_repairs()
    monkeypatch.setattr(repair, "REPAIRED_LARGEST", 1)
    configure(client)
    bambuddy_routes()
    _speck_library_file(tmp_path)

    unread = _run_library(client, 89, detail="advanced", request={"repair_mesh": True})

    assert unread["mesh"] == "repair_unread"
    assert "SB1006" not in _ids(unread)
    inputs = {row["name"]: row for row in unread["inputs"]}
    assert inputs["geometry"] == {"name": "geometry", "available": False, "reason": REPAIR_UNREAD}
    assert inputs["output"] == {"name": "output", "available": False, "reason": LIBRARY_NO_OUTPUT}


@respx.mock
def test_a_library_files_repaired_copy_is_read_within_the_read_budget(
    client: TestClient, tmp_path: Path
) -> None:
    """#2087: the repaired copy of a library file spends the request's read budget, as
    the stored file's read does."""
    repair.forget_repairs()
    configure(client)
    bambuddy_routes()
    _speck_library_file(tmp_path)
    assert _geometry_input(_run_library(client, 89))["available"] is True

    tight = _run_library(
        client, 89, request={"repair_mesh": True, "read_budget": {"max_triangles": 4}}
    )

    assert tight["mesh"] == "repaired"
    geometry = _geometry_input(tight)
    assert geometry["available"] is False
    assert geometry["reason"].startswith("the repaired 3MF cannot be analysed: ")
    # The budget refused the read, not some other fault of the file.
    assert "max_triangles" in geometry["reason"]


@respx.mock
def test_a_library_file_whose_repair_cannot_be_read_is_judged_as_found(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A library file the repair's own read refuses: the run answers, with the file as
    found and its own findings."""
    repair.forget_repairs()
    configure(client)
    bambuddy_routes()
    _speck_library_file(tmp_path)

    async def refused(*args: Any, **kwargs: Any) -> Any:
        raise ApiError(502, "Bambuddy did not answer")

    monkeypatch.setattr(LibrarySource, "load", refused)
    report = _run_library(client, 89, detail="advanced", request={"repair_mesh": True})

    assert report["mesh"] == "as_found"
    assert "SB1006" in _ids(report)


def test_a_run_request_carries_the_repair_to_the_analyzers() -> None:
    """The run's accepted fixes are checked against the mesh the run slices."""
    asked = PrintRunRequest.model_validate(
        {
            "filament_plan": {"slots": []},
            "choices": {"nozzles": [{"size": "0.4"}], "tier": "standard"},
            "repair_mesh": True,
        }
    )
    assert analysis_request(asked).repair_mesh is True
    assert analysis_request(asked.model_copy(update={"repair_mesh": None})).repair_mesh is None
