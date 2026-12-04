"""#9626: a saved store setting applies in a running process, with no restart."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from pathlib import Path
from typing import Any, cast

from scadbuddy.core.config import Config
from scadbuddy.library.settings_store import RenderStoreSettings, S3Settings
from scadbuddy.store.bambuddy import StoreSettingsSource
from scadbuddy.store.cache import CachedBlobStore
from scadbuddy.store.content import ContentStore
from scadbuddy.store.factory import StoreBundle, apply_saved_caps
from scadbuddy.store.local import LocalBlobStore
from scadbuddy.store.s3 import S3ContentBackend

#: Never contacted: opening a client makes no connection.
S3 = S3Settings(
    endpoint="http://127.0.0.1:1",
    bucket="b",
    prefix="p",
    access_key_id="a",
    secret_access_key="s",
)


class Reads(StoreSettingsSource):
    """A source that answers its reads in turn, re-read on every call."""

    def __init__(self, *reads: RenderStoreSettings) -> None:
        super().__init__(ttl=0)
        self.reads = list(reads)

    async def _read(self) -> RenderStoreSettings:
        return self.reads.pop(0)


async def test_a_new_key_pair_opens_a_new_client_for_the_next_request() -> None:
    backend = S3ContentBackend(S3)
    try:
        before = await backend.client()
        rotated = S3.model_copy(update={"access_key_id": "a2", "secret_access_key": "s2"})
        assert await backend.rekey(rotated) is True
        assert backend.settings == rotated
        after = await backend.client()
        assert after is not before
        # The same settings again keep the client.
        assert await backend.rekey(rotated) is True
        assert await backend.client() is after
    finally:
        await backend.aclose()


class CountingSession:
    """A session whose clients only count how many are open."""

    def __init__(self) -> None:
        self.open = 0
        self.made = 0

    def create_client(self, *args: object, **kwargs: object) -> AbstractAsyncContextManager[object]:
        @asynccontextmanager
        async def client() -> AsyncIterator[object]:
            self.open += 1
            self.made += 1
            try:
                yield object()
            finally:
                self.open -= 1

        return client()


async def test_a_rekey_closes_the_client_it_replaced() -> None:
    """#9668: each key rotation kept one more open client until the process stopped."""
    backend = S3ContentBackend(S3)
    session = CountingSession()
    backend._session = cast(Any, session)
    try:
        for n in range(3):
            await backend.client()
            assert await backend.rekey(S3.model_copy(update={"access_key_id": f"k{n}"}))
        await backend.client()
        assert (session.made, session.open) == (4, 1)
    finally:
        await backend.aclose()
    assert session.open == 0


async def test_a_request_in_flight_keeps_its_client_until_it_ends() -> None:
    backend = S3ContentBackend(S3)
    session = CountingSession()
    backend._session = cast(Any, session)
    try:
        async with backend._lease() as held:
            assert await backend.rekey(S3.model_copy(update={"access_key_id": "k2"}))
            assert await backend.client() is not held
            assert session.open == 2
        assert session.open == 1
        # A second rekey with nothing in flight closes the newer one at once.
        assert await backend.rekey(S3.model_copy(update={"access_key_id": "k3"}))
        assert session.open == 0
    finally:
        await backend.aclose()


async def test_the_addressing_style_follows_the_settings() -> None:
    backend = S3ContentBackend(S3)
    try:
        assert await backend.rekey(S3.model_copy(update={"path_style": False})) is True
        assert backend.config.s3 == {"addressing_style": "auto"}  # type: ignore[attr-defined]
    finally:
        await backend.aclose()


async def test_a_new_bucket_or_prefix_is_not_taken() -> None:
    """They name where every indexed object is: a change is a store move."""
    backend = S3ContentBackend(S3)
    try:
        client = await backend.client()
        for moved in ({"bucket": "other"}, {"prefix": "other"}):
            assert await backend.rekey(S3.model_copy(update=moved)) is False
        assert backend.settings == S3
        assert await backend.client() is client
    finally:
        await backend.aclose()


async def test_a_listener_hears_each_read_that_differs() -> None:
    first = RenderStoreSettings(store_max_count=1)
    second = RenderStoreSettings(store_max_count=2)
    source = Reads(first, first, second, second)
    heard: list[RenderStoreSettings] = []

    async def listen(current: RenderStoreSettings) -> None:
        heard.append(current)

    source.on_change(listen)
    for _ in range(4):
        await source.current()
    assert heard == [second]


async def test_a_listener_that_raises_leaves_the_read_in_place() -> None:
    second = RenderStoreSettings(store_max_count=2)
    source = Reads(RenderStoreSettings(), second)

    async def broken(_: RenderStoreSettings) -> None:
        raise RuntimeError("boom")

    source.on_change(broken)
    await source.current()
    assert await source.current() == second


def test_a_saved_cap_beats_the_workers_own_and_none_saved_keeps_it(tmp_path: Path) -> None:
    """A render worker's caps: the value saved in Settings, else its own environment's."""
    config = Config(
        data_dir=tmp_path,
        store_max_total_bytes=10,
        store_max_count=20,
        worker_cache_max_bytes=30,
    )
    content = ContentStore(S3ContentBackend(S3), cast(Any, None))
    blobs = CachedBlobStore(LocalBlobStore(tmp_path), content, max_bytes=0, min_age=0)
    bundle = StoreBundle("s3", blobs, content, None, None, None, Reads())
    apply_saved_caps(
        bundle,
        config,
        RenderStoreSettings(
            store_max_total_bytes=250 << 30, store_max_count=7, worker_cache_max_bytes=1 << 20
        ),
    )
    assert (content.max_total_bytes, content.max_count, blobs.max_bytes) == (250 << 30, 7, 1 << 20)
    apply_saved_caps(bundle, config, RenderStoreSettings())
    assert (content.max_total_bytes, content.max_count, blobs.max_bytes) == (10, 20, 30)
