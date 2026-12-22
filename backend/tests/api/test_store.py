from __future__ import annotations

import dataclasses
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, NoReturn, cast

import pytest
from fastapi.testclient import TestClient

from scadbuddy import main
from scadbuddy.api import store as api_store
from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.core.config import Config
from scadbuddy.core.settings import Settings
from scadbuddy.library.outputs import OutputStoreUnusableError
from scadbuddy.library.settings_store import StoreNotReadyError
from scadbuddy.store import factory
from scadbuddy.store.content import ContentStore, StoreUsage
from scadbuddy.store.factory import StoreBundle, build_store, store_usage
from scadbuddy.store.index import BlobIndex, Pool
from scadbuddy.store.local import LocalContentBackend


def test_store_usage_reports_the_local_backend(client: TestClient) -> None:
    body = client.get("/api/v1/store/usage").json()
    assert body["backend"] == "local"
    assert {"count", "bytes", "max_count", "max_total_bytes", "by_kind"} <= set(body)


def test_store_usage_waits_for_the_first_walk_and_answers_its_value(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11395: there is no value until the first walk ends, so the route waits for it."""
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    walking, no_value, release = threading.Event(), threading.Event(), threading.Event()
    walks = [0]

    def slow_walk(_bundle: object, _config: Config) -> StoreUsage:
        walks[0] += 1
        walking.set()
        assert release.wait(10)
        return StoreUsage(
            backend="local", count=walks[0], bytes=0, max_count=0, max_total_bytes=0, by_kind={}
        )

    def watched(bundle: StoreBundle, config: Config, *, max_age: float) -> StoreUsage | None:
        usage = store_usage(bundle, config, max_age=max_age)
        if usage is None:
            no_value.set()
        return usage

    monkeypatch.setattr(state.store, "last_usage", None)
    monkeypatch.setattr(factory, "_walk_usage", slow_walk)
    monkeypatch.setattr(api_store, "store_usage", watched)
    with ThreadPoolExecutor(2) as threads:
        try:
            first = threads.submit(store_usage, state.store, state.config, max_age=60)
            assert walking.wait(10)
            answer = threads.submit(client.get, "/api/v1/store/usage")
            assert no_value.wait(10)
            assert not answer.done()
        finally:
            release.set()
        first.result(10)
        response = answer.result(10)
    assert response.status_code == 200, response.text
    assert response.json()["count"] == 1  # the first walk's value
    assert walks[0] == 1


def test_healthz_says_where_blobs_live(client: TestClient) -> None:
    store = client.get("/healthz").json()["store"]
    assert store == {
        "backend": "local",
        "configured_backend": "local",
        "multi_worker": False,
        "settings_current": True,
    }


def test_a_refused_store_closes_the_settings_pool(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    def refuse(**_: object) -> NoReturn:
        raise StoreNotReadyError("refused")

    monkeypatch.setattr(main, "build_store", refuse)
    app = main.create_app(settings)
    with pytest.raises(StoreNotReadyError), TestClient(app):
        pass
    assert getattr(app.state, STATE_ATTR).settings_store.pool.closed


def test_a_start_that_fails_after_the_store_is_built_closes_it(
    settings: Settings, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Between the store's construction and the shutdown `try`, a failure (here the
    render service's start) still releases the store and the settings pool."""
    closed: list[str] = []
    build = main.build_store  # type: ignore[attr-defined]

    def built(**kwargs: Any) -> StoreBundle:
        bundle = build(**kwargs)
        close = bundle.aclose

        async def aclose() -> None:
            closed.append("store")
            await close()

        monkeypatch.setattr(bundle, "aclose", aclose)
        return bundle

    async def refuse(_state: object) -> NoReturn:
        raise RuntimeError("the render service did not start")

    monkeypatch.setattr(main, "build_store", built)
    monkeypatch.setattr(main, "_start_render", refuse)
    app = main.create_app(settings)
    with pytest.raises(RuntimeError, match="did not start"), TestClient(app):
        pass
    assert closed == ["store"]
    assert getattr(app.state, STATE_ATTR).settings_store.pool.closed


def test_healthz_is_degraded_not_failed_while_the_settings_cannot_be_read(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    def down(*_: object) -> NoReturn:
        raise OSError("connection refused")

    monkeypatch.setattr("scadbuddy.store.bambuddy.load_render_store_settings", down)
    getattr(client.app.state, STATE_ATTR).store.source.invalidate()  # type: ignore[attr-defined]
    # The re-read runs behind the probe (#6354): the first answer is the last good one,
    # and a later one says the re-read failed.
    first = client.get("/healthz")
    assert first.status_code == 200
    deadline = time.monotonic() + 10
    while (response := client.get("/healthz")).json()["status"] != "degraded":
        assert time.monotonic() < deadline, response.text
        time.sleep(0.05)
    assert response.status_code == 200
    assert response.json()["store"]["settings_current"] is False


def test_healthz_never_waits_for_a_settings_read(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#6354: a liveness probe has 5 s; a settings read that hangs (a full default
    executor, an empty database pool) must not hold its answer."""
    release = threading.Event()

    def hung(*_: object) -> NoReturn:
        release.wait(10)
        raise OSError("connection refused")

    monkeypatch.setattr("scadbuddy.store.bambuddy.load_render_store_settings", hung)
    getattr(client.app.state, STATE_ATTR).store.source.invalidate()  # type: ignore[attr-defined]
    try:
        for _ in range(3):
            started = time.monotonic()
            assert client.get("/healthz").status_code == 200
            assert time.monotonic() - started < 2
    finally:
        release.set()


def test_start_on_bambuddy_store_refuses(
    settings: Settings, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The outputs live only in the blob store (#7257): a `bambuddy` store, whose content
    store holds none (spec 6.4), stops the start, and the start closes it first."""
    closed: list[bool] = []

    def on_bambuddy(**kwargs: object) -> StoreBundle:
        bundle = build_store(**kwargs)  # type: ignore[arg-type]
        backend = LocalContentBackend(tmp_path / "bambuddy")
        backend.backend = "bambuddy"
        content = ContentStore(backend, BlobIndex(cast(Pool, None)))
        aclose = content.aclose

        async def counted() -> None:
            closed.append(True)
            await aclose()

        content.aclose = counted  # type: ignore[method-assign]
        return dataclasses.replace(bundle, backend="bambuddy", content=content)

    monkeypatch.setattr(main, "build_store", on_bambuddy)
    app = main.create_app(settings)
    with pytest.raises(OutputStoreUnusableError, match="bambuddy store"), TestClient(app):
        pass
    assert closed == [True]
