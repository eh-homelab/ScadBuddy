"""#10311: the print check says that a file cannot be laid out, in the words the slice
and the print would end with, so the dialog holds Print before it slices."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
import respx
from fastapi.testclient import TestClient

from scadbuddy.bambuddy import print_run
from scadbuddy.bambuddy.operations import PREVIEW_SLICE_WHERE
from scadbuddy.bambuddy.send import LayoutRefusedError
from scadbuddy.bambuddy.tower_check import forget_laid_out, tower_checked
from scadbuddy.operations.component import OPERATIONS
from tests.api.test_filament_profiles import preset_values
from tests.api.test_print_library import flow_copy_routes, library_file
from tests.api.test_print_run_choices import body, run_routes
from tests.api.test_send import configure
from tests.support.native_app import app_state
from tests.support.part_settings import two_colours
from tests.test_layout_refusal import _cut

pytestmark = [pytest.mark.requires_postgres, pytest.mark.usefixtures("recorded_sb_spools")]

PLAN = {"slots": [{"slot_id": 1, "spool_id": 9}, {"slot_id": 2, "spool_id": 5}]}
LAYOUT_ERROR = "ScadBuddy could not lay this file out for the printer"


@respx.mock
def test_the_check_says_that_a_file_cannot_be_read(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A two-colour file whose model entries are cut off: the tower's judgement lays the
    file out, the layout cannot read it, and the check answers that as an error (200),
    never as a failed check. A second check answers the same from the kept refusal, with
    no second layout; once the refusal is too old, the file is laid out again."""
    judged: list[int] = []

    async def counted(payload: bytes, *args: Any, **kwargs: Any) -> Any:
        judged.append(len(payload))
        return await tower_checked(payload, *args, **kwargs)

    now = [1000.0]
    monkeypatch.setattr(print_run, "tower_checked", counted)
    monkeypatch.setattr(print_run, "tower_clock", lambda: now[0])
    configure(client)
    upload = flow_copy_routes()
    library_file(89, content=_cut(two_colours(tmp_path)))
    run_routes()
    preset_values({"enable_prime_tower": "1", "wipe_tower_no_sparse_layers": "0"})
    forget_laid_out()
    print_run.forget_tower_checks()
    request = {**body(), "filament_plan": PLAN, "prime_tower": {"enabled": True}}

    first = client.post("/api/v1/print/library/89/check", json=request)
    again = client.post("/api/v1/print/library/89/check", json=request)

    for check in (first, again):
        assert check.status_code == 200, check.text
        errors = check.json()["errors"]
        assert len(errors) == 1, errors
        assert errors[0].startswith("This file cannot be read, so it was not sliced or sent (")
        assert "unclosed token" in errors[0]
        assert "Bambuddy" not in errors[0]
        assert check.json()["prime_tower"] is None
        assert check.json()["prime_tower_pending"] is False
    assert not upload.called
    assert len(judged) == 1

    now[0] += print_run.TOWER_REFUSAL_KEPT_S
    later = client.post("/api/v1/print/library/89/check", json=request)

    assert later.json()["errors"] == first.json()["errors"]
    assert len(judged) == 2


@respx.mock
def test_a_layout_that_failed_on_scadbuddys_side_is_laid_out_again(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10331: a ``layout_failed`` refusal is ScadBuddy's own fault, which may pass, so
    the next check within `TOWER_REFUSAL_KEPT_S` lays the file out again."""
    judged: list[int] = []

    async def failing(payload: bytes, *args: Any, **kwargs: Any) -> Any:
        judged.append(len(payload))
        raise LayoutRefusedError("layout_failed", "RuntimeError: a passing fault")

    monkeypatch.setattr(print_run, "tower_checked", failing)
    monkeypatch.setattr(print_run, "tower_clock", lambda: 1000.0)
    configure(client)
    flow_copy_routes()
    library_file(89, content=two_colours(tmp_path))
    run_routes()
    preset_values({"enable_prime_tower": "1", "wipe_tower_no_sparse_layers": "0"})
    forget_laid_out()
    print_run.forget_tower_checks()
    request = {**body(), "filament_plan": PLAN, "prime_tower": {"enabled": True}}

    first = client.post("/api/v1/print/library/89/check", json=request)
    again = client.post("/api/v1/print/library/89/check", json=request)

    for check in (first, again):
        assert check.status_code == 200, check.text
        errors = check.json()["errors"]
        assert len(errors) == 1, errors
        assert errors[0].startswith("ScadBuddy could not lay this file out for the printer")
    assert len(judged) == 2


@respx.mock
def test_a_check_after_a_passed_layout_fault_has_no_layout_error(
    client: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10535: once the fault of a ``layout_failed`` refusal passes, the next check lays the
    file out and says no layout error."""
    judged: list[int] = []

    async def failing_once(payload: bytes, *args: Any, **kwargs: Any) -> Any:
        judged.append(len(payload))
        if len(judged) == 1:
            raise LayoutRefusedError("layout_failed", "RuntimeError: a passing fault")
        return await tower_checked(payload, *args, **kwargs)

    monkeypatch.setattr(print_run, "tower_checked", failing_once)
    monkeypatch.setattr(print_run, "tower_clock", lambda: 1000.0)
    configure(client)
    flow_copy_routes()
    library_file(89, content=two_colours(tmp_path))
    run_routes()
    preset_values({"enable_prime_tower": "1", "wipe_tower_no_sparse_layers": "0"})
    forget_laid_out()
    print_run.forget_tower_checks()
    request = {**body(), "filament_plan": PLAN, "prime_tower": {"enabled": True}}

    first = client.post("/api/v1/print/library/89/check", json=request)
    again = client.post("/api/v1/print/library/89/check", json=request)

    assert first.status_code == 200, first.text
    assert [e for e in first.json()["errors"] if e.startswith(LAYOUT_ERROR)]
    assert again.status_code == 200, again.text
    assert not [e for e in again.json()["errors"] if e.startswith(LAYOUT_ERROR)]
    assert len(judged) == 2


@respx.mock
def test_the_check_of_a_file_that_lays_out_has_no_such_error(
    client: TestClient, tmp_path: Path
) -> None:
    configure(client)
    flow_copy_routes()
    library_file(89, content=two_colours(tmp_path))
    run_routes()
    preset_values({"enable_prime_tower": "1", "wipe_tower_no_sparse_layers": "0"})
    forget_laid_out()
    print_run.forget_tower_checks()
    request = {**body(), "filament_plan": PLAN, "prime_tower": {"enabled": True}}

    check = client.post("/api/v1/print/library/89/check", json=request)

    assert check.status_code == 200, check.text
    assert not any("cannot be read" in error for error in check.json()["errors"])


def test_the_preview_slice_kind_names_no_service(client: TestClient) -> None:
    """Its unexpected failure says to check the dialog's slice summary, on either route."""
    kind = app_state(client).components.get(OPERATIONS).kinds["preview_slice"]

    assert kind.where == PREVIEW_SLICE_WHERE
    assert "Bambuddy" not in str(kind.where)
