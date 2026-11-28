"""Every deployed build's frontend assets in the blob store (#8684).

During a rollout old and new pods serve behind one Service, so a page of one build asks a
pod of the other for its lazy chunks. Each start keeps its build's assets in the store,
and a pod serves a chunk its image lacks from there; the storefront edge asks the API.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

from scadbuddy.api import crud_storefront
from scadbuddy.api.deps import AppState
from scadbuddy.api.static import IMMUTABLE, SPAStaticFiles
from scadbuddy.core.problems import ApiError, install_problem_handlers
from scadbuddy.store import frontend_assets
from scadbuddy.store.content import ContentStore
from scadbuddy.store.frontend_assets import KIND, RETENTION, SharedAssets, build_of, publish
from scadbuddy.store.index import Pool
from tests.support.store import local_content

pytestmark = pytest.mark.requires_postgres


def bundle(root: Path, *assets: str, storefront: tuple[str, ...] = ()) -> Path:
    """A built bundle: ``assets/`` holds ``assets`` (each file's text names it), and the
    manifest's storefront entry loads ``storefront``."""
    (root / "assets").mkdir(parents=True)
    (root / "index.html").write_text(f"<!doctype html><title>{root.name}</title>", "utf-8")
    for name in assets:
        (root / "assets" / name).write_text(f"export const name = {name!r}", "utf-8")
    entry = {
        "file": f"assets/{storefront[0]}" if storefront else "",
        "imports": [f"_{name}" for name in storefront[1:]],
    }
    manifest: dict[str, Any] = {"storefront.html": entry}
    manifest.update({f"_{name}": {"file": f"assets/{name}"} for name in storefront[1:]})
    (root / ".vite").mkdir()
    (root / ".vite" / "manifest.json").write_text(json.dumps(manifest), "utf-8")
    return root


@pytest.fixture
def content(tmp_path: Path, pool: Pool) -> ContentStore:
    return local_content(tmp_path / "store", pool)


async def pod(root: Path, content: ContentStore, cache: Path) -> SharedAssets:
    """One API pod's start: it keeps its build in the store, then finds the others'."""
    await publish(root, content)
    shared = SharedAssets(root, cache)
    shared.attach(content)
    return shared


async def test_during_a_rollout_each_build_finds_the_others_chunks(
    tmp_path: Path, content: ContentStore
) -> None:
    old = await pod(
        bundle(tmp_path / "old", "OrderPage-old111.js", "vendor-same.js"), content, tmp_path / "c1"
    )
    new = await pod(
        bundle(tmp_path / "new", "OrderPage-new222.js", "vendor-same.js"), content, tmp_path / "c2"
    )
    for shared in (old, new):
        for name in ("OrderPage-old111.js", "OrderPage-new222.js", "vendor-same.js"):
            found = await shared.path(name)
            assert found is not None, name
            assert found.read_text("utf-8") == f"export const name = {name!r}"
    assert await new.path("Preview-nobuild.js") is None


async def test_the_spa_mount_serves_another_builds_chunk(
    tmp_path: Path, content: ContentStore
) -> None:
    await publish(bundle(tmp_path / "old", "OrderPage-old111.js"), content)
    new_root = bundle(tmp_path / "new", "OrderPage-new222.js")
    shared = await pod(new_root, content, tmp_path / "cache")
    app = FastAPI()
    install_problem_handlers(app)
    app.mount("/", SPAStaticFiles(new_root, shared=shared), name="frontend")
    client = TestClient(app)
    response = client.get("/assets/OrderPage-old111.js")
    assert response.status_code == 200
    assert response.headers["cache-control"] == IMMUTABLE
    assert response.headers["content-type"].startswith("text/javascript")
    etag = response.headers["etag"]
    again = client.get("/assets/OrderPage-old111.js", headers={"if-none-match": etag})
    assert again.status_code == 304
    assert client.get("/assets/Preview-nobuild.js").status_code == 404


async def test_the_storefront_gets_only_a_builds_storefront_chunks(
    tmp_path: Path, content: ContentStore
) -> None:
    """The public host never serves a back-office chunk, of any build."""
    await publish(
        bundle(
            tmp_path / "old",
            "storefront-old.js",
            "shared-old.js",
            "OrderPage-old.js",
            storefront=("storefront-old.js", "shared-old.js"),
        ),
        content,
    )
    shared = await pod(
        bundle(tmp_path / "new", "storefront-new.js", storefront=("storefront-new.js",)),
        content,
        tmp_path / "cache",
    )
    assert await shared.path("storefront-old.js", storefront=True) is not None
    assert await shared.path("shared-old.js", storefront=True) is not None
    assert await shared.path("storefront-new.js", storefront=True) is not None
    assert await shared.path("OrderPage-old.js", storefront=True) is None
    assert await shared.path("OrderPage-old.js") is not None


async def test_the_edges_route_answers_only_storefront_chunks(
    tmp_path: Path, content: ContentStore
) -> None:
    await publish(
        bundle(
            tmp_path / "old",
            "storefront-old.js",
            "OrderPage-old.js",
            storefront=("storefront-old.js",),
        ),
        content,
    )
    shared = await pod(bundle(tmp_path / "new", "x.js"), content, tmp_path / "cache")
    state = cast(AppState, SimpleNamespace(frontend_assets=shared))
    answer = await crud_storefront.asset_route("storefront-old.js", state)
    assert answer.headers["cache-control"] == IMMUTABLE
    with pytest.raises(ApiError) as refused:
        await crud_storefront.asset_route("OrderPage-old.js", state)
    assert refused.value.status == 404


async def test_a_second_start_of_a_build_touches_it_and_stores_nothing_new(
    tmp_path: Path, content: ContentStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = bundle(tmp_path / "dist", "a-1.js")
    await publish(root, content)
    puts = 0
    put = content.put

    async def counting(*args: Any, **kwargs: Any) -> Any:
        nonlocal puts
        puts += 1
        return await put(*args, **kwargs)

    monkeypatch.setattr(content, "put", counting)
    await publish(root, content)
    assert puts == 0


async def test_a_build_no_start_touched_for_the_retention_goes(
    tmp_path: Path, content: ContentStore, pool: Pool
) -> None:
    old = build_of(bundle(tmp_path / "old", "a-1.js"))
    await publish(tmp_path / "old", content)
    await publish(bundle(tmp_path / "recent", "b-1.js"), content)
    assert old is not None
    with pool.connection() as conn:
        conn.execute(
            "UPDATE store_blobs SET touched_at = now() - %s WHERE key = %s",
            (RETENTION + RETENTION / 30, old.key),
        )
    shared = await pod(bundle(tmp_path / "new", "c-1.js"), content, tmp_path / "cache")
    kept = {stat.key for stat in content.index.stats([KIND], backend=content.name)}
    assert old.key not in kept
    assert len(kept) == 2
    assert await shared.path("a-1.js") is None
    assert await shared.path("b-1.js") is not None


async def test_the_cache_drops_a_build_the_store_no_longer_holds(
    tmp_path: Path, content: ContentStore
) -> None:
    await publish(bundle(tmp_path / "old", "a-1.js"), content)
    cache = tmp_path / "cache"
    shared = await pod(bundle(tmp_path / "new", "b-1.js"), content, cache)
    assert await shared.path("a-1.js") is not None
    old = build_of(tmp_path / "old")
    assert old is not None and (cache / old.key).is_dir()
    await content.delete(old.key)
    await shared.prune_cache()
    assert not (cache / old.key).exists()


async def test_a_failed_publish_never_stops_the_start(
    tmp_path: Path, content: ContentStore, monkeypatch: pytest.MonkeyPatch, caplog: Any
) -> None:
    async def refused(*args: Any, **kwargs: Any) -> Any:
        raise OSError("the store is down")

    monkeypatch.setattr(content, "put", refused)
    with caplog.at_level(logging.WARNING, logger=frontend_assets.__name__):
        await publish(bundle(tmp_path / "dist", "a-1.js"), content)
    assert "could not keep this build's assets" in caplog.text


async def test_a_name_that_is_no_asset_name_is_never_looked_up(
    tmp_path: Path, content: ContentStore
) -> None:
    shared = await pod(bundle(tmp_path / "dist", "a-1.js"), content, tmp_path / "cache")
    for name in ("../index.html", ".blob-sha256", "a/b.js", ""):
        assert await shared.path(name) is None
