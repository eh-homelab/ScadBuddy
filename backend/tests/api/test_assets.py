"""`POST /models/{slug}/assets` and what a render does with a `file` value (#204)."""

from __future__ import annotations

import asyncio
import io
import json
import threading
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import psycopg
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from scadbuddy import main as main_module
from scadbuddy.api.deps import STATE_ATTR, AppState
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import ApiError
from scadbuddy.core.settings import Settings
from scadbuddy.library.assets import MAX_ASSET_BYTES
from scadbuddy.main import create_app, sweep_assets
from scadbuddy.orders.component import ORDERS, OrdersComponent
from scadbuddy.orders.models import Actor, Reference
from scadbuddy.render.provenance import read as read_provenance
from scadbuddy.store.content import StoreFullError
from scadbuddy.worker import worker_deps_from_state
from tests.api.conftest import wait_for_job
from tests.conftest import MODEL_SLUG
from tests.support.operations import press
from tests.support.row_outputs import app_outputs
from tests.support.saved_outputs import stored_bytes

# The fake openscad exports `width` and `label` (initial "hi"); the annotation is
# ScadBuddy's own overlay, so it turns `label` into a file parameter.
FILE_SOURCE = 'width = 10;\nlabel = "hi"; // file:svg,png\n'

HEART_SVG = (
    b'<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20">'
    b'<path d="M10 18 L2 8 L18 8 Z" onclick="steal()"/><script>alert(1)</script></svg>'
)


@pytest.fixture
def file_model(paths: DataPaths, model: str) -> str:
    paths.model_source(model).write_text(FILE_SOURCE, encoding="utf-8")
    return model


@pytest.fixture
def client(app: FastAPI, file_model: str) -> Iterator[TestClient]:
    with TestClient(app) as test_client:
        yield test_client


def _sweep(client: TestClient, state: AppState) -> list[str]:
    """`sweep_assets` on the app's loop, where the output store's blob reads run."""
    portal = client.portal
    assert portal is not None
    removed: list[str] = portal.call(sweep_assets, state)
    return removed


def _upload(
    client: TestClient, data: bytes, name: str = "heart.svg", slug: str = MODEL_SLUG
) -> dict[str, object]:
    response = client.post(
        f"/api/v1/models/{slug}/assets",
        files={"file": (name, data, "application/octet-stream")},
        headers=press(),
    )
    assert response.status_code == 201, response.text
    body: dict[str, object] = response.json()
    return body


def test_the_schema_types_the_annotated_parameter_as_file(client: TestClient) -> None:
    schema = client.get(f"/api/v1/models/{MODEL_SLUG}/schema").json()
    label = next(p for p in schema["parameters"] if p["name"] == "label")
    assert label["type"] == "file"
    assert label["accept"] == ["svg", "png"]
    width = next(p for p in schema["parameters"] if p["name"] == "width")
    assert width["accept"] == []


def test_an_svg_upload_answers_its_id_and_serves_back_sanitised(client: TestClient) -> None:
    asset = _upload(client, HEART_SVG)

    assert asset["kind"] == "svg"
    assert asset["name"] == "heart.svg"
    assert isinstance(asset["id"], str) and len(asset["id"]) == 64
    assert client.get(f"/api/v1/models/{MODEL_SLUG}/assets/{asset['id']}").json() == asset

    content = client.get(f"/api/v1/models/{MODEL_SLUG}/assets/{asset['id']}/content")
    assert content.status_code == 200
    assert content.headers["content-type"] == "image/svg+xml"
    assert "sandbox" in content.headers["content-security-policy"]
    assert content.headers["x-content-type-options"] == "nosniff"
    assert b"<path" in content.content
    assert b"script" not in content.content and b"onclick" not in content.content


def test_a_png_upload_is_downscaled(client: TestClient) -> None:
    out = io.BytesIO()
    Image.new("L", (1000, 400), 128).save(out, format="PNG")
    asset = _upload(client, out.getvalue(), "photo.png")

    assert (asset["kind"], asset["width"], asset["height"]) == ("png", 256, 102)
    content = client.get(f"/api/v1/models/{MODEL_SLUG}/assets/{asset['id']}/content")
    assert content.headers["content-type"] == "image/png"


def test_anything_but_svg_or_png_is_refused(client: TestClient) -> None:
    response = client.post(
        f"/api/v1/models/{MODEL_SLUG}/assets",
        files={"file": ("sneaky.svg", b"GIF89a....", "image/svg+xml")},
        headers=press(),
    )
    assert response.status_code == 422
    assert "only SVG, PNG, STL, 3MF and OBJ" in response.json()["detail"]


def test_an_oversized_file_is_refused(client: TestClient) -> None:
    response = client.post(
        f"/api/v1/models/{MODEL_SLUG}/assets",
        files={"file": ("big.svg", b"<svg" + b" " * MAX_ASSET_BYTES, "image/svg+xml")},
        headers=press(),
    )
    assert response.status_code == 413


def test_uploads_need_a_model_and_ids_need_the_right_shape(client: TestClient) -> None:
    missing = client.post(
        "/api/v1/models/nope/assets",
        files={"file": ("a.svg", HEART_SVG, "image/svg+xml")},
        headers=press(),
    )
    assert missing.status_code == 404
    assert client.get(f"/api/v1/models/{MODEL_SLUG}/assets/{'0' * 64}").status_code == 404
    assert client.get(f"/api/v1/models/{MODEL_SLUG}/assets/..%2Fx").status_code in (404, 422)


def test_a_render_takes_an_uploaded_id(
    client: TestClient, paths: DataPaths, tmp_path: Path
) -> None:
    asset = _upload(client, HEART_SVG)
    accepted = client.post(
        f"/api/v1/models/{MODEL_SLUG}/render", json={"params": {"label": asset["id"]}}
    )
    assert accepted.status_code == 202, accepted.text
    job = wait_for_job(client, accepted.json()["job_id"])
    # #4774: the omitted `width` is filled at its default.
    assert job["params"] == {"width": 10, "label": asset["id"]}

    output = client.post(
        f"/api/v1/models/{MODEL_SLUG}/outputs",
        json={"job_id": job["id"], "name": "With heart"},
        headers=press(),
    ).json()
    # The value IS the asset's hash, so the output's record and its 3MF name the bytes.
    assert app_outputs(client).params(output["id"]) == job["params"]
    model = tmp_path / "model.3mf"
    model.write_bytes(stored_bytes(client, output["id"]))
    provenance = read_provenance(model)
    assert provenance is not None and provenance.params == job["params"]
    # And the asset outlives the job, for a re-render or "Customize this version".
    assert client.get(f"/api/v1/models/{MODEL_SLUG}/assets/{asset['id']}").status_code == 200


@pytest.mark.parametrize(
    "value",
    ["../../../etc/passwd", "/etc/passwd", "other.svg", "f" * 64, 12],
)
def test_a_render_refuses_a_file_value_that_is_not_an_upload(
    client: TestClient, value: object
) -> None:
    response = client.post(f"/api/v1/models/{MODEL_SLUG}/render", json={"params": {"label": value}})
    assert response.status_code == 422, response.text
    assert "label" in response.json()["detail"]


def test_a_render_takes_the_empty_value_and_the_models_default(client: TestClient) -> None:
    for value in ("", "hi"):
        response = client.post(
            f"/api/v1/models/{MODEL_SLUG}/render", json={"params": {"label": value}}
        )
        assert response.status_code == 202, response.text


def test_a_kind_the_parameter_does_not_accept_is_refused(
    client: TestClient, paths: DataPaths
) -> None:
    paths.model_source(MODEL_SLUG).write_text(
        'width = 10;\nlabel = "hi"; // file:png\n', encoding="utf-8"
    )
    asset = _upload(client, HEART_SVG)
    response = client.post(
        f"/api/v1/models/{MODEL_SLUG}/render", json={"params": {"label": asset["id"]}}
    )
    assert response.status_code == 422
    assert "accepts png, not svg" in response.json()["detail"]


@pytest.fixture
def builtin_client(app: FastAPI, seed_dir: Path) -> Iterator[TestClient]:
    directory = seed_dir / "overlay"
    directory.mkdir()
    (directory / "model.scad").write_text(FILE_SOURCE, encoding="utf-8")
    (directory / "model.json").write_text(json.dumps({"name": "Overlay"}), encoding="utf-8")
    with TestClient(app) as test_client:
        yield test_client


@pytest.mark.requires_git
def test_a_built_in_template_takes_an_upload_and_renders_with_it(
    builtin_client: TestClient,
) -> None:
    asset = _upload(builtin_client, HEART_SVG, slug="builtin:overlay")
    fetched = builtin_client.get(f"/api/v1/models/builtin:overlay/assets/{asset['id']}")
    assert fetched.status_code == 200
    accepted = builtin_client.post(
        "/api/v1/models/builtin:overlay/render", json={"params": {"label": asset["id"]}}
    )
    assert accepted.status_code == 202, accepted.text
    assert wait_for_job(builtin_client, accepted.json()["job_id"])["status"] == "done"


# ── samples: files the template ships beside its source ───────────────────────

TINY_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00"
    b"\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc\xf8\x0f\x00\x00\x01\x01\x00\x05\x18\xd8N\x00"
    b"\x00\x00\x00IEND\xaeB`\x82"
)


@pytest.fixture
def samples(paths: DataPaths, file_model: str) -> Path:
    directory = paths.model_dir(file_model)
    (directory / "sample-cat.svg").write_bytes(HEART_SVG)
    (directory / "sample-leaf.png").write_bytes(TINY_PNG)
    (directory / "thumbnail.png").write_bytes(TINY_PNG)
    (directory / ".secret.svg").write_bytes(HEART_SVG)
    (directory / "notes.txt").write_text("not a picture")
    return directory


def test_the_schema_lists_a_file_parameters_samples(client: TestClient, samples: Path) -> None:
    schema = client.get(f"/api/v1/models/{MODEL_SLUG}/schema").json()
    label = next(p for p in schema["parameters"] if p["name"] == "label")
    assert label["samples"] == ["sample-cat.svg", "sample-leaf.png"]
    width = next(p for p in schema["parameters"] if p["name"] == "width")
    assert width["samples"] == []


def test_a_sample_added_later_is_listed_without_a_source_change(
    client: TestClient, samples: Path
) -> None:
    client.get(f"/api/v1/models/{MODEL_SLUG}/schema")  # warms the schema cache
    (samples / "sample-rings.svg").write_bytes(HEART_SVG)
    schema = client.get(f"/api/v1/models/{MODEL_SLUG}/schema").json()
    label = next(p for p in schema["parameters"] if p["name"] == "label")
    assert "sample-rings.svg" in label["samples"]


def test_a_sample_is_served_as_an_inert_image(client: TestClient, samples: Path) -> None:
    svg = client.get(f"/api/v1/models/{MODEL_SLUG}/samples/sample-cat.svg")
    assert svg.status_code == 200
    assert svg.headers["content-type"] == "image/svg+xml"
    assert "sandbox" in svg.headers["content-security-policy"]
    assert svg.headers["x-content-type-options"] == "nosniff"
    assert svg.headers["cache-control"] == "no-cache"
    assert svg.content == HEART_SVG

    png = client.get(f"/api/v1/models/{MODEL_SLUG}/samples/sample-leaf.png")
    assert png.status_code == 200
    assert png.headers["content-type"] == "image/png"


@pytest.mark.parametrize(
    "name",
    [
        "model.scad",
        "model.json",
        "thumbnail.png",
        ".secret.svg",
        "notes.txt",
        "gone.svg",
        "..%2Fsecret.svg",
        "%2E%2E%2F%2E%2E%2Fetc%2Fpasswd",
    ],
)
def test_nothing_but_a_listed_sample_is_served(
    client: TestClient, samples: Path, name: str
) -> None:
    response = client.get(f"/api/v1/models/{MODEL_SLUG}/samples/{name}")
    assert response.status_code in (404, 422), response.text


def test_a_symlinked_sample_is_not_served(
    client: TestClient, samples: Path, tmp_path: Path
) -> None:
    outside = tmp_path / "outside.svg"
    outside.write_bytes(HEART_SVG)
    (samples / "linked.svg").symlink_to(outside)
    assert client.get(f"/api/v1/models/{MODEL_SLUG}/samples/linked.svg").status_code == 404
    schema = client.get(f"/api/v1/models/{MODEL_SLUG}/schema").json()
    label = next(p for p in schema["parameters"] if p["name"] == "label")
    assert "linked.svg" not in label["samples"]


def test_a_sample_of_an_unknown_model_or_revision_is_a_404(
    client: TestClient, samples: Path
) -> None:
    assert client.get("/api/v1/models/nope/samples/sample-cat.svg").status_code == 404
    response = client.get(
        f"/api/v1/models/{MODEL_SLUG}/samples/sample-cat.svg", params={"version": "0" * 40}
    )
    assert response.status_code in (404, 503)


def test_a_render_takes_a_sample_by_its_bare_name(client: TestClient, samples: Path) -> None:
    accepted = client.post(
        f"/api/v1/models/{MODEL_SLUG}/render", json={"params": {"label": "sample-cat.svg"}}
    )
    assert accepted.status_code == 202, accepted.text
    job = wait_for_job(client, accepted.json()["job_id"])
    assert job["status"] == "done"
    # #4774: the omitted `width` is filled at its default.
    assert job["params"] == {"width": 10, "label": "sample-cat.svg"}


@pytest.mark.parametrize(
    "value", ["thumbnail.png", ".secret.svg", "notes.txt", "model.scad", "sample-gone.svg"]
)
def test_a_render_refuses_a_file_that_is_not_a_listed_sample(
    client: TestClient, samples: Path, value: str
) -> None:
    response = client.post(f"/api/v1/models/{MODEL_SLUG}/render", json={"params": {"label": value}})
    assert response.status_code == 422, response.text
    assert "label" in response.json()["detail"]


# -- caps, usage and the sweep (#296) ----------------------------------------------


def _svg(n: int) -> bytes:
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{n + 1}" height="10">'
        f'<path d="M0 0 L{n + 1} 0 L0 10 Z"/></svg>'
    ).encode()


def _age(conninfo: str, asset_id: str, seconds: float) -> None:
    """Make the upload look last used ``seconds`` ago: its row's ``last_used_at`` (#591)."""
    with psycopg.connect(conninfo, autocommit=True) as conn:
        conn.execute(
            "UPDATE assets SET last_used_at = now() - make_interval(secs => %s) WHERE id = %s",
            (seconds, asset_id),
        )


@pytest.fixture
def capped_client(settings: Settings, file_model: str) -> Iterator[TestClient]:
    capped = settings.model_copy(update={"asset_max_count": 1})
    with TestClient(create_app(capped)) as test_client:
        yield test_client


def test_an_upload_past_the_cap_is_a_problem_naming_the_setting(
    capped_client: TestClient,
) -> None:
    first = _upload(capped_client, _svg(1))
    refused = capped_client.post(
        f"/api/v1/models/{MODEL_SLUG}/assets",
        files={"file": ("b.svg", _svg(2), "image/svg+xml")},
        headers=press(),
    )
    assert refused.status_code == 413, refused.text
    assert refused.headers["content-type"] == "application/problem+json"
    problem = refused.json()
    assert problem["title"] == "Content Too Large"
    assert "SCADBUDDY_ASSET_MAX_COUNT" in problem["detail"]
    assert problem["usage"]["count"] == 1
    assert problem["usage"]["max_count"] == 1
    # The stored content again is never refused, however full the store is.
    assert _upload(capped_client, _svg(1), "again.svg")["id"] == first["id"]
    assert "scadbuddy_assets_rejected_total 1.0" in capped_client.get("/metrics").text


def test_usage_is_reported_by_the_api_and_the_metrics(client: TestClient) -> None:
    assert client.get("/api/v1/assets/usage").json()["count"] == 0
    stored = _upload(client, _svg(1))
    size = stored["size"]
    assert isinstance(size, int)
    assert client.get("/api/v1/assets/usage").json() == {
        "count": 1,
        "bytes": size,
        "max_count": 10_000,
        "max_total_bytes": 1_000_000_000,
    }
    text = client.get("/metrics").text
    assert "scadbuddy_assets_stored 1.0" in text
    assert f"scadbuddy_assets_bytes {float(size)}" in text
    assert "scadbuddy_assets_max_count 10000.0" in text


def test_a_preset_refuses_a_file_value_that_is_not_an_upload(client: TestClient) -> None:
    response = client.post(
        f"/api/v1/models/{MODEL_SLUG}/presets",
        json={"name": "Ghost", "params": {"label": "f" * 64}},
        headers=press(),
    )
    assert response.status_code == 422, response.text
    assert "label" in response.json()["detail"]


def test_the_sweep_keeps_what_outputs_presets_and_jobs_use(
    app: FastAPI, client: TestClient, paths: DataPaths, pg_conninfo: str
) -> None:
    in_output, in_preset, in_job, unused = (str(_upload(client, _svg(n))["id"]) for n in range(4))
    render = f"/api/v1/models/{MODEL_SLUG}/render"
    accepted = client.post(render, json={"params": {"label": in_output}})
    job = wait_for_job(client, accepted.json()["job_id"])
    saved = client.post(
        f"/api/v1/models/{MODEL_SLUG}/outputs", json={"job_id": job["id"]}, headers=press()
    )
    assert saved.status_code == 201, saved.text
    preset = client.post(
        f"/api/v1/models/{MODEL_SLUG}/presets",
        json={"name": "Heart", "params": {"label": in_preset}},
        headers=press(),
    )
    assert preset.status_code == 201, preset.text
    # The job and the output are the same render: drop the job, so only the output
    # keeps `in_output`, and leave a second job as the only thing keeping `in_job`.
    state: AppState = getattr(app.state, STATE_ATTR)
    with state.projection.pool.connection() as conn:
        conn.execute("DELETE FROM render_jobs WHERE id = %s", (job["id"],))
    other = client.post(render, json={"params": {"label": in_job}})
    wait_for_job(client, other.json()["job_id"])
    for asset_id in (in_output, in_preset, in_job, unused):
        _age(pg_conninfo, asset_id, 30 * 86400)

    assert _sweep(client, state) == [unused]

    for asset_id in (in_output, in_preset, in_job):
        assert client.get(f"/api/v1/models/{MODEL_SLUG}/assets/{asset_id}").status_code == 200
    assert client.get(f"/api/v1/models/{MODEL_SLUG}/assets/{unused}").status_code == 404
    assert "scadbuddy_assets_swept_total 1.0" in client.get("/metrics").text


def test_the_sweep_keeps_what_inputs_ui_state_names(
    app: FastAPI, client: TestClient, pg_conninfo: str
) -> None:
    """#725: an upload named only by a template UI's own state (a key of the inputs
    beside `params`, at any depth) is a reference, in a saved preset, a job and an
    output alike, and one nothing names still goes."""
    in_output, in_preset, in_job, unused = (str(_upload(client, _svg(n))["id"]) for n in range(4))

    def ui(asset_id: str) -> dict[str, object]:
        return {"params": {}, "v": 0, "layers": [{"image": asset_id, "x": 1}]}

    render = f"/api/v1/models/{MODEL_SLUG}/render"
    accepted = client.post(render, json={"inputs": ui(in_output)})
    assert accepted.status_code == 202, accepted.text
    job = wait_for_job(client, accepted.json()["job_id"])
    saved = client.post(
        f"/api/v1/models/{MODEL_SLUG}/outputs",
        json={"job_id": job["id"], "inputs": ui(in_output)},
        headers=press(),
    )
    assert saved.status_code == 201, saved.text
    preset = client.post(
        f"/api/v1/models/{MODEL_SLUG}/presets",
        json={"name": "Layers", "inputs": ui(in_preset)},
        headers=press(),
    )
    assert preset.status_code == 201, preset.text
    state: AppState = getattr(app.state, STATE_ATTR)
    with state.projection.pool.connection() as conn:
        conn.execute("DELETE FROM render_jobs WHERE id = %s", (job["id"],))
    other = client.post(render, json={"inputs": ui(in_job)})
    assert other.status_code == 202, other.text
    wait_for_job(client, other.json()["job_id"])
    for asset_id in (in_output, in_preset, in_job, unused):
        _age(pg_conninfo, asset_id, 30 * 86400)

    assert _sweep(client, state) == [unused]

    for asset_id in (in_output, in_preset, in_job):
        assert client.get(f"/api/v1/models/{MODEL_SLUG}/assets/{asset_id}").status_code == 200


def _until(done: Callable[[], bool], timeout: float = 30) -> None:
    """The boot's sweep is the housekeeping Schedule's run (review #1095 1), which
    starts once the app's library worker has set the Schedule up."""
    deadline = time.monotonic() + timeout
    while not done():
        assert time.monotonic() < deadline, "the boot's sweep never ran"
        time.sleep(0.1)


@pytest.mark.parametrize(("interval", "swept"), [(86400.0, True), (0.0, False)])
def test_the_boot_sweeps_unless_the_sweep_is_off(
    settings: Settings, pg_conninfo: str, file_model: str, interval: float, swept: bool
) -> None:
    with TestClient(create_app(settings)) as first:
        asset_id = str(_upload(first, _svg(1))["id"])
    _age(pg_conninfo, asset_id, 30 * 86400)

    booted = settings.model_copy(update={"asset_sweep_interval": interval})
    with TestClient(create_app(booted)) as second:
        url = f"/api/v1/models/{MODEL_SLUG}/assets/{asset_id}"
        if swept:
            _until(lambda: second.get(url).status_code == 404)
        else:
            assert second.get(url).status_code == 200


def test_the_file_based_stores_leftovers_are_ignored_and_removed_at_boot(
    settings: Settings, paths: DataPaths, file_model: str
) -> None:
    """No backfill (#591): the usage is the rows, whatever an old ledger says, and the
    boot's sweep removes the ledger and the sidecars; an upload writes neither."""
    settings = settings.model_copy(update={"asset_sweep_interval": 86400.0})  # the boot's sweep
    ledger = paths.assets.with_name(f".{paths.assets.name}.usage.json")
    sidecar = paths.assets / f"{'e' * 64}.json"
    for path in (ledger, sidecar):
        path.write_text(json.dumps({"count": 42, "bytes": 4242, "dirty": False}))
    with TestClient(create_app(settings)) as test_client:
        _until(lambda: not ledger.exists() and not sidecar.exists())
        usage = test_client.get("/api/v1/assets/usage").json()
        uploaded = _upload(test_client, _svg(1))
    assert (usage["count"], usage["bytes"]) == (0, 0)
    assert not ledger.exists() and not sidecar.exists()
    assert [p.name for p in paths.assets.iterdir()] == [f"{uploaded['id']}.svg"]


def test_the_render_workers_use_the_apps_upload_store(client: TestClient, app: FastAPI) -> None:
    """One store for the routes and the renders, caps and all (#390). With the app
    started: the worker's deps read the store bundle the lifespan builds."""
    state = getattr(app.state, STATE_ATTR)
    deps = worker_deps_from_state(state)
    try:
        assert deps.assets is state.assets
    finally:
        assert deps.thumbnail_executor is not None
        deps.thumbnail_executor.shutdown()


# -- the upload's mirror to the blob store -----------------------------------------


class _RemoteAssets:
    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.mirrored: list[tuple[str, str, str]] = []

    async def mirror(self, assets: Any, meta: Any, *, slug: str, title: str) -> None:
        if self.fail:
            raise ApiError(502, "Bambuddy is unreachable")
        self.mirrored.append((meta.id, slug, title))


def _with_remote_assets(app: FastAPI, remote: _RemoteAssets) -> None:
    state = getattr(app.state, STATE_ATTR)
    store = getattr(state, "store", None)
    if store is None:
        state.store = SimpleNamespace(remote_assets=remote)
    else:
        store.remote_assets = remote


def test_an_upload_is_mirrored_to_the_store_under_its_template(
    app: FastAPI, client: TestClient, paths: DataPaths, file_model: str
) -> None:
    paths.model_source(file_model).with_name("model.json").write_text(
        json.dumps({"name": "Demo"}), encoding="utf-8"
    )
    remote = _RemoteAssets()
    _with_remote_assets(app, remote)
    meta = _upload(client, HEART_SVG)
    assert remote.mirrored == [(meta["id"], file_model, "Demo")]


def test_a_failed_mirror_fails_the_upload_with_its_problem(
    app: FastAPI, client: TestClient
) -> None:
    _with_remote_assets(app, _RemoteAssets(fail=True))
    response = client.post(
        f"/api/v1/models/{MODEL_SLUG}/assets",
        files={"file": ("heart.svg", HEART_SVG, "application/octet-stream")},
        headers=press(),
    )
    assert response.status_code == 502
    assert response.json()["detail"] == "Bambuddy is unreachable"


def test_an_upload_the_blob_store_has_no_room_for_is_a_507(
    client: TestClient, app: FastAPI
) -> None:
    class Full:
        async def mirror(self, *_: object, **__: object) -> None:
            raise StoreFullError("past SCADBUDDY_STORE_MAX_TOTAL_BYTES (10)")

    state = getattr(app.state, STATE_ATTR)
    # On the lifespan's own (local) bundle, which its shutdown closes.
    state.store.remote_assets = Full()
    response = client.post(
        f"/api/v1/models/{MODEL_SLUG}/assets",
        files={"file": ("heart.svg", HEART_SVG, "application/octet-stream")},
        headers=press(),
    )
    assert response.status_code == 507, response.text
    assert "SCADBUDDY_STORE_MAX_TOTAL_BYTES" in response.json()["detail"]


def _never(*args: object, **kwargs: object) -> Any:
    raise AssertionError("read after the sweep was stopped")


def test_sweep_keeps_an_ordered_asset(app: FastAPI, client: TestClient, pg_conninfo: str) -> None:
    """#4249: an upload named only by a line item's inputs survives the sweep (spec
    2026-10-18 §3.3), and one nothing names still goes."""
    ordered, unused = (str(_upload(client, _svg(n))["id"]) for n in range(2))
    state: AppState = getattr(app.state, STATE_ATTR)
    store = state.components.get(ORDERS).store
    customer = store.insert_customer(
        display_name="Ada", company=None, notes="", tags=[], contacts=[], addresses=[]
    )
    with store.transaction() as conn:
        order = store.insert_order(
            conn, customer_id=customer.id, currency="USD", created_by=Actor(kind="browser")
        )
        store.insert_item(
            conn,
            order.id,
            reference=Reference(
                slug=MODEL_SLUG,
                commit="a" * 40,
                inputs={"params": {"label": ordered}, "v": 0},
                template_name="Demo",
                render_key="c" * 64,
            ),
            colours=[],
            output_id=None,
            quantity=1,
        )
    for asset_id in (ordered, unused):
        _age(pg_conninfo, asset_id, 30 * 86400)
    assert _sweep(client, state) == [unused]
    assert client.get(f"/api/v1/models/{MODEL_SLUG}/assets/{ordered}").status_code == 200


def test_sweep_skips_when_orders_are_unavailable(
    app: FastAPI, client: TestClient, pg_conninfo: str, caplog: pytest.LogCaptureFixture
) -> None:
    """#4249: the sweep fails closed. Without every item's inputs it would take an
    ordered upload, so a store that cannot answer skips the whole pass, logged."""
    unused = str(_upload(client, _svg(1))["id"])
    _age(pg_conninfo, unused, 30 * 86400)
    state: AppState = getattr(app.state, STATE_ATTR)

    def broken() -> Iterator[dict[str, Any]]:
        raise psycopg.OperationalError("the orders pool is closed")

    unanswering = SimpleNamespace(store=SimpleNamespace(item_inputs=broken))
    state.components.override(ORDERS, cast(OrdersComponent, unanswering))
    with caplog.at_level("WARNING"):
        assert _sweep(client, state) == []
    assert any("orders" in record.getMessage() for record in caplog.records)
    assert client.get(f"/api/v1/models/{MODEL_SLUG}/assets/{unused}").status_code == 200


def test_a_stopped_sweep_reads_no_references() -> None:
    """#2554: a shutdown before the sweep starts reads nothing: the reference reads
    cannot be interrupted once begun, and would hold the shutdown's join."""
    stop = threading.Event()
    stop.set()
    state = SimpleNamespace(
        render=SimpleNamespace(store=SimpleNamespace(list_jobs=_never)),
        assets=SimpleNamespace(sweep=_never),
    )
    assert asyncio.run(sweep_assets(state, stop)) == []  # type: ignore[arg-type]


def test_a_sweep_stopped_while_it_read_its_references_removes_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#2554: stopped during the reference reads, it returns before the per-asset pass."""
    stop = threading.Event()

    async def referenced(
        paths: object, records: object = (), outputs: object = None, history: object = None
    ) -> set[str]:
        stop.set()  # the shutdown arrives while the templates are read
        return set()

    monkeypatch.setattr(main_module, "referenced_asset_ids", referenced)
    state = SimpleNamespace(
        render=SimpleNamespace(store=SimpleNamespace(list_jobs=list)),
        presets=SimpleNamespace(saved_inputs=list),
        components=SimpleNamespace(
            get=lambda key: SimpleNamespace(store=SimpleNamespace(item_inputs=list))
        ),
        paths=None,
        outputs=None,
        history=None,
        assets=SimpleNamespace(sweep=_never),
        config=SimpleNamespace(asset_sweep_grace=0),
    )
    assert asyncio.run(sweep_assets(state, stop)) == []  # type: ignore[arg-type]


def test_a_mesh_is_uploaded_with_its_shape_and_previewed(client: TestClient) -> None:
    """#959: an STL, 3MF or OBJ is stored as its triangles, with a picture of it."""
    import trimesh

    from scadbuddy.meshmodel.ingest import part_mesh_3mf

    box = trimesh.creation.box(extents=(10.0, 20.0, 30.0))
    obj = "".join(f"v {x} {y} {z}\n" for x, y, z in box.vertices)
    obj += "".join(f"f {a + 1} {b + 1} {c + 1}\n" for a, b, c in box.faces)
    for name, data, kind in (
        ("box.3mf", part_mesh_3mf(box), "3mf"),
        ("box.obj", obj.encode(), "obj"),
    ):
        meta = _upload(client, data, name)
        assert (meta["kind"], meta["triangles"]) == (kind, 12)
        assert meta["bounds"] == [-5.0, -10.0, -15.0, 5.0, 10.0, 15.0]
        base = f"/api/v1/models/{MODEL_SLUG}/assets/{meta['id']}"
        content = client.get(f"{base}/content")
        assert content.headers["content-type"] == f"model/{kind}"
        preview = client.get(f"{base}/preview")
        assert preview.status_code == 200
        assert preview.headers["content-type"] == "image/png"
        assert Image.open(io.BytesIO(preview.content)).size == (256, 256)
    svg = _upload(client, HEART_SVG)
    assert client.get(f"/api/v1/models/{MODEL_SLUG}/assets/{svg['id']}/preview").status_code == 404


def test_a_mesh_that_cannot_be_read_is_refused_with_why(client: TestClient) -> None:
    response = client.post(
        f"/api/v1/models/{MODEL_SLUG}/assets",
        files={"file": ("bad.obj", b"v 0 0 0\nv 1 0 0\nf 1 2 3\n", "application/octet-stream")},
        headers=press(),
    )
    assert response.status_code == 422
    assert "vertex" in response.json()["detail"]


def test_the_apis_lifespan_watches_its_event_loop(client: TestClient) -> None:
    """#7245: `LoopWatch` runs in the API's lifespan; its first beat lands within a
    second of the start, so the lag histogram on `/metrics` counts one."""
    deadline = time.monotonic() + 5
    count = 0.0
    while time.monotonic() < deadline and count == 0.0:
        text = client.get("/metrics").text
        counts = [
            float(line.split()[-1])
            for line in text.splitlines()
            if line.startswith("scadbuddy_event_loop_lag_seconds_count")
        ]
        count = counts[0] if counts else 0.0
        time.sleep(0.1)
    assert count > 0, text
