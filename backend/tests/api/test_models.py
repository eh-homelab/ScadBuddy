from __future__ import annotations

import asyncio
import json
import os
import shutil
import threading
import time
import uuid
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import UTC, datetime
from pathlib import Path
from typing import NoReturn
from unittest.mock import create_autospec, patch

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.api.models import MAX_SOURCE_CHARS
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.settings import Settings
from scadbuddy.library.catalogue import Catalogue, ModelMeta
from scadbuddy.library.history import GitError
from scadbuddy.library.presets import PresetStore
from scadbuddy.main import create_app
from scadbuddy.render.job_models import Job, JobTableKind
from scadbuddy.render.jobs import _make_staging
from scadbuddy.render.runner import ProcessOutput, RenderTimeoutError
from scadbuddy.render.schema import source_sha256
from scadbuddy.render.solids import WRAPPER_PREFIX
from scadbuddy.workflows import pipeline_activities
from scadbuddy.workflows.models import OutputRequest
from tests.api.conftest import PNG_BYTES, set_fake_env
from tests.conftest import PgPool
from tests.support.arrange import saved_output
from tests.support.media import MemoryMediaStore
from tests.support.operations import press
from tests.support.revision_exports import put_revision_export
from tests.support.row_outputs import app_outputs, insert_row, output_meta
from tests.support.template_rows import sync_template_rows

SOURCE = "width = 10;\ncube(width);\n"


def _upload(
    client: TestClient,
    filename: str = "Name Keychain.scad",
    data: dict[str, str] | None = None,
) -> httpx.Response:
    response: httpx.Response = client.post(
        "/api/v1/models",
        files={"file": (filename, SOURCE.encode(), "application/octet-stream")},
        data=data or {},
        headers=press(),
    )
    return response


def test_list_is_empty_before_anything_is_uploaded(client: TestClient) -> None:
    assert client.get("/api/v1/models").json() == []


def test_upload_kebabs_the_filename_into_a_slug(client: TestClient) -> None:
    response = _upload(client)
    assert response.status_code == 201
    body = response.json()
    assert body["slug"] == "name-keychain"
    assert body["name"] == "name-keychain"
    assert body["has_thumbnail"] is False
    assert body["has_readme"] is False


def test_upload_accepts_metadata_a_thumbnail_and_a_readme(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models",
        files={
            "file": ("widget.scad", SOURCE.encode(), "application/octet-stream"),
            "thumbnail": ("thumb.png", PNG_BYTES, "image/png"),
            "readme": ("README.md", b"# Widget\n", "text/markdown"),
        },
        data={"name": "Widget", "description": "a widget", "tags": '["a", "b"]'},
        headers=press(),
    )
    assert response.status_code == 201
    body = response.json()
    assert (body["name"], body["description"], body["tags"]) == ("Widget", "a widget", ["a", "b"])
    assert body["has_thumbnail"] is True
    assert body["has_readme"] is True
    assert client.get("/api/v1/models/widget/thumbnail").content == PNG_BYTES


def test_tags_may_also_arrive_comma_separated(client: TestClient) -> None:
    response = _upload(client, data={"tags": "one, two"})
    assert response.json()["tags"] == ["one", "two"]


def test_a_second_upload_of_the_same_slug_conflicts(client: TestClient) -> None:
    assert _upload(client).status_code == 201
    response = _upload(client)
    assert response.status_code == 409
    assert response.headers["content-type"] == "application/problem+json"


def test_a_binary_upload_is_rejected_before_openscad_sees_it(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models",
        files={"file": ("blob.scad", b"\x00\x01\x02binary", "application/octet-stream")},
        headers=press(),
    )
    assert response.status_code == 422
    assert "binary" in response.json()["detail"]


def test_source_openscad_cannot_parse_is_rejected(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models",
        files={"file": ("broken.scad", b"%%FAIL%% not scad\n", "application/octet-stream")},
        headers=press(),
    )
    assert response.status_code == 422
    body = response.json()
    assert "could not parse" in body["detail"]
    assert body["log_tail"] == ["ERROR: Parser error: syntax error"]


def test_a_thumbnail_that_is_not_a_png_is_rejected(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models",
        files={
            "file": ("ok.scad", SOURCE.encode(), "application/octet-stream"),
            "thumbnail": ("thumb.png", b"GIF89a", "image/png"),
        },
        headers=press(),
    )
    assert response.status_code == 422
    assert response.json()["detail"] == "the thumbnail is not a PNG"


def test_get_patch_and_delete_a_model(client: TestClient, model: str) -> None:
    assert client.get(f"/api/v1/models/{model}").json()["name"] == "Demo"

    patched = client.patch(
        f"/api/v1/models/{model}", json={"name": "Renamed", "tags": ["x"]}, headers=press()
    )
    assert patched.status_code == 200
    assert patched.json()["name"] == "Renamed"
    assert patched.json()["description"] == "a demo"

    assert client.delete(f"/api/v1/models/{model}", headers=press()).status_code == 204
    assert client.get(f"/api/v1/models/{model}").status_code == 404


def test_the_derived_schema_is_cached_outside_the_versioned_tree(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """Deriving a schema must not dirty `models/`.

    It is written lazily, by a read, outside any commit -- so if it lived in
    `model.json` the repository would sit permanently dirty and the next
    metadata commit would carry a cache blob it has nothing to do with.
    """
    assert client.get(f"/api/v1/models/{model}/schema").status_code == 200
    client.patch(f"/api/v1/models/{model}", json={"description": "edited"}, headers=press())

    meta = json.loads(paths.model_meta(model).read_text(encoding="utf-8"))
    assert meta["description"] == "edited"
    assert "schema" not in meta
    cached = json.loads(paths.model_schema_cache(model).read_text(encoding="utf-8"))
    assert cached["schema"]["parameters"][0]["name"] == "width"


def _output_row(client: TestClient, slug: str) -> str:
    """An output row of ``slug`` with no bytes; its id."""
    output_id = uuid.uuid4().hex
    insert_row(app_outputs(client), output_meta(output_id, slug))
    return output_id


def _row_slugs(client: TestClient) -> set[str]:
    return app_outputs(client).rows.slugs()


def test_deleting_a_model_takes_its_outputs_with_it(client: TestClient, model: str) -> None:
    _output_row(client, model)
    client.delete(f"/api/v1/models/{model}", headers=press())
    assert model not in _row_slugs(client)


def test_a_deleted_model_leaves_the_list(client: TestClient) -> None:
    slug = _upload(client).json()["slug"]
    assert [entry["slug"] for entry in client.get("/api/v1/models").json()] == [slug]

    response = client.delete(f"/api/v1/models/{slug}", headers=press())

    assert response.status_code == 204
    assert response.content == b""
    assert client.get("/api/v1/models").json() == []


def test_deleting_an_unknown_model_is_a_problem_404(client: TestClient) -> None:
    response = client.delete("/api/v1/models/missing", headers=press())
    assert response.status_code == 404
    assert response.headers["content-type"].startswith("application/problem+json")
    assert response.json()["detail"] == "no model named 'missing'"


def test_deleting_a_model_clears_its_derived_cache(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    assert client.get(f"/api/v1/models/{model}/schema").status_code == 200
    assert paths.model_schema_cache(model).is_file()
    export = paths.model_revision_dir(model, "0" * 40)
    export.mkdir(parents=True)

    assert client.delete(f"/api/v1/models/{model}", headers=press()).status_code == 204

    assert not paths.model_dir(model).exists()
    assert not paths.model_schema_cache(model).exists()
    assert not (paths.model_revisions / model).exists()
    # The tombstone the directory was renamed to is gone too.
    assert list(paths.tombstones.iterdir()) == []


def test_a_stale_tombstone_is_swept_at_startup(app: FastAPI, paths: DataPaths) -> None:
    stale = paths.tombstones / "old-model.0123abcd"
    (stale / "nested").mkdir(parents=True)
    (stale / "nested" / "model.scad").write_text("cube(1);\n", encoding="utf-8")

    with TestClient(app):
        assert list(paths.tombstones.iterdir()) == []


@pytest.mark.usefixtures("model")
def test_an_orphaned_output_is_swept_at_startup(app: FastAPI, settings: Settings) -> None:
    """#7257: the rows of a gone template's outputs go at the next start."""
    with TestClient(app) as client:
        _output_row(client, "gone")
    with TestClient(create_app(settings)) as client:
        assert "gone" not in _row_slugs(client)


@pytest.mark.usefixtures("model")
def test_an_orphaned_schema_cache_and_revision_are_swept_at_startup(
    app: FastAPI, paths: DataPaths
) -> None:
    # What a source PUT that lost a race with the delete leaves behind (#152).
    paths.schema_cache.mkdir(parents=True)
    paths.model_schema_cache("gone").write_text("{}\n", encoding="utf-8")
    paths.model_revision_dir("gone", "0" * 40).mkdir(parents=True)

    with TestClient(app):
        assert not paths.model_schema_cache("gone").exists()
        assert list(paths.model_revisions.iterdir()) == []


def test_a_delete_sweeps_other_models_orphans(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    _output_row(client, "gone")
    paths.schema_cache.mkdir(parents=True)
    paths.model_schema_cache("gone").write_text("{}\n", encoding="utf-8")
    # A live template besides: a models directory with none sweeps nothing (#7649).
    paths.model_dir("kept").mkdir()
    paths.model_source("kept").write_text("cube(1);\n", encoding="utf-8")

    assert client.delete(f"/api/v1/models/{model}", headers=press()).status_code == 204

    assert "gone" not in _row_slugs(client)
    assert not paths.model_schema_cache("gone").exists()


@pytest.mark.usefixtures("model")
def test_a_root_that_cannot_be_listed_does_not_stop_the_others(
    client: TestClient, paths: DataPaths, caplog: pytest.LogCaptureFixture
) -> None:
    catalogue = client.app.state.scadbuddy.catalogue  # type: ignore[attr-defined]
    put_revision_export(paths, "gone")
    paths.schema_cache.mkdir(parents=True)
    paths.model_schema_cache("gone").write_text("{}\n", encoding="utf-8")
    iterdir = Path.iterdir

    def stalled(self: Path) -> Iterator[Path]:
        if self == paths.model_revisions:
            raise OSError("EIO")
        return iterdir(self)

    with patch.object(Path, "iterdir", stalled):
        removed = catalogue.sweep_orphans()

    assert removed == ["cache/schema/gone.json"]
    assert "could not list for orphans" in caplog.text


@pytest.mark.usefixtures("model")
def test_a_slug_or_root_that_cannot_be_checked_is_kept_and_the_rest_swept(
    client: TestClient, paths: DataPaths, caplog: pytest.LogCaptureFixture
) -> None:
    catalogue = client.app.state.scadbuddy.catalogue  # type: ignore[attr-defined]
    for slug in ("gone", "unknown"):
        _output_row(client, slug)
    paths.schema_cache.mkdir(parents=True)
    paths.model_schema_cache("gone").write_text("{}\n", encoding="utf-8")
    exists, is_dir = Path.exists, Path.is_dir

    def stalled_exists(self: Path, **kwargs: bool) -> bool:
        if self == paths.model_dir("unknown"):
            raise OSError("ESTALE")
        return exists(self, **kwargs)

    def stalled_is_dir(self: Path, **kwargs: bool) -> bool:
        if self == paths.model_revisions:
            raise OSError("EIO")
        return is_dir(self, **kwargs)

    with (
        patch.object(Path, "exists", stalled_exists),
        patch.object(Path, "is_dir", stalled_is_dir),
    ):
        removed = catalogue.sweep_orphans()

    assert removed == ["cache/schema/gone.json", "outputs/gone"]
    assert _row_slugs(client) == {"unknown"}
    assert "could not check a model for orphans" in caplog.text
    assert "could not list for orphans" in caplog.text


@pytest.mark.parametrize(
    "failing",
    [
        ("is_dir",),
        ("iterdir",),
        ("exists",),
        ("rmtree", "unlink"),
        ("is_dir", "iterdir", "exists", "rmtree", "unlink"),
    ],
    ids=["roots", "listings", "liveness", "removals", "everything"],
)
@pytest.mark.usefixtures("model")
def test_the_orphan_sweep_never_raises(paths: DataPaths, failing: tuple[str, ...]) -> None:
    """#176: `main.lifespan` and `Catalogue.delete` call `sweep_orphans` unguarded, so
    it must swallow every filesystem error itself: a root it cannot check, a listing,
    a slug's liveness and a removal, and the saved presets' pass. Where the models
    directory itself cannot be listed, nothing is swept, presets included (#7649)."""
    paths.model_revision_dir("gone", "0" * 40).mkdir(parents=True)
    paths.schema_cache.mkdir(parents=True)
    paths.model_schema_cache("gone").write_text("{}\n", encoding="utf-8")

    def sweep_presets(is_live: Callable[[str], bool]) -> list[str]:
        is_live("gone")
        raise OSError("EIO")

    presets = create_autospec(PresetStore, instance=True)
    presets.sweep_orphans.side_effect = sweep_presets
    catalogue = Catalogue(
        paths, presets=presets, media_store=MemoryMediaStore(), wrapper_prefix=WRAPPER_PREFIX
    )

    def fail(*_args: object, **_kwargs: object) -> NoReturn:
        raise OSError("EIO")

    targets = {
        "is_dir": patch.object(Path, "is_dir", fail),
        "iterdir": patch.object(Path, "iterdir", fail),
        "exists": patch.object(Path, "exists", fail),
        "rmtree": patch("scadbuddy.library.catalogue.shutil.rmtree", fail),
        "unlink": patch.object(Path, "unlink", fail),
    }
    with ExitStack() as stack:
        for name in failing:
            stack.enter_context(targets[name])
        removed = catalogue.sweep_orphans()

    assert removed == []
    listed = not {"is_dir", "iterdir"} & set(failing)
    assert presets.sweep_orphans.call_count == (1 if listed else 0)


def test_a_new_model_does_not_inherit_a_gone_models_leftovers(
    client: TestClient, paths: DataPaths
) -> None:
    catalogue = client.app.state.scadbuddy.catalogue  # type: ignore[attr-defined]
    # What a delete whose sweep failed leaves behind for the next model of the name.
    _output_row(client, "reused")
    put_revision_export(paths, "reused")
    paths.schema_cache.mkdir(parents=True)
    paths.model_schema_cache("reused").write_text("{}\n", encoding="utf-8")

    catalogue.create("reused", "cube(1);\n", ModelMeta(name="Reused"))

    assert "reused" not in _row_slugs(client)
    assert not (paths.model_revisions / "reused").exists()
    assert not paths.model_schema_cache("reused").exists()


def test_the_orphan_sweep_never_touches_a_live_model(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    catalogue = client.app.state.scadbuddy.catalogue  # type: ignore[attr-defined]
    # A model mid-creation: its directory exists, `model.scad` not yet.
    creating = "creating"
    paths.model_dir(creating).mkdir()
    derived: list[Path] = []
    for slug in (model, creating):
        _output_row(client, slug)
        export = paths.model_revision_dir(slug, "0" * 40)
        # The boot's prune run (`prune_revision_exports`) runs beside this test. It
        # removes a slug directory that it finds empty, so a plain `mkdir(parents=True)`
        # can lose the parent before it makes the leaf (#5458). Make the directory as
        # an export does: again, when the prune took the parent (#4400).
        _make_staging(export)
        paths.schema_cache.mkdir(parents=True, exist_ok=True)
        paths.model_schema_cache(slug).write_text("{}\n", encoding="utf-8")
        derived += [export, paths.model_schema_cache(slug)]

    assert catalogue.sweep_orphans() == []
    assert all(path.exists() for path in derived)
    assert _row_slugs(client) == {model, creating}


@pytest.mark.parametrize("state", ["missing", "empty", "only built-ins"])
def test_no_sweep_while_the_models_directory_has_no_template(
    client: TestClient, model: str, paths: DataPaths, state: str, caplog: pytest.LogCaptureFixture
) -> None:
    """#7649: a wrong mount, a rename in progress or a restore that is not whole. Every
    template would read as gone, and its outputs and presets with it."""
    catalogue = client.app.state.scadbuddy.catalogue  # type: ignore[attr-defined]
    _output_row(client, model)
    paths.schema_cache.mkdir(parents=True, exist_ok=True)
    paths.model_schema_cache(model).write_text("{}\n", encoding="utf-8")
    body = {"name": "Lid", "inputs": {"params": {"width": 12}}}
    preset = client.post(f"/api/v1/models/{model}/presets", json=body, headers=press())
    assert preset.status_code == 201
    catalogue.previews.record_failure(model, "key", "no preview")
    kept = paths.models.with_name("models-kept")
    paths.models.rename(kept)
    if state != "missing":
        paths.models.mkdir()
    if state == "only built-ins":
        (kept / "_builtin").rename(paths.models / "_builtin")
    with caplog.at_level("WARNING"):
        assert catalogue.sweep_orphans() == []
        assert catalogue.sweep_orphan_previews() == []
    assert model in _row_slugs(client) and paths.model_schema_cache(model).is_file()
    assert [saved.name for saved in catalogue.presets.saved_presets(model)] == ["Lid"]
    assert model in catalogue.previews.slugs()
    assert "no template" in caplog.text


def test_a_template_a_commit_deleted_is_swept_with_no_template_left(
    client: TestClient, paths: DataPaths
) -> None:
    """#7649: with no template in the models directory, the history still says which
    slugs were deleted; one it never held is kept."""
    catalogue = client.app.state.scadbuddy.catalogue  # type: ignore[attr-defined]
    slug = _upload(client).json()["slug"]
    assert client.delete(f"/api/v1/models/{slug}", headers=press()).status_code == 204
    # What a render racing the delete writes after its sweep.
    _output_row(client, slug)
    _output_row(client, "never")

    assert catalogue.sweep_orphans() == [f"outputs/{slug}"]
    assert _row_slugs(client) == {"never"}


def test_a_template_still_in_head_is_kept_though_a_commit_deleted_a_file_of_it(
    client: TestClient, paths: DataPaths
) -> None:
    """#7649: a restore that brought back `.git` but not the folders. A template HEAD
    still holds is not gone because one of its files once was."""
    catalogue = client.app.state.scadbuddy.catalogue  # type: ignore[attr-defined]
    slug = _upload(client).json()["slug"]
    extra = paths.model_dir(slug) / "extra.scad"
    extra.write_text("cube(1);\n", encoding="utf-8")
    assert catalogue.history.commit("Add a file", slug) is not None
    extra.unlink()
    assert catalogue.history.commit("Drop the file", slug) is not None
    paths.model_dir(slug).rename(paths.root / "away")
    _output_row(client, slug)

    assert catalogue.sweep_orphans() == []
    assert _row_slugs(client) == {slug}


def test_a_failed_startup_sweep_does_not_stop_the_boot(
    app: FastAPI, caplog: pytest.LogCaptureFixture
) -> None:
    with (
        patch.object(Catalogue, "sweep_tombstones", side_effect=OSError("EIO")),
        TestClient(app) as client,
    ):
        assert client.get("/healthz").status_code == 200
    assert "could not sweep tombstones" in caplog.text


def test_a_built_in_that_fails_to_sync_does_not_stop_the_boot(
    app: FastAPI, paths: DataPaths, seed_dir: Path, caplog: pytest.LogCaptureFixture
) -> None:
    for slug in ("keychain", "tag"):
        (seed_dir / slug).mkdir()
        (seed_dir / slug / "model.scad").write_text(f"// {slug} v2\n", encoding="utf-8")
    # A previous boot's mirror of `tag`, which this one cannot clear.
    (paths.builtins / "tag").mkdir(parents=True)
    (paths.builtins / "tag" / "model.scad").write_text("// tag v1\n", encoding="utf-8")
    # Written in the same clock tick as the seed's v2, the same-size v1 can share its
    # mtime, and the sync's size-and-mtime check then skips `tag` as unchanged (#499).
    os.utime(paths.builtins / "tag" / "model.scad", (0, 0))
    real_replace = os.replace

    def fail_on_tag(source: str | os.PathLike[str], target: str | os.PathLike[str]) -> None:
        if Path(source) == paths.builtins / "tag":
            raise PermissionError("EACCES")
        real_replace(source, target)

    with (
        patch("scadbuddy.library.catalogue.os.replace", fail_on_tag),
        TestClient(app) as client,
    ):
        assert client.get("/healthz").status_code == 200
    assert (paths.builtins / "keychain" / "model.scad").read_text(encoding="utf-8") == (
        "// keychain v2\n"
    )
    assert (paths.builtins / "tag" / "model.scad").read_text(encoding="utf-8") == "// tag v1\n"
    # The catalogue's own failures only: the worker that boots alongside logs its own
    # warning with a traceback when Temporal has no deployment for it yet (#3814).
    failures = [
        record
        for record in caplog.records
        if record.exc_info and record.name == "scadbuddy.library.catalogue"
    ]
    assert [getattr(record, "slug", None) for record in failures] == ["tag"]


def test_a_failed_tombstone_removal_is_logged_and_retried(
    client: TestClient, model: str, paths: DataPaths, caplog: pytest.LogCaptureFixture
) -> None:
    catalogue = client.app.state.scadbuddy.catalogue  # type: ignore[attr-defined]
    with patch("scadbuddy.library.catalogue.shutil.rmtree", side_effect=OSError("busy")):
        assert client.delete(f"/api/v1/models/{model}", headers=press()).status_code == 204
    assert "could not remove a path" in caplog.text
    assert [entry.name.split(".")[0] for entry in paths.tombstones.iterdir()] == [model]

    assert catalogue.sweep_tombstones() != []
    assert list(paths.tombstones.iterdir()) == []


def test_concurrent_sweeps_log_nothing_and_leave_nothing(
    client: TestClient, paths: DataPaths, caplog: pytest.LogCaptureFixture
) -> None:
    catalogue = client.app.state.scadbuddy.catalogue  # type: ignore[attr-defined]
    for index in range(20):
        tree = paths.tombstones / f"model-{index}.{index:032x}"
        for depth in range(5):
            (tree / f"d{depth}").mkdir(parents=True)
            for leaf in range(10):
                (tree / f"d{depth}" / f"f{leaf}").write_text("x", encoding="utf-8")

    barrier = threading.Barrier(4)

    def sweep() -> None:
        barrier.wait()
        catalogue.sweep_tombstones()

    with ThreadPoolExecutor(max_workers=4) as pool:
        for future in [pool.submit(sweep) for _ in range(4)]:
            future.result()

    assert list(paths.tombstones.iterdir()) == []
    assert "could not remove" not in caplog.text


def test_losing_a_delete_race_is_a_404_not_a_500(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    # Both requests pass the existence checks; the other one renames first.
    shutil.rmtree(paths.model_dir(model))
    with patch.object(Catalogue, "exists", return_value=True):
        response = client.delete(f"/api/v1/models/{model}", headers=press())

    assert response.status_code == 404
    assert response.headers["content-type"].startswith("application/problem+json")
    assert response.json()["detail"] == f"no model named {model!r}"


def test_a_metadata_edit_that_loses_a_delete_race_is_a_404_and_resurrects_nothing(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    # The PATCH passes its existence checks; a DELETE renames the model away first.
    shutil.rmtree(paths.model_dir(model))
    with patch.object(Catalogue, "exists", return_value=True):
        response = client.patch(
            f"/api/v1/models/{model}", json={"name": "Renamed"}, headers=press()
        )

    assert response.status_code == 404
    assert response.headers["content-type"].startswith("application/problem+json")
    assert response.json()["detail"] == f"no model named {model!r}"
    assert not paths.model_dir(model).exists()


def test_a_metadata_write_racing_a_delete_does_not_recreate_the_model_dir(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    # The delete lands after the PATCH has read the metadata, before it writes it.
    real_read = Catalogue.read_raw_meta

    def read_then_lose_the_race(self: Catalogue, slug: str) -> dict[str, object]:
        meta = real_read(self, slug)
        if slug == model and paths.model_dir(slug).exists():
            self.delete(slug)
        return meta

    with patch.object(Catalogue, "read_raw_meta", read_then_lose_the_race):
        response = client.patch(
            f"/api/v1/models/{model}", json={"name": "Renamed"}, headers=press()
        )

    assert response.status_code == 404
    assert response.json()["detail"] == f"no model named {model!r}"
    assert not paths.model_dir(model).exists()
    assert list(paths.tombstones.iterdir()) == []


def test_a_source_edit_that_loses_a_delete_race_is_a_404_and_resurrects_nothing(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    shutil.rmtree(paths.model_dir(model))
    with patch.object(Catalogue, "exists", return_value=True):
        response = client.put(
            f"/api/v1/models/{model}/source",
            json={"source": "width = 7;\n", "force": True},
            headers=press(),
        )

    assert response.status_code == 404
    assert response.headers["content-type"].startswith("application/problem+json")
    assert response.json()["detail"] == f"no model named {model!r}"
    assert not paths.model_dir(model).exists()


def test_a_source_swap_racing_a_delete_is_a_404_and_resurrects_nothing(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    # The delete renames the model away between staging the new source and swapping it in.
    real_replace = os.replace

    def lose_the_race_then_replace(src: str, dst: object) -> None:
        paths.model_dir(model).rename(paths.tombstones / f"{model}.racing")
        real_replace(src, dst)  # type: ignore[arg-type]

    paths.tombstones.mkdir(parents=True, exist_ok=True)
    with patch("scadbuddy.library.catalogue.os.replace", lose_the_race_then_replace):
        response = client.put(
            f"/api/v1/models/{model}/source",
            json={"source": "width = 7;\n", "force": True},
            headers=press(),
        )

    assert response.status_code == 404
    assert response.json()["detail"] == f"no model named {model!r}"
    assert not paths.model_dir(model).exists()


def test_a_failed_cleanup_step_does_not_fail_a_completed_delete(
    client: TestClient, model: str, paths: DataPaths, caplog: pytest.LogCaptureFixture
) -> None:
    assert client.get(f"/api/v1/models/{model}/schema").status_code == 200
    schema_cache = paths.model_schema_cache(model)
    export = paths.model_revision_dir(model, "0" * 40)
    export.mkdir(parents=True)
    _output_row(client, model)
    real_unlink = Path.unlink

    def failing_unlink(self: Path, missing_ok: bool = False) -> None:
        if self == schema_cache:
            raise PermissionError("read-only")
        real_unlink(self, missing_ok=missing_ok)

    with patch.object(Path, "unlink", failing_unlink):
        response = client.delete(f"/api/v1/models/{model}", headers=press())

    assert response.status_code == 204
    assert [getattr(record, "path", None) for record in caplog.records if record.exc_info] == [
        str(schema_cache)
    ]
    assert schema_cache.exists()
    assert not paths.model_dir(model).exists()
    assert not (paths.model_revisions / model).exists()
    assert model not in _row_slugs(client)
    assert list(paths.tombstones.iterdir()) == []


def test_a_delete_is_a_revision_of_the_shared_history(client: TestClient) -> None:
    slug = _upload(client).json()["slug"]
    assert client.delete(f"/api/v1/models/{slug}", headers=press()).status_code == 204

    state = client.app.state.scadbuddy  # type: ignore[attr-defined]
    revisions = state.history.log(slug)
    assert [revision.message for revision in revisions] == [f"Delete {slug}", f"Add {slug}"]
    # The model's revisions stay in the history, and the delete touched only it.
    assert {change.path.split("/")[0] for change in revisions[0].files} == {slug}
    assert {change.status for change in revisions[0].files} == {"D"}


def test_a_create_whose_commit_fails_is_a_503_that_leaves_nothing(client: TestClient) -> None:
    # #2385: the create answered 201 with no commit, and every render of the model was
    # then a 409 `snapshot_unavailable` until its source was saved again.
    state = client.app.state.scadbuddy  # type: ignore[attr-defined]

    def fail(*_args: object) -> str | None:
        raise GitError("git commit failed: fatal: cannot lock ref 'HEAD'", "fatal: cannot lock ref")

    with patch.object(state.history, "_commit_locked", fail):
        response = _upload(client)

    assert response.status_code == 503, response.text
    assert "try again" in response.json()["detail"]
    # git's own words (paths on the volume, ref names) stay in the server's log.
    assert "cannot lock ref" not in response.text
    assert client.get("/api/v1/models/name-keychain").status_code == 404
    # Nothing held the slug: the same create goes through, with its revision.
    created = _upload(client)
    assert created.status_code == 201, created.text
    assert created.json()["version"] is not None


class _Handle:
    """A render's workflow handle that records the cancel and, as the real run does
    (`TemplatePipeline._settle_failed`), settles the row `cancelled` when ``settles``."""

    def __init__(self, cancelled: list[tuple[str, str | None]], settle: Callable[[], None] | None):
        self.cancelled = cancelled
        self.settle = settle
        self.workflow_id = ""
        self.run_id: str | None = None

    async def cancel(self, **_: object) -> None:
        self.cancelled.append((self.workflow_id, self.run_id))
        if self.settle is not None:
            self.settle()


def _plant_running(
    app: FastAPI,
    model: str,
    workflow_id: str = "render-planted",
    *,
    job_id: str = "a" * 32,
    kind: JobTableKind = "render",
) -> Job:
    projection = getattr(app.state, STATE_ATTR).projection
    job = Job(id=job_id, slug=model, created_at=datetime.now(UTC), kind=kind)
    projection.accept(job, workflow_id, workflow_id=workflow_id, run_id="r")
    assert projection.mark_started(job.id) is not None
    return job


def _cancels(
    app: FastAPI, monkeypatch: pytest.MonkeyPatch, settle: Callable[[], None] | None
) -> list[tuple[str, str | None]]:
    render = getattr(app.state, STATE_ATTR).render
    render.cancel_wait = 0.5
    cancelled: list[tuple[str, str | None]] = []

    def handle(workflow_id: str, *, run_id: str | None = None) -> _Handle:
        made = _Handle(cancelled, settle)
        made.workflow_id, made.run_id = workflow_id, run_id
        return made

    monkeypatch.setattr(render.client, "get_workflow_handle", handle)
    return cancelled


def test_deleting_a_model_cancels_its_render_in_progress_and_goes_ahead(
    app: FastAPI,
    client: TestClient,
    model: str,
    paths: DataPaths,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#2387: opening a model starts its preview render, so a delete from its own page
    met that render. A model that is going has no use for it: its workflow is
    cancelled, and once the row settles the model is deleted."""
    projection = getattr(app.state, STATE_ATTR).projection
    job = _plant_running(app, model)
    cancelled = _cancels(app, monkeypatch, lambda: projection.release_claim(job.id, slug=model))

    response = client.delete(f"/api/v1/models/{model}", headers=press())

    assert response.status_code == 204, response.text
    assert cancelled == [("render-planted", "r")]
    assert projection.read(job.id).state == "cancelled"
    assert not paths.model_source(model).is_file()


def test_a_render_that_does_not_settle_once_cancelled_still_refuses_the_delete(
    app: FastAPI,
    client: TestClient,
    model: str,
    paths: DataPaths,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    projection = getattr(app.state, STATE_ATTR).projection
    job = _plant_running(app, model)
    cancelled = _cancels(app, monkeypatch, None)

    response = client.delete(f"/api/v1/models/{model}", headers=press())

    assert response.status_code == 409
    assert response.headers["content-type"].startswith("application/problem+json")
    # Marked, so the delete dialog waits for the render and retries.
    assert response.json()["render_in_progress"] is True
    assert cancelled == [("render-planted", "r")]
    assert paths.model_source(model).is_file()

    job.state = "done"
    assert projection.finish(job)
    assert client.delete(f"/api/v1/models/{model}", headers=press()).status_code == 204


def test_a_real_render_a_delete_cancels_settles_in_time_and_the_model_goes(
    app: FastAPI,
    client: TestClient,
    model: str,
    paths: DataPaths,
    settings: Settings,
    tmp_path: Path,
) -> None:
    """#2387 on the app's own worker: the delete's `handle.cancel()` reaches a running
    render, whose run settles its row `cancelled` within the delete's wait."""
    started, release = tmp_path / "started", tmp_path / "release"
    set_fake_env(
        Path(settings.openscad).parent,
        "FAKE_HOLD",
        {"started": str(started), "release": str(release)},
    )
    try:
        accepted = client.post(f"/api/v1/models/{model}/render", json={"params": {"width": 12}})
        assert accepted.status_code == 202, accepted.text
        deadline = time.monotonic() + 30
        while not started.exists():
            assert time.monotonic() < deadline, "the render never started"
            time.sleep(0.05)

        response = client.delete(f"/api/v1/models/{model}", headers=press())

        assert response.status_code == 204, response.text
        job = client.get(f"/api/v1/jobs/{accepted.json()['job_id']}").json()
        assert job["status"] == "cancelled"
        assert not paths.model_source(model).is_file()
    finally:
        release.touch()


def test_a_delete_its_run_refuses_for_another_reason_cancels_nothing(
    app: FastAPI,
    client: TestClient,
    model: str,
    paths: DataPaths,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A duplicate made between the operation's check and its run refuses the delete
    there: the render the user still wants is left running."""
    state = getattr(app.state, STATE_ATTR)
    _plant_running(app, model)
    cancelled = _cancels(app, monkeypatch, None)
    asked: list[str] = []

    def duplicates_of(slug: str) -> list[str]:
        asked.append(slug)
        # None at the check, one by the time the run looks again.
        return [] if len(asked) == 1 else ["late-copy"]

    monkeypatch.setattr(state.catalogue, "duplicates_of", duplicates_of)

    response = client.delete(f"/api/v1/models/{model}", headers=press())

    assert response.status_code == 409, response.text
    assert response.json()["slugs"] == ["late-copy"]
    assert cancelled == []
    assert paths.model_source(model).is_file()


def test_deleting_a_model_cancels_its_arrange_and_a_render_started_meanwhile(
    app: FastAPI,
    client: TestClient,
    model: str,
    paths: DataPaths,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An arrange of the model's outputs is cancelled as a render is (the same
    pipeline settles both), and a render the still-open page starts while the delete
    waits is cancelled on the next look rather than waited out."""
    projection = getattr(app.state, STATE_ATTR).projection
    arrange = _plant_running(app, model, "arrange-planted", kind="arrange")
    late = Job(id="b" * 32, slug=model, created_at=datetime.now(UTC))
    settled: list[str] = []

    def settle() -> None:
        settled.append("x")
        if len(settled) == 1:
            # The arrange's cancel: it settles, and the page starts a new preview.
            projection.release_claim(arrange.id, slug=model)
            projection.accept(late, "render-late", workflow_id="render-late", run_id="r")
            assert projection.mark_started(late.id) is not None
        else:
            projection.release_claim(late.id, slug=model)

    cancelled = _cancels(app, monkeypatch, settle)

    response = client.delete(f"/api/v1/models/{model}", headers=press())

    assert response.status_code == 204, response.text
    assert cancelled == [("arrange-planted", "r"), ("render-late", "r")]
    assert not paths.model_source(model).is_file()


def test_a_real_arrange_a_delete_cancels_settles_in_time_and_the_model_goes(
    app: FastAPI,
    client: TestClient,
    paths: DataPaths,
    tmp_path: Path,
    pg_pool: PgPool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#3263: an arrange of the model's outputs, on the app's own worker, is held in
    its write step; the delete's `handle.cancel()` reaches it, and its run settles the
    row `cancelled` within the delete's wait, as a render's does."""
    _, meta, written = asyncio.run(saved_output(tmp_path, pg_pool))
    started, release = asyncio.Event(), tmp_path / "release"

    async def held(req: OutputRequest, *_: object, **__: object) -> NoReturn:
        started.set()
        while not release.exists():
            await asyncio.sleep(0.05)
        raise AssertionError("the arrange was released, not cancelled")

    monkeypatch.setattr(pipeline_activities, "build_output", held)
    try:
        accepted = client.post(
            "/api/v1/outputs/arrange",
            json={
                "objects": [{"output_id": meta.id, "part": written.manifest[0].part, "count": 3}]
            },
        )
        assert accepted.status_code == 202, accepted.text
        job_id = accepted.json()["id"]
        deadline = time.monotonic() + 30
        while not started.is_set():
            assert time.monotonic() < deadline, "the arrange never reached its write step"
            time.sleep(0.05)
        assert getattr(app.state, STATE_ATTR).projection.read(job_id).kind == "arrange"

        response = client.delete(f"/api/v1/models/{meta.slug}", headers=press())

        assert response.status_code == 204, response.text
        assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "cancelled"
        assert not paths.model_source(meta.slug).is_file()
    finally:
        release.touch()


def test_unknown_model_routes_answer_with_problem_details(client: TestClient) -> None:
    for path in ("", "/source", "/schema", "/thumbnail"):
        response = client.get(f"/api/v1/models/missing{path}")
        assert response.status_code == 404, path
        assert response.headers["content-type"] == "application/problem+json"
        assert response.json()["instance"] == f"/api/v1/models/missing{path}"


def test_a_slug_cannot_escape_the_data_directory(client: TestClient) -> None:
    assert client.get("/api/v1/models/..%2F..%2Fetc/source").status_code == 404
    assert client.get("/api/v1/models/Not_A_Slug").status_code == 422


def test_source_is_served_verbatim(client: TestClient, model: str, paths: DataPaths) -> None:
    response = client.get(f"/api/v1/models/{model}/source")
    assert response.status_code == 200
    assert response.text == paths.model_source(model).read_text(encoding="utf-8")
    assert response.headers["content-type"].startswith("text/plain")


def test_schema_is_cached_by_source_sha(client: TestClient, model: str, paths: DataPaths) -> None:
    first = client.get(f"/api/v1/models/{model}/schema").json()
    assert [p["name"] for p in first["parameters"]] == ["width", "label"]
    assert first["source_sha256"]

    # Rewriting the source must invalidate the cache rather than serve the old schema.
    paths.model_source(model).write_text("width = 1;\n// changed\n", encoding="utf-8")
    second = client.get(f"/api/v1/models/{model}/schema").json()
    assert second["source_sha256"] != first["source_sha256"]


def test_a_model_without_a_thumbnail_answers_404(client: TestClient, model: str) -> None:
    assert client.get(f"/api/v1/models/{model}/thumbnail").status_code == 404


def test_a_json_body_creates_a_model_from_pasted_source(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models",
        json={"name": "Name Keychain", "source": SOURCE, "tags": ["pasted"]},
        headers=press(),
    )
    assert response.status_code == 201
    body = response.json()
    assert (body["slug"], body["name"]) == ("name-keychain", "Name Keychain")
    assert body["tags"] == ["pasted"]
    assert client.get("/api/v1/models/name-keychain/source").text == SOURCE


def test_a_plain_text_paste_takes_its_name_from_the_header(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models",
        content=SOURCE.encode(),
        headers={
            **press(),
            "Content-Type": "text/plain; charset=utf-8",
            "X-Model-Name": "Pasted Thing",
        },
    )
    assert response.status_code == 201
    assert response.json()["slug"] == "pasted-thing"


def test_a_plain_text_paste_without_a_name_is_rejected(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models", content=SOURCE.encode(), headers={**press(), "Content-Type": "text/plain"}
    )
    assert response.status_code == 422
    assert "X-Model-Name" in response.json()["detail"]


def test_a_name_too_long_for_a_slug_is_rejected_and_nothing_saved(
    client: TestClient,
) -> None:
    response = client.post(
        "/api/v1/models", json={"name": "x" * 300, "source": SOURCE}, headers=press()
    )
    assert response.status_code == 422
    assert "longer than" in response.json()["detail"]
    assert client.get("/api/v1/models").json() == []


def test_an_upload_whose_filename_is_too_long_for_a_slug_is_rejected(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models",
        files={"file": ("x" * 300 + ".scad", SOURCE.encode(), "text/plain")},
        headers=press(),
    )
    assert response.status_code == 422


def test_a_name_that_yields_no_slug_is_rejected(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models", json={"name": "***", "source": SOURCE}, headers=press()
    )
    assert response.status_code == 422
    assert "slug" in response.json()["detail"]


def test_pasted_source_openscad_cannot_parse_is_rejected(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models", json={"name": "Broken", "source": "%%FAIL%%\n"}, headers=press()
    )
    assert response.status_code == 422
    body = response.json()
    assert body["log_tail"] == ["ERROR: Parser error: syntax error"]
    assert body["diagnostics"] == [
        {
            "severity": "error",
            "message": "Parser error: syntax error",
            "line": None,
            "file": None,
            "fix": None,
        }
    ]
    assert client.get("/api/v1/models/broken").status_code == 404


def test_force_saves_source_that_does_not_parse(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models",
        json={"name": "Broken", "source": "%%FAIL%%\n", "force": True},
        headers=press(),
    )
    assert response.status_code == 201
    assert client.get("/api/v1/models/broken/source").text == "%%FAIL%%\n"


def test_the_force_query_parameter_forces_a_json_paste(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models?force=true",
        json={"name": "Broken", "source": "%%FAIL%%\n"},
        headers=press(),
    )
    assert response.status_code == 201


@pytest.mark.parametrize("force", [False, True])
def test_a_nul_in_pasted_source_is_refused_even_when_forced(
    client: TestClient, model: str, force: bool
) -> None:
    source = "cube(1);\x00\n"
    created = client.post(
        "/api/v1/models", json={"name": "Blob", "source": source, "force": force}, headers=press()
    )
    assert created.status_code == 422
    assert "NUL" in created.json()["detail"]

    replaced = client.put(
        f"/api/v1/models/{model}/source", json={"source": source, "force": force}, headers=press()
    )
    assert replaced.status_code == 422


def test_a_refused_save_gives_a_missing_library_its_pin_fix(client: TestClient, model: str) -> None:
    """The save's refusal lists the check's diagnostics, and the missing library file
    among them says which library to pin (#8638)."""
    response = client.put(
        f"/api/v1/models/{model}/source",
        json={"source": "// %%NOBOSL2%% %%FAIL%%\n"},
        headers=press(),
    )

    assert response.status_code == 422, response.text
    warning, error = response.json()["diagnostics"]
    assert (warning["fix"]["name"], warning["fix"]["source"]) == ("BOSL2", "catalogue")
    assert error["fix"] is None


def test_pasting_over_an_existing_slug_conflicts(client: TestClient) -> None:
    assert _upload(client).status_code == 201
    response = client.post(
        "/api/v1/models", json={"name": "name keychain", "source": SOURCE}, headers=press()
    )
    assert response.status_code == 409


def test_a_multipart_post_without_a_file_is_rejected(client: TestClient) -> None:
    response = client.post("/api/v1/models", data={"name": "No File"}, headers=press())
    assert response.status_code == 422
    assert "file part" in response.json()["detail"]


def test_replacing_the_source_rederives_the_schema(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    assert client.get(f"/api/v1/models/{model}/schema").status_code == 200
    before = json.loads(paths.model_schema_cache(model).read_text())["schema"]["source_sha256"]

    replacement = 'width = 42;\nlabel = "new";\ncube(width);\n'
    response = client.put(
        f"/api/v1/models/{model}/source", json={"source": replacement}, headers=press()
    )
    assert response.status_code == 200
    assert response.json()["slug"] == model
    assert client.get(f"/api/v1/models/{model}/source").text == replacement

    after = json.loads(paths.model_schema_cache(model).read_text())["schema"]["source_sha256"]
    assert after == source_sha256(replacement)
    assert after != before


def test_replacing_the_source_keeps_the_metadata(client: TestClient, model: str) -> None:
    client.put(f"/api/v1/models/{model}/source", json={"source": "width = 1;\n"}, headers=press())
    assert client.get(f"/api/v1/models/{model}").json()["name"] == "Demo"


def test_a_replacement_that_does_not_parse_is_refused_unless_forced(
    client: TestClient, model: str
) -> None:
    original = client.get(f"/api/v1/models/{model}/source").text
    refused = client.put(
        f"/api/v1/models/{model}/source", json={"source": "%%FAIL%%\n"}, headers=press()
    )
    assert refused.status_code == 422
    assert client.get(f"/api/v1/models/{model}/source").text == original

    forced = client.put(
        f"/api/v1/models/{model}/source",
        json={"source": "%%FAIL%%\n", "force": True},
        headers=press(),
    )
    assert forced.status_code == 200
    assert client.get(f"/api/v1/models/{model}/source").text == "%%FAIL%%\n"


def test_the_force_query_parameter_forces_a_replacement(client: TestClient, model: str) -> None:
    """The same spelling `POST /models` takes, so a client forces both routes one way."""
    response = client.put(
        f"/api/v1/models/{model}/source?force=true", json={"source": "%%FAIL%%\n"}, headers=press()
    )
    assert response.status_code == 200
    assert client.get(f"/api/v1/models/{model}/source").text == "%%FAIL%%\n"


def test_replacing_the_source_of_a_model_that_is_not_there(client: TestClient) -> None:
    assert (
        client.put(
            "/api/v1/models/nope/source", json={"source": SOURCE}, headers=press()
        ).status_code
        == 404
    )


def test_the_check_endpoint_reports_diagnostics_without_saving_anything(
    client: TestClient,
) -> None:
    response = client.post("/api/v1/models/check", json={"source": "%%FAIL%%\n"})
    assert response.status_code == 200
    body = response.json()
    assert (body["ok"], body["checked"]) == (False, True)
    assert body["diagnostics"][0]["message"] == "Parser error: syntax error"
    assert client.get("/api/v1/models").json() == []


def test_the_check_endpoint_passes_source_that_parses(client: TestClient) -> None:
    body = client.post("/api/v1/models/check", json={"source": SOURCE}).json()
    assert (body["ok"], body["checked"], body["diagnostics"]) == (True, True, [])
    # The check derives the schema too, so a source that parses but yields no
    # customizer panel is caught here rather than after it is saved.
    assert body["parameters"] == 2


def test_a_plain_text_paste_that_is_not_utf8_is_rejected(client: TestClient) -> None:
    """The multipart branch has always answered 422 here; text/plain must match it."""
    response = client.post(
        "/api/v1/models",
        content=b"\xff\xfe cube(1);",
        headers={**press(), "Content-Type": "text/plain", "X-Model-Name": "Bad Bytes"},
    )
    assert response.status_code == 422
    assert response.headers["content-type"] == "application/problem+json"
    assert "UTF-8" in response.json()["detail"]


def test_a_plain_text_paste_with_a_nul_byte_is_rejected(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models",
        content=b"cube(1);\x00",
        headers={**press(), "Content-Type": "text/plain", "X-Model-Name": "Binary"},
    )
    assert response.status_code == 422
    assert "binary" in response.json()["detail"]


def test_a_body_that_is_not_json_is_rejected(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models",
        content=b"{not json",
        headers={**press(), "Content-Type": "application/json"},
    )
    assert response.status_code == 422
    assert response.headers["content-type"] == "application/problem+json"
    assert "JSON" in response.json()["detail"]


def test_an_empty_json_body_is_rejected(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models", content=b"", headers={**press(), "Content-Type": "application/json"}
    )
    assert response.status_code == 422


def test_a_json_body_of_the_wrong_shape_is_rejected(client: TestClient) -> None:
    response = client.post("/api/v1/models", json=["not", "an", "object"], headers=press())
    assert response.status_code == 422


def test_a_json_body_missing_its_source_is_rejected_like_any_other_body(
    client: TestClient,
) -> None:
    response = client.post("/api/v1/models", json={"name": "No Source"}, headers=press())
    assert response.status_code == 422
    body = response.json()
    assert body["errors"][0]["loc"] == ["body", "source"]


def _openscad_runs(log: Path) -> int:
    """Runs the fake openscad logged, less the worker's `--version` probe at start."""
    if not log.exists():
        return 0
    return sum(line != "--version" for line in log.read_text(encoding="utf-8").splitlines())


def test_replacing_the_source_runs_openscad_once(
    client: TestClient, model: str, tmp_path: Path
) -> None:
    """Deriving the schema IS the check, so a save must not pay for two subprocesses."""
    log = tmp_path / "invocations.log"
    set_fake_env(tmp_path, "FAKE_OPENSCAD_LOG", str(log))

    replacement = 'width = 3;\nlabel = "x";\n'
    put = client.put(
        f"/api/v1/models/{model}/source", json={"source": replacement}, headers=press()
    )
    assert put.status_code == 200
    assert _openscad_runs(log) == 1

    # And the schema the check derived was kept, so opening the customizer adds none.
    assert client.get(f"/api/v1/models/{model}/schema").status_code == 200
    assert _openscad_runs(log) == 1


def test_a_pasted_model_opens_without_deriving_its_schema_again(
    client: TestClient, tmp_path: Path
) -> None:
    log = tmp_path / "invocations.log"
    set_fake_env(tmp_path, "FAKE_OPENSCAD_LOG", str(log))

    created = client.post(
        "/api/v1/models", json={"name": "Pasted", "source": SOURCE}, headers=press()
    )
    assert created.status_code == 201
    assert client.get("/api/v1/models/pasted/schema").status_code == 200
    assert _openscad_runs(log) == 1


def test_a_text_content_type_other_than_plain_is_not_a_paste(client: TestClient) -> None:
    """`text/*` at large is a wider contract than the route documents."""
    response = client.post(
        "/api/v1/models",
        content=b"<html>not openscad</html>",
        headers={**press(), "Content-Type": "text/html", "X-Model-Name": "Sneaky"},
    )
    assert response.status_code == 415
    assert "text/plain" in response.json()["detail"]
    assert client.get("/api/v1/models").json() == []


def test_a_body_with_no_content_type_at_all_is_refused(client: TestClient) -> None:
    response = client.post("/api/v1/models", content=b"cube(1);", headers=press())
    assert response.status_code == 415


def test_the_schema_of_a_forced_save_answers_a_problem_not_a_crash(client: TestClient) -> None:
    """`force` is the first way unparseable source can reach the catalogue, and the UI
    goes straight to the customizer after one."""
    forced = client.post(
        "/api/v1/models",
        json={"name": "Broken", "source": "%%FAIL%%\n", "force": True},
        headers=press(),
    )
    assert forced.status_code == 201

    response = client.get("/api/v1/models/broken/schema")
    assert response.status_code == 422
    assert response.headers["content-type"] == "application/problem+json"
    body = response.json()
    assert "schema" in body["detail"]
    assert body["log_tail"] == ["ERROR: Parser error: syntax error"]


def test_a_refusal_says_when_it_was_a_timeout(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`timed_out` has to survive the save path, or the editor blames the syntax."""

    async def timing_out(*args: object, **kwargs: object) -> ProcessOutput:
        raise RenderTimeoutError("openscad timed out after 120s", ["Compiling design..."])

    monkeypatch.setattr("scadbuddy.library.scad.run_openscad", timing_out)

    response = client.put(
        f"/api/v1/models/{model}/source", json={"source": "cube(1);\n"}, headers=press()
    )
    assert response.status_code == 422
    body = response.json()
    assert body["timed_out"] is True
    assert "timed out" in body["detail"]


def test_replacing_the_source_swaps_the_file_rather_than_truncating_it(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """A render may have the old file open; the replacement must not be seen half-written."""
    source_path = paths.model_source(model)
    before = source_path.stat().st_ino

    replacement = "width = 7;\n"
    assert (
        client.put(
            f"/api/v1/models/{model}/source", json={"source": replacement}, headers=press()
        ).status_code
        == 200
    )

    assert source_path.read_text(encoding="utf-8") == replacement
    assert source_path.stat().st_ino != before
    assert sorted(p.name for p in paths.model_dir(model).iterdir()) == ["model.json", "model.scad"]


def test_the_schema_of_an_unusable_export_is_a_problem_not_a_crash(client: TestClient) -> None:
    """The same failure `inspect_source` reports as a diagnostic must not become a 500
    when the read path hits it — which `force` makes reachable."""
    created = client.post(
        "/api/v1/models",
        json={"name": "Odd Export", "source": "%%BADPARAM%%\n", "force": True},
        headers=press(),
    )
    assert created.status_code == 201

    response = client.get("/api/v1/models/odd-export/schema")
    assert response.status_code == 422
    assert response.headers["content-type"] == "application/problem+json"
    assert "schema" in response.json()["detail"]


def test_an_unusable_export_is_refused_at_save_time_without_force(client: TestClient) -> None:
    response = client.post(
        "/api/v1/models", json={"name": "Odd Export", "source": "%%BADPARAM%%\n"}, headers=press()
    )
    assert response.status_code == 422
    assert "could not be derived" in response.json()["diagnostics"][0]["message"]


def test_a_source_too_large_to_be_a_model_is_refused_before_openscad_runs(
    client: TestClient, model: str, tmp_path: Path
) -> None:
    """The check runs one OpenSCAD at a time, so a body nobody could have typed is a
    way to hold that permit — it has to be refused on shape, before it is spent."""
    log = tmp_path / "invocations.log"
    set_fake_env(tmp_path, "FAKE_OPENSCAD_LOG", str(log))
    huge = "x" * (MAX_SOURCE_CHARS + 1)

    checked = client.post("/api/v1/models/check", json={"source": huge})
    assert checked.status_code == 422

    created = client.post("/api/v1/models", json={"name": "Huge", "source": huge}, headers=press())
    assert created.status_code == 422

    replaced = client.put(f"/api/v1/models/{model}/source", json={"source": huge}, headers=press())
    assert replaced.status_code == 422

    assert _openscad_runs(log) == 0, "openscad ran for a body that was refused on shape"


def test_a_text_plain_paste_is_capped_the_same_way(client: TestClient) -> None:
    """The bare-source branch never sees the pydantic model, so its cap is its own."""
    response = client.post(
        "/api/v1/models",
        content="y" * (MAX_SOURCE_CHARS + 1),
        headers={**press(), "Content-Type": "text/plain", "X-Model-Name": "Huge Text"},
    )
    assert response.status_code == 422
    assert "too large" in response.json()["detail"]


def _declare_pipeline(paths: DataPaths, slug: str, declaration: object, source: str | None) -> None:
    meta = json.loads(paths.model_meta(slug).read_text(encoding="utf-8"))
    paths.model_meta(slug).write_text(
        json.dumps({**meta, "pipeline": declaration}), encoding="utf-8"
    )
    if source is not None:
        (paths.model_dir(slug) / "pipeline").mkdir(exist_ok=True)
        (paths.model_dir(slug) / "pipeline" / "p.py").write_text(source, encoding="utf-8")


def test_a_template_shows_its_pipelines_inputs_version(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    _declare_pipeline(paths, model, {"module": "pipeline/p.py", "api": 1}, "INPUTS_VERSION = 2\n")
    body = client.get(f"/api/v1/models/{model}").json()
    assert body["inputs_version"] == 2
    assert body["pipeline"] == {
        "module": "pipeline/p.py",
        "api": 1,
        "inputs": None,
        "sets_params": [],
    }
    assert body["pipeline_error"] is None


def test_a_malformed_pipeline_declaration_shows_its_error(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    _declare_pipeline(paths, model, {"module": "../p.py", "api": 1}, None)
    sync_template_rows(client)
    detail = client.get(f"/api/v1/models/{model}").json()
    assert detail["pipeline"] is None and "module" in detail["pipeline_error"]
    [listed] = [row for row in client.get("/api/v1/models").json() if row["slug"] == model]
    assert listed["pipeline_error"] == detail["pipeline_error"]


def test_a_pipeline_the_parser_chokes_on_never_breaks_the_listing(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """ast.parse raises MemoryError on this (measured); the API only parses template code."""
    other = paths.model_dir("other")
    other.mkdir(parents=True)
    paths.model_source("other").write_text("cube();\n", encoding="utf-8")
    paths.model_meta("other").write_text(json.dumps({"name": "Other"}), encoding="utf-8")
    _declare_pipeline(paths, model, {"module": "pipeline/p.py", "api": 1}, "-" * 200_000 + "1")
    sync_template_rows(client)
    listing = client.get("/api/v1/models")
    assert listing.status_code == 200
    assert {row["slug"] for row in listing.json()} >= {model, "other"}
    detail = client.get(f"/api/v1/models/{model}")
    assert detail.status_code == 200 and detail.json()["inputs_version"] == 0


def test_the_hook_is_attached_after_the_migrations(client: TestClient) -> None:
    """#7317, plan decision 2: the history writes template rows once the migrations
    have made the table, and the catalogue shares the same hook."""
    state = client.app.state.scadbuddy  # type: ignore[attr-defined]
    refresh = state.catalogue.refresh
    assert refresh is not None
    assert state.history.template_rows is refresh

    state.catalogue.create("rowed", "cube(1);\n", ModelMeta(name="Rowed"))

    row = refresh.rows.get("rowed")
    assert row is not None and row.name == "Rowed"
    assert row.version == state.history.last_commit("rowed")
