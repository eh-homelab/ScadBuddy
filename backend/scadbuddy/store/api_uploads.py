"""The render worker's uploads through core's area ``blobs`` (#8584, #8741).

The render worker stores its pieces and outputs without the store's keys: it asks core for
an upload (``POST /api/v1/internal/crud/blobs/uploads``), PUTs the bytes to the presigned
URL it gets, with the headers it gets, then commits the upload (``…/uploads/{id}/commit``),
which checks the bytes, writes the content object ``<prefix>/<kind>/<sha256>`` and indexes
it as ``<kind>-<sha256>``, verified (`tools/go/core/internal/blobstore`, README area
``blobs``). The worker then writes its own key over the API's blob-index routes, as before;
the API reads no bytes for it, since the commit's row vouches for the object
(`api/crud_render.py` `_verified`).

Each upload is one Temporal workflow, `workflows/blob_upload.py` `BlobUpload` (#8741): its
begin, put and commit are the activities of `UploadActivities`, which Temporal retries; no
loop here retries them. The caller (`ApiUploads.upload`, inside a render activity) spools
the bytes to a file of this worker, starts the run (or joins the run of the same bytes) and
waits for it. The activities run on this worker's own task queue (`ApiUploads.bind`), since
only this worker holds the file. They are Python, beside the render activities that call
them, because the bytes are on this worker (the owner's rules of 2026-11-25: new backend
work in Go, Python only as Temporal activities).

The client is the smallest that does the job: the worker's own `CrudClient` for the two
calls to core (its credential, retries and stale-credential refresh) and one `httpx` client
for the PUT, which carries no credential and no trace header.

`ApiUploadS3Backend` is the S3 backend with this as its upload. A piece or output core does
not take (a size past `blobstore.UploadKinds`, an old core, a credential without
``crud.blobs`` past the client's budget, a store core calls not configured) goes up with the
store's keys, as before, logged and marked on its span; so the traces say when the new path
carries the load. A blob of another kind goes up with the keys, unmarked. Reads, HEADs and
deletes still use the keys: removing them from the render pod needs those moved too (#8584).
"""

from __future__ import annotations

import asyncio
import logging
import re
import shutil
import time
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import suppress
from pathlib import Path
from typing import Any, BinaryIO, Final, cast

import httpx
from opentelemetry.trace import SpanKind
from temporalio import activity
from temporalio.client import (
    Client,
    WorkflowFailureError,
    WorkflowHandle,
)
from temporalio.common import WorkflowIDConflictPolicy, WorkflowIDReusePolicy
from temporalio.exceptions import ApplicationError
from temporalio.worker import Worker

from scadbuddy.core.tracing import span, traced_thread
from scadbuddy.crud.client import CrudClient, CrudRefusedError, CrudUnavailableError
from scadbuddy.crud.wire import PREFIX
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.store.content_models import (
    BlobData,
    BlobKind,
    BlobScope,
    StoreFullError,
    blob_digest,
    content_index_key,
)
from scadbuddy.store.s3 import S3ContentBackend, object_key
from scadbuddy.workflows.blob_upload import (
    BEGIN_ACTIVITY,
    COMMIT_ACTIVITY,
    PUT_ACTIVITY,
    RELEASE_ACTIVITY,
    BeginInput,
    Begun,
    BlobUpload,
    BlobUploadInput,
    BlobUploadResult,
    CommitInput,
    Committed,
    PutInput,
    Sent,
    run_timeout,
    upload_workflow_id,
    wait_s,
)

logger = logging.getLogger(__name__)

BASE: Final = f"/api/v1{PREFIX}/blobs"
#: The kinds this client sends to core, with core's limit of each (`blobstore.UploadKinds`):
#: a render's piece and output, and a mesh repair's repaired file (#10217,
#: `workflows/mesh_repair.py` `UploadedRepairs`). A larger blob, or another kind, goes up
#: with the keys when the store's backend sends it (`ApiUploadS3Backend`); `ApiUploads`
#: itself never uses the keys.
API_UPLOAD_KINDS: Final[dict[BlobKind, int]] = {
    "piece": 256 << 20,
    "output": 256 << 20,
    "repaired": 256 << 20,
}
#: The SHA-256 of no bytes: what `ApiUploads.check` asks an upload for.
NO_BYTES_SHA256: Final = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
MEDIA_TYPE: Final = "application/octet-stream"
#: How long a begin may try past a missing route, a 5xx or a stale credential before the
#: blob goes up with the keys: short, so a render does not wait out a rollout.
BEGIN_BUDGET: Final = 10.0
#: A commit may wait 10 s for a slot and 30 s for the object's lock, then 503 store_busy,
#: which the client retries: its budget leaves room for two such waits, on top of one whole
#: request (`wait_s`), so a commit whose answer was lost after a long wait is sent again.
COMMIT_BUDGET: Final = 120.0
PUT_CHUNK: Final = 1 << 20
#: The refusals of a begin that send the blob up with the keys: core does not take it, and
#: no retry changes that (`blobstore` begin's reasons).
DECLINED: Final = frozenset({"kind_not_allowed", "upload_too_large", "not_configured"})
#: The refusals of a commit after which the workflow asks for a new upload: its URL
#: expired, or no PUT of it reached the store.
RESTART: Final = frozenset({"upload_expired", "upload_not_received"})
#: How long a begin's grant (the URL and headers) is kept for its put and commit; a grant
#: of a run that failed is dropped at a later begin past this.
GRANT_TTL: Final = 3600.0
#: A spooled file's name: ``<kind>-<sha256>-<uuid hex>`` (`_spool`). An activity takes no
#: other name, and never a path, so its input reaches no file outside the spool.
SPOOL_NAME: Final = re.compile(r"[a-z_]+-[0-9a-f]{64}-[0-9a-f]{32}")
#: The longest process id that `PROCESS_ID` takes.
PROCESS_ID_MAX: Final = 201
#: A process's id: its own folder of the spool and its activity queue's suffix, its host
#: name and a random part (`worker.upload_process_id`).
PROCESS_ID: Final = re.compile(rf"[A-Za-z0-9][A-Za-z0-9.-]{{0,{PROCESS_ID_MAX - 1}}}")
#: A file in another process's folder older than this has no live run: no run outlives
#: `run_timeout` of the largest upload, and the hour's margin covers a clock step.
STALE_AFTER: Final = run_timeout(max(API_UPLOAD_KINDS.values())).total_seconds() + 3600.0
#: How often a put heartbeats while its request is open, beside the chunks it reads: S3's
#: answer after the last chunk of a large body may take longer than `PUT_HEARTBEAT`.
PUT_BEAT_S: Final = 15.0


class ApiUploadDeclinedError(Exception):
    """Core does not take this blob: it goes up with the store's keys. ``reason`` says why."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


class ApiUploadError(Exception):
    """An upload through core failed. Its text never holds the upload's URL or headers,
    which carry a signature."""


def _timeout(size: int) -> httpx.Timeout:
    return httpx.Timeout(wait_s(size), connect=10.0)


def _refusal(step: str, error: CrudRefusedError) -> str:
    reason = error.problem.get("reason")
    return f"blob {step}: HTTP {error.status}" + (f" {reason}" if reason else "")


class UploadActivities:
    """`BlobUpload`'s activities, on the worker that holds the spooled bytes. A begin's grant
    stays in ``_grants``, never in the history: its URL and headers carry a signature."""

    def __init__(
        self,
        crud: CrudClient,
        store: httpx.AsyncClient,
        spool: Path,
        *,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._crud = crud
        self._store = store
        #: This process's own folder of the spool (`ApiUploads.prepare` sets it).
        self.spool = spool
        self._clock = clock
        self._grants: dict[str, tuple[float, str, dict[str, str]]] = {}

    def all(self) -> list[Callable[..., Any]]:
        return [self.begin, self.put, self.commit, self.release]

    def spooled(self, name: str) -> Path:
        """The spool's file of ``name``. A name that is not one `_spool` gives, or that
        resolves outside the spool, is a non-retryable refusal: the input is never a path.
        `SPOOL_NAME` holds no ``/``, ``\\`` or ``.``, so it refuses an empty name, a path and
        ``..`` too."""
        if SPOOL_NAME.fullmatch(name) is None:
            raise ApplicationError(
                "not a spooled file's name", type="bad_spool_name", non_retryable=True
            )
        root = self.spool.resolve()
        path = (root / name).resolve()
        if path.parent != root:
            raise ApplicationError(
                "not a spooled file's name", type="bad_spool_name", non_retryable=True
            )
        return path

    @activity.defn(name=BEGIN_ACTIVITY)
    async def begin(self, ask: BeginInput) -> Begun:
        body = {"kind": ask.kind, "size": ask.size, "sha256": ask.sha256, "media_type": MEDIA_TYPE}
        try:
            response = await self._crud.request(
                "POST", f"{BASE}/uploads", json=body, budget=BEGIN_BUDGET
            )
        except CrudRefusedError as error:
            reason = error.problem.get("reason")
            if reason in DECLINED or error.status in (403, 404):
                # 403: a credential without crud.blobs; 404: a core that serves no area blobs.
                return Begun(declined=str(reason or error.status))
            raise ApplicationError(
                _refusal("upload", error), type="refused", non_retryable=True
            ) from None
        except CrudUnavailableError as error:
            if error.problem.get("reason") == "store_full":
                # A 507, which the client tries again as any 5xx within the begin's budget.
                detail = str(error.problem.get("detail", "the store is full"))
                raise ApplicationError(detail, type="store_full", non_retryable=True) from None
            if error.failure in ("route_missing", "reexchange"):
                return Begun(declined=error.failure)
            raise
        upload = response.json()
        if not (
            isinstance(upload, dict)
            and isinstance(upload.get("upload_id"), str)
            and isinstance(upload.get("url"), str)
            and isinstance(upload.get("headers"), dict)
        ):
            raise ApplicationError(
                "an answer without an upload", type="bad_answer", non_retryable=True
            )
        now = self._clock()
        for upload_id in [k for k, (at, _, _) in self._grants.items() if now - at > GRANT_TTL]:
            del self._grants[upload_id]
        headers = {str(k): str(v) for k, v in upload["headers"].items()}
        self._grants[upload["upload_id"]] = (now, upload["url"], headers)
        return Begun(upload_id=upload["upload_id"])

    def forget(self, upload_id: str) -> None:
        """Drop the grant of an upload nothing will put or commit."""
        self._grants.pop(upload_id, None)

    @activity.defn(name=PUT_ACTIVITY)
    async def put(self, ask: PutInput) -> Sent:
        """PUT the spooled file, from its start, to the upload's URL. A transport failure, a
        5xx or a 429 is retried by Temporal: the same bytes to the same staging object, so a
        second PUT changes nothing."""
        path = self.spooled(ask.name)
        grant = self._grants.get(ask.upload_id)
        if grant is None:
            return Sent(restart="grant_lost")
        _, url, granted = grant
        try:
            spooled = await asyncio.to_thread(lambda: path.stat().st_size)
        except FileNotFoundError:
            spooled = None
        if spooled != ask.size:
            raise ApplicationError(
                "the upload's spooled bytes are gone", type="source_gone", non_retryable=True
            )
        headers = {**granted, "Content-Length": str(ask.size)}
        sent = [0]
        beating = asyncio.create_task(_beat(sent))
        with span("store.api_upload.put", kind=SpanKind.CLIENT) as current:
            current.set_attribute("http.request.method", "PUT")
            current.set_attribute("server.address", "s3")
            try:
                response = await self._store.put(
                    url, content=_chunks(path, sent), headers=headers, timeout=_timeout(ask.size)
                )
            except httpx.TransportError as error:
                # Not the error's text: an httpx error can quote the URL.
                raise ApplicationError(
                    f"blob put: {type(error).__name__}", type="put_failed"
                ) from None
            finally:
                beating.cancel()
                with suppress(asyncio.CancelledError):
                    await beating
            current.set_attribute("http.response.status_code", response.status_code)
        status = response.status_code
        if status // 100 == 2:
            return Sent()
        if status >= 500 or status == 429:
            raise ApplicationError(f"blob put: HTTP {status}", type="put_failed")
        raise ApplicationError(f"blob put: HTTP {status}", type="put_refused", non_retryable=True)

    @activity.defn(name=COMMIT_ACTIVITY)
    async def commit(self, ask: CommitInput) -> Committed:
        try:
            response = await self._crud.request(
                "POST",
                f"{BASE}/uploads/{ask.upload_id}/commit",
                budget=COMMIT_BUDGET + wait_s(ask.size),
                timeout=_timeout(ask.size),
            )
        except CrudRefusedError as error:
            self._grants.pop(ask.upload_id, None)
            reason = error.problem.get("reason")
            if reason in RESTART:
                return Committed(restart=str(reason))
            # A 409 on size or sha256: the bytes are not the ones named; no retry fixes it.
            kind = "mismatch" if error.status == 409 else "refused"
            raise ApplicationError(
                _refusal("commit", error), type=kind, non_retryable=True
            ) from None
        committed = response.json()
        self._grants.pop(ask.upload_id, None)
        if not (
            isinstance(committed, dict)
            and committed.get("sha256") == ask.sha256
            and committed.get("size") == ask.size
            and committed.get("key") == content_index_key(cast(BlobKind, ask.kind), ask.sha256)
        ):
            raise ApplicationError(
                "the commit named another blob", type="mismatch", non_retryable=True
            )
        return Committed()

    @activity.defn(name=RELEASE_ACTIVITY)
    async def release(self, name: str) -> None:
        path = self.spooled(name)
        await asyncio.to_thread(path.unlink, missing_ok=True)


async def _beat(sent: list[int]) -> None:
    """Heartbeat every `PUT_BEAT_S` while a put's request is open, with the bytes read."""
    while True:
        await asyncio.sleep(PUT_BEAT_S)
        activity.heartbeat(sent[0])


async def _chunks(path: Path, sent: list[int]) -> AsyncIterator[bytes]:
    """The file's bytes from its start, each chunk read in a thread; a heartbeat per chunk.
    ``sent`` counts the bytes read."""
    handle = await asyncio.to_thread(path.open, "rb")
    try:
        while chunk := await asyncio.to_thread(handle.read, PUT_CHUNK):
            sent[0] += len(chunk)
            activity.heartbeat(sent[0])
            yield chunk
    finally:
        await asyncio.to_thread(handle.close)


def _sweep(root: Path, own: Path, now: float) -> None:
    """Remove what other processes left in the spool ``root`` once it is older than
    `STALE_AFTER`. A live upload's file is newer, so a start never takes a file a run of
    another process still reads, though the replicas share the root."""
    cutoff = now - STALE_AFTER
    for entry in root.iterdir():
        if entry == own:
            continue
        try:
            if entry.is_dir() and not entry.is_symlink():
                for file in entry.iterdir():
                    if file.lstat().st_mtime < cutoff:
                        file.unlink(missing_ok=True)
                if entry.stat().st_mtime < cutoff:
                    entry.rmdir()  # only once empty, else OSError
            elif entry.lstat().st_mtime < cutoff:
                entry.unlink(missing_ok=True)
        except OSError:
            # Another process removed it first, or the folder still holds a newer file.
            continue


def _spool(spool: Path, kind: str, sha256: str, data: BlobData) -> Path:
    """``data`` from where it is now, as a file of this worker's spool: one per caller, so a
    run's release never takes the file of another caller's run."""
    path = spool / f"{kind}-{sha256}-{uuid.uuid4().hex}"
    with path.open("wb") as out:
        if isinstance(data, bytes):
            out.write(data)
        else:
            shutil.copyfileobj(data, out, PUT_CHUNK)
    return path


def _failure(failed: WorkflowFailureError) -> Exception:
    """The run's failure as the caller's error: `StoreFullError` on core's 507, else
    `ApiUploadError` with the failure's own text (an activity's, which never quotes the URL)."""
    cause: BaseException | None = failed.cause
    while cause is not None and not isinstance(cause, ApplicationError):
        cause = cause.__cause__ or getattr(cause, "cause", None)
    if isinstance(cause, ApplicationError):
        if cause.type == "store_full":
            return StoreFullError(cause.message)
        return ApiUploadError(cause.message)
    return ApiUploadError(f"blob upload: {failed.cause or failed}")


class ApiUploads:
    """Stores bytes through core's area ``blobs`` with the render worker's credential: one
    `BlobUpload` run per upload. ``spool`` is the spool's root, which other processes may
    share (the data volume's ``cache/`` when ``SCADBUDDY_SPOOL_DIR`` is unset): `prepare`
    gives this process a folder of its own in it."""

    def __init__(
        self, crud: CrudClient, spool: Path, *, store: httpx.AsyncClient | None = None
    ) -> None:
        self._store = store or httpx.AsyncClient()
        self._root = spool
        self._spool = spool
        self.activities = UploadActivities(crud, self._store, spool)
        self._client: Client | None = None
        self._workflow_queue = ""
        self._activity_queue = ""

    async def aclose(self) -> None:
        await self._store.aclose()

    @property
    def spool(self) -> Path:
        """This process's own folder of the spool, once `prepare` ran."""
        return self._spool

    async def prepare(self, process: str, *, now: float | None = None) -> Path:
        """Make ``<spool>/<process>``, this process's own folder: its uploads are spooled
        there and its activities read only there. Another process's folder is left alone,
        but for what is older than `STALE_AFTER` (`_sweep`), since the replicas may share
        the spool's root."""
        if PROCESS_ID.fullmatch(process) is None or ".." in process:
            raise ValueError(f"not a process id: {process!r}")
        own = self._root / process
        # Off the loop: the root may be on the shared data volume (NFS).
        await asyncio.to_thread(own.mkdir, parents=True, exist_ok=True)
        await asyncio.to_thread(_sweep, self._root, own, time.time() if now is None else now)
        self._spool = own
        self.activities.spool = own
        return own

    async def bind(self, client: Client, *, workflow_queue: str, process: str) -> Worker:
        """The worker of this process's own activity queue,
        ``<workflow_queue>-blob-uploads-<process>``, which runs the activities of every run
        this process starts, over its folder ``<spool>/<process>`` (`prepare`). The runs
        themselves go on ``workflow_queue`` (the render queue, whose worker registers
        `BlobUpload`)."""
        await self.prepare(process)
        self._client = client
        self._workflow_queue = workflow_queue
        self._activity_queue = f"{workflow_queue}-blob-uploads-{process}"
        return Worker(client, task_queue=self._activity_queue, activities=self.activities.all())

    async def start(
        self, kind: BlobKind, sha256: str, size: int, path: Path
    ) -> WorkflowHandle[Any, BlobUploadResult]:
        """Start the run of these bytes, or join the one that runs (its own file then goes
        unused)."""
        if self._client is None:
            raise ApiUploadDeclinedError("no_worker")
        return await self._client.start_workflow(
            BlobUpload.run,
            BlobUploadInput(
                kind=kind,
                sha256=sha256,
                size=size,
                name=path.name,
                activity_queue=self._activity_queue,
            ),
            id=upload_workflow_id(kind, sha256),
            task_queue=self._workflow_queue,
            id_conflict_policy=WorkflowIDConflictPolicy.USE_EXISTING,
            id_reuse_policy=WorkflowIDReusePolicy.ALLOW_DUPLICATE,
            execution_timeout=run_timeout(size),
        )

    async def check(self, kind: BlobKind) -> None:
        """Return when core would take an upload of ``kind`` from this worker now: the
        route answers on the port this worker reaches, its credential holds
        ``crud.blobs``, core lets it upload the kind, and the store takes uploads. It
        asks core for an upload of no bytes and uses none of it: core keeps no row for
        a begin, and nothing is PUT. For a caller whose own work before the upload is
        long (a mesh repair). Core's begin counts one more object against the store's
        caps, so a store at its count cap answers ``store_full`` here whatever the
        caller would send. Raises `ApiUploadDeclinedError` when core does not take
        the kind (or this process runs no upload worker), `StoreFullError` on core's
        507, and `ApiUploadError` when core refuses otherwise or does not answer within
        `BEGIN_BUDGET`."""
        if kind not in API_UPLOAD_KINDS:
            raise ApiUploadDeclinedError("kind_not_allowed")
        if self._client is None:
            raise ApiUploadDeclinedError("no_worker")
        try:
            begun = await self.activities.begin(
                BeginInput(kind=kind, sha256=NO_BYTES_SHA256, size=0)
            )
        except ApplicationError as failed:
            if failed.type == "store_full":
                raise StoreFullError(failed.message) from None
            raise ApiUploadError(failed.message) from None
        except CrudUnavailableError as failed:
            raise ApiUploadError(
                f"blob upload: the API did not answer ({failed.failure})"
            ) from None
        if begun.declined is not None:
            raise ApiUploadDeclinedError(begun.declined)
        if begun.upload_id is not None:
            self.activities.forget(begun.upload_id)

    async def upload(self, kind: BlobKind, data: BlobData, *, sha256: str, size: int) -> None:
        """Store ``data``, of ``sha256`` and ``size``, from where it is now, as the content
        object of ``kind``. Raises `ApiUploadDeclinedError` when core does not take it
        (nothing was stored), `StoreFullError` on core's 507, `ApiUploadError` when the run
        failed. Sent again, it stores the same object: the object is named by its bytes,
        and a commit sent again answers the same."""
        limit = API_UPLOAD_KINDS.get(kind)
        if limit is None:
            raise ApiUploadDeclinedError("kind_not_allowed")
        if size > limit:
            raise ApiUploadDeclinedError("upload_too_large")
        if self._client is None:
            raise ApiUploadDeclinedError("no_worker")
        path = await asyncio.to_thread(_spool, self._spool, kind, sha256, data)
        try:
            handle = await self.start(kind, sha256, size, path)
        except BaseException:
            # No run names the file.
            await asyncio.to_thread(path.unlink, missing_ok=True)
            raise
        # Any end of the wait but the run's own (a cancel, a lost answer from Temporal) leaves
        # the file to the run's release: the run, and callers that joined it, may still read
        # it. A file no release takes (a run that never got to its release) is swept with
        # its folder at a later start, once `STALE_AFTER` has passed.
        try:
            result = await handle.result()
        except WorkflowFailureError as failed:
            await asyncio.to_thread(path.unlink, missing_ok=True)
            raise _failure(failed) from None
        # The run's release removed it, unless this caller joined another caller's run.
        await asyncio.to_thread(path.unlink, missing_ok=True)
        if result.declined is not None:
            raise ApiUploadDeclinedError(result.declined)


class ApiUploadS3Backend(S3ContentBackend):
    """The S3 backend whose uploads go through core (`ApiUploads`); a blob core does not take
    goes up with the store's keys, as `S3ContentBackend` sends it."""

    def __init__(self, settings: S3Settings, uploads: ApiUploads, **options: Any) -> None:
        super().__init__(settings, **options)
        self.uploads = uploads

    async def aclose(self) -> None:
        try:
            await self.uploads.aclose()
        finally:
            await super().aclose()

    async def upload(
        self,
        kind: BlobKind,
        data: BlobData,
        *,
        name: str,
        scope: BlobScope,
        digest: tuple[str, int] | None = None,
    ) -> str:
        if digest is None:
            digest = await traced_thread(
                "store.digest", blob_digest, data, attributes={"scadbuddy.blob_kind": kind}
            )
        if kind not in API_UPLOAD_KINDS:
            # A kind core never takes goes up with the keys, unmarked: the `store.upload`
            # spans' path then counts the render's pieces and outputs only.
            return await super().upload(kind, data, name=name, scope=scope, digest=digest)
        sha256, size = digest
        key = object_key(self.settings.prefix, kind, sha256)
        if await self.exists(key):
            # The store holds these bytes already: no PUT and no commit, as
            # `S3ContentBackend.upload` skips the object (a HEAD, with the keys, as every
            # HEAD of this worker still is).
            with span("store.upload", attributes={"scadbuddy.blob_kind": kind}) as current:
                current.set_attribute("scadbuddy.blob_upload.path", "held")
            return key
        # Where the bytes start: the spool reads the stream to its end, and a caller that
        # hands the same stream on sends the same bytes (`S3ContentBackend`).
        start = None if isinstance(data, bytes) else data.tell()
        attributes = {"scadbuddy.blob_kind": kind, "scadbuddy.bytes": size}
        with span("store.upload", attributes=attributes) as current:
            try:
                await self.uploads.upload(kind, data, sha256=sha256, size=size)
            except ApiUploadDeclinedError as declined:
                current.set_attribute("scadbuddy.blob_upload.path", "direct")
                current.set_attribute("scadbuddy.blob_upload.declined", declined.reason)
                logger.warning(
                    "core took no upload of this blob; storing it with the store's keys",
                    extra={"kind": kind, "size": size, "reason": declined.reason},
                )
            else:
                current.set_attribute("scadbuddy.blob_upload.path", "api")
                return key
            finally:
                if start is not None and not isinstance(data, bytes):
                    await asyncio.to_thread(_seek, data, start)
            return await super().upload(kind, data, name=name, scope=scope, digest=digest)


def _seek(data: BinaryIO, start: int) -> None:
    data.seek(start)
