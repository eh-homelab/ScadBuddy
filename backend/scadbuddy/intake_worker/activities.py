"""The intake worker's activities (#6133, spec 2026-11-13 §7). The worker holds no database
secret and no store credential: it reaches the CRUD service's ``intake`` routes with its
service credential, and the bucket only through the URLs those routes presign.

`IntakeActivities.check`:

1. asks for the staged file (``POST …/intake/sources/{id}/read``): a presigned GET, for
   5 minutes, or a 409 when the source no longer waits for a check (then it does nothing);
2. downloads it to its scratch disk, counting bytes (at most the declared size) and
   hashing them;
3. checks it in a child process (`runner.py`, `check.py`);
4. for a ready file, asks for a presigned PUT of its preview (``…/preview``) and PUTs it;
5. posts the verdict (``PUT …/check``) with a key that is the same on each retry.

A refusal is a verdict, posted like a pass. A check that cannot finish (the child timed
out or crashed, the download failed) raises, so Temporal tries it again; `failed` posts
``failed`` once the workflow gives up.

`IntakeActivities.invoice_text` (activity ``invoice_text_read``, #8774) reads an invoice
PDF's text layer for core:

1. asks core for a presigned GET of the invoice's file by its SHA-256
   (``POST …/intake/invoice-files/{id}/read``, area ``invoice-files``) with a short budget
   (`READ_BUDGET`);
2. downloads it to its scratch disk, counting bytes and hashing them, and when core names an
   ``entry`` (the blob is a piece), writes that zip entry to `UPLOAD` (`_unpack`, on a thread);
3. reads its text in a child process (`runner.py` kind ``pdf_text``, `pdf_text.py`).

Every way it fails for good is a non-retryable `ApplicationError` whose ``type`` is one of
`invoice_wire.INVOICE_TEXT_FAILURES`; core answers that type as the proposal's reason.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import tempfile
import zipfile
import zlib
from collections.abc import Callable
from pathlib import Path
from typing import Final

import httpx
from pydantic import BaseModel, ValidationError
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.core.heartbeat import heartbeating
from scadbuddy.crud.client import (
    CrudClient,
    CrudRefusedError,
    CrudUnavailableError,
    activity_key,
)
from scadbuddy.crud.wire import PREFIX
from scadbuddy.intake_worker.child import UPLOAD
from scadbuddy.intake_worker.invoice_wire import (
    INVOICE_TEXT_ACTIVITY,
    InvoiceFileRead,
    InvoiceText,
    InvoiceTextAsk,
)
from scadbuddy.intake_worker.runner import CheckCrashedError, check_failed, run_check
from scadbuddy.intake_worker.wire import (
    CHECK_ACTIVITY,
    FAILED_ACTIVITY,
    CheckResult,
    PreviewAsk,
    PreviewSlot,
    SourceRead,
)
from scadbuddy.storefront.wire import MAX_MODEL_FILE_BYTES

BASE: Final = f"/api/v1{PREFIX}/intake/sources"
#: The problem type's last part a read answers for a source no longer waiting for a check.
NOT_CHECKING: Final = "not_checking"
_CHUNK: Final = 1 << 20
#: The bucket's answers: a download or a PUT that takes longer fails the attempt.
TRANSFER_TIMEOUT: Final = httpx.Timeout(connect=10.0, read=60.0, write=60.0, pool=10.0)
INVOICE_FILES: Final = f"/api/v1{PREFIX}/intake/invoice-files"
#: How long the invoice read retries a missing route or a 5xx: a core without the area
#: answers ``invoice_files_unserved`` soon, well inside the activity's timeout.
READ_BUDGET: float = 10.0
#: The longest an invoice PDF's text read may run in its child.
PDF_TEXT_TIMEOUT: Final = 60.0
#: Core's refusals of the read whose reason is the failure's type; any other is
#: ``unreadable``.
_READ_REFUSALS: Final = frozenset({"file_changed", "store_not_s3"})


#: The name a piece blob is downloaded under, in the scratch folder, before its entry is read
#: out to `UPLOAD`.
PACKED: Final = "packed.zip"


async def _on_thread[T](call: Callable[..., T], *args: object) -> T:
    """``call(*args)`` on a thread. A cancel waits for the thread to end before it goes on,
    so the scratch folder the thread writes in is removed only after it. The cancel then
    reads the thread's exception, so asyncio logs no "Task exception was never retrieved"
    for it."""
    work = asyncio.ensure_future(asyncio.to_thread(call, *args))
    try:
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        await asyncio.wait({work})
        if not work.cancelled():
            work.exception()
        raise


def _unpack(packed: Path, entry: str, file: Path) -> None:
    """Write the entry ``entry`` of the zip ``packed`` to ``file``, at most
    `MAX_MODEL_FILE_BYTES`, counted as it is read, not from the zip's own header."""
    try:
        with zipfile.ZipFile(packed) as archive:
            info = archive.getinfo(entry)
            if info.file_size > MAX_MODEL_FILE_BYTES:
                raise _failure("unreadable", "the invoice's file is past the sandbox's cap")
            with archive.open(info) as source, file.open("wb") as sink:
                copied = 0
                while chunk := source.read(1 << 16):
                    copied += len(chunk)
                    if copied > MAX_MODEL_FILE_BYTES:
                        raise _failure("unreadable", "the invoice's file is past the sandbox's cap")
                    sink.write(chunk)
    except KeyError:
        raise _failure("unreadable", "the invoice's blob holds no such entry") from None
    except (zipfile.BadZipFile, zlib.error, EOFError, NotImplementedError, ValueError):
        raise _failure("unreadable", "the invoice's blob is not a readable zip") from None


def _failure(kind: str, message: str) -> ApplicationError:
    """A failure that no retry fixes, of ``type`` ``kind`` (`INVOICE_TEXT_FAILURES`)."""
    return ApplicationError(message, type=kind, non_retryable=True)


class _SizeMismatchError(Exception):
    pass


class FrozenCopyChangedError(RuntimeError):
    """The download does not hash to the SHA-256 S3 computed on the frozen copy at the
    claim: the attempt fails, never a verdict."""


class BucketTransferError(RuntimeError):
    """A GET or PUT of a presigned URL failed: the bucket's status, or the type of the
    transport error. Retryable. Its message never names the URL, whose query carries the
    signature, so neither the activity's failure in Temporal's history nor a log of it
    does."""


#: What a transfer of a presigned URL can raise from httpx: its `HTTPError`s, and the
#: errors that are not one (a URL httpx refuses, a stream used wrongly).
_TRANSFER_ERRORS: Final = (httpx.HTTPError, httpx.InvalidURL, httpx.StreamError)


def _bucket_failure(what: str, error: Exception) -> BucketTransferError:
    """`BucketTransferError` for ``error``; raise it ``from None``, so the httpx error
    (whose message and request name the URL) is not its cause or context."""
    if isinstance(error, httpx.HTTPStatusError):
        return BucketTransferError(f"the bucket answered the {what} {error.response.status_code}")
    return BucketTransferError(f"the {what} failed ({type(error).__name__})")


class BadAnswerError(RuntimeError):
    """A CRUD answer is not the model it must be. Retryable. Its message names the model
    only: pydantic's error quotes the input, which can hold a presigned URL."""


def _parsed[M: BaseModel](model: type[M], response: httpx.Response) -> M:
    try:
        return model.model_validate(response.json())
    except (ValidationError, ValueError):
        raise BadAnswerError(f"the CRUD answer is not a {model.__name__}") from None


async def _fetch(
    http: httpx.AsyncClient, url: str, size: int, to: Path, headers: dict[str, str]
) -> bytes:
    """The GET of ``url`` into ``to``, counted (`_SizeMismatchError` unless it is exactly
    ``size`` bytes, stopped past it) and hashed; its SHA-256 digest. A failed GET is
    `BucketTransferError`."""
    digest = hashlib.sha256()
    taken = 0
    try:
        async with http.stream("GET", url, headers=headers) as response:
            response.raise_for_status()
            with to.open("wb") as out:
                async for chunk in response.aiter_bytes(_CHUNK):
                    taken += len(chunk)
                    if taken > size:
                        raise _SizeMismatchError
                    digest.update(chunk)
                    out.write(chunk)
    except _TRANSFER_ERRORS as error:
        raise _bucket_failure("download", error) from None
    if taken != size:
        raise _SizeMismatchError
    return digest.digest()


async def _put(http: httpx.AsyncClient, url: str, body: bytes, headers: dict[str, str]) -> None:
    """The PUT of ``body`` to the presigned ``url``; a failed PUT is `BucketTransferError`."""
    try:
        response = await http.put(url, content=body, headers=headers)
        response.raise_for_status()
    except _TRANSFER_ERRORS as error:
        raise _bucket_failure("upload", error) from None


async def _download(http: httpx.AsyncClient, read: SourceRead, to: Path) -> str:
    """The frozen copy into ``to``, at most its size in bytes; its SHA-256. ``If-Match``
    names its ETag: S3 answers 412 for any other object, and the attempt fails."""
    digest = await _fetch(http, read.url, read.size, to, {"If-Match": read.etag})
    # S3 gives the checksum as base64 of the raw digest; compared as bytes, a malformed one
    # is a mismatch.
    if read.sha256 is not None and _checksum(read.sha256) != digest:
        raise FrozenCopyChangedError("the frozen copy does not hash to its SHA-256")
    return digest.hex()


def _checksum(value: str) -> bytes | None:
    try:
        return base64.b64decode(value, validate=True)
    except binascii.Error:
        return None


class IntakeActivities:
    def __init__(
        self,
        crud: CrudClient,
        work_dir: Path,
        http: httpx.AsyncClient | None = None,
        *,
        sandbox_url: str | None,
        sandbox_token: str | None = None,
    ) -> None:
        self._crud = crud
        self._work_dir = work_dir
        #: The sandbox's Service and its RPC token: the check's child runs there
        #: (`runner.py`). None: dev-only local runs.
        self._sandbox_url = sandbox_url
        self._sandbox_token = sandbox_token
        self._http = http or httpx.AsyncClient(timeout=TRANSFER_TIMEOUT)

    async def aclose(self) -> None:
        await self._http.aclose()

    async def _post(self, source_id: str, result: CheckResult) -> None:
        await self._crud.request(
            "PUT",
            f"{BASE}/{source_id}/check",
            json=result.model_dump(mode="json"),
            idempotency_key=activity_key(1),
        )

    @activity.defn(name=CHECK_ACTIVITY)
    async def check(self, source_id: str) -> str:
        """The check (the module docstring); its outcome, or ``skipped``. It heartbeats
        while it runs (`workflow.CHECK_HEARTBEAT`)."""
        return await heartbeating(self._check(source_id))

    async def _check(self, source_id: str) -> str:
        try:
            response = await self._crud.request("POST", f"{BASE}/{source_id}/read")
        except CrudRefusedError as refusal:
            if refusal.status in (404, 409):
                activity.logger.info("source %s no longer waits for a check", source_id)
                return "skipped"
            raise
        read = _parsed(SourceRead, response)
        with tempfile.TemporaryDirectory(dir=self._work_dir, prefix="check-") as scratch:
            folder = Path(scratch)
            file = folder / "upload.bin"
            try:
                sha256 = await _download(self._http, read, file)
            except _SizeMismatchError:
                result = CheckResult(
                    outcome="refused", reason="The file is not the size it was sent as."
                )
            else:
                verdict = await run_check(
                    file,
                    read.filename,
                    folder,
                    sandbox_url=self._sandbox_url,
                    sandbox_token=self._sandbox_token,
                )
                if verdict.preview is None:
                    result = CheckResult(outcome="refused", reason=verdict.reason)
                else:
                    png = verdict.preview
                    asked = await self._crud.request(
                        "POST",
                        f"{BASE}/{source_id}/preview",
                        json=PreviewAsk(size=len(png)).model_dump(),
                    )
                    slot = _parsed(PreviewSlot, asked)
                    await _put(self._http, slot.url, png, slot.headers)
                    result = CheckResult(outcome="ready", sha256=sha256, facts=verdict.facts)
        await self._post(source_id, result)
        return result.outcome

    @activity.defn(name=FAILED_ACTIVITY)
    async def failed(self, source_id: str) -> str:
        """``failed`` posted once the check gave up; the shop can run it again."""
        await self._post(
            source_id, CheckResult(outcome="failed", reason="The check could not finish.")
        )
        return "failed"

    @activity.defn(name=INVOICE_TEXT_ACTIVITY)
    async def invoice_text(self, ask: InvoiceTextAsk) -> InvoiceText:
        """The invoice PDF's text layer (the module docstring). It heartbeats while it runs,
        as `check` does."""
        return await heartbeating(self._invoice_text(ask))

    async def _read_invoice_file(self, ask: InvoiceTextAsk) -> InvoiceFileRead:
        """Core's presigned GET of the invoice's file, or its failure."""
        try:
            response = await self._crud.request(
                "POST",
                f"{INVOICE_FILES}/{ask.invoice_id}/read",
                json={"sha256": ask.sha256},
                budget=READ_BUDGET,
            )
        except CrudUnavailableError as error:
            if error.failure == "route_missing":
                raise _failure(
                    "invoice_files_unserved", "core does not serve invoice files"
                ) from None
            # A roll guard: core answers store_not_s3 with a 409 (a refusal, below), and no
            # core build is known to answer it unavailable. Remove this branch once the
            # deploy of #8774 has rolled every core pod.
            if error.problem.get("reason") == "store_not_s3":
                raise _failure("store_not_s3", "the store presigns no URL") from None
            raise
        except CrudRefusedError as refusal:
            reason = refusal.problem.get("reason")
            kind = reason if reason in _READ_REFUSALS else "unreadable"
            raise _failure(kind, f"core refused the read ({refusal.status} {reason})") from None
        try:
            read = _parsed(InvoiceFileRead, response)
        except BadAnswerError as error:
            raise _failure("unreadable", str(error)) from None
        if read.sha256 != ask.sha256:
            raise _failure("file_changed", "the invoice's file is not the one asked for")
        if read.size > MAX_MODEL_FILE_BYTES:
            raise _failure("unreadable", "the invoice's file is past the sandbox's cap")
        return read

    async def _invoice_text(self, ask: InvoiceTextAsk) -> InvoiceText:
        read = await self._read_invoice_file(ask)
        with tempfile.TemporaryDirectory(dir=self._work_dir, prefix="invoice-") as scratch:
            folder = Path(scratch)
            file = folder / UPLOAD
            blob = file if read.entry is None else folder / PACKED
            try:
                digest = await _fetch(self._http, read.url, read.size, blob, {})
            except _SizeMismatchError:
                raise _failure("file_changed", "the download is not the file's size") from None
            if digest.hex() != ask.sha256:
                raise _failure("file_changed", "the download does not hash to its SHA-256")
            if read.entry is not None:
                await _on_thread(_unpack, blob, read.entry, file)
                await _on_thread(blob.unlink)
            try:
                verdict = await run_check(
                    file,
                    "invoice.pdf",
                    folder,
                    timeout=PDF_TEXT_TIMEOUT,
                    sandbox_url=self._sandbox_url,
                    sandbox_token=self._sandbox_token,
                    kind="pdf_text",
                )
            except CheckCrashedError as error:
                if not check_failed(error):
                    raise  # the sandbox was not reached: a later attempt may be
                raise _failure("unreadable", f"the text read failed: {error}") from None
        if verdict.pages is None:
            reason = verdict.reason or "unreadable"
            raise _failure(reason, f"the PDF's text read refused it ({reason})")
        return InvoiceText(pages=verdict.pages)
