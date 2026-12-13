"""Core's layout routes of area ``blobs``, as far as a print worker's layouts see them
(#10278, `tools/go/core/internal/blobstore` `layouts.go`): for
`tests/bambuddy/test_shared_layouts.py`."""

from __future__ import annotations

import asyncio
import hashlib

import httpx

from scadbuddy.auth.service_credentials import ServiceAuth
from scadbuddy.bambuddy.shared_layouts import BASE, SHA256_HEADER, ApiLayouts
from scadbuddy.crud.client import CrudClient

HEADER = {"X-ScadBuddy-Crud": "1"}
TOKEN = "sbsvc_print"


class Source:
    def token(self) -> str | None:
        return TOKEN

    def invalidate(self, token: str) -> None:
        pass


def problem(status: int, reason: str) -> httpx.Response:
    return httpx.Response(status, json={"status": status, "reason": reason}, headers=HEADER)


class Clock:
    """A clock that only a sleep moves."""

    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.now += seconds


class CutShort(httpx.AsyncByteStream):
    """A body that breaks off after its first bytes, as core's does when the store's object
    is not the row's bytes."""

    def __init__(self, first: bytes) -> None:
        self._first = first

    async def __aiter__(self):  # type: ignore[no-untyped-def]
        yield self._first
        raise httpx.RemoteProtocolError("peer closed connection without sending complete body")


class LayoutCore:
    """Core's keep and read of a layout. ``answers[step]`` holds answers that go before
    the real one of that step (``find``, ``keep``); an exception there is raised as the
    request's failure. ``calls`` are the steps asked, in order."""

    def __init__(self) -> None:
        #: The stored objects, by SHA-256.
        self.blobs: dict[str, bytes] = {}
        #: The layouts: a layout key to its object's SHA-256.
        self.layouts: dict[str, str] = {}
        self.calls: list[str] = []
        self.answers: dict[str, list[httpx.Response | Exception]] = {}
        self.keep_headers: list[httpx.Headers] = []
        #: The step whose requests get no answer, ``None`` for none.
        self.hang: str | None = None

    async def _queued(self, step: str) -> httpx.Response | None:
        self.calls.append(step)
        if self.hang == step:
            await asyncio.Event().wait()
        queued = self.answers.get(step)
        if not queued:
            return None
        answer = queued.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        path, method = request.url.path, request.method
        assert request.headers["Authorization"] == f"Bearer {TOKEN}"
        if not path.startswith(f"{BASE}/layouts/"):
            return httpx.Response(404)
        key = path.rsplit("/", 1)[1]
        if method == "GET":
            return await self._queued("find") or self._find(key)
        if method == "PUT":
            # Read whatever the answer: the client streams the body.
            body = await request.aread()
            return await self._queued("keep") or self._keep(key, request.headers, body)
        return httpx.Response(405)

    def _find(self, key: str) -> httpx.Response:
        sha256 = self.layouts.get(key)
        if sha256 is None or sha256 not in self.blobs:
            return problem(404, "layout_not_found")
        # The row's SHA-256, whatever the object holds now. Core always names the length.
        stored = self.blobs[sha256]
        named = {**HEADER, SHA256_HEADER: sha256, "Content-Length": str(len(stored))}
        return httpx.Response(200, content=stored, headers=named)

    def _keep(self, key: str, headers: httpx.Headers, body: bytes) -> httpx.Response:
        self.keep_headers.append(headers)
        sha256 = hashlib.sha256(body).hexdigest()
        if headers.get(SHA256_HEADER) != sha256 or headers.get("Content-Length") != str(len(body)):
            return problem(422, "upload_mismatch")
        self.blobs[sha256] = body
        self.layouts[key] = sha256
        return httpx.Response(200, json={"sha256": sha256, "size": len(body)}, headers=HEADER)


def api_layouts(
    core: LayoutCore, clock: Clock | None = None, *, budget: float = 30.0
) -> ApiLayouts:
    """`ApiLayouts` over ``core``, on a clock that only its own sleeps move."""
    clock = clock or Clock()
    crud = CrudClient(
        "http://core.test",
        "print",
        ServiceAuth(Source()),
        transport=httpx.MockTransport(core),
        clock=clock,
        sleep=clock.sleep,
        unavailable_budget=budget,
    )
    return ApiLayouts(crud, clock=clock, sleep=clock.sleep)
