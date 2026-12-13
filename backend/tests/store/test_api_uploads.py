"""The render worker's uploads through core's area blobs (#8584, #8741): the activities of
`BlobUpload` one at a time, and the S3 backend's choice between core and the store's keys.
The workflow itself is `test_blob_upload_workflow.py`'s."""

from __future__ import annotations

import asyncio
import hashlib
import io
import os
import uuid
from pathlib import Path
from typing import Any

import httpx
import pytest
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.auth.service_credentials import SCOPES, ServiceAuth
from scadbuddy.core.settings import Settings
from scadbuddy.crud.client import CrudClient, CrudUnavailableError
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.store import api_uploads
from scadbuddy.store.api_uploads import (
    ApiUploadDeclinedError,
    ApiUploads,
    ApiUploadS3Backend,
    UploadActivities,
)
from scadbuddy.store.content_models import BlobData, BlobKind, BlobScope
from scadbuddy.store.s3 import S3ContentBackend, object_key
from scadbuddy.worker import UPLOAD_HOST_MAX, render_uploads, upload_process_id
from scadbuddy.workflows.blob_upload import BeginInput, Begun, CommitInput, PutInput
from tests.conftest import UNUSED_DATABASE_URL, UNUSED_TEMPORAL_ADDRESS
from tests.support.blob_core import Core, Source, digest, problem

SETTINGS = S3Settings(
    endpoint="http://store", bucket="b", prefix="p", access_key_id="k", secret_access_key="s"
)
SCOPE = BlobScope(slug="demo")
BODY = b"a piece's zip"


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


class Runs(ApiUploads):
    """`ApiUploads` with its run replaced: what each upload read, and how it ends."""

    def __init__(self, tmp_path: Path, outcome: Exception | None = None) -> None:
        super().__init__(Core().crud(), tmp_path / "spool")
        self.outcome = outcome
        self.read: list[bytes] = []

    async def upload(self, kind: BlobKind, data: BlobData, *, sha256: str, size: int) -> None:
        self.read.append(data if isinstance(data, bytes) else data.read())
        if self.outcome is not None:
            raise self.outcome


def spooled(tmp_path: Path, body: bytes) -> str:
    """``body`` as a file of the spool ``tmp_path / "spool"``, by the name `_spool` gives."""
    spool = tmp_path / "spool"
    spool.mkdir(exist_ok=True)
    name = f"piece-{digest(body)[0]}-{uuid.uuid4().hex}"
    (spool / name).write_bytes(body)
    return name


async def begun(activities: UploadActivities, body: bytes = BODY) -> str:
    sha, size = digest(body)
    got = await ActivityEnvironment().run(
        activities.begin, BeginInput(kind="piece", sha256=sha, size=size)
    )
    assert got.upload_id is not None
    return got.upload_id


async def test_a_begin_asks_core_for_an_upload_and_keeps_its_url_out_of_the_answer() -> None:
    core = Core()
    activities = core.activities()
    sha, size = digest(BODY)
    got = await ActivityEnvironment().run(
        activities.begin, BeginInput(kind="piece", sha256=sha, size=size)
    )
    assert got == Begun(upload_id="u1")
    assert "sig" not in got.model_dump_json()
    assert core.begins == [
        {"kind": "piece", "size": size, "sha256": sha, "media_type": "application/octet-stream"}
    ]


@pytest.mark.parametrize(
    ("answer", "reason"),
    [
        (problem(413, "upload_too_large"), "upload_too_large"),
        (problem(422, "kind_not_allowed"), "kind_not_allowed"),
        (problem(503, "not_configured"), "not_configured"),
        (problem(403, "wrong_caller"), "wrong_caller"),
        (problem(404, "not_found"), "not_found"),
    ],
)
async def test_a_begin_core_declines_says_why(answer: httpx.Response, reason: str) -> None:
    core = Core()
    core.begin_answers = [answer]
    sha, size = digest(BODY)
    got = await ActivityEnvironment().run(
        core.activities().begin, BeginInput(kind="piece", sha256=sha, size=size)
    )
    assert got == Begun(declined=reason)


async def test_a_full_store_fails_the_begin_with_no_retry() -> None:
    core = Core()
    core.begin_answers = [problem(507, "store_full") for _ in range(20)]
    sha, size = digest(BODY)
    with pytest.raises(ApplicationError) as raised:
        await ActivityEnvironment().run(
            core.activities().begin, BeginInput(kind="piece", sha256=sha, size=size)
        )
    assert raised.value.type == "store_full" and raised.value.non_retryable


async def test_a_begin_that_keeps_failing_is_left_to_temporal_to_retry() -> None:
    """A 5xx past the begin's budget is no refusal: the activity fails, and Temporal tries
    it again, rather than the blob going up with the keys."""
    core = Core()
    core.begin_answers = [problem(503, "store_unavailable") for _ in range(20)]
    sha, size = digest(BODY)
    with pytest.raises(CrudUnavailableError):
        await ActivityEnvironment().run(
            core.activities().begin, BeginInput(kind="piece", sha256=sha, size=size)
        )


async def test_every_put_sends_the_file_from_its_start_and_heartbeats(tmp_path: Path) -> None:
    core = Core()
    activities = core.activities(tmp_path / "spool")
    upload_id = await begun(activities)
    body = BODY * 200_000  # several chunks
    path = spooled(tmp_path, body)
    beats: list[Any] = []
    env = ActivityEnvironment()
    env.on_heartbeat = beats.append
    ask = PutInput(upload_id=upload_id, name=path, size=len(body))
    await env.run(activities.put, ask)
    await env.run(activities.put, ask)
    assert core.puts == [body, body]
    assert core.put_headers[0]["Content-Length"] == str(len(body))
    assert beats and beats[-1] == len(body)


@pytest.mark.parametrize(
    "answer", [httpx.ConnectError("no http://store/?X-Amz-Signature=sig"), httpx.Response(503)]
)
async def test_a_passing_put_failure_is_retryable_and_never_quotes_the_url(
    tmp_path: Path, answer: httpx.Response | Exception
) -> None:
    core = Core()
    activities = core.activities(tmp_path / "spool")
    upload_id = await begun(activities)
    core.put_answers = [answer]
    with pytest.raises(ApplicationError) as raised:
        await ActivityEnvironment().run(
            activities.put,
            PutInput(upload_id=upload_id, name=spooled(tmp_path, BODY), size=len(BODY)),
        )
    assert not raised.value.non_retryable
    assert "sig" not in str(raised.value) and "store" not in str(raised.value)


async def test_a_refused_put_is_not_retried(tmp_path: Path) -> None:
    core = Core()
    activities = core.activities(tmp_path / "spool")
    upload_id = await begun(activities)
    core.put_answers = [httpx.Response(403)]
    with pytest.raises(ApplicationError) as raised:
        await ActivityEnvironment().run(
            activities.put,
            PutInput(upload_id=upload_id, name=spooled(tmp_path, BODY), size=len(BODY)),
        )
    assert raised.value.non_retryable and raised.value.type == "put_refused"


async def test_a_put_with_no_grant_asks_for_a_new_upload(tmp_path: Path) -> None:
    core = Core()
    got = await ActivityEnvironment().run(
        core.activities(tmp_path / "spool").put,
        PutInput(upload_id="u9", name=spooled(tmp_path, BODY), size=len(BODY)),
    )
    assert got.restart == "grant_lost" and core.puts == []


async def test_a_put_whose_bytes_are_gone_fails_with_no_retry(tmp_path: Path) -> None:
    core = Core()
    activities = core.activities(tmp_path / "spool")
    upload_id = await begun(activities)
    with pytest.raises(ApplicationError) as raised:
        await ActivityEnvironment().run(
            activities.put,
            PutInput(
                upload_id=upload_id,
                name=f"piece-{digest(BODY)[0]}-{uuid.uuid4().hex}",
                size=len(BODY),
            ),
        )
    assert raised.value.non_retryable and raised.value.type == "source_gone"


async def commit(core: Core, activities: UploadActivities, upload_id: str) -> Any:
    sha, size = digest(BODY)
    return await ActivityEnvironment().run(
        activities.commit, CommitInput(upload_id=upload_id, kind="piece", sha256=sha, size=size)
    )


async def test_a_commit_after_a_put_keeps_the_blob(tmp_path: Path) -> None:
    core = Core()
    activities = core.activities(tmp_path / "spool")
    upload_id = await begun(activities)
    await ActivityEnvironment().run(
        activities.put,
        PutInput(upload_id=upload_id, name=spooled(tmp_path, BODY), size=len(BODY)),
    )
    got = await commit(core, activities, upload_id)
    assert got.restart is None and core.commits == 1


@pytest.mark.parametrize(
    "answer", [problem(410, "upload_expired"), problem(409, "upload_not_received")]
)
async def test_a_commit_core_took_no_bytes_for_asks_for_a_new_upload(
    answer: httpx.Response,
) -> None:
    core = Core()
    activities = core.activities()
    upload_id = await begun(activities)
    core.commit_answers = [answer]
    got = await commit(core, activities, upload_id)
    assert got.restart == answer.json()["reason"]


@pytest.mark.parametrize("reason", ["size_mismatch", "sha256_mismatch"])
async def test_a_mismatch_fails_the_commit_with_no_retry(reason: str) -> None:
    core = Core()
    activities = core.activities()
    upload_id = await begun(activities)
    core.commit_answers = [problem(409, reason)]
    with pytest.raises(ApplicationError) as raised:
        await commit(core, activities, upload_id)
    assert raised.value.non_retryable and raised.value.type == "mismatch"
    assert core.commits == 1


async def test_a_commit_of_another_blob_is_a_mismatch() -> None:
    core = Core()
    activities = core.activities()
    upload_id = await begun(activities)
    core.staged = BODY
    core.named = {"key": "piece-other", "sha256": "0" * 64, "size": 5}
    with pytest.raises(ApplicationError, match="another blob"):
        await commit(core, activities, upload_id)


async def test_a_commit_whose_answer_was_lost_after_a_long_wait_is_sent_again() -> None:
    # The commit's own bound (two minutes and more) is longer than COMMIT_BUDGET: the
    # client's budget still leaves room to send it again.
    core = Core()
    activities = core.activities()
    upload_id = await begun(activities)
    core.staged = BODY
    core.commit_answers = [httpx.ReadTimeout("lost")]
    core.lost_after = 125.0
    got = await commit(core, activities, upload_id)
    assert got.restart is None and core.commits == 2


async def test_a_release_removes_the_spooled_file(tmp_path: Path) -> None:
    name = spooled(tmp_path, BODY)
    activities = Core().activities(tmp_path / "spool")
    await ActivityEnvironment().run(activities.release, name)
    await ActivityEnvironment().run(activities.release, name)
    assert list((tmp_path / "spool").iterdir()) == []


def outside(tmp_path: Path) -> list[str]:
    """A file outside the spool, and names that point at it: a traversal, an absolute path,
    and names of another shape. Each must be refused before any file is touched."""
    victim = tmp_path / f"piece-{digest(BODY)[0]}-{uuid.uuid4().hex}"
    victim.write_bytes(BODY)
    (tmp_path / "spool").mkdir(exist_ok=True)
    return [
        f"../{victim.name}",
        str(victim),
        "..",
        "",
        "a\\b",
        f"{victim.name}/x",
        "piece-not-a-name",
    ]


@pytest.mark.parametrize("which", range(7))
async def test_a_put_refuses_a_name_that_is_not_the_spools_own(tmp_path: Path, which: int) -> None:
    core = Core()
    activities = core.activities(tmp_path / "spool")
    upload_id = await begun(activities)
    name = outside(tmp_path)[which]
    with pytest.raises(ApplicationError) as raised:
        await ActivityEnvironment().run(
            activities.put, PutInput(upload_id=upload_id, name=name, size=len(BODY))
        )
    assert raised.value.non_retryable and raised.value.type == "bad_spool_name"
    assert core.puts == []


@pytest.mark.parametrize("which", range(7))
async def test_a_release_refuses_a_name_that_is_not_the_spools_own(
    tmp_path: Path, which: int
) -> None:
    names = outside(tmp_path)
    activities = Core().activities(tmp_path / "spool")
    with pytest.raises(ApplicationError) as raised:
        await ActivityEnvironment().run(activities.release, names[which])
    assert raised.value.non_retryable and raised.value.type == "bad_spool_name"
    victims = [p for p in tmp_path.iterdir() if p.is_file()]
    assert len(victims) == 1 and victims[0].read_bytes() == BODY


async def test_a_name_whose_link_leaves_the_spool_is_refused(tmp_path: Path) -> None:
    victim = tmp_path / "victim"
    victim.write_bytes(BODY)
    spool = tmp_path / "spool"
    spool.mkdir()
    name = f"piece-{digest(BODY)[0]}-{uuid.uuid4().hex}"
    (spool / name).symlink_to(victim)
    with pytest.raises(ApplicationError, match="spooled"):
        await ActivityEnvironment().run(Core().activities(spool).release, name)
    assert victim.read_bytes() == BODY


async def test_a_piece_core_takes_is_marked_api_and_never_goes_up_with_the_keys(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, spans: InMemorySpanExporter
) -> None:
    spans.clear()
    direct = Direct(monkeypatch)
    runs = Runs(tmp_path)
    backend = ApiUploadS3Backend(SETTINGS, runs)
    got = await backend.upload("piece", BODY, name="piece-k.zip", scope=SCOPE)
    assert got == object_key("p", "piece", digest(BODY)[0])
    assert runs.read == [BODY] and direct.sent == []
    paths = [
        dict(s.attributes or {}).get("scadbuddy.blob_upload.path")
        for s in spans.get_finished_spans()
        if s.name == "store.upload"
    ]
    assert paths == ["api"]
    await backend.aclose()


async def test_a_blob_core_declines_goes_up_with_the_keys_from_where_it_started(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, spans: InMemorySpanExporter
) -> None:
    spans.clear()
    direct = Direct(monkeypatch)
    backend = ApiUploadS3Backend(SETTINGS, Runs(tmp_path, ApiUploadDeclinedError("not_found")))
    data = io.BytesIO(b"head" + BODY)
    data.seek(4)
    got = await backend.upload("piece", data, name="n", scope=SCOPE, digest=digest(BODY))
    assert direct.sent == [("piece", BODY)]
    assert got == object_key("p", "piece", digest(BODY)[0])
    marked = [
        dict(s.attributes or {}) for s in spans.get_finished_spans() if s.name == "store.upload"
    ]
    got_marks = [
        (m["scadbuddy.blob_upload.path"], m["scadbuddy.blob_upload.declined"]) for m in marked
    ]
    assert got_marks == [("direct", "not_found")]
    await backend.aclose()


async def test_a_failed_run_fails_the_upload_without_the_keys(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    direct = Direct(monkeypatch)
    backend = ApiUploadS3Backend(SETTINGS, Runs(tmp_path, RuntimeError("the run failed")))
    with pytest.raises(RuntimeError):
        await backend.upload("piece", BODY, name="n", scope=SCOPE)
    assert direct.sent == []
    await backend.aclose()


async def test_an_object_the_store_holds_is_not_sent_again(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    direct = Direct(monkeypatch)
    key = object_key("p", "piece", digest(BODY)[0])
    direct.held.add(key)
    runs = Runs(tmp_path)
    backend = ApiUploadS3Backend(SETTINGS, runs)
    assert await backend.upload("piece", BODY, name="n", scope=SCOPE) == key
    assert runs.read == [] and direct.sent == []
    await backend.aclose()


async def test_another_kind_or_a_larger_blob_never_reaches_core(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, spans: InMemorySpanExporter
) -> None:
    spans.clear()
    core, direct = Core(), Direct(monkeypatch)
    backend = ApiUploadS3Backend(SETTINGS, core.uploads(tmp_path / "spool"))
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


def test_the_render_and_print_workers_hold_crud_blobs_and_no_other_caller_does() -> None:
    """The render worker for its pieces, outputs and repaired files; the print worker for
    its layouts (#10278). Core says what each may do with it (`blobstore` `CallerUploadKinds`,
    `LayoutCallers`)."""
    assert sorted(caller for caller, scopes in SCOPES.items() if "crud.blobs" in scopes) == [
        "print",
        "render",
    ]


def test_direct_turns_the_new_path_off(tmp_path: Path) -> None:
    crud = CrudClient("http://core", "render", ServiceAuth(Source()))
    api = Settings(
        database_url=UNUSED_DATABASE_URL,
        temporal_address=UNUSED_TEMPORAL_ADDRESS,
        data_dir=tmp_path,
    )
    assert api.render_blob_uploads == "api"
    assert isinstance(render_uploads(api, crud), ApiUploads)
    direct = api.model_copy(update={"render_blob_uploads": "direct"})
    assert render_uploads(direct, crud) is None


def test_each_process_has_an_id_of_its_own() -> None:
    first, second = upload_process_id(), upload_process_id()
    assert first != second
    assert api_uploads.PROCESS_ID.fullmatch(first) is not None


@pytest.mark.parametrize(
    ("host", "start"),
    [
        ("render_worker_1", "render-worker-1-"),
        ("_build.host", "build.host-"),
        ("a..b", "a.b-"),
        ("x" * 300, "x" * UPLOAD_HOST_MAX + "-"),
        ("___", ""),
    ],
)
async def test_a_process_id_takes_any_host_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, host: str, start: str
) -> None:
    """#8962: a host name with `_` (some compose hosts) must not stop the worker's start."""
    monkeypatch.setattr("scadbuddy.worker.socket.gethostname", lambda: host)
    process = upload_process_id()
    assert process.startswith(start)
    assert api_uploads.PROCESS_ID.fullmatch(process) is not None
    assert (await Core().uploads(tmp_path / "spool").prepare(process)).is_dir()


def test_the_longest_host_name_fills_a_process_id_to_its_bound(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#8997: `UPLOAD_HOST_MAX` comes from `PROCESS_ID_MAX`, so a host name past it gives
    an id of exactly the longest length `PROCESS_ID` takes."""
    monkeypatch.setattr("scadbuddy.worker.socket.gethostname", lambda: "x" * 300)
    assert len(upload_process_id()) == api_uploads.PROCESS_ID_MAX


async def test_two_workers_on_one_shared_spool_keep_each_others_uploads(
    tmp_path: Path,
) -> None:
    """The replicas share the spool's root when SCADBUDDY_SPOOL_DIR is unset: a second
    worker's start removes nothing the first one's runs read, only what is past
    `STALE_AFTER`."""
    root = tmp_path / "spool"
    first, second = Core().uploads(root), Core().uploads(root)
    own = await first.prepare("pod-a-1")
    live = await asyncio.to_thread(api_uploads._spool, own, "piece", digest(BODY)[0], BODY)
    # A process gone for long: its folder and a file older than any upload can run.
    gone = root / "pod-z-9"
    gone.mkdir()
    stale = gone / f"piece-{digest(BODY)[0]}-{uuid.uuid4().hex}"
    stale.write_bytes(BODY)
    now = stale.stat().st_mtime + api_uploads.STALE_AFTER + 60
    os.utime(live, (now, now))
    os.utime(own, (now, now))
    assert await second.prepare("pod-b-2", now=now) == root / "pod-b-2"
    assert live.read_bytes() == BODY
    assert not stale.exists() and not gone.exists()
    # Each worker's activities read only its own folder.
    name = live.name
    await ActivityEnvironment().run(second.activities.release, name)
    assert live.exists()
    await ActivityEnvironment().run(first.activities.release, name)
    assert not live.exists()
    await first.aclose()
    await second.aclose()


async def test_a_process_id_is_never_a_path(tmp_path: Path) -> None:
    uploads = Core().uploads(tmp_path / "spool")
    for process in ["", "..", "../x", "a/b", "/abs"]:
        with pytest.raises(ValueError):
            await uploads.prepare(process)


async def test_a_put_heartbeats_while_its_request_waits_for_the_answer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(api_uploads, "PUT_BEAT_S", 0.01)
    core = Core()
    activities = core.activities(tmp_path / "spool")
    upload_id = await begun(activities)
    core.gate = asyncio.Event()
    beats: list[Any] = []
    env = ActivityEnvironment()
    env.on_heartbeat = beats.append
    put = asyncio.create_task(
        env.run(
            activities.put,
            PutInput(upload_id=upload_id, name=spooled(tmp_path, BODY), size=len(BODY)),
        )
    )
    async with asyncio.timeout(10):
        while len(beats) < 5:
            await asyncio.sleep(0.01)
    core.gate.set()
    assert (await put).restart is None
    assert beats[-1] == len(BODY)
