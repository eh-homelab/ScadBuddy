"""The render worker's uploads through core's area blobs (#8584): begin, PUT, commit, with
retries and a commit sent again, and the store's keys only for a blob core does not take."""

from __future__ import annotations

import hashlib
import io
import json
from typing import Any

import httpx
import pytest
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from scadbuddy.auth.service_credentials import SCOPES, ServiceAuth
from scadbuddy.core.settings import Settings
from scadbuddy.crud.client import CrudClient, CrudUnavailableError
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.store.api_uploads import (
    BASE,
    ApiUploadError,
    ApiUploads,
    ApiUploadS3Backend,
)
from scadbuddy.store.content_models import BlobKind, BlobScope, StoreFullError
from scadbuddy.store.s3 import S3ContentBackend, object_key
from scadbuddy.worker import render_uploads
from tests.conftest import UNUSED_DATABASE_URL, UNUSED_TEMPORAL_ADDRESS

HEADER = {"X-ScadBuddy-Crud": "1"}
SETTINGS = S3Settings(
    endpoint="http://store", bucket="b", prefix="p", access_key_id="k", secret_access_key="s"
)
SCOPE = BlobScope(slug="demo")


class Source:
    def token(self) -> str | None:
        return "sbsvc_render"

    def invalidate(self, token: str) -> None:
        pass


def problem(status: int, reason: str) -> httpx.Response:
    return httpx.Response(status, json={"status": status, "reason": reason}, headers=HEADER)


class Core:
    """Core's area blobs and the store's staging object, as far as the client sees them."""

    def __init__(self) -> None:
        self.begins: list[dict[str, Any]] = []
        self.puts: list[httpx.Request] = []
        self.commits = 0
        #: Answers queued for the next begins, PUTs and commits; empty: the real answer.
        self.begin_answers: list[httpx.Response] = []
        self.put_answers: list[httpx.Response | Exception] = []
        #: A commit answer that is an exception is a request that ran ``lost_after`` seconds
        #: on the client's clock (``now``) and then lost its answer.
        self.commit_answers: list[httpx.Response | Exception] = []
        self.lost_after = 0.0
        self.now = [0.0]
        self.staged: bytes | None = None
        self.named: dict[str, Any] | None = None

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.url.host == "store":
            return self.put(request)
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
        self.puts.append(request)
        body = request.read()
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


def uploads(core: Core) -> ApiUploads:
    """The client over ``core``, on a clock only its sleeps move (#6252): each sleep takes
    at least a second, so a retry budget ends after a few tries whatever the runner's speed."""
    transport = httpx.MockTransport(core)
    now = core.now

    async def sleep(seconds: float) -> None:
        now[0] += max(seconds, 1.0)

    crud = CrudClient(
        "http://core",
        "render",
        ServiceAuth(Source()),
        transport=transport,
        sleep=sleep,
        clock=lambda: now[0],
    )
    return ApiUploads(crud, store=httpx.AsyncClient(transport=transport), sleep=sleep)


class Direct:
    """`S3ContentBackend.upload` and `exists` replaced: what went up with the store's keys,
    and the objects the store holds already (``held``)."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.sent: list[tuple[str, bytes]] = []
        self.held: set[str] = set()

        async def exists(backend: S3ContentBackend, key: str) -> bool:
            return key in self.held

        async def upload(backend: S3ContentBackend, kind: BlobKind, data: Any, **_: Any) -> str:
            body = data if isinstance(data, bytes) else data.read()
            self.sent.append((kind, body))
            return object_key(backend.settings.prefix, kind, hashlib.sha256(body).hexdigest())

        monkeypatch.setattr(S3ContentBackend, "upload", upload)
        monkeypatch.setattr(S3ContentBackend, "exists", exists)


def digest(body: bytes) -> tuple[str, int]:
    return hashlib.sha256(body).hexdigest(), len(body)


async def test_a_piece_is_begun_put_and_committed(monkeypatch: pytest.MonkeyPatch) -> None:
    core, direct = Core(), Direct(monkeypatch)
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    body = b"a piece's zip"
    sha, size = digest(body)
    got = await backend.upload("piece", body, name="piece-k.zip", scope=SCOPE)
    assert got == object_key("p", "piece", sha)
    assert core.begins == [
        {"kind": "piece", "size": size, "sha256": sha, "media_type": "application/octet-stream"}
    ]
    assert core.staged == body and core.commits == 1
    assert direct.sent == []
    await backend.aclose()


async def test_a_file_is_streamed_and_left_where_it_started(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    core, _ = Core(), Direct(monkeypatch)
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    body = b"x" * (3 << 20)
    data = io.BytesIO(b"head" + body)
    data.seek(4)
    await backend.upload("output", data, name="model.3mf", scope=SCOPE, digest=digest(body))
    assert core.staged == body
    assert data.tell() == 4
    await backend.aclose()


async def test_the_put_is_tried_again_after_a_passing_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    core, _ = Core(), Direct(monkeypatch)
    core.put_answers = [httpx.ConnectError("no"), httpx.Response(503), httpx.Response(429)]
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    await backend.upload("piece", b"bytes", name="n", scope=SCOPE)
    assert len(core.puts) == 4 and core.staged == b"bytes"
    await backend.aclose()


async def test_a_refused_put_is_an_error_without_the_url(monkeypatch: pytest.MonkeyPatch) -> None:
    core, direct = Core(), Direct(monkeypatch)
    core.put_answers = [httpx.Response(403)]
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    with pytest.raises(ApiUploadError) as raised:
        await backend.upload("piece", b"bytes", name="n", scope=SCOPE)
    assert "sig" not in str(raised.value) and "store" not in str(raised.value)
    assert core.commits == 0 and direct.sent == []
    await backend.aclose()


async def test_a_commit_sent_again_after_a_lost_answer_is_the_same(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    core, _ = Core(), Direct(monkeypatch)
    core.commit_answers = [problem(503, "store_busy")]
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    await backend.upload("piece", b"bytes", name="n", scope=SCOPE)
    assert core.commits == 2 and len(core.begins) == 1
    await backend.aclose()


async def test_an_upload_core_took_no_bytes_for_is_asked_for_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    core, _ = Core(), Direct(monkeypatch)
    core.commit_answers = [problem(410, "upload_expired")]
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    await backend.upload("piece", b"bytes", name="n", scope=SCOPE)
    assert len(core.begins) == 2 and len(core.puts) == 2 and core.commits == 2
    await backend.aclose()


async def test_a_commit_whose_answer_was_lost_after_a_long_wait_is_sent_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The commit's own bound (two minutes and more) is longer than COMMIT_BUDGET: the budget
    # still leaves room to send it again.
    core, _ = Core(), Direct(monkeypatch)
    core.commit_answers = [httpx.ReadTimeout("lost")]
    core.lost_after = 125.0
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    await backend.upload("piece", b"bytes", name="n", scope=SCOPE)
    assert core.commits == 2 and len(core.begins) == 1
    await backend.aclose()


@pytest.mark.parametrize(
    "answer", [problem(410, "upload_expired"), problem(409, "upload_not_received")]
)
async def test_a_file_asked_for_again_is_sent_again_from_its_start(
    monkeypatch: pytest.MonkeyPatch, answer: httpx.Response
) -> None:
    # The first PUT left the file at its end; the new upload's PUT sends it from the start.
    core, _ = Core(), Direct(monkeypatch)
    core.commit_answers = [answer]
    body = b"the piece's bytes"
    data = io.BytesIO(b"head" + body)
    data.seek(4)
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    await backend.upload("piece", data, name="n", scope=SCOPE, digest=digest(body))
    assert len(core.puts) == 2 and core.commits == 2
    assert [put.content for put in core.puts] == [body, body]
    assert core.staged == body
    assert data.tell() == 4
    await backend.aclose()


async def test_an_object_the_store_holds_is_not_sent_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    core, direct = Core(), Direct(monkeypatch)
    body = b"a piece's zip"
    key = object_key("p", "piece", digest(body)[0])
    direct.held.add(key)
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    assert await backend.upload("piece", body, name="n", scope=SCOPE) == key
    assert core.begins == [] and core.puts == [] and direct.sent == []
    await backend.aclose()


async def test_a_commit_of_another_blob_is_an_error(monkeypatch: pytest.MonkeyPatch) -> None:
    core, _ = Core(), Direct(monkeypatch)
    core.named = {"key": "piece-other", "sha256": "0" * 64, "size": 5}
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    with pytest.raises(ApiUploadError, match="another blob"):
        await backend.upload("piece", b"bytes", name="n", scope=SCOPE)
    await backend.aclose()


@pytest.mark.parametrize(
    "answer",
    [
        problem(413, "upload_too_large"),
        problem(422, "kind_not_allowed"),
        problem(503, "not_configured"),
        problem(403, "wrong_caller"),
        problem(404, "not_found"),
    ],
)
async def test_a_blob_core_does_not_take_goes_up_with_the_keys(
    monkeypatch: pytest.MonkeyPatch, answer: httpx.Response
) -> None:
    core, direct = Core(), Direct(monkeypatch)
    core.begin_answers = [answer]
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    data = io.BytesIO(b"the piece")
    got = await backend.upload("piece", data, name="n", scope=SCOPE)
    assert direct.sent == [("piece", b"the piece")]
    assert got == object_key("p", "piece", digest(b"the piece")[0])
    assert core.puts == []
    await backend.aclose()


async def test_another_kind_or_a_larger_blob_never_reaches_core(
    monkeypatch: pytest.MonkeyPatch, spans: InMemorySpanExporter
) -> None:
    spans.clear()
    core, direct = Core(), Direct(monkeypatch)
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    await backend.upload("font", b"a font", name="n", scope=SCOPE)
    big = io.BytesIO(b"")
    await backend.upload("piece", big, name="n", scope=SCOPE, digest=("0" * 64, (256 << 20) + 1))
    assert [kind for kind, _ in direct.sent] == ["font", "piece"]
    assert core.begins == []
    # Only the piece is marked: a kind core never takes leaves the rollout's spans alone.
    marked = [
        (
            dict(s.attributes or {}).get("scadbuddy.blob_kind"),
            dict(s.attributes or {}).get("scadbuddy.blob_upload.path"),
        )
        for s in spans.get_finished_spans()
        if s.name == "store.upload"
    ]
    assert marked == [("piece", "direct")]
    await backend.aclose()


async def test_a_full_store_is_refused_as_full(monkeypatch: pytest.MonkeyPatch) -> None:
    core, direct = Core(), Direct(monkeypatch)
    core.begin_answers = [problem(507, "store_full") for _ in range(20)]
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    with pytest.raises(StoreFullError):
        await backend.upload("piece", b"bytes", name="n", scope=SCOPE)
    assert direct.sent == []
    await backend.aclose()


async def test_a_begin_that_keeps_failing_fails_the_upload(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A 5xx past the begin's budget is no refusal: the upload fails, and its activity is
    retried, rather than the blob going up with the keys. Only a refusal, a missing route
    or a stale credential sends it there."""
    core, direct = Core(), Direct(monkeypatch)
    core.begin_answers = [problem(503, "store_unavailable") for _ in range(20)]
    backend = ApiUploadS3Backend(SETTINGS, uploads(core))
    with pytest.raises(CrudUnavailableError):
        await backend.upload("piece", b"bytes", name="n", scope=SCOPE)
    assert direct.sent == [] and core.puts == []
    await backend.aclose()


def test_the_render_worker_holds_crud_blobs_and_no_other_caller_does() -> None:
    assert "crud.blobs" in SCOPES["render"]
    assert [caller for caller, scopes in SCOPES.items() if "crud.blobs" in scopes] == ["render"]


def test_direct_turns_the_new_path_off() -> None:
    crud = CrudClient("http://core", "render", ServiceAuth(Source()))
    api = Settings(database_url=UNUSED_DATABASE_URL, temporal_address=UNUSED_TEMPORAL_ADDRESS)
    assert api.render_blob_uploads == "api"
    assert isinstance(render_uploads(api, crud), ApiUploads)
    direct = api.model_copy(update={"render_blob_uploads": "direct"})
    assert render_uploads(direct, crud) is None
