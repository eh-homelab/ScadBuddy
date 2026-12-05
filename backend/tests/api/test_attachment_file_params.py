"""A `file` parameter's value that names an entity attachment (`api/attachment_files.py`):
the API makes it an asset id before anything checks or keeps it."""

from __future__ import annotations

import uuid
from collections.abc import Iterator

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scadbuddy.api.attachment_files import is_attachment_id
from scadbuddy.core.paths import DataPaths
from tests.api.conftest import wait_for_job
from tests.api.test_assets import FILE_SOURCE, HEART_SVG, _upload
from tests.api.test_customers import create as create_customer
from tests.api.test_entity_attachments import _supplier, upload
from tests.api.test_order_attachments import png
from tests.api.test_orders import create_order
from tests.api.test_versions import SLUG
from tests.api.test_versions import upload as upload_template
from tests.conftest import MODEL_SLUG
from tests.support.operations import press


@pytest.fixture
def client(app: FastAPI, paths: DataPaths, model: str) -> Iterator[TestClient]:
    paths.model_source(model).write_text(FILE_SOURCE, encoding="utf-8")
    with TestClient(app) as test_client:
        yield test_client


def _attached(client: TestClient, data: bytes, filename: str) -> str:
    added = upload(client, _supplier(client), data, filename)
    assert added.status_code == 200, added.text
    attachment_id: str = added.json()["id"]
    assert is_attachment_id(attachment_id)
    return attachment_id


def test_a_render_takes_an_attachment_id_as_an_asset_id(client: TestClient) -> None:
    attachment_id = _attached(client, HEART_SVG, "heart.svg")
    accepted = client.post(
        f"/api/v1/models/{MODEL_SLUG}/render", json={"params": {"label": attachment_id}}
    )
    assert accepted.status_code == 202, accepted.text
    job = wait_for_job(client, accepted.json()["job_id"])
    # The job, and so its key and its outputs, name the asset: the same id an upload of
    # the same bytes answers.
    asset = _upload(client, HEART_SVG)
    assert job["params"] == {"width": 10, "label": asset["id"]}
    assert job["status"] == "done", job


def test_an_unknown_attachment_id_is_refused_as_an_unknown_upload(client: TestClient) -> None:
    unknown = str(uuid.uuid4())
    response = client.post(
        f"/api/v1/models/{MODEL_SLUG}/render", json={"params": {"label": unknown}}
    )
    assert response.status_code == 422, response.text
    assert response.json()["detail"] == (
        f"parameter 'label' is not an uploaded or sample file: {unknown!r}"
    )


def test_an_attachment_of_a_kind_the_parameter_does_not_accept_is_refused(
    client: TestClient, paths: DataPaths
) -> None:
    paths.model_source(MODEL_SLUG).write_text(
        'width = 10;\nlabel = "hi"; // file:svg\n', encoding="utf-8"
    )
    attachment_id = _attached(client, png(), "photo.png")
    response = client.post(
        f"/api/v1/models/{MODEL_SLUG}/render", json={"params": {"label": attachment_id}}
    )
    assert response.status_code == 422, response.text
    assert response.json()["detail"] == (
        f"parameter 'label' accepts svg; attachment {attachment_id} is not one of them"
    )


def test_a_preset_keeps_the_asset_id_of_an_attachment(client: TestClient) -> None:
    attachment_id = _attached(client, HEART_SVG, "heart.svg")
    saved = client.post(
        f"/api/v1/models/{MODEL_SLUG}/presets",
        json={"name": "Heart", "params": {"label": attachment_id}},
        headers=press(),
    )
    assert saved.status_code == 201, saved.text
    asset = _upload(client, HEART_SVG)
    assert saved.json()["params"] == {"label": asset["id"]}
    assert saved.json()["inputs"]["params"] == {"label": asset["id"]}
    listed = client.get(f"/api/v1/models/{MODEL_SLUG}/presets").json()
    assert [p["params"] for p in listed if p["name"] == "Heart"] == [{"label": asset["id"]}]


def test_a_template_preset_keeps_the_asset_id_of_an_attachment(client: TestClient) -> None:
    attachment_id = _attached(client, HEART_SVG, "heart.svg")
    patched = client.patch(
        f"/api/v1/models/{MODEL_SLUG}",
        json={"presets": [{"name": "Heart", "params": {"label": attachment_id}}]},
        headers=press(),
    )
    assert patched.status_code == 200, patched.text
    asset = _upload(client, HEART_SVG)
    listed = client.get(f"/api/v1/models/{MODEL_SLUG}/presets").json()
    heart = [p for p in listed if p["name"] == "Heart"]
    assert [p["params"] for p in heart] == [{"label": asset["id"]}]
    assert [p["inputs"]["params"] for p in heart] == [{"label": asset["id"]}]


@pytest.mark.requires_git
def test_an_order_item_keeps_the_asset_id_of_an_attachment(client: TestClient) -> None:
    commit = upload_template(client, FILE_SOURCE)["version"]
    attachment_id = _attached(client, HEART_SVG, "heart.svg")
    order = create_order(client, create_customer(client)["id"])
    added = client.post(
        f"/api/v1/orders/{order['id']}/items",
        json={
            "slug": SLUG,
            "commit": commit,
            "inputs": {"params": {"label": attachment_id}},
            "quantity": 1,
        },
    )
    assert added.status_code == 201, added.text
    asset = _upload(client, HEART_SVG)
    assert added.json()["reference"]["inputs"]["params"]["label"] == asset["id"]


@pytest.mark.requires_git
def test_an_item_edit_keeps_the_asset_id_of_an_attachment(client: TestClient) -> None:
    commit = upload_template(client, FILE_SOURCE)["version"]
    attachment_id = _attached(client, HEART_SVG, "heart.svg")
    order = create_order(client, create_customer(client)["id"])
    added = client.post(
        f"/api/v1/orders/{order['id']}/items",
        json={"slug": SLUG, "commit": commit, "inputs": {"params": {"width": 7}}, "quantity": 1},
    )
    assert added.status_code == 201, added.text
    patched = client.patch(
        f"/api/v1/orders/{order['id']}/items/{added.json()['id']}",
        json={
            "reference": {
                "slug": SLUG,
                "commit": commit,
                "inputs": {"params": {"label": attachment_id}},
            }
        },
    )
    assert patched.status_code == 200, patched.text
    asset = _upload(client, HEART_SVG)
    assert patched.json()["reference"]["inputs"]["params"]["label"] == asset["id"]


@pytest.mark.requires_git
def test_a_revision_keeps_the_asset_id_of_an_attachment(client: TestClient) -> None:
    commit = upload_template(client, FILE_SOURCE)["version"]
    attachment_id = _attached(client, HEART_SVG, "heart.svg")
    order = create_order(client, create_customer(client)["id"])
    item = client.post(
        f"/api/v1/orders/{order['id']}/items",
        json={"kind": "request", "title": "A heart", "quantity": 1},
    )
    assert item.status_code == 201, item.text
    revision = client.post(
        f"/api/v1/orders/{order['id']}/items/{item.json()['id']}/revisions",
        json={
            "reference": {
                "slug": SLUG,
                "commit": commit,
                "inputs": {"params": {"label": attachment_id}},
            }
        },
    )
    assert revision.status_code == 201, revision.text
    asset = _upload(client, HEART_SVG)
    assert revision.json()["reference"]["inputs"]["params"]["label"] == asset["id"]


def test_a_preset_update_keeps_the_asset_id_of_an_attachment(client: TestClient) -> None:
    saved = client.post(
        f"/api/v1/models/{MODEL_SLUG}/presets",
        json={"name": "Heart", "params": {"width": 12}},
        headers=press(),
    )
    assert saved.status_code == 201, saved.text
    attachment_id = _attached(client, HEART_SVG, "heart.svg")
    updated = client.patch(
        f"/api/v1/models/{MODEL_SLUG}/presets/{saved.json()['id']}",
        json={"params": {"label": attachment_id}},
        headers=press(),
    )
    assert updated.status_code == 200, updated.text
    asset = _upload(client, HEART_SVG)
    assert updated.json()["params"] == {"label": asset["id"]}
    assert updated.json()["inputs"]["params"] == {"label": asset["id"]}
    listed = client.get(f"/api/v1/models/{MODEL_SLUG}/presets").json()
    heart = [p for p in listed if p["name"] == "Heart"]
    assert [p["params"] for p in heart] == [{"label": asset["id"]}]
    assert [p["inputs"]["params"] for p in heart] == [{"label": asset["id"]}]
