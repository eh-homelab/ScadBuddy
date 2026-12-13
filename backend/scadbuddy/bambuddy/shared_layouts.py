"""A print worker's layouts in the blob store, for every print worker (#10278): `ApiLayouts`,
the `layout_child.SharedLayouts` of `worker.run_print_worker`.

A worker keeps its last layouts as files of its own process (`layout_child.py`
`KEPT_BYTES`). A print's plan that reaches another worker than its preview's would lay the
file out again, so each layout is also kept in the blob store, under its `layout_key`, and
a worker reads it from there before it starts a child.

The worker holds no key of the store and its pod reaches the API, not the store
(`tools/go/core/internal/blobstore` `LayoutCallers` names the source), so the bytes go
through core's area ``blobs`` (`layouts.go` there) with the worker's own service
credential, whose scopes hold ``crud.blobs`` (`auth/service_credentials.py` `SCOPES`):

- Keep: ``PUT …/blobs/layouts/{key}`` with the bytes as its body and their SHA-256 in
  `SHA256_HEADER`. Core checks the body against it, stores the bytes as a blob of kind
  ``layout`` and indexes it under the key. Sent again it stores the same object and row, so two
  workers that keep one layout at once both succeed.
- Find: ``GET …/blobs/layouts/{key}`` answers the bytes, with their SHA-256 in
  `SHA256_HEADER`. They go to a file as they arrive and are hashed on the way: a file that
  is not that SHA-256 and the answer's length is dropped, and the worker lays the file out
  itself.
- A layout that is the file as found is kept as `SAME_MARK`, and its bytes are not read.

Nothing holds a layout in ``blob_refs``. A find marks its row as wanted, and the content
sweep (`store/content.py` `sweep_content`, `SWEPT_KINDS`) removes a layout that no worker
read for the sweep's grace.

The store is a second copy, not a need: `ApiLayouts` raises nothing but a cancel
(`tests/bambuddy/test_shared_layouts.py`, the tests of a layout that cannot be kept or
read). A layout it cannot find, read or keep is one the worker lays out itself, as with no
store. After an API that did not answer or refused, it asks nothing for `HOLD_S`, so an API
or a store that is away costs a print one short wait and not one for each layout. A keep
that core answered 503 ``store_busy`` on every try (no slot came free for it) holds nothing
off. One that core could not spool (503 ``spool_unavailable``) is not sent again, and
holds off as an API that did not answer does.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from pathlib import Path
from typing import BinaryIO, Final

import httpx

from scadbuddy.crud.client import (
    CrudClient,
    CrudRefusedError,
    CrudStream,
    CrudUnavailableError,
    Upload,
)
from scadbuddy.crud.wire import PREFIX

logger = logging.getLogger(__name__)

BASE: Final = f"/api/v1{PREFIX}/blobs"
#: The header that names a layout's SHA-256 (`blobstore.LayoutSHA256Header`).
SHA256_HEADER: Final = "X-Layout-Sha256"
MEDIA_TYPE: Final = "application/octet-stream"
#: What is kept for a layout that is the file as found. No 3MF is these bytes: a 3MF is
#: a zip, which starts with ``PK``.
SAME_MARK: Final = b"scadbuddy layout: the file as found\n"
SAME_SHA256: Final = hashlib.sha256(SAME_MARK).hexdigest()
#: The most bytes of a layout that is kept (core's `blobstore` `layoutMax`). A larger one
#: stays this worker's own.
MAX_BYTES: Final = 64 << 20
#: How long a find is tried again after a missing route, a 5xx or a failed connection:
#: short, since a print waits for it and the layout does not need it.
FIND_BUDGET: Final = 2.0
#: How long a whole find may take, and a whole keep, with every try: a print waits for
#: each. Past it the layout is this worker's own, and nothing is asked for `HOLD_S`.
FIND_S: Final = 30.0
KEEP_S: Final = 45.0
#: How many times a keep's body is sent, or a find's read, after a failure that may pass
#: (a lost connection, a 5xx).
TRIES: Final = 3
BACKOFF_S: Final = 0.5
#: How long one wait of a request may take (for the answer, or for its next bytes), and
#: its connection. A keep's answer comes after core stored the bytes.
TRANSFER: Final = httpx.Timeout(40.0, connect=5.0)
#: How long nothing is asked after an API that did not answer or refused.
HOLD_S: Final = 300.0
CHUNK: Final = 1 << 20
#: The reason of core's 503 for a keep that got no slot (`blobstore` `layoutSlot`, and
#: `hold` for the slot of the object's write).
BUSY: Final = "store_busy"
#: The reasons of a keep's 5xx that no other try changes: a full store, and a core that
#: cannot spool the body (`blobstore` `noSpool`).
_FINAL: Final = frozenset({"store_full", "spool_unavailable"})


class _AwayError(Exception):
    """The API or the store did not do its part."""


class _BusyError(_AwayError):
    """Core answered 503 ``store_busy`` to a keep on every try: other keeps and commits
    held its slots. The API answers, so nothing is held off."""


def _refusal(step: str, error: CrudRefusedError) -> _AwayError:
    reason = error.problem.get("reason")
    return _AwayError(f"{step}: HTTP {error.status}" + (f" {reason}" if reason else ""))


def _digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


async def _chunks(body: bytes) -> AsyncIterator[bytes]:
    """``body`` a chunk at a time, so the request holds one chunk of it and not a second
    copy of the whole."""
    view = memoryview(body)
    for start in range(0, len(view), CHUNK):
        yield bytes(view[start : start + CHUNK])


async def _spool(answer: CrudStream, handle: BinaryIO, size: int) -> tuple[str, int]:
    """Write the answer's body to ``handle``, at most ``size`` + 1 bytes of it, a chunk
    at a time; the SHA-256 and the size of what arrived."""
    digest, arrived = hashlib.sha256(), 0
    async for chunk in answer.aiter_bytes():
        arrived += len(chunk)
        if arrived > size:
            break
        digest.update(chunk)
        await asyncio.to_thread(handle.write, chunk)
    return digest.hexdigest(), arrived


class ApiLayouts:
    """`layout_child.SharedLayouts` over core's area ``blobs``. ``clock`` reads the time
    `HOLD_S` is counted on, and ``sleep`` waits between two tries."""

    def __init__(
        self,
        crud: CrudClient,
        *,
        clock: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._crud = crud
        self._clock = clock
        self._sleep = sleep
        self._held_until: float | None = None

    def _away(self, step: str, why: object) -> None:
        self._held_until = self._clock() + HOLD_S
        logger.warning(
            "a layout was not %s the blob store (%s); layouts stay this worker's own for %.0f s",
            step,
            why,
            HOLD_S,
        )

    def _holding(self) -> bool:
        if self._held_until is None:
            return False
        if self._clock() < self._held_until:
            return True
        self._held_until = None
        return False

    async def _open(self, key: str) -> CrudStream | None:
        """The answer to a find, its body unread; ``None`` for a plain miss."""
        try:
            return await self._crud.stream(
                "GET", f"{BASE}/layouts/{key}", budget=FIND_BUDGET, timeout=TRANSFER
            )
        except CrudRefusedError as error:
            if error.status == 404 and error.problem.get("reason") == "layout_not_found":
                return None
            raise _refusal("find", error) from None
        except CrudUnavailableError as error:
            raise _AwayError(f"find: the API did not answer ({error.failure})") from None

    async def _read(self, key: str, path: Path) -> bool | None:
        """One read of the layout of ``key`` into ``path``. ``True``: the layout is the
        file as found, and nothing was read. ``False``: there is none, or what arrived
        is not the bytes its answer names. ``None``: ``path`` holds it. An answer that
        breaks off under way raises `httpx.TransportError`."""
        answer = await self._open(key)
        if answer is None:
            return False
        try:
            headers = answer.response.headers
            sha256, length = headers.get(SHA256_HEADER), headers.get("Content-Length")
            if sha256 is None or length is None or not length.isdecimal():
                raise _AwayError("find: an answer that names no SHA-256 and length")
            if sha256 == SAME_SHA256:
                return True
            handle = await asyncio.to_thread(path.open, "wb")
            try:
                got = await _spool(answer, handle, int(length))
            finally:
                await asyncio.to_thread(handle.close)
        finally:
            await answer.aclose()
        if got != (sha256, int(length)):
            logger.warning("the kept layout %s is not the bytes its answer names", key[:12])
            return False
        return None

    async def _found(self, key: str, path: Path) -> bool | None:
        """`_read`, again after an answer that broke off under way. One that breaks off
        on every try is no layout: core ends a read whose object is not its row's bytes
        (`blobstore` `readLayout`), and no later read of that object goes better."""
        last = "no try"
        for attempt in range(TRIES):
            if attempt:
                await self._sleep(BACKOFF_S * 2 ** (attempt - 1))
            try:
                return await self._read(key, path)
            except httpx.TransportError as error:
                last = type(error).__name__
        logger.warning("the kept layout %s could not be read whole (%s)", key[:12], last)
        return False

    async def find(self, key: str, into: Path) -> Path | bool:
        """The layout kept under ``key``: its bytes as a file in ``into``, checked against
        the SHA-256 and length the answer names; ``True`` for a layout that is the file as
        found; ``False`` when none is kept, or it could not be read."""
        if self._holding():
            return False
        path = into / f"{key}.3mf"
        found: bool | None = False
        try:
            async with asyncio.timeout(FIND_S):
                found = await self._found(key, path)
        except _AwayError as away:
            self._away("read from", away)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            # A second copy never fails a layout: whatever went wrong, lay it out here.
            self._away("read from", type(error).__name__)
        if found is None:
            return path
        await asyncio.to_thread(path.unlink, True)
        return found

    async def _send(self, key: str, body: bytes, sha256: str) -> None:
        """PUT ``body`` as the layout of ``key``, again after a failure that may pass. The
        body is sent as it is read, so each try is a request of its own."""
        last = "no try"
        reason: object = None
        for attempt in range(TRIES):
            if attempt:
                await self._sleep(BACKOFF_S * 2 ** (attempt - 1))
            try:
                await self._crud.request(
                    "PUT",
                    f"{BASE}/layouts/{key}",
                    upload=Upload(MEDIA_TYPE, _chunks(body)),
                    headers={SHA256_HEADER: sha256, "Content-Length": str(len(body))},
                    timeout=TRANSFER,
                )
            except CrudRefusedError as error:
                raise _refusal("keep", error) from None
            except CrudUnavailableError as error:
                reason = error.problem.get("reason")
                last = f"the API did not answer ({reason or error.failure})"
                if reason in _FINAL or error.failure == "route_missing":
                    # A full store, or an API with no such route (an older build during
                    # a roll): the next try would send the bytes for the same answer.
                    break
                continue
            return
        if reason == BUSY:
            raise _BusyError(f"keep: {last}")
        raise _AwayError(f"keep: {last}")

    async def keep(self, key: str, laid: bytes | None) -> bool:
        """Keep ``laid`` as the layout of ``key``; ``None`` is the file as found. Whether
        it was kept."""
        body = SAME_MARK if laid is None else laid
        if self._holding() or len(body) > MAX_BYTES:
            return False
        try:
            async with asyncio.timeout(KEEP_S):
                await self._send(key, body, await asyncio.to_thread(_digest, body))
        except _BusyError as busy:
            logger.info("a layout was not kept in the blob store (%s)", busy)
            return False
        except _AwayError as away:
            self._away("kept in", away)
            return False
        except asyncio.CancelledError:
            raise
        except Exception as error:
            self._away("kept in", type(error).__name__)
            return False
        return True
