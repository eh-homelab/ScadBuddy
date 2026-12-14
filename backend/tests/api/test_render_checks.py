"""The background mesh check of a saved output (#10216): `render_checks/`, the routes
`api/render_checks.py`, and the print dialog's read of the analysis the check kept."""

from __future__ import annotations

import base64
import os
import time
from collections.abc import Iterator
from datetime import timedelta
from pathlib import Path
from typing import Any, cast

import httpx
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


def _part_off_the_bed(path: Path) -> None:
    """Two parts: one on the bed and one that starts 3 mm above it (SB1005, a warning)."""
    on_bed = trimesh.creation.box(extents=(10, 10, 5))
    above = trimesh.creation.box(extents=(10, 10, 5))
    above.apply_translation((20, 0, 3))
    write_bambu_3mf(
        [ColourPart(1, "Color 1", "#FF0000", on_bed), ColourPart(2, "Color 2", "#00FF00", above)],
        path,
        thumbnails=None,
    )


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
    assert output_id not in store.failed(timedelta(0), checks_module.FAILED_ATTEMPTS, 1, 1000)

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
