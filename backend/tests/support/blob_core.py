"""Core's area ``blobs`` and the store's staging object, as far as the render worker's
uploads see them (#8584, #8741): for `tests/store/test_api_uploads.py` and
`tests/store/test_blob_upload_workflow.py`."""

from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
from typing import Any

import httpx

from scadbuddy.auth.service_credentials import ServiceAuth
from scadbuddy.crud.client import CrudClient
from scadbuddy.store.api_uploads import BASE, ApiUploads, UploadActivities

HEADER = {"X-ScadBuddy-Crud": "1"}


class Source:
    def token(self) -> str | None:
        return "sbsvc_render"

    def invalidate(self, token: str) -> None:
        pass


def problem(status: int, reason: str) -> httpx.Response:
    return httpx.Response(status, json={"status": status, "reason": reason}, headers=HEADER)


def digest(body: bytes) -> tuple[str, int]:
    return hashlib.sha256(body).hexdigest(), len(body)


class Core:
    """Core's routes and the store's PUT. Answers queued in ``begin_answers``,
    ``put_answers`` and ``commit_answers`` go first; empty, the real answer. A commit answer
    that is an exception is a request that ran ``lost_after`` seconds on the client's clock
    (``now``) and then lost its answer. While ``gate`` is set to an event, each PUT waits
    for it."""

    def __init__(self) -> None:
        self.begins: list[dict[str, Any]] = []
        self.puts: list[bytes] = []
        self.put_headers: list[httpx.Headers] = []
        self.commits = 0
        self.begin_answers: list[httpx.Response] = []
        self.put_answers: list[httpx.Response | Exception] = []
        self.commit_answers: list[httpx.Response | Exception] = []
        self.lost_after = 0.0
        self.now = [0.0]
        self.staged: bytes | None = None
        self.named: dict[str, Any] | None = None
        self.gate: asyncio.Event | None = None

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.url.host == "store":
            if self.gate is not None:
                await self.gate.wait()
            return self.put(request)
        return self.core(request)

    def core(self, request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"] == "Bearer sbsvc_render"
        if request.url.path == f"{BASE}/uploads":
            ticket = json.loads(request.content)
            self.begins.append(ticket)
            if self.begin_answers:
                return self.begin_answers.pop(0)
            return httpx.Response(
                200,
                json={
                    "upload_id": f"u{len(self.begins)}",
                    "url": f"http://store/b/p/staging/{len(self.begins)}?X-Amz-Signature=sig",
                    "headers": {"Content-Type": ticket["media_type"], "x-amz-acl": "private"},
                    "expires_at": "2026-11-28T00:00:00Z",
                },
                headers=HEADER,
            )
        assert request.url.path == f"{BASE}/uploads/u{len(self.begins)}/commit"
        self.commits += 1
        if self.commit_answers:
            queued = self.commit_answers.pop(0)
            if isinstance(queued, Exception):
                self.now[0] += self.lost_after
                raise queued
            return queued
        ticket = self.begins[-1]
        if self.staged is None:
            return problem(409, "upload_not_received")
        assert hashlib.sha256(self.staged).hexdigest() == ticket["sha256"]
        answer = self.named or {
            "key": f"{ticket['kind']}-{ticket['sha256']}",
            "sha256": ticket["sha256"],
            "size": ticket["size"],
        }
        return httpx.Response(200, json=answer, headers=HEADER)

    def put(self, request: httpx.Request) -> httpx.Response:
        body = request.read()
        self.puts.append(body)
        self.put_headers.append(request.headers)
        if self.put_answers:
            answer = self.put_answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer
        assert "Authorization" not in request.headers
        assert "traceparent" not in request.headers
        assert request.headers["Content-Length"] == str(len(body))
        assert "Transfer-Encoding" not in request.headers
        assert request.headers["x-amz-acl"] == "private"
        self.staged = body
        return httpx.Response(200)

    def crud(self) -> CrudClient:
        """The worker's CRUD client over this core, on a clock only its sleeps move (#6252):
        each sleep takes at least a second, so a retry budget ends after a few tries
        whatever the runner's speed."""
        now = self.now

        async def sleep(seconds: float) -> None:
            now[0] += max(seconds, 1.0)

        return CrudClient(
            "http://core",
            "render",
            ServiceAuth(Source()),
            transport=httpx.MockTransport(self),
            sleep=sleep,
            clock=lambda: now[0],
        )

    def store(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(self))

    def activities(self, spool: Path = Path("unused-spool")) -> UploadActivities:
        return UploadActivities(self.crud(), self.store(), spool)

    def uploads(self, spool: Path) -> ApiUploads:
        return ApiUploads(self.crud(), spool, store=self.store())
