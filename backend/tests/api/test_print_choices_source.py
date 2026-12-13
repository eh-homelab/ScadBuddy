"""#10312: a print request made for one file is never run for another. A request that
names another source than its route's is refused."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
import respx
from fastapi.testclient import TestClient

from scadbuddy.bambuddy.print_run import (
    CHOICES_SOURCE_PROBLEM,
    PrintRunRequest,
)
from scadbuddy.batches.store import BatchChoice
from scadbuddy.orders.printing import ItemPrintRequest
from tests.api.test_print_filaments import prepared
from tests.api.test_print_library import flow_copy_routes, library_file
from tests.api.test_print_run_choices import body, run_print, run_routes
from tests.api.test_print_supports import routes
from tests.api.test_send import configure, upload_route
from tests.bambuddy.test_part_settings import author_two_colours

pytestmark = [pytest.mark.requires_postgres, pytest.mark.usefixtures("recorded_sb_spools")]

#: The two-colour library file's own plan.
PLAN = {"slots": [{"slot_id": 1, "spool_id": 9}, {"slot_id": 2, "spool_id": 5}]}


def _refused_for_another_source(problem: dict[str, Any], source: str, stated: str) -> None:
    assert problem["type"] == CHOICES_SOURCE_PROBLEM, problem
    assert problem["reason"] == "choices_for_another_source"
    assert problem["source"] == source
    assert problem["choices_for"] == stated
    assert "another file" in problem["detail"]


@respx.mock
@pytest.mark.parametrize("route", ["check", "preview-slice", "run"])
def test_a_library_route_refuses_choices_made_for_another_source(
    client: TestClient, tmp_path: Path, route: str
) -> None:
    """Each route that takes the dialog's request refuses one made for another file or
    for an output, before it reads, slices or uploads anything."""
    configure(client)
    upload = flow_copy_routes()
    download = library_file(89, content=author_two_colours(tmp_path))
    run_routes()
    for stated in ("library:90", "output:" + "a" * 32):
        request = {**body(), "filament_plan": PLAN, "choices_for": stated}

        response = client.post(f"/api/v1/print/library/89/{route}", json=request)

        assert response.status_code == 422, response.text
        _refused_for_another_source(response.json(), "library:89", stated)
    assert not upload.called
    assert not download.called


@respx.mock
@pytest.mark.parametrize("route", ["check", "preview-slice", "run"])
def test_an_output_route_refuses_choices_made_for_another_source(
    client: TestClient, model: str, route: str
) -> None:
    output_id = prepared(client, model)
    routes()
    stated = "library:89"

    response = client.post(
        f"/api/v1/print/outputs/{output_id}/{route}", json={**body(), "choices_for": stated}
    )

    assert response.status_code == 422, response.text
    _refused_for_another_source(response.json(), f"output:{output_id}", stated)


@respx.mock
def test_the_analyzers_refuse_choices_made_for_another_target(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    routes()
    request = {"choices_for": "library:89"}

    refused = client.post(
        "/api/v1/analyzers/run", json={"target": {"output_id": output_id}, "request": request}
    )
    own = client.post(
        "/api/v1/analyzers/run",
        json={
            "target": {"output_id": output_id},
            "request": {"choices_for": f"output:{output_id}"},
        },
    )

    assert refused.status_code == 422, refused.text
    _refused_for_another_source(refused.json(), f"output:{output_id}", "library:89")
    assert own.status_code == 200, own.text


@respx.mock
@pytest.mark.parametrize("route", ["fixes/preview", "fixes/apply"])
def test_a_fix_route_refuses_choices_made_for_another_target(
    client: TestClient, model: str, route: str
) -> None:
    """A fix's preview and its apply read the same request as the run: one made for
    another file is refused before the fix is looked up."""
    output_id = prepared(client, model)
    routes()
    sent: dict[str, Any] = {
        "target": {"output_id": output_id},
        "request": {"choices_for": "library:89"},
        "diagnostic_key": "SB2001",
        "fix_id": "silk-gloss",
    }
    if route == "fixes/apply":
        sent["fingerprint"] = "0" * 64

    refused = client.post(f"/api/v1/analyzers/{route}", json=sent)

    assert refused.status_code == 422, refused.text
    _refused_for_another_source(refused.json(), f"output:{output_id}", "library:89")


@respx.mock
def test_choices_made_for_the_routes_own_source_are_taken(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    routes()

    stated = client.post(
        f"/api/v1/print/outputs/{output_id}/check",
        json={**body(), "choices_for": f"output:{output_id}"},
    )
    unstated = client.post(f"/api/v1/print/outputs/{output_id}/check", json=body())

    assert stated.status_code == 200, stated.text
    assert stated.json() == unstated.json()


@respx.mock
def test_a_run_of_the_routes_own_source_prints(client: TestClient, model: str) -> None:
    """The run takes the dialog's request with its source stated, and prints it."""
    output_id = prepared(client, model)

    upload_route()
    routes()

    response = run_print(client, output_id, json={**body(), "choices_for": f"output:{output_id}"})

    assert response.status_code == 200, response.text


def test_a_stated_source_that_is_no_source_key_is_refused_by_the_model() -> None:
    with pytest.raises(ValueError, match="choices_for"):
        PrintRunRequest.model_validate({**body(), "choices_for": "model:keychain"})


def test_a_request_kept_to_run_later_states_no_source() -> None:
    """A batch step and an order item's print keep the request and run it later for
    their own file, which the route that kept it did not check: the stated source is
    dropped there, so the later run refuses nothing for it."""
    step = BatchChoice.model_validate({"request": {**body(), "choices_for": "library:89"}})
    item = ItemPrintRequest.model_validate({"choices_for": "output:" + "a" * 32})

    assert step.request is not None
    assert step.request.choices_for is None
    assert item.choices_for is None
    assert BatchChoice.model_validate({"skipped": True}).request is None
    stated = {**body(), "choices_for": "library:89"}
    assert step.request.model_dump(exclude_unset=True) == BatchChoice.model_validate(
        {"request": body()}
    ).request.model_dump(exclude_unset=True)  # type: ignore[union-attr]
    assert "choices_for" not in BatchChoice.model_validate({"request": stated}).model_dump_json(
        exclude_unset=True
    )
