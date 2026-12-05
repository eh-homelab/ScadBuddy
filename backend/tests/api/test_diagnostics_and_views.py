"""Render diagnostics and named preview views over the API (#252)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import numpy as np
import pytest
import trimesh
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scadbuddy.api import jobs as jobs_api
from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.api.library_pins import with_pin_fixes
from scadbuddy.core.paths import DataPaths
from scadbuddy.library.catalogue import Catalogue
from scadbuddy.library.libraries import ModelLibrary
from scadbuddy.render.diagnostics import Diagnostic, PinLibraryFix
from scadbuddy.render.glb import write_glb
from scadbuddy.render.job_models import Job
from scadbuddy.render.split import ColourPart
from scadbuddy.render.thumbnail import VIEW_RENDERER_VERSION
from tests.api.conftest import FAIL_WIDTH, job_file, wait_for_job
from tests.conftest import read_png
from tests.support.operations import press

ERROR = Diagnostic(
    severity="error",
    message="Parser error: syntax error",
    file="model.scad",
    line=3,
)


def _render(client: TestClient, slug: str, width: float = 12) -> str:
    response = client.post(f"/api/v1/models/{slug}/render", json={"params": {"width": width}})
    assert response.status_code == 202, response.text
    job_id: str = response.json()["job_id"]
    wait_for_job(client, job_id)
    return job_id


def _real_preview(client: TestClient, job_id: str) -> None:
    """A preview wider than it is tall, so the views can tell front from left."""
    write_glb(
        [ColourPart(1, "Color 1", "#FF0000", trimesh.creation.box(extents=(40, 10, 10)))],
        job_file(client, job_id, "preview.glb"),
    )


# ── diagnostics ──────────────────────────────────────────────────────────────


def test_a_job_reports_its_diagnostics(client: TestClient, model: str) -> None:
    job = client.get(f"/api/v1/jobs/{_render(client, model)}").json()

    assert job["diagnostics"] == []


def test_the_model_diagnostics_are_the_latest_settled_render(
    app: FastAPI, client: TestClient, model: str
) -> None:
    _render(client, model)
    projection = getattr(app.state, STATE_ATTR).projection
    now = datetime.now(UTC)
    job = Job(id="f" * 32, slug=model, created_at=now)
    projection.accept(job, "planted", workflow_id="render-planted", run_id="r")
    job.state = "failed"
    job.finished_at = now + timedelta(minutes=1)
    job.error = "openscad exited with 1"
    job.diagnostics = [ERROR]
    job.diagnostics_dropped = 3
    assert projection.finish(job)

    response = client.get(f"/api/v1/models/{model}/diagnostics")

    assert response.status_code == 200, response.text
    body = response.json()
    assert body["job_id"] == "f" * 32
    assert body["status"] == "failed"
    assert body["error"] == "openscad exited with 1"
    assert body["diagnostics"] == [ERROR.model_dump(mode="json")]
    assert body["diagnostics_dropped"] == 3
    # The job's own route says the same.
    assert client.get(f"/api/v1/jobs/{'f' * 32}").json()["diagnostics"] == body["diagnostics"]


def test_a_missing_library_in_a_render_carries_the_pin_fix(
    app: FastAPI, client: TestClient, model: str
) -> None:
    """A render's "Can't find include file" for a library no pin covers says which
    library to pin, against the model's pins of now (#8638)."""
    _render(client, model)
    projection = getattr(app.state, STATE_ATTR).projection
    now = datetime.now(UTC)
    job = Job(id="e" * 32, slug=model, created_at=now)
    projection.accept(job, "planted", workflow_id="render-planted-include", run_id="r")
    job.state = "done"
    job.finished_at = now + timedelta(minutes=1)
    job.diagnostics = [
        Diagnostic(
            severity="warning",
            message="Can't find include file 'BOSL2/std.scad'.",
            file="model.scad",
            line=1,
        ),
        ERROR,
    ]
    assert projection.finish(job)

    body = client.get(f"/api/v1/models/{model}/diagnostics").json()

    fix = body["diagnostics"][0]["fix"]
    assert (fix["kind"], fix["name"], fix["source"]) == ("pin_library", "BOSL2", "catalogue")
    assert body["diagnostics"][1]["fix"] is None


def test_an_unreadable_model_json_gives_no_fix_rather_than_a_failure(
    app: FastAPI, client: TestClient, model: str, paths: DataPaths
) -> None:
    """The diagnostics are the answer; the pin fix is extra (#8638)."""
    _render(client, model)
    projection = getattr(app.state, STATE_ATTR).projection
    now = datetime.now(UTC)
    job = Job(id="d" * 32, slug=model, created_at=now)
    projection.accept(job, "planted", workflow_id="render-planted-broken", run_id="r")
    job.state = "done"
    job.finished_at = now + timedelta(minutes=1)
    job.diagnostics = [
        Diagnostic(severity="warning", message="Can't find include file 'BOSL2/std.scad'.", line=1)
    ]
    assert projection.finish(job)
    paths.model_meta(model).write_text("{not json", encoding="utf-8")

    response = client.get(f"/api/v1/models/{model}/diagnostics")

    assert response.status_code == 200, response.text
    assert [d["fix"] for d in response.json()["diagnostics"]] == [None]


def test_the_check_gives_a_missing_library_its_pin_fix(client: TestClient, model: str) -> None:
    body = client.post(
        "/api/v1/models/check", json={"source": "// %%NOBOSL2%%\nwidth = 10;\n", "slug": model}
    ).json()

    [warning] = body["diagnostics"]
    assert warning["message"] == "Can't find include file 'BOSL2/std.scad'."
    assert (warning["fix"]["name"], warning["fix"]["source"]) == ("BOSL2", "catalogue")


def test_a_failed_pin_fix_gives_no_fix_rather_than_a_failure(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A pin index read that fails leaves the fix unset, and the check still answers
    its diagnostics (#9140)."""

    def fail(self: Catalogue) -> dict[str, list[tuple[str, ModelLibrary]]]:
        raise RuntimeError("the pin index read failed")

    monkeypatch.setattr(Catalogue, "library_pin_index", fail)

    response = client.post(
        "/api/v1/models/check", json={"source": "// %%NOBOSL2%%\nwidth = 10;\n", "slug": model}
    )

    assert response.status_code == 200, response.text
    [warning] = response.json()["diagnostics"]
    assert warning["message"] == "Can't find include file 'BOSL2/std.scad'."
    assert warning["fix"] is None


def test_a_pin_fix_that_fails_keeps_earlier_fixes_and_stops_the_rest() -> None:
    """#9205: the fixes made before a failed one stay, the failing item and every item
    after it come back unchanged, and no fix runs after the failure."""
    made = PinLibraryFix(
        name="BOSL2", url="https://git.example/BOSL2", ref="v2", source="catalogue"
    )
    asked: list[str] = []

    class Fixer:
        def fix(self, target: str | None) -> PinLibraryFix | None:
            assert target is not None
            asked.append(target)
            if target == "BOSL2/std.scad":
                return made
            raise RuntimeError("the pin index read failed")

    first = Diagnostic(severity="warning", message="a", file="BOSL2/std.scad")
    second = Diagnostic(severity="warning", message="b", file="NopSCADlib/lib.scad")
    third = Diagnostic(severity="warning", message="c", file="other/x.scad")
    plain = Diagnostic(severity="error", message="d")

    out = with_pin_fixes(
        [first, second, plain, third],
        lambda item: item.file,
        lambda: Fixer(),  # type: ignore[arg-type,return-value]
    )

    assert out[0].fix == made
    assert all(a is b for a, b in zip(out[1:], [second, plain, third], strict=True))
    assert asked == ["BOSL2/std.scad", "NopSCADlib/lib.scad"]


def test_the_check_without_a_model_offers_no_fix(client: TestClient) -> None:
    body = client.post(
        "/api/v1/models/check", json={"source": "// %%NOBOSL2%%\nwidth = 10;\n"}
    ).json()

    assert [d["fix"] for d in body["diagnostics"]] == [None]


def test_a_failed_render_is_a_settled_one(client: TestClient, model: str) -> None:
    job_id = _render(client, model, FAIL_WIDTH)

    body = client.get(f"/api/v1/models/{model}/diagnostics").json()

    assert body["job_id"] == job_id
    assert body["status"] == "failed"


def test_a_model_never_rendered_has_no_diagnostics(client: TestClient, model: str) -> None:
    assert client.get(f"/api/v1/models/{model}/diagnostics").status_code == 404
    assert client.get("/api/v1/models/missing/diagnostics").status_code == 404


# ── views ────────────────────────────────────────────────────────────────────


def test_a_job_preview_is_drawn_from_a_named_view(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    job_id = _render(client, model)
    _real_preview(client, job_id)

    front = client.get(f"/api/v1/jobs/{job_id}/views/front.png", params={"size": 128})
    left = client.get(f"/api/v1/jobs/{job_id}/views/left.png", params={"size": 128})

    assert front.status_code == 200, front.text
    assert front.headers["content-type"] == "image/png"
    front_image, left_image = read_png(front.content), read_png(left.content)
    assert front_image.shape == (128, 128, 4)

    def width_over_height(image: np.ndarray) -> float:
        rows, cols = np.nonzero(image[..., 3] == 255)
        return float(cols.max() - cols.min() + 1) / float(rows.max() - rows.min() + 1)

    # A bar along X: long from the front, square end-on.
    assert width_over_height(front_image) > 3
    assert 0.9 < width_over_height(left_image) < 1.1


def test_a_view_that_is_not_one_is_a_422(client: TestClient, model: str, paths: DataPaths) -> None:
    job_id = _render(client, model)
    _real_preview(client, job_id)

    assert client.get(f"/api/v1/jobs/{job_id}/views/sideways.png").status_code == 422
    too_big = client.get(f"/api/v1/jobs/{job_id}/views/iso.png", params={"size": 5000})
    assert too_big.status_code == 422


def test_a_job_view_takes_an_explicit_camera(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#830: azimuth 90 from the front is the right side, so the bar is end-on; the
    zoom and target are taken too."""
    job_id = _render(client, model)
    _real_preview(client, job_id)

    turned = client.get(
        f"/api/v1/jobs/{job_id}/views/front.png",
        params={"size": 128, "azimuth": 90, "elevation": 0},
    )
    closer = client.get(
        f"/api/v1/jobs/{job_id}/views/front.png",
        params={"size": 128, "zoom": 2, "target_x": 20},
    )

    assert turned.status_code == 200, turned.text
    rows, cols = np.nonzero(read_png(turned.content)[..., 3] == 255)
    assert abs(int(cols.max() - cols.min()) - int(rows.max() - rows.min())) <= 2
    assert closer.status_code == 200, closer.text
    _, cols = np.nonzero(read_png(closer.content)[..., 3] == 255)
    # Centred on the bar's +X end: all of it is left of the middle.
    assert cols.max() <= 64 + 1


@pytest.mark.parametrize(
    "params",
    [
        {"elevation": 91},
        {"azimuth": -361},
        {"zoom": 0.5},
        {"zoom": 65},
        # #2153: refused at the boundary, never reaching the rasteriser.
        {"azimuth": "nan"},
        {"elevation": "inf"},
        {"zoom": "nan"},
        {"target_x": "inf"},
        {"target_y": "-inf"},
        {"target_z": "nan"},
    ],
)
def test_a_camera_out_of_range_is_a_422(
    client: TestClient, model: str, paths: DataPaths, params: dict[str, float | str]
) -> None:
    job_id = _render(client, model)
    _real_preview(client, job_id)

    assert client.get(f"/api/v1/jobs/{job_id}/views/iso.png", params=params).status_code == 422
    assert client.get(f"/api/v1/jobs/{job_id}/colours.png", params=params).status_code == 422


def test_a_finished_job_view_is_kept_and_revalidated(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#9510: a done job's view never changes, so the browser keeps it, and a request
    that names its `ETag` gets a 304 without a draw."""
    job_id = _render(client, model)
    _real_preview(client, job_id)
    url = f"/api/v1/jobs/{job_id}/views/front.png"

    first = client.get(url, params={"size": 128})
    turned = client.get(url, params={"size": 128, "azimuth": 90})
    again = client.get(url, params={"size": 128}, headers={"If-None-Match": first.headers["etag"]})

    assert first.status_code == 200, first.text
    assert first.headers["cache-control"] == "private, max-age=86400, immutable"
    assert turned.headers["etag"] != first.headers["etag"]
    assert again.status_code == 304
    assert again.content == b""
    assert again.headers["etag"] == first.headers["etag"]


def test_a_job_view_past_the_triangle_budget_is_a_422(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#9510: under the read budget, as the plate GLB route is: a box is 12 triangles."""
    job_id = _render(client, model)
    _real_preview(client, job_id)
    url = f"/api/v1/jobs/{job_id}/views/iso.png"

    refused = client.get(url, params={"max_triangles": 11})

    assert refused.status_code == 422, refused.text
    assert "max_triangles" in refused.text
    assert refused.json()["detail"].startswith("the preview has 12 triangles, past the")
    assert "3MF" not in refused.json()["detail"]
    assert client.get(url, params={"max_triangles": 12}).status_code == 200


def test_a_job_view_etag_changes_with_the_renderer(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9657: a change to how views are drawn gives a done job's view a new `ETag`, so a
    browser that kept the old PNG gets the new one, not a 304."""
    job_id = _render(client, model)
    _real_preview(client, job_id)
    url = f"/api/v1/jobs/{job_id}/views/front.png"
    first = client.get(url, params={"size": 128})
    assert first.status_code == 200, first.text

    monkeypatch.setattr(jobs_api, "VIEW_RENDERER_VERSION", VIEW_RENDERER_VERSION + 1)
    redrawn = client.get(
        url, params={"size": 128}, headers={"If-None-Match": first.headers["etag"]}
    )

    assert redrawn.status_code == 200, redrawn.text
    assert redrawn.headers["etag"] != first.headers["etag"]


def test_a_failed_job_has_no_views(client: TestClient, model: str) -> None:
    job_id = _render(client, model, FAIL_WIDTH)

    assert client.get(f"/api/v1/jobs/{job_id}/views/iso.png").status_code == 404
    assert client.get(f"/api/v1/jobs/{'0' * 32}/views/iso.png").status_code == 404


def test_a_saved_output_is_drawn_from_a_named_view(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    job_id = _render(client, model)
    _real_preview(client, job_id)
    created = client.post(
        f"/api/v1/models/{model}/outputs", json={"job_id": job_id}, headers=press()
    )
    assert created.status_code == 201, created.text
    output_id = created.json()["id"]

    response = client.get(f"/api/v1/outputs/{output_id}/views/top.png")
    turned = client.get(
        f"/api/v1/outputs/{output_id}/views/top.png",
        params={"size": 128, "azimuth": 90, "elevation": 0},
    )

    assert response.status_code == 200, response.text
    assert read_png(response.content).shape == (512, 512, 4)
    assert turned.status_code == 200, turned.text
    rows, cols = np.nonzero(read_png(turned.content)[..., 3] == 255)
    assert abs(int(cols.max() - cols.min()) - int(rows.max() - rows.min())) <= 2
    assert client.get(f"/api/v1/outputs/{'0' * 32}/views/top.png").status_code == 404


# ── per-colour breakdown ─────────────────────────────────────────────────────


def _three_colours(client: TestClient, job_id: str) -> None:
    """Three boxes side by side along X, red, green and blue."""
    parts = [
        ColourPart(
            index + 1,
            f"Color {index + 1}",
            colour,
            trimesh.creation.box(
                extents=(10, 10, 10),
                transform=trimesh.transformations.translation_matrix((index * 20, 0, 0)),
            ),
        )
        for index, colour in enumerate(("#FF0000", "#00FF00", "#0000FF"))
    ]
    write_glb(parts, job_file(client, job_id, "preview.glb"))


def test_a_breakdown_has_one_tile_per_colour_named_in_order(client: TestClient, model: str) -> None:
    job_id = _render(client, model)
    _three_colours(client, job_id)

    response = client.get(f"/api/v1/jobs/{job_id}/colours.png", params={"view": "top", "size": 64})

    assert response.status_code == 200, response.text
    named = response.headers["x-scadbuddy-colours"].split(",")
    assert response.headers["x-scadbuddy-colour-columns"] == "2"
    # The stub job's `colors` (extruder order) lists red, so it comes first.
    assert named[0] == "#FF0000"
    assert sorted(named) == ["#0000FF", "#00FF00", "#FF0000"]
    channels = [{"#FF0000": 0, "#00FF00": 1, "#0000FF": 2}[colour] for colour in named]
    image = read_png(response.content)
    # Three tiles in a 2x2 grid; the fourth is empty.
    assert image.shape == (128, 128, 4)
    assert not image[64:, 64:, 3].any()
    for tile, (row, column), channel in zip(
        range(3), [(0, 0), (0, 1), (1, 0)], channels, strict=True
    ):
        pixels = image[row * 64 : (row + 1) * 64, column * 64 : (column + 1) * 64]
        solid = pixels[pixels[..., 3] == 255][:, :3].astype(int)
        # Its own colour is on the tile; the other boxes are grey (all channels equal).
        coloured = solid[(solid.max(axis=1) - solid.min(axis=1)) > 60]
        assert len(coloured) > 0, tile
        assert (coloured.argmax(axis=1) == channel).all(), tile
        greys = solid[(solid.max(axis=1) - solid.min(axis=1)) <= 1]
        assert len(greys) > len(coloured), tile


def test_a_breakdown_takes_the_same_camera_as_a_view(client: TestClient, model: str) -> None:
    """#830: seen from the right (azimuth 90), the three boxes along X hide behind
    the nearest, so each tile is one box's outline wide, not three."""
    job_id = _render(client, model)
    _three_colours(client, job_id)

    response = client.get(
        f"/api/v1/jobs/{job_id}/colours.png",
        params={"size": 64, "azimuth": 90, "elevation": 0},
    )

    assert response.status_code == 200, response.text
    tile = read_png(response.content)[:64, :64]
    rows, cols = np.nonzero(tile[..., 3] == 255)
    assert abs(int(cols.max() - cols.min()) - int(rows.max() - rows.min())) <= 2


def test_a_breakdown_of_a_failed_job_is_a_404(client: TestClient, model: str) -> None:
    job_id = _render(client, model, FAIL_WIDTH)
    assert client.get(f"/api/v1/jobs/{job_id}/colours.png").status_code == 404


def test_a_breakdown_tile_past_its_cap_is_a_422(client: TestClient, model: str) -> None:
    job_id = _render(client, model)
    _real_preview(client, job_id)
    assert (
        client.get(f"/api/v1/jobs/{job_id}/colours.png", params={"size": 1024}).status_code == 422
    )


def test_a_breakdown_of_a_result_only_in_the_store_fetches_it_first(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """As `/preview.glb` and `/views/…`: on the Bambuddy store a finished piece may be
    only in the store, so the route pulls it into the cache before reading the glb."""
    job_id = _render(client, model)
    _three_colours(client, job_id)
    glb = job_file(client, job_id, "preview.glb")
    kept = glb.read_bytes()
    glb.unlink()
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    rel = state.render.store.read(job_id).result.preview_glb
    assert rel.split("/")[0] == "blobs", rel
    fetched: list[str] = []

    async def fetch(key: str) -> bool:
        fetched.append(key)
        glb.write_bytes(kept)
        return True

    monkeypatch.setattr(state.store.blobs, "fetch", fetch)
    response = client.get(f"/api/v1/jobs/{job_id}/colours.png", params={"view": "top", "size": 64})
    assert response.status_code == 200, response.text
    assert set(fetched) == {rel.split("/")[1]}
