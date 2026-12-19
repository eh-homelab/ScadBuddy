"""The background mesh check of a saved output (#10216): `render_checks/`, the routes
`api/render_checks.py`, and the print dialog's read of the analysis the check kept."""

from __future__ import annotations

import asyncio
import base64
import os
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path
from typing import Any, cast

import httpx
import psycopg
import pytest
import trimesh
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.core.events import NeedsYouChanged
from scadbuddy.core.settings import Settings
from scadbuddy.library import outputs as outputs_module
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.render.bambu3mf import write_bambu_3mf
from scadbuddy.render.geometry import ANALYSIS_VERSION
from scadbuddy.render.split import ColourPart
from scadbuddy.render_checks import checks as checks_module
from scadbuddy.render_checks.checks import RenderChecks
from scadbuddy.render_checks.component import RENDER_CHECKS
from scadbuddy.render_checks.store import Verdict
from scadbuddy.workflows import mesh_repair
from tests.api.test_analyzers import _speck_beside_a_cube
from tests.api.test_events import Recorded
from tests.api.test_mesh_repair import INTERNAL, _AsTheRenderPod
from tests.api.test_send import make_output
from tests.support.operations import press
from tests.support.saved_outputs import rewrite_model

CHECKS = "/api/v1/render-checks"


@pytest.fixture
def settings(settings: Settings, pg_conninfo: str) -> Settings:
    """The app of ``tests/api/conftest.py``, on a throwaway Postgres database."""
    return settings.model_copy(update={"database_url": pg_conninfo})


@pytest.fixture
def events(app: FastAPI) -> Recorded:
    bus = getattr(app.state, STATE_ATTR).events
    seen = Recorded(bus)
    bus.add_listener(seen.record)
    return seen


def _ok(response: httpx.Response, status: int = 200) -> Any:
    assert response.status_code == status, response.text
    return response.json() if response.content else None


def _checks(client: TestClient) -> RenderChecks:
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    found: RenderChecks = state.components.get(RENDER_CHECKS)
    return found


def _check_now(client: TestClient, output_id: str) -> None:
    assert client.portal is not None
    client.portal.call(_checks(client).check, output_id)


def _ended(client: TestClient, output_id: str, timeout: float = 30.0) -> Any:
    """The output's check once it is no longer pending."""
    deadline = time.monotonic() + timeout
    while True:
        view = _ok(client.get(f"{CHECKS}/{output_id}"))
        if view["check"] is not None and view["check"]["state"] != "pending":
            return view
        assert time.monotonic() < deadline, view
        time.sleep(0.05)


def _begin(client: TestClient, output_id: str) -> str:
    """Begin the check of the output's file, as `RenderChecks._check` does; its sha256."""
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    sha256: str = state.outputs.model_sha(output_id)
    _checks(client).store.begin(
        sha256,
        checks_module.VERSION,
        output_id,
        retry_after=checks_module.RETRY_FAILED_AFTER,
        attempts=checks_module.FAILED_ATTEMPTS,
        mismatch_attempts=checks_module.MISMATCH_ATTEMPTS,
    )
    return sha256


def _notices(events: Recorded, expected: int | None = None) -> int:
    """How many times the list was announced. The bus delivers an event after its
    NOTIFY comes back, so with ``expected`` this waits for that many."""

    def count() -> int:
        return sum(
            1
            for event in list(events)
            if isinstance(event, NeedsYouChanged) and event.source == "mesh_checks"
        )

    deadline = time.monotonic() + 5.0
    while expected is not None and count() < expected and time.monotonic() < deadline:
        time.sleep(0.02)
    return count()


def _off_the_bed(lift: float) -> Any:
    """A writer of two parts: one on the bed and one that starts ``lift`` mm above it
    (SB1005, a warning). Each ``lift`` gives a file of its own."""

    def write(path: Path) -> None:
        on_bed = trimesh.creation.box(extents=(10, 10, 5))
        above = trimesh.creation.box(extents=(10, 10, 5))
        above.apply_translation((20, 0, lift))
        write_bambu_3mf(
            [
                ColourPart(1, "Color 1", "#FF0000", on_bed),
                ColourPart(2, "Color 2", "#00FF00", above),
            ],
            path,
            thumbnails=None,
        )

    return write


_part_off_the_bed = _off_the_bed(3)


def _unchecked_output(client: TestClient, model: str, write: Any) -> str:
    """A saved output whose model ``write`` made, with no check of it yet: the save's
    own check is off, so the test runs the check of the rewritten file itself."""
    _ok(client.put("/api/v1/settings", json={"render_mesh_check": False}))
    output_id = make_output(client, model)
    rewrite_model(client, output_id, write)
    _ok(client.put("/api/v1/settings", json={"render_mesh_check": True}))
    return output_id


def test_a_saved_output_is_checked_and_the_dialog_reads_the_kept_analysis(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    output_id = make_output(client, model)
    view = _ended(client, output_id)
    assert view["enabled"] is True
    assert (view["check"]["state"], view["check"]["output_id"]) == ("clean", output_id)
    assert view["report"]["summary"]["headline"] == "Nothing to report"
    assert _ok(client.get(CHECKS)) == {"checks": []}

    def measured_again(*args: object, **kwargs: object) -> None:
        raise AssertionError("the print dialog measured the file again")

    monkeypatch.setattr(outputs_module, "analyze_3mf", measured_again)
    report = _ok(client.post("/api/v1/analyzers/run", json={"target": {"output_id": output_id}}))
    geometry = next(row for row in report["inputs"] if row["name"] == "geometry")
    assert geometry["available"] is True


def test_the_report_holds_only_the_mesh_rules(client: TestClient, model: str) -> None:
    output_id = make_output(client, model)
    report = _ended(client, output_id)["report"]
    assert report["skipped"] == []
    assert report["output_id"] == output_id


def test_a_finding_sends_one_notice_per_file(
    client: TestClient, model: str, events: Recorded
) -> None:
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    _check_now(client, output_id)

    view = _ended(client, output_id)
    check = view["check"]
    assert (check["state"], check["severity"], check["warnings"]) == ("open", "warning", 1)
    assert "SB1005" in {row["id"] for row in view["report"]["diagnostics"]}
    [listed] = _ok(client.get(CHECKS))["checks"]
    assert (listed["output_id"], listed["slug"], listed["name"]) == (output_id, model, "Elan")
    assert _notices(events, 1) == 1

    _check_now(client, output_id)
    assert _notices(events) == 1, "the same file is announced once"


def test_a_dismissed_notice_leaves_the_list_and_keeps_its_findings(
    client: TestClient, model: str, events: Recorded
) -> None:
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    _check_now(client, output_id)

    assert _ok(client.post(f"{CHECKS}/{output_id}/dismiss")) == {"dismissed": True}
    assert _ok(client.get(CHECKS)) == {"checks": []}
    assert _notices(events, 2) == 2, "the list changed again"
    view = _ok(client.get(f"{CHECKS}/{output_id}"))
    assert view["check"]["state"] == "dismissed"
    assert view["report"]["summary"]["warnings"] == 1

    assert _ok(client.post(f"{CHECKS}/{output_id}/dismiss")) == {"dismissed": False}
    assert _notices(events) == 2
    _check_now(client, output_id)
    assert _ok(client.get(CHECKS)) == {"checks": []}, "a dismissed file is not announced again"


def test_a_finding_below_the_configured_severity_sends_no_notice(
    client: TestClient, model: str, events: Recorded
) -> None:
    output_id = _unchecked_output(client, model, _speck_beside_a_cube)
    _check_now(client, output_id)
    check = _ended(client, output_id)["check"]
    assert (check["state"], check["severity"], check["suggestions"]) == ("clean", "info", 1)
    assert _notices(events) == 0


def test_the_severity_setting_moves_the_bar(
    client: TestClient, model: str, events: Recorded
) -> None:
    _ok(client.put("/api/v1/settings", json={"render_mesh_check_severity": "info"}))
    output_id = _unchecked_output(client, model, _speck_beside_a_cube)
    _check_now(client, output_id)
    assert _ended(client, output_id)["check"]["state"] == "open"
    assert _notices(events, 1) == 1

    _ok(client.put("/api/v1/settings", json={"render_mesh_check_severity": "error"}))
    other = _unchecked_output(client, model, _part_off_the_bed)
    _check_now(client, other)
    assert _ended(client, other)["check"]["state"] == "clean"
    assert _notices(events, 1) == 1


def test_a_finding_dismissed_for_the_model_sends_no_notice(
    client: TestClient, model: str, events: Recorded
) -> None:
    decision = {
        "diagnostic_id": "SB1005",
        "kind": "suppress",
        "scope": {"kind": "template", "key": model},
        "reason": "the part is printed on supports",
    }
    _ok(client.post("/api/v1/analyzers/decisions", json=decision), 201)
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    _check_now(client, output_id)
    check = _ended(client, output_id)["check"]
    assert (check["state"], check["warnings"]) == ("clean", 0)
    assert _notices(events) == 0


def test_with_the_setting_off_nothing_is_checked(client: TestClient, model: str) -> None:
    _ok(client.put("/api/v1/settings", json={"render_mesh_check": False}))
    output_id = make_output(client, model)
    _check_now(client, output_id)
    view = _ok(client.get(f"{CHECKS}/{output_id}"))
    assert (view["enabled"], view["check"]) == (False, None)


def test_an_unknown_output_is_404(client: TestClient) -> None:
    _ok(client.get(f"{CHECKS}/{'0' * 32}"), 404)
    _ok(client.post(f"{CHECKS}/{'0' * 32}/dismiss"), 404)


def test_a_check_left_pending_is_run_again_by_the_sweep(
    client: TestClient, model: str, events: Recorded, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A restart between the start and the end leaves a pending row and no notice."""
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    checks = _checks(client)
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    sha256 = state.outputs.model_sha(output_id)
    assert _begin(client, output_id) == sha256
    assert _ok(client.get(f"{CHECKS}/{output_id}"))["check"]["state"] == "pending"

    monkeypatch.setattr(checks_module, "LEFT_PENDING", timedelta(0))
    assert client.portal is not None
    client.portal.call(checks.sweep)
    assert _ended(client, output_id)["check"]["state"] == "open"
    assert _notices(events, 1) == 1


def test_a_check_that_raised_is_tried_again(
    client: TestClient, model: str, events: Recorded, monkeypatch: pytest.MonkeyPatch
) -> None:
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    checks = _checks(client)
    measured = checks._measured
    calls: list[str] = []

    async def once_down(*args: Any) -> Any:
        calls.append("call")
        if len(calls) == 1:
            raise RuntimeError("Temporal did not answer")
        return await measured(*args)

    monkeypatch.setattr(checks, "_measured", once_down)
    monkeypatch.setattr(checks_module, "RETRY_DELAYS", (0.0,))
    _check_now(client, output_id)
    assert len(calls) == 2
    assert _ended(client, output_id)["check"]["state"] == "open"
    assert _notices(events, 1) == 1


def test_an_output_just_saved_reads_as_pending_before_its_check_has_a_row(
    client: TestClient, model: str
) -> None:
    """`output.created` reaches the listener after the save answers."""
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    view = _ok(client.get(f"{CHECKS}/{output_id}"))
    assert (view["check"]["state"], view["check"]["output_id"]) == ("pending", output_id)
    assert view["report"] is None


def test_a_failed_check_is_begun_again_after_a_while(
    client: TestClient, model: str, events: Recorded, monkeypatch: pytest.MonkeyPatch
) -> None:
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    checks = _checks(client)
    sha256 = _begin(client, output_id)
    failed = Verdict(state="failed", detail="TimeoutError")
    assert checks.store.finish(sha256, checks_module.VERSION, failed)

    _check_now(client, output_id)
    assert _ok(client.get(f"{CHECKS}/{output_id}"))["check"]["state"] == "failed"

    monkeypatch.setattr(checks_module, "RETRY_FAILED_AFTER", timedelta(0))
    assert client.portal is not None
    client.portal.call(checks.sweep)
    assert _ended(client, output_id)["check"]["state"] == "open"
    assert _notices(events, 1) == 1


def test_a_file_too_large_to_check_is_not_begun_again(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    checks = _checks(client)
    sha256 = _begin(client, output_id)
    too_large = Verdict(state="failed", detail="too_large")
    assert checks.store.finish(sha256, checks_module.VERSION, too_large)

    monkeypatch.setattr(checks_module, "RETRY_FAILED_AFTER", timedelta(0))
    assert client.portal is not None
    client.portal.call(checks.sweep)
    _check_now(client, output_id)
    check = _ok(client.get(f"{CHECKS}/{output_id}"))["check"]
    assert (check["state"], check["detail"]) == ("failed", "too_large")


def test_a_check_outlives_the_output_that_was_checked_first(
    client: TestClient, model: str, tmp_path: Path, events: Recorded
) -> None:
    """Two outputs hold the same file. The check names the output asked for, and the
    notice moves to the second output when the first is deleted."""
    _part_off_the_bed(tmp_path / "model.3mf")
    same = (tmp_path / "model.3mf").read_bytes()

    def write(path: Path) -> None:
        path.write_bytes(same)

    first = _unchecked_output(client, model, write)
    second = _unchecked_output(client, model, write)
    _check_now(client, first)
    assert [row["output_id"] for row in _ok(client.get(CHECKS))["checks"]] == [first]
    check = _ok(client.get(f"{CHECKS}/{second}"))["check"]
    assert (check["state"], check["output_id"]) == ("open", second)

    assert client.delete(f"/api/v1/outputs/{first}", headers=press()).status_code == 204
    deadline = time.monotonic() + 10.0
    while [row["output_id"] for row in _ok(client.get(CHECKS))["checks"]] != [second]:
        assert time.monotonic() < deadline, _ok(client.get(CHECKS))
        time.sleep(0.05)
    assert _ok(client.get(f"{CHECKS}/{second}"))["check"]["state"] == "open"
    assert _notices(events, 2) == 2, "the notice was announced, then announced as moved"


def test_the_sweep_checks_every_output_it_missed(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """More outputs than one page of the sweep, the first with no check to make."""
    _ok(client.put("/api/v1/settings", json={"render_mesh_check": False}))
    no_model = make_output(client, model)
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    monkeypatch.setattr(
        state.outputs,
        "model_sha",
        lambda output_id, read=state.outputs.model_sha: (
            None if output_id == no_model else read(output_id)
        ),
    )
    missed = [_unchecked_output(client, model, _part_off_the_bed) for _ in range(2)]

    monkeypatch.setattr(checks_module, "SWEEP_LIMIT", 1)
    assert client.portal is not None
    client.portal.call(_checks(client).sweep)
    assert [_ended(client, each)["check"]["state"] for each in missed] == ["open", "open"]


# --- after an analysis bump (#10442) -------------------------------------------------

#: The analysis version before a bump.
OLDER = str(int(checks_module.VERSION) - 1)


def _older_verdict(client: TestClient, output_id: str, verdict: Verdict) -> str:
    """The output's file as a deploy that raised `ANALYSIS_VERSION` leaves it: one
    check, ended at the older version, and none at this one. Its sha256."""
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    sha256: str = state.outputs.model_sha(output_id)
    store = _checks(client).store
    store.begin(sha256, OLDER, output_id, retry_after=timedelta(0), attempts=1, mismatch_attempts=1)
    assert store.finish(sha256, OLDER, verdict)
    return sha256


OLDER_ERRORS = Verdict(state="open", severity="error", errors=2, suggestions=3)
OLDER_WARNING = Verdict(state="open", severity="warning", warnings=1)


def test_after_an_analysis_bump_the_sweep_checks_each_file_again(
    client: TestClient, model: str, events: Recorded
) -> None:
    """Two replicas sweep at once: the file is checked once and announced once."""
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    _older_verdict(client, output_id, OLDER_ERRORS)
    [listed] = _ok(client.get(CHECKS))["checks"]
    assert (listed["output_id"], listed["errors"], listed["older_analysis"]) == (
        output_id,
        2,
        True,
    )
    view = _ok(client.get(f"{CHECKS}/{output_id}"))
    assert (view["check"]["state"], view["check"]["older_analysis"]) == ("open", True)
    assert view["report"] is None, "the older analysis is not kept"

    checks = _checks(client)

    async def two_replicas() -> None:
        await asyncio.gather(checks.sweep(), checks.sweep())

    assert client.portal is not None
    client.portal.call(two_replicas)
    view = _ok(client.get(f"{CHECKS}/{output_id}"))
    check = view["check"]
    assert (check["state"], check["older_analysis"], check["errors"], check["warnings"]) == (
        "open",
        False,
        0,
        1,
    )
    assert "SB1005" in {row["id"] for row in view["report"]["diagnostics"]}
    [listed] = _ok(client.get(CHECKS))["checks"]
    assert (listed["older_analysis"], listed["warnings"]) == (False, 1)
    assert _notices(events, 1) == 1
    time.sleep(0.2)
    assert _notices(events) == 1, "one replica ends the check"


def test_an_older_notice_stays_until_the_new_analysis_gives_a_verdict(
    client: TestClient, model: str
) -> None:
    """A check at this version that runs, or that failed (a worker of the older build
    answered), is no verdict: the older one is still shown."""
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    sha256 = _older_verdict(client, output_id, OLDER_ERRORS)
    _begin(client, output_id)
    assert [row["older_analysis"] for row in _ok(client.get(CHECKS))["checks"]] == [True]

    mismatch = Verdict(state="failed", detail=checks_module.VERSION_MISMATCH)
    assert _checks(client).store.finish(sha256, checks_module.VERSION, mismatch)
    assert [row["errors"] for row in _ok(client.get(CHECKS))["checks"]] == [2]
    check = _ok(client.get(f"{CHECKS}/{output_id}"))["check"]
    assert (check["state"], check["older_analysis"], check["errors"]) == ("open", True, 2)


def test_a_notice_dismissed_at_an_older_analysis_stays_dismissed(
    client: TestClient, model: str, events: Recorded
) -> None:
    """The notice shown from the older analysis is the one dismissed, and the new
    analysis, which finds nothing worse, does not ask again."""
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    _older_verdict(client, output_id, OLDER_WARNING)
    assert _ok(client.post(f"{CHECKS}/{output_id}/dismiss")) == {"dismissed": True}
    assert _ok(client.get(CHECKS)) == {"checks": []}
    assert _notices(events, 1) == 1

    assert client.portal is not None
    client.portal.call(_checks(client).sweep)
    check = _ok(client.get(f"{CHECKS}/{output_id}"))["check"]
    assert (check["state"], check["older_analysis"], check["warnings"]) == (
        "dismissed",
        False,
        1,
    )
    assert _ok(client.get(CHECKS)) == {"checks": []}
    time.sleep(0.2)
    assert _notices(events) == 1


def test_a_worse_finding_reopens_a_notice_dismissed_at_an_older_analysis(
    client: TestClient, model: str, events: Recorded
) -> None:
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    _older_verdict(client, output_id, Verdict(state="open", severity="info", suggestions=1))
    assert _ok(client.post(f"{CHECKS}/{output_id}/dismiss")) == {"dismissed": True}

    assert client.portal is not None
    client.portal.call(_checks(client).sweep)
    check = _ok(client.get(f"{CHECKS}/{output_id}"))["check"]
    assert (check["state"], check["severity"], check["older_analysis"]) == (
        "open",
        "warning",
        False,
    )
    assert [row["output_id"] for row in _ok(client.get(CHECKS))["checks"]] == [output_id]
    assert _notices(events, 2) == 2, "the dismissal, then the new notice"


def test_the_sweep_checks_every_file_of_an_older_analysis_page_by_page(
    client: TestClient,
    model: str,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Each sweep logs how many files its older-analysis pass listed, so a file that
    stays checked at an older analysis only shows up tick after tick. The line says
    "listed": the count is of files listed, not of checks begun."""
    outputs = [_unchecked_output(client, model, _off_the_bed(lift)) for lift in (3, 4, 5)]
    for output_id in outputs:
        _older_verdict(client, output_id, OLDER_ERRORS)

    monkeypatch.setattr(checks_module, "SWEEP_LIMIT", 1)
    assert client.portal is not None
    caplog.set_level("INFO", logger=checks_module.__name__)

    def older_counts() -> list[object]:
        lines = [row for row in caplog.records if "older analysis version" in row.getMessage()]
        counts = [getattr(row, "files", None) for row in lines]
        for row, files in zip(lines, counts, strict=True):
            assert row.getMessage() == (
                f"the mesh checks' sweep listed {files} file(s) checked at an older "
                "analysis version only"
            )
        return counts

    client.portal.call(_checks(client).sweep)
    checks = [_ok(client.get(f"{CHECKS}/{each}"))["check"] for each in outputs]
    assert [(row["state"], row["older_analysis"]) for row in checks] == [("open", False)] * 3
    assert older_counts() == [3]
    client.portal.call(_checks(client).sweep)
    assert older_counts() == [3], "every file has its row at this version now"


def test_a_check_of_an_older_analysis_left_pending_takes_no_place_of_this_ones(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A row of the older version that was left pending or failed is not run again as
    one: its file is checked again at this version."""
    older = _unchecked_output(client, model, _off_the_bed(3))
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    _checks(client).store.begin(
        state.outputs.model_sha(older),
        OLDER,
        older,
        retry_after=timedelta(0),
        attempts=1,
        mismatch_attempts=1,
    )
    time.sleep(0.05)
    current = _unchecked_output(client, model, _off_the_bed(4))
    _begin(client, current)

    monkeypatch.setattr(checks_module, "LEFT_PENDING", timedelta(0))
    monkeypatch.setattr(checks_module, "SWEEP_LIMIT", 1)
    assert client.portal is not None
    client.portal.call(_checks(client).sweep)
    for output_id in (older, current):
        check = _ok(client.get(f"{CHECKS}/{output_id}"))["check"]
        assert (check["state"], check["older_analysis"]) == ("open", False), output_id


def test_the_older_analysis_pass_names_the_newest_older_rows_output_while_it_holds_the_file(
    client: TestClient, model: str, tmp_path: Path
) -> None:
    """The pass names the output of the file's newest older row while that output holds
    the file, else the oldest output that holds it, and leaves out a file no output
    holds (#10726 keeps this rule while it bounds each page). A newer replica's row of
    the file, during a rollout, neither hides the file nor names its output (#10728)."""
    _part_off_the_bed(tmp_path / "model.3mf")
    same = (tmp_path / "model.3mf").read_bytes()

    def write(path: Path) -> None:
        path.write_bytes(same)

    oldest, middle, newest = (_unchecked_output(client, model, write) for _ in range(3))
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    sha256: str = state.outputs.model_sha(oldest)
    store = _checks(client).store
    newer = str(int(checks_module.VERSION) + 1)
    for version, output_id in ((str(int(OLDER) - 1), middle), (OLDER, newest), (newer, oldest)):
        store.begin(
            sha256, version, output_id, retry_after=timedelta(0), attempts=1, mismatch_attempts=1
        )
        assert store.finish(sha256, version, OLDER_WARNING)

    def listed() -> list[tuple[str, str]]:
        return store.older_only(checks_module.VERSION, "", 10)

    assert listed() == [(sha256, newest)]
    assert store.older_only(checks_module.VERSION, sha256, 10) == [], "after the file"
    assert client.delete(f"/api/v1/outputs/{newest}", headers=press()).status_code == 204
    assert listed() == [(sha256, oldest)], "the oldest holder, not the older row's output"
    for output_id in (oldest, middle):
        assert client.delete(f"/api/v1/outputs/{output_id}", headers=press()).status_code == 204
    assert listed() == []


def _at_this_version(client: TestClient, output_id: str, timeout: float = 30.0) -> Any:
    """The output's check once it is a verdict of this analysis version."""
    deadline = time.monotonic() + timeout
    while True:
        check = _ok(client.get(f"{CHECKS}/{output_id}"))["check"]
        if check["state"] in ("clean", "open", "dismissed") and not check["older_analysis"]:
            return check
        assert time.monotonic() < deadline, check
        time.sleep(0.05)


@pytest.mark.parametrize(
    ("detail", "attempts"),
    [(checks_module.VERSION_MISMATCH, 1), ("ActivityFailureError", 3)],
    ids=["version mismatch", "activity failure"],
)
def test_a_recheck_that_failed_in_the_rollout_is_begun_again_by_the_housekeeping_tick(
    client: TestClient,
    model: str,
    events: Recorded,
    monkeypatch: pytest.MonkeyPatch,
    detail: str,
    attempts: int,
) -> None:
    """After a bump the API's first sweep met a worker of the older build, or a transient
    failure. The next housekeeping tick begins the check again, with no restart and no
    ``bus.resync``. A ``version_mismatch`` uses up no attempt."""
    from scadbuddy import main

    output_id = _unchecked_output(client, model, _part_off_the_bed)
    sha256 = _older_verdict(client, output_id, OLDER_ERRORS)
    _begin(client, output_id)
    failed = Verdict(state="failed", detail=detail)
    assert _checks(client).store.finish(sha256, checks_module.VERSION, failed)
    assert _ok(client.get(f"{CHECKS}/{output_id}"))["check"]["older_analysis"] is True

    monkeypatch.setattr(checks_module, "RETRY_FAILED_AFTER", timedelta(0))
    monkeypatch.setattr(checks_module, "FAILED_ATTEMPTS", attempts)
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    assert client.portal is not None
    client.portal.call(main._sweep_mesh_checks, state)
    check = _at_this_version(client, output_id)
    assert (check["state"], check["warnings"]) == ("open", 1)
    assert _notices(events, 1) == 1


def test_the_mesh_check_tick_during_a_sweep_runs_one_more_after_it(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A process runs one sweep at a time, and a tick that comes during one is not lost."""
    checks = _checks(client)
    assert client.portal is not None
    started: list[int] = []
    gate = asyncio.Event()

    async def slow_sweep() -> None:
        started.append(len(started))
        await gate.wait()

    async def ticks() -> None:
        if checks._sweeping is not None:  # the start's sweep, if it still runs
            await asyncio.gather(checks._sweeping, return_exceptions=True)
        monkeypatch.setattr(checks, "sweep", slow_sweep)
        checks.sweep_soon()
        await asyncio.sleep(0)
        checks.sweep_soon()
        checks.sweep_soon()
        await asyncio.sleep(0.05)
        assert started == [0], "one sweep at a time"
        gate.set()
        await asyncio.sleep(0.05)
        assert started == [0, 1], "the ticks during the sweep run one more"
        await checks.stop_sweeping()

    client.portal.call(ticks)


def test_a_mesh_check_tick_after_the_sweeps_stopped_starts_none(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """At shutdown the listener's remover stops the sweeps before the library worker
    stops: a housekeeping tick that lands between them starts no sweep that nothing
    would cancel."""
    checks = _checks(client)
    assert client.portal is not None
    started: list[int] = []

    async def sweep() -> None:
        started.append(1)

    async def tick_after_stop() -> None:
        await checks.stop_sweeping()
        monkeypatch.setattr(checks, "sweep", sweep)
        checks.sweep_soon()
        await asyncio.sleep(0.05)
        assert started == []
        assert checks._sweeping is None

    client.portal.call(tick_after_stop)


@pytest.mark.parametrize("stuck", ["failed", "left pending"])
def test_the_sweep_begins_again_every_page_of_failed_and_left_pending_checks(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch, stuck: str
) -> None:
    """More files than one page: a rollout can leave every file of a large library so."""
    outputs = [_unchecked_output(client, model, _off_the_bed(lift)) for lift in (3, 4, 5)]
    store = _checks(client).store
    for output_id in outputs:
        sha256 = _begin(client, output_id)
        if stuck == "failed":
            failed = Verdict(state="failed", detail="ActivityFailureError")
            assert store.finish(sha256, checks_module.VERSION, failed)

    monkeypatch.setattr(checks_module, "RETRY_FAILED_AFTER", timedelta(0))
    monkeypatch.setattr(checks_module, "LEFT_PENDING", timedelta(0))
    monkeypatch.setattr(checks_module, "SWEEP_LIMIT", 1)
    assert client.portal is not None
    client.portal.call(_checks(client).sweep)
    checked = [_ok(client.get(f"{CHECKS}/{each}"))["check"]["state"] for each in outputs]
    assert checked == ["open"] * 3


def test_the_sweep_checks_the_outputs_it_missed_before_the_files_of_an_older_analysis(
    client: TestClient, model: str, settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """After a bump on a large library the older files' pass is long: a recent output
    whose ``output.created`` was lost does not wait for it."""
    older = [_unchecked_output(client, model, _off_the_bed(lift)) for lift in (3, 4)]
    for output_id in older:
        _older_verdict(client, output_id, OLDER_ERRORS)
    missed = _unchecked_output(client, model, _off_the_bed(5))
    # Its ``output.created`` may reach the listener after the check was turned on again.
    time.sleep(0.2)
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    with psycopg.connect(str(settings.database_url), autocommit=True) as conn:
        conn.execute(
            "DELETE FROM render_checks WHERE sha256 = %s", [state.outputs.model_sha(missed)]
        )
    checks = _checks(client)
    check = checks.check
    order: list[str] = []

    async def recorded(output_id: str) -> None:
        order.append(output_id)
        await check(output_id)

    monkeypatch.setattr(checks, "check", recorded)
    monkeypatch.setattr(checks_module, "SWEEP_LIMIT", 1)
    assert client.portal is not None
    client.portal.call(checks.sweep)
    assert order[0] == missed, order
    assert sorted(order) == sorted([missed, *older])


@pytest.mark.parametrize("left", ["pending", "failed"])
def test_an_older_check_with_no_verdict_is_not_read_as_an_older_analysis(
    client: TestClient, model: str, left: str
) -> None:
    """An older row that is pending or failed has no counts to show: the file reads as
    not checked at this version yet."""
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    sha256: str = state.outputs.model_sha(output_id)
    store = _checks(client).store
    store.begin(sha256, OLDER, output_id, retry_after=timedelta(0), attempts=1, mismatch_attempts=1)
    if left == "failed":
        assert store.finish(sha256, OLDER, Verdict(state="failed", detail="TimeoutError"))

    check = _ok(client.get(f"{CHECKS}/{output_id}"))["check"]
    assert (check["state"], check["older_analysis"]) == ("pending", False)
    assert _ok(client.get(CHECKS)) == {"checks": []}


def _waiting_on_a_lock(conninfo: str, count: int) -> None:
    """Wait until ``count`` other sessions wait for a row lock."""
    deadline = time.monotonic() + 10.0
    with psycopg.connect(conninfo, autocommit=True) as conn:
        while True:
            row = conn.execute(
                """SELECT count(*) FROM pg_stat_activity
                   WHERE datname = current_database() AND wait_event_type = 'Lock'
                     AND query LIKE '%%render_checks%%'"""
            ).fetchone()
            if row is not None and row[0] >= count:
                return
            assert time.monotonic() < deadline, "the writes never waited for the lock"
            time.sleep(0.02)


@pytest.mark.parametrize("first", ["finish", "dismiss"])
def test_a_dismissal_of_the_older_notice_and_the_end_of_the_new_check_do_not_cross(
    client: TestClient, model: str, settings: Settings, first: str
) -> None:
    """A person dismisses the older analysis's notice while the check at this version
    ends with the same finding. Whichever commits first, the notice ends dismissed and
    is no longer listed."""
    output_id = _unchecked_output(client, model, _part_off_the_bed)
    sha256 = _older_verdict(client, output_id, OLDER_WARNING)
    _begin(client, output_id)
    store = _checks(client).store
    conninfo = str(settings.database_url)
    writes = {
        "finish": lambda: store.finish(sha256, checks_module.VERSION, OLDER_WARNING),
        "dismiss": lambda: store.dismiss(sha256, checks_module.VERSION),
    }
    second = "dismiss" if first == "finish" else "finish"
    with psycopg.connect(conninfo) as holder, ThreadPoolExecutor(2) as pool:
        # Hold the file's rows, so both writes wait, queued in the order they started.
        holder.execute("SELECT 1 FROM render_checks WHERE sha256 = %s FOR UPDATE", [sha256])
        ran = [pool.submit(writes[first])]
        _waiting_on_a_lock(conninfo, 1)
        ran.append(pool.submit(writes[second]))
        _waiting_on_a_lock(conninfo, 2)
        holder.commit()
        for each in ran:
            each.result(timeout=10)

    check = _ok(client.get(f"{CHECKS}/{output_id}"))["check"]
    assert (check["state"], check["older_analysis"]) == ("dismissed", False)
    assert _ok(client.get(CHECKS)) == {"checks": []}


# --- on a blob store: the render worker measures the file ---------------------------


@pytest.fixture
def remote_client(
    settings: Settings, s3: S3Settings, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[TestClient]:
    kek = tmp_path / "kek"
    kek.write_text(base64.b64encode(os.urandom(32)).decode())
    app = create_app(
        settings.model_copy(
            update={
                "store_backend": "s3",
                "store_s3_endpoint": s3.endpoint,
                "store_s3_bucket": s3.bucket,
                "store_s3_prefix": s3.prefix,
                "store_s3_access_key_id": s3.access_key_id,
                "store_s3_secret_access_key": s3.secret_access_key,
                "secret_key_file": kek,
                "api_internal_url": INTERNAL,
            }
        )
    )
    # The activity reads the store only, as the render worker's pod can (#10217).
    monkeypatch.setattr(
        mesh_repair,
        "transfer_client",
        lambda: httpx.AsyncClient(transport=_AsTheRenderPod()),
    )
    with TestClient(app) as client:
        yield client


def test_on_a_blob_store_the_render_worker_measures_the_file(
    remote_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The API's process never measures the file: the activity's child does, and the
    API keeps what it answers where the print dialog reads it."""

    def measured_here(*args: object, **kwargs: object) -> None:
        raise AssertionError("the API measured the file in its own process")

    monkeypatch.setattr(outputs_module, "analyze_3mf", measured_here)
    # A committed template: the S3 store renders from a git snapshot.
    created = remote_client.post(
        "/api/v1/models", json={"name": "Widget", "source": "width = 10;\n"}, headers=press()
    )
    output_id = make_output(remote_client, _ok(created, 201)["slug"])
    view = _ended(remote_client, output_id, timeout=60.0)
    assert view["check"]["state"] == "clean", view
    report = _ok(
        remote_client.post("/api/v1/analyzers/run", json={"target": {"output_id": output_id}})
    )
    geometry = next(row for row in report["inputs"] if row["name"] == "geometry")
    assert geometry["available"] is True
    assert cast(dict[str, Any], view["report"])["summary"]["headline"] == "Nothing to report"


@pytest.mark.parametrize("step", [-1, 1], ids=["older worker", "newer worker"])
def test_an_answer_of_another_analysis_version_is_measured_again(
    remote_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    step: int,
) -> None:
    """The API and the render worker roll out apart: a worker of another build answers
    at its own version. The check fails as `version_mismatch`, which uses up no
    attempt, and the next attempt starts a new run under the same id and does not read
    that answer."""
    from scadbuddy.workflows import mesh_check

    def unique(path: Path) -> None:
        # A file of its own: a run's id is the file's sha256, in a namespace the tests share.
        box = trimesh.creation.box(extents=(10, 10, 5 + int.from_bytes(os.urandom(2)) / 1000))
        write_bambu_3mf([ColourPart(1, "Color 1", "#FF0000", box)], path, thumbnails=None)

    created = remote_client.post(
        "/api/v1/models", json={"name": "Widget", "source": "width = 10;\n"}, headers=press()
    )
    output_id = _unchecked_output(remote_client, _ok(created, 201)["slug"], unique)
    monkeypatch.setattr(mesh_check, "ANALYSIS_VERSION", ANALYSIS_VERSION + step)
    monkeypatch.setattr(checks_module, "RETRY_FAILED_AFTER", timedelta(0))
    monkeypatch.setattr(checks_module, "FAILED_ATTEMPTS", 1)
    for _ in range(2):
        _check_now(remote_client, output_id)
        check = _ok(remote_client.get(f"{CHECKS}/{output_id}"))["check"]
        assert (check["state"], check["detail"]) == ("failed", "version_mismatch")
    # Each such retry is logged.
    waits = [
        row
        for row in caplog.records
        if "waits for a render worker" in row.getMessage()
        and getattr(row, "output", None) == output_id
    ]
    # At least the two checks above: the sweep may check the same output too.
    assert len(waits) >= 2

    monkeypatch.setattr(mesh_check, "ANALYSIS_VERSION", ANALYSIS_VERSION)
    _check_now(remote_client, output_id)
    assert _ended(remote_client, output_id, timeout=60.0)["check"]["state"] == "clean"


def test_a_check_of_another_analysis_version_stops_at_its_own_ceiling(
    remote_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """#10256: a worker that stays on another version does not start a check of the
    file for ever. Past `MISMATCH_ATTEMPTS` retries the check stays failed, the sweep
    lists it no more, and the last retry logs an error."""
    from scadbuddy.workflows import mesh_check

    def unique(path: Path) -> None:
        box = trimesh.creation.box(extents=(10, 10, 5 + int.from_bytes(os.urandom(2)) / 1000))
        write_bambu_3mf([ColourPart(1, "Color 1", "#FF0000", box)], path, thumbnails=None)

    created = remote_client.post(
        "/api/v1/models", json={"name": "Widget", "source": "width = 10;\n"}, headers=press()
    )
    output_id = _unchecked_output(remote_client, _ok(created, 201)["slug"], unique)
    monkeypatch.setattr(mesh_check, "ANALYSIS_VERSION", ANALYSIS_VERSION + 1)
    monkeypatch.setattr(checks_module, "RETRY_FAILED_AFTER", timedelta(0))
    monkeypatch.setattr(checks_module, "MISMATCH_ATTEMPTS", 1)
    # The third check begins nothing (#10528): it measures the file again, as a second
    # output of it would, and logs no second error.
    for _ in range(3):
        _check_now(remote_client, output_id)
        check = _ok(remote_client.get(f"{CHECKS}/{output_id}"))["check"]
        assert (check["state"], check["detail"]) == ("failed", "version_mismatch")
    stopped = [
        row
        for row in caplog.records
        if "is not begun again" in row.getMessage() and getattr(row, "output", None) == output_id
    ]
    assert [row.levelname for row in stopped] == ["ERROR"]
    store = _checks(remote_client).store
    listed = store.failed(
        checks_module.VERSION, timedelta(0), checks_module.FAILED_ATTEMPTS, 1, "", 1000
    )
    assert output_id not in [listed_output for _, listed_output in listed]

    # The worker answers at this version again: the check is not begun, so it stays failed.
    monkeypatch.setattr(mesh_check, "ANALYSIS_VERSION", ANALYSIS_VERSION)
    _check_now(remote_client, output_id)
    check = _ok(remote_client.get(f"{CHECKS}/{output_id}"))["check"]
    assert (check["state"], check["detail"]) == ("failed", "version_mismatch")


def test_the_ceiling_retry_run_again_on_its_pending_row_logs_the_error(
    remote_client: TestClient,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """#10534 review: the retry that reaches `MISMATCH_ATTEMPTS` raises before it is
    measured, and `check` runs it again on the row it left pending, which `begin` does
    not begin again. The write that ends the row at the ceiling logs the error, once."""
    from scadbuddy.workflows import mesh_check

    def unique(path: Path) -> None:
        box = trimesh.creation.box(extents=(10, 10, 5 + int.from_bytes(os.urandom(2)) / 1000))
        write_bambu_3mf([ColourPart(1, "Color 1", "#FF0000", box)], path, thumbnails=None)

    created = remote_client.post(
        "/api/v1/models", json={"name": "Widget", "source": "width = 10;\n"}, headers=press()
    )
    output_id = _unchecked_output(remote_client, _ok(created, 201)["slug"], unique)
    monkeypatch.setattr(mesh_check, "ANALYSIS_VERSION", ANALYSIS_VERSION + 1)
    monkeypatch.setattr(checks_module, "RETRY_FAILED_AFTER", timedelta(0))
    monkeypatch.setattr(checks_module, "MISMATCH_ATTEMPTS", 1)
    monkeypatch.setattr(checks_module, "RETRY_DELAYS", (0.0,))
    _check_now(remote_client, output_id)

    measured = RenderChecks._measured
    raised: list[str] = []

    async def unanswered_once(self: RenderChecks, meta: Any, sha256: str) -> Any:
        if not raised:
            raised.append(sha256)
            raise RuntimeError("the render worker did not answer")
        return await measured(self, meta, sha256)

    monkeypatch.setattr(RenderChecks, "_measured", unanswered_once)
    _check_now(remote_client, output_id)
    assert raised
    check = _ok(remote_client.get(f"{CHECKS}/{output_id}"))["check"]
    assert (check["state"], check["detail"]) == ("failed", "version_mismatch")
    stopped = [
        row
        for row in caplog.records
        if "is not begun again" in row.getMessage() and getattr(row, "output", None) == output_id
    ]
    assert [row.levelname for row in stopped] == ["ERROR"]
