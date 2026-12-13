"""#10311: the print check says that a file cannot be laid out, in the words the slice
and the print would end with, so the dialog holds Print before it slices."""

from __future__ import annotations

from pathlib import Path

import pytest
import respx
from fastapi.testclient import TestClient

from scadbuddy.bambuddy import print_run
from scadbuddy.bambuddy.operations import PREVIEW_SLICE_WHERE
from scadbuddy.bambuddy.tower_check import forget_laid_out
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


@respx.mock
def test_the_check_says_that_a_file_cannot_be_read(client: TestClient, tmp_path: Path) -> None:
    """A two-colour file whose model entries are cut off: the tower's judgement lays the
    file out, the layout cannot read it, and the check answers that as an error (200),
    never as a failed check. A second check answers the same."""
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
