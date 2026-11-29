"""Issue #317 — Generate with a project files the editable 3MF in its Bambuddy folder.

``POST /outputs/{id}/project-file`` is what the Customize page calls once Generate has
saved an output with a project chosen. It uploads through the same library-copy cache a
print uses (#316), so a later print on the same printer and nozzle reuses that one file.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from scadbuddy.bambuddy import commits, project_file, send
from scadbuddy.bambuddy.project_file import STEM_MAX_UTF16_UNITS, project_stem
from scadbuddy.core.paths import DataPaths
from scadbuddy.render.schema import ParamValue
from tests.api.conftest import set_fake_env
from tests.api.test_internal_outputs import state
from tests.api.test_print_filaments import queue_route, slice_routes
from tests.api.test_print_run_choices import _uploaded_colours, run_print, run_request, run_routes
from tests.api.test_send import BASE, annotate_route, configure, make_output
from tests.support.operations import press
from tests.support.printers import linked_printer

pytestmark = [pytest.mark.requires_postgres, pytest.mark.usefixtures("recorded_sb_spools")]

API = f"{BASE}/api/v1"

PROJECT = 7
FOLDER = 9


def project_folder_routes(files: list[dict[str, Any]] | None = None) -> respx.Route:
    """Project 7's folder is 9; the listing the unique name is checked against."""
    respx.get(f"{API}/library/folders/by-project/{PROJECT}").mock(
        return_value=httpx.Response(
            200, json=[{"id": FOLDER, "name": "Kids' room", "project_id": PROJECT}]
        )
    )
    return respx.get(f"{API}/library/files", params={"folder_id": str(FOLDER)}).mock(
        return_value=httpx.Response(200, json=files or [])
    )


def uploads(*ids: int) -> respx.Route:
    """One upload per id, each then readable (the reuse check reads it back). The inbox
    a print uploads into is listed first, for a copy an attempt left (#1145): empty."""
    respx.get(f"{API}/library/files", params={"folder_id": "2"}).mock(
        return_value=httpx.Response(200, json=[])
    )
    for file_id in ids:
        respx.get(f"{API}/library/files/{file_id}").mock(
            return_value=httpx.Response(
                200, json={"id": file_id, "filename": f"file-{file_id}.3mf", "notes": None}
            )
        )
    return respx.post(f"{API}/library/files").mock(
        side_effect=[
            httpx.Response(200, json={"id": file_id, "filename": f"file-{file_id}.3mf"})
            for file_id in ids
        ]
    )


def uploaded_name(route: respx.Route, index: int = -1) -> str:
    content = route.calls[index].request.content.decode("utf-8", errors="replace")
    found = re.search(r'filename="([^"]*)"', content)
    assert found is not None
    return found.group(1)


def file_into_project(client: TestClient, output_id: str) -> httpx.Response:
    response: httpx.Response = client.post(
        f"/api/v1/outputs/{output_id}/project-file", json={"project_id": PROJECT}, headers=press()
    )
    return response


def named_output(client: TestClient, model: str, name: str = "Elan") -> str:
    """An output whose model's schema is cached, as every real render of it leaves it
    (the test render is faked). The file name reads the defaults from that cache."""
    output_id = make_output(client, model, name=name)
    assert client.get(f"/api/v1/models/{model}/schema").status_code == 200
    return output_id


def in_spool_nines_colour(client: TestClient, paths: DataPaths, model: str, output_id: str) -> None:
    """Make the output's own colour spool 9's (#688197, inventory-spools.json), so a
    print from spool 9 is in the colours Generate filed the project file in."""
    # The row is the record a read answers from (#7255, #7257).
    rows = state(client).outputs.rows
    assert rows is not None
    row = rows.get(output_id)
    assert row is not None
    rows.update_meta(output_id, row.meta.model_copy(update={"colors": ["#688197"]}))


def remember_h2c_at(client: TestClient, nozzle: str) -> None:
    """What the print dialog last chose for the model: printer 1 (an H2C) and a nozzle.
    The choice keeps the registry printer that links printer 1 (#5167)."""
    linked_printer(client, 1)
    assert (
        client.put(
            "/api/v1/print/models/demo/choices",
            json={"printer_id": 1, "nozzles": [{"size": nozzle}]},
        ).status_code
        == 200
    )


@respx.mock
def test_generate_with_a_project_uploads_once_into_its_folder(
    client: TestClient, model: str
) -> None:
    configure(client)
    output_id = make_output(client, model)
    project_folder_routes()
    uploaded = uploads(41)

    first = file_into_project(client, output_id)
    assert first.status_code == 200, first.text
    body = first.json()
    assert (body["project_id"], body["folder_id"], body["library_file_id"]) == (
        PROJECT,
        FOLDER,
        41,
    )
    assert body["created"] is True
    assert body["bambuddy_url"] == f"{BASE}/projects/{PROJECT}"
    assert uploaded.calls.last.request.url.params["folder_id"] == str(FOLDER)

    # The same project chosen twice: the route is idempotent per (folder, target).
    respx.get(f"{API}/library/files/41").mock(
        return_value=httpx.Response(
            200, json={"id": 41, "filename": "renamed-in-bambuddy.3mf", "folder_id": FOLDER}
        )
    )
    again = file_into_project(client, output_id).json()
    assert (again["library_file_id"], again["created"]) == (41, False)
    # The name is the one the existence read returned, not the one uploaded.
    assert again["filename"] == "renamed-in-bambuddy.3mf"
    assert uploaded.call_count == 1


@respx.mock
def test_a_filing_that_stopped_before_its_edit_link_attaches_it_when_tried_again(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#8473: a run that recorded the upload and stopped before the edit link leaves a
    file the next attempt finds reused (``created: false``); that attempt attaches the
    missing link, and uploads nothing twice."""
    configure(client, public_url="https://scad.test/")
    output_id = make_output(client, model)
    project_folder_routes()
    uploaded = uploads(41)
    annotate = annotate_route()
    attach = send.attach_edit_link
    calls = 0

    async def stopped_first(*args: Any, **kwargs: Any) -> str | None:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("the worker stopped before the edit link")
        return await attach(*args, **kwargs)

    monkeypatch.setattr(project_file, "attach_edit_link", stopped_first)
    filed = file_into_project(client, output_id)

    assert filed.status_code == 200, filed.text
    assert calls == 2
    edit_url = f"https://scad.test/edit/{output_id}"
    body = filed.json()
    assert (body["library_file_id"], body["created"], body["edit_url"]) == (41, False, edit_url)
    assert uploaded.call_count == 1
    assert annotate.call_count == 1
    assert json.loads(annotate.calls.last.request.content) == {
        "notes": f"Edit in ScadBuddy: {edit_url}"
    }


@respx.mock
def test_a_reused_file_keeps_the_edit_link_it_carries(client: TestClient, model: str) -> None:
    """#2476, #8473: a reused file that carries an edit link (another output's of the
    same bytes) keeps it; nothing is written to it."""
    configure(client, public_url="https://scad.test/")
    first_id = named_output(client, model)
    second_id = named_output(client, model)
    project_folder_routes()
    uploads(41)
    annotate = annotate_route()

    assert file_into_project(client, first_id).status_code == 200
    respx.get(f"{API}/library/files/41").mock(
        return_value=httpx.Response(
            200,
            json={
                "id": 41,
                "filename": "file-41.3mf",
                "notes": f"Edit in ScadBuddy: https://scad.test/edit/{first_id}",
            },
        )
    )
    second = file_into_project(client, second_id).json()

    assert (second["library_file_id"], second["created"], second["edit_url"]) == (41, False, None)
    assert annotate.call_count == 1


@respx.mock
def test_a_folder_made_for_the_project_moments_ago_is_waited_for_not_failed(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2263: a project with no folder gets one on its first file, and Bambuddy answers
    that create before committing it, so the upload straight after is refused "Folder
    not found". The folder is read back until it is visible and the upload sent again,
    rather than the Generate failing."""
    monkeypatch.setattr(commits, "COMMIT_WAITS", (0.0, 0.0, 0.0, 0.0))
    configure(client)
    output_id = make_output(client, model)
    respx.get(f"{API}/library/folders/by-project/{PROJECT}").mock(
        return_value=httpx.Response(200, json=[])
    )
    respx.get(f"{API}/projects/{PROJECT}").mock(
        return_value=httpx.Response(200, json={"id": PROJECT, "name": "Fidget", "status": "active"})
    )
    made = respx.post(f"{API}/library/folders/").mock(
        return_value=httpx.Response(
            200, json={"id": FOLDER, "name": "Fidget", "project_id": PROJECT}
        )
    )
    gone = httpx.Response(404, json={"detail": "Folder not found"})
    respx.get(f"{API}/library/files", params={"folder_id": str(FOLDER)}).mock(return_value=gone)
    read = respx.get(f"{API}/library/folders/{FOLDER}").mock(
        side_effect=[gone, httpx.Response(200, json={"id": FOLDER, "name": "Fidget"})]
    )
    respx.get(f"{API}/library/files/41").mock(
        return_value=httpx.Response(200, json={"id": 41, "filename": "f.3mf", "notes": None})
    )
    uploaded = respx.post(f"{API}/library/files").mock(
        side_effect=[gone, httpx.Response(200, json={"id": 41, "filename": "f.3mf"})]
    )

    response = file_into_project(client, output_id)
    assert response.status_code == 200, response.text
    assert (response.json()["folder_id"], response.json()["library_file_id"]) == (FOLDER, 41)
    assert made.call_count == 1
    assert [c.request.url.params["folder_id"] for c in uploaded.calls] == [str(FOLDER)] * 2
    assert read.call_count == 2


@respx.mock
def test_the_file_is_named_after_the_template_and_the_changed_params(
    client: TestClient, model: str
) -> None:
    """``Demo`` is the template's name; ``width`` 12 is the one value off its default
    (``label`` is left at ``hi``)."""
    configure(client)
    output_id = named_output(client, model)
    project_folder_routes()
    uploaded = uploads(41)

    body = file_into_project(client, output_id).json()
    assert uploaded_name(uploaded) == "Demo — 12.3mf"
    assert body["filename"] == "file-41.3mf"


@respx.mock
def test_a_name_already_in_the_folder_is_made_unique(client: TestClient, model: str) -> None:
    configure(client)
    output_id = named_output(client, model)
    project_folder_routes(
        [
            {"id": 30, "folder_id": FOLDER, "filename": "Demo — 12.3mf"},
            {"id": 31, "folder_id": FOLDER, "filename": "Demo — 12 (2).3mf"},
        ]
    )
    uploaded = uploads(41)

    file_into_project(client, output_id)
    assert uploaded_name(uploaded) == "Demo — 12 (3).3mf"


@respx.mock
def test_a_later_print_on_the_same_printer_in_the_models_colours_reuses_the_project_file(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """One file in the project folder, plus its slice. The print chose spools, so its
    layout key names their colours; they are the model's own, so the Generate copy is
    the one the print uses, rather than a second copy beside it."""
    configure(client)
    output_id = make_output(client, model)
    in_spool_nines_colour(client, paths, model, output_id)
    remember_h2c_at(client, "0.2")
    project_folder_routes()
    uploaded = uploads(41, 42)
    run_routes()
    slice_routes()
    queue_route()

    filed = file_into_project(client, output_id).json()
    assert filed["library_file_id"] == 41

    ran = run_print(client, output_id, json=run_request(project_id=PROJECT))
    assert ran.status_code == 200, ran.text
    assert (ran.json()["library_file_id"], ran.json()["folder_id"]) == (41, FOLDER)
    assert uploaded.call_count == 1


@respx.mock
def test_a_print_into_the_project_in_other_spools_colours_uploads_a_copy_in_theirs(
    client: TestClient, model: str
) -> None:
    """#476 in a project's folder: the Generate copy is in the model's colours (#FF0000),
    and spool 9 is #688197. Reusing it would show Bambuddy's queue a print that will
    not come out, so the print gets its own copy beside it, in the spool's colour."""
    configure(client)
    output_id = make_output(client, model)
    remember_h2c_at(client, "0.2")
    project_folder_routes()
    uploaded = uploads(41, 42)
    run_routes()
    slice_routes()
    queue_route()

    assert file_into_project(client, output_id).json()["library_file_id"] == 41
    assert _uploaded_colours(uploaded) == ["#FF0000"]

    ran = run_print(client, output_id, json=run_request(project_id=PROJECT))
    assert ran.status_code == 200, ran.text
    assert (ran.json()["library_file_id"], ran.json()["folder_id"]) == (42, FOLDER)
    assert uploaded.calls.last.request.url.params["folder_id"] == str(FOLDER)
    assert _uploaded_colours(uploaded) == ["#688197"]


@respx.mock
def test_naming_the_file_never_fails_the_print(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Whatever resolving the name raises (a library checkout that cannot be cloned
    back, say), the print goes ahead under a plain name."""
    configure(client)
    output_id = make_output(client, model)
    project_folder_routes()
    uploaded = uploads(41)
    run_routes()
    slice_routes()
    queue_route()

    def broken(*args: object) -> str:
        raise RuntimeError("the library checkout is gone")

    monkeypatch.setattr(project_file, "_output_stem", broken)
    ran = run_print(client, output_id, json=run_request(project_id=PROJECT))
    assert ran.status_code == 200, ran.text
    assert uploaded_name(uploaded) == f"{project_stem(model, {}, {}, name='Elan')}.3mf"


@respx.mock
def test_a_folder_listing_that_fails_never_fails_the_print(client: TestClient, model: str) -> None:
    """The listing only makes the name unique: a 5xx there names the copy plainly and
    the print goes ahead (#540 review)."""
    configure(client)
    output_id = named_output(client, model)
    project_folder_routes().mock(return_value=httpx.Response(503, json={"detail": "busy"}))
    uploaded = uploads(41)
    run_routes()
    slice_routes()
    queue_route()

    ran = run_print(client, output_id, json=run_request(project_id=PROJECT))
    assert ran.status_code == 200, ran.text
    assert uploaded_name(uploaded) == "Demo — 12.3mf"


@respx.mock
def test_filing_after_a_print_in_the_models_colours_reuses_the_prints_copy(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """The print's copy is recorded under its spools' colours; they are the model's own,
    so Generate's filing (no spools) reuses it rather than uploading a second one."""
    configure(client)
    output_id = make_output(client, model)
    in_spool_nines_colour(client, paths, model, output_id)
    remember_h2c_at(client, "0.2")
    project_folder_routes()
    uploaded = uploads(41, 42)
    run_routes()
    slice_routes()
    queue_route()

    ran = run_print(client, output_id, json=run_request(project_id=PROJECT))
    assert ran.status_code == 200, ran.text
    assert ran.json()["library_file_id"] == 41

    filed = file_into_project(client, output_id).json()
    assert (filed["library_file_id"], filed["created"]) == (41, False)
    assert uploaded.call_count == 1


def rewrite_cached_defaults(paths: DataPaths, model: str, **entry: Any) -> None:
    """Cached defaults under which ``width`` (12, against 5) is the one changed value, so
    a name read from them is ``Demo — 12``; ``entry`` overrides the cache entry's keys."""
    cache = paths.model_schema_cache(model)
    body = json.loads(cache.read_text(encoding="utf-8"))
    initials = {"width": 5}
    for param in body["schema"]["parameters"]:
        param["initial"] = initials.get(param["name"], param["initial"])
    body.update(entry)
    cache.write_text(json.dumps(body), encoding="utf-8")


@respx.mock
def test_the_name_reads_the_defaults_from_a_valid_cached_schema(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    configure(client)
    output_id = named_output(client, model)
    rewrite_cached_defaults(paths, model)
    project_folder_routes()
    uploaded = uploads(41)

    file_into_project(client, output_id)
    assert uploaded_name(uploaded) == "Demo — 12.3mf"


@pytest.mark.parametrize(
    "stale",
    [
        pytest.param({"version": -1}, id="cache-version"),
        pytest.param({"format": -1}, id="schema-format"),
        pytest.param({"library_path": ["/elsewhere/lib"]}, id="library-pins"),
    ],
)
@respx.mock
def test_a_cached_schema_the_renderer_would_not_use_does_not_name_the_file(
    client: TestClient, model: str, paths: DataPaths, stale: dict[str, Any]
) -> None:
    """The same validity as ``load_cached_schema`` (#540 review): an entry for another
    cache version, schema format or set of library pins is not this model's schema,
    so its defaults are not read, and the name falls back to the output's own."""
    configure(client)
    output_id = named_output(client, model)
    rewrite_cached_defaults(paths, model, **stale)
    project_folder_routes()
    uploaded = uploads(41)

    file_into_project(client, output_id)
    assert uploaded_name(uploaded) == "Demo — Elan.3mf"


@respx.mock
def test_the_name_runs_no_openscad_when_no_schema_is_cached(
    client: TestClient, model: str, tmp_path: Path
) -> None:
    """Without the cached schema every param counts as changed; the name is still the
    template's, and nothing is derived inline to get it."""
    configure(client)
    output_id = make_output(client, model)
    project_folder_routes()
    uploaded = uploads(41)
    log = tmp_path / "invocations.log"
    set_fake_env(tmp_path, "FAKE_OPENSCAD_LOG", str(log))

    assert file_into_project(client, output_id).status_code == 200
    assert uploaded_name(uploaded) == "Demo — 12.3mf"
    assert not log.exists()


@respx.mock
def test_generate_lays_the_file_out_for_the_projects_last_print(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """A print into a project remembers its printer and nozzle (in Postgres), and the
    next output filed into that project is laid out for them, so it too is reused."""
    configure(client)
    printed = make_output(client, model)
    project_folder_routes()
    uploaded = uploads(41, 42)
    run_routes()
    slice_routes()
    queue_route()
    first = run_print(client, printed, json=run_request(project_id=PROJECT))
    assert first.status_code == 200, first.text

    fresh = make_output(client, model, name="Second")
    in_spool_nines_colour(client, paths, model, fresh)
    assert file_into_project(client, fresh).json()["library_file_id"] == 42
    detail = client.get(f"/api/v1/outputs/{fresh}").json()
    # The recorded printer has its 0.2 on the right only, which the file states (#834),
    # and the last print's nozzle plan put the filament there (#2166).
    assert [copy["target_key"] for copy in detail["library_files"]] == [
        "Bambu Lab H2C#bed#brim#covers#clear#footprint@0.2^Standard#0,Standard#1>2:0"
    ]

    again = run_print(client, fresh, json=run_request(project_id=PROJECT))
    assert again.json()["library_file_id"] == 42
    assert uploaded.call_count == 2


@respx.mock
def test_generate_with_the_printer_status_unreadable_states_no_sides(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#834: an unreadable status leaves the slicer to choose, on Generate as on the
    print, so the two still agree and the print reuses the file."""
    configure(client)
    printed = make_output(client, model)
    project_folder_routes()
    uploaded = uploads(41, 42)
    run_routes()
    slice_routes()
    queue_route()
    assert run_print(client, printed, json=run_request(project_id=PROJECT)).status_code == 200
    respx.get(f"{API}/printers/1/status").mock(return_value=httpx.Response(503))

    fresh = make_output(client, model, name="Second")
    in_spool_nines_colour(client, paths, model, fresh)
    assert file_into_project(client, fresh).json()["library_file_id"] == 42
    detail = client.get(f"/api/v1/outputs/{fresh}").json()
    assert [copy["target_key"] for copy in detail["library_files"]] == [
        "Bambu Lab H2C#bed#brim#covers#clear#footprint@0.2"
    ]

    again = run_print(client, fresh, json=run_request(project_id=PROJECT))
    assert again.json()["library_file_id"] == 42
    assert uploaded.call_count == 2


@respx.mock
def test_a_print_on_a_different_printer_replaces_the_copy_nothing_printed_from(
    client: TestClient, model: str
) -> None:
    """#2476: the project kept Generate's copy and the print added one named for its
    printer, so the folder had two files and the print's slice, with no telling which
    printed. Generate's copy was only a guess nothing printed from: it is deleted, and
    the print's copy takes its name and its "Edit in ScadBuddy" note."""
    configure(client)
    output_id = named_output(client, model)
    project_folder_routes().side_effect = [
        httpx.Response(200, json=[]),
        httpx.Response(200, json=[{"id": 41, "folder_id": FOLDER, "filename": "Demo — 12.3mf"}]),
    ]
    uploaded = uploads(41, 42)
    deleted = respx.delete(f"{API}/library/files/41").mock(
        return_value=httpx.Response(200, json={"success": True})
    )
    renamed = respx.put(f"{API}/library/files/42").mock(
        side_effect=lambda request: httpx.Response(
            200, json={"id": 42, **json.loads(request.content)}
        )
    )
    run_routes()
    slice_routes()
    queue_route()

    file_into_project(client, output_id)  # no printer known: the fallback plate
    respx.get(f"{API}/library/files/41").mock(
        return_value=httpx.Response(
            200,
            json={"id": 41, "filename": "Demo — 12.3mf", "notes": "Edit in ScadBuddy: x"},
        )
    )
    ran = run_print(client, output_id, json=run_request(project_id=PROJECT))

    assert ran.json()["library_file_id"] == 42
    assert uploaded_name(uploaded) == "Demo — 12 (H2C).3mf"
    assert uploaded.calls.last.request.url.params["folder_id"] == str(FOLDER)
    assert deleted.call_count == 1
    assert [json.loads(call.request.content) for call in renamed.calls] == [
        {"filename": "Demo — 12.3mf"},
        {"notes": "Edit in ScadBuddy: x"},
    ]


@respx.mock
def test_an_identical_generate_takes_the_file_already_filed(client: TestClient, model: str) -> None:
    """#2476: the same parameters generated twice save two outputs; the second filing
    takes the first one's file rather than adding "Demo — 12 (2).3mf"."""
    configure(client)
    first_id = named_output(client, model)
    second_id = named_output(client, model)
    project_folder_routes()
    uploaded = uploads(41)

    first = file_into_project(client, first_id).json()
    second = file_into_project(client, second_id).json()

    assert uploaded.call_count == 1
    assert (second["library_file_id"], second["created"]) == (first["library_file_id"], False)


@respx.mock
def test_generate_with_no_project_uploads_nothing(client: TestClient, model: str) -> None:
    """Generate on its own is ScadBuddy's: nothing reaches Bambuddy until a send."""
    configure(client)
    anything = respx.route(host=httpx.URL(BASE).host).mock(return_value=httpx.Response(200))
    make_output(client, model)
    assert not anything.called


def test_filing_needs_a_project(client: TestClient, model: str) -> None:
    configure(client)
    output_id = make_output(client, model)
    response = client.post(f"/api/v1/outputs/{output_id}/project-file", json={}, headers=press())
    assert response.status_code == 422
    both = client.post(
        f"/api/v1/outputs/{output_id}/project-file",
        json={"project_id": PROJECT, "folder_id": 30},
        headers=press(),
    )
    assert both.status_code == 422


@respx.mock
def test_generate_files_into_a_library_folder_of_no_project(client: TestClient, model: str) -> None:
    """#3651 — the folder is used as it is: no project is read or made for it."""
    configure(client)
    output_id = make_output(client, model)
    respx.get(f"{API}/library/files", params={"folder_id": "30"}).mock(
        return_value=httpx.Response(200, json=[])
    )
    uploaded = uploads(41)
    by_project = respx.get(url__regex=rf"{API}/library/folders/by-project/\d+").mock(
        return_value=httpx.Response(200, json=[])
    )
    respx.get(f"{API}/library/folders").mock(
        return_value=httpx.Response(200, json=[{"id": 30, "name": "Home", "children": []}])
    )

    response = client.post(
        f"/api/v1/outputs/{output_id}/project-file", json={"folder_id": 30}, headers=press()
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["project_id"], body["folder_id"], body["library_file_id"]) == (None, 30, 41)
    assert body["bambuddy_url"] == f"{BASE}/files"
    assert uploaded.calls.last.request.url.params["folder_id"] == "30"
    assert not by_project.called


def test_the_stem_spells_out_what_changed_and_nothing_a_print_file_name_refuses() -> None:
    defaults: dict[str, ParamValue | None] = {
        "name": "",
        "size": 10.0,
        "border": True,
        "a": 1,
        "b": 2,
        "c": 3,
    }
    assert project_stem("Name sign", {"name": "Reagan", "size": 10.0}, defaults) == (
        "Name sign — Reagan"
    )
    assert project_stem("Sign", {"size": 12.5, "border": False}, defaults) == (
        "Sign — 12.5, no border"
    )
    assert project_stem("Sign", {"a": 5, "b": 6, "c": 7, "name": "x"}, defaults) == (
        "Sign — x, 5, 6…"
    )
    assert project_stem("Sign", {"name": 'A/B: "C"?'}, defaults) == "Sign — A-B- -C--"
    assert project_stem("Sign", {}, defaults, name="Elan") == "Sign — Elan"
    assert project_stem("Sign", {}, defaults) == "Sign"


def test_the_stem_is_capped_in_utf16_code_units_as_fat32_and_exfat_count_a_name() -> None:
    """A name on the printer's SD card is at most 255 UTF-16 code units; an emoji takes
    two. The stem keeps to its budget in those units, never splitting a pair, so the
    `` (H2D)`` or `` (12)`` suffix and ``.3mf`` still fit."""
    ascii_stem = project_stem("x" * 300, {}, {})
    assert len(ascii_stem) == STEM_MAX_UTF16_UNITS

    emoji_stem = project_stem("\N{SMILING FACE WITH SMILING EYES}" * 300, {}, {})
    assert len(emoji_stem.encode("utf-16-le")) // 2 == STEM_MAX_UTF16_UNITS
    assert emoji_stem == "\N{SMILING FACE WITH SMILING EYES}" * (STEM_MAX_UTF16_UNITS // 2)

    odd = project_stem("a" + "\N{SMILING FACE WITH SMILING EYES}" * 300, {}, {})
    assert len(odd.encode("utf-16-le")) // 2 == STEM_MAX_UTF16_UNITS - 1


@respx.mock
def test_the_default_project_is_set_only_in_settings(client: TestClient) -> None:
    """#3188: the default project (``last_project_id``) is a Settings field, changed only
    by the Settings write. There is no other route that sets it as a side effect of
    choosing a project somewhere."""
    configure(client)
    respx.get(f"{API}/projects/").mock(return_value=httpx.Response(200, json=[]))
    respx.get(f"{API}/library/folders").mock(return_value=httpx.Response(200, json=[]))

    def last() -> Any:
        return client.get("/api/v1/print/projects").json()["last_project_id"]

    removed = client.put("/api/v1/print/projects/last", json={"project_id": PROJECT})
    assert removed.status_code == 404, removed.text
    assert last() is None
    remember_project(client, PROJECT)
    assert last() == PROJECT
    remember_project(client, None)
    assert last() is None


def remember_project(client: TestClient, project_id: int | None) -> None:
    """Sets the default project the one way there is: the Settings write."""
    assert client.put("/api/v1/settings", json={"last_project_id": project_id}).status_code == 200


@respx.mock
def test_an_explicit_no_project_on_the_run_wins_over_the_remembered_one(
    client: TestClient, model: str
) -> None:
    """The picker's "No project" is sent as ``project_id: null``. The PUT that remembers
    it is fire-and-forget, so the run can arrive while ``last_project_id`` still names
    the old project; the request's own choice is the one honoured (#540 review)."""
    configure(client)
    output_id = make_output(client, model)
    remember_project(client, PROJECT)
    folder = respx.get(f"{API}/library/folders/by-project/{PROJECT}").mock(
        return_value=httpx.Response(
            200, json=[{"id": FOLDER, "name": "Kids' room", "project_id": PROJECT}]
        )
    )
    uploaded = uploads(41)
    run_routes()
    slice_routes()
    queue_route()

    ran = run_print(client, output_id, json={**run_request(), "project_id": None})

    assert ran.status_code == 200, ran.text
    assert ran.json()["project_id"] is None
    assert uploaded.calls.last.request.url.params["folder_id"] == "2"
    assert not folder.called


@respx.mock
def test_a_run_that_names_no_project_uses_the_remembered_one(
    client: TestClient, model: str
) -> None:
    """Omitting ``project_id`` (an agent that has no opinion) still means the last one."""
    configure(client)
    output_id = make_output(client, model)
    remember_project(client, PROJECT)
    project_folder_routes()
    # The remembered project is used only while Bambuddy still has it (#3651 review).
    respx.get(f"{API}/projects/").mock(
        return_value=httpx.Response(200, json=[{"id": PROJECT, "name": "Kids", "status": "active"}])
    )
    uploaded = uploads(41)
    run_routes()
    slice_routes()
    queue_route()

    ran = run_print(client, output_id, json=run_request())

    assert ran.status_code == 200, ran.text
    assert (ran.json()["project_id"], ran.json()["folder_id"]) == (PROJECT, FOLDER)
    assert uploaded.calls.last.request.url.params["folder_id"] == str(FOLDER)


@respx.mock
def test_generate_refuses_a_folder_the_picker_does_not_offer(
    client: TestClient, model: str
) -> None:
    """#3651 review — a project's own folder is that project, never a folder of none."""
    configure(client)
    output_id = make_output(client, model)
    uploaded = uploads(41)
    respx.get(f"{API}/library/folders").mock(
        return_value=httpx.Response(
            200, json=[{"id": FOLDER, "name": "Kids' room", "project_id": PROJECT, "children": []}]
        )
    )

    response = client.post(
        f"/api/v1/outputs/{output_id}/project-file", json={"folder_id": FOLDER}, headers=press()
    )

    assert response.status_code == 422, response.text
    assert "not a library folder" in response.text
    assert not uploaded.called


def test_attaching_with_an_explicit_no_project_files_nothing(
    client: TestClient, model: str
) -> None:
    """As on the run: ``null`` is "No project", not "the remembered one"."""
    configure(client)
    output_id = make_output(client, model)
    remember_project(client, PROJECT)

    response = client.post(
        f"/api/v1/print/outputs/{output_id}/project",
        json={"project_id": None, "queue_item_ids": [71]},
        headers=press(),
    )

    assert response.status_code == 409, response.text
