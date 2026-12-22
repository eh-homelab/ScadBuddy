"""The activity `invoice_text_read` (#8774) against a fake CRUD service and bucket, in local
mode (``SCADBUDDY_INTAKE_SANDBOX=unsafe-local``): the read, the download, the child's text
verdict and the failure types; and the wire vectors that Go loads too."""

from __future__ import annotations

import asyncio
import gc
import hashlib
import io
import json
import os
import threading
import time
import traceback
import zipfile
from pathlib import Path
from typing import Any

import httpx
import pytest
from temporalio.api.failure.v1 import Failure
from temporalio.converter import DataConverter
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.auth.service_auth import ServiceAuth
from scadbuddy.core import heartbeat as heartbeat_module
from scadbuddy.crud.client import CrudClient
from scadbuddy.intake_worker import activities as activities_module
from scadbuddy.intake_worker import runner, sandbox
from scadbuddy.intake_worker.activities import INVOICE_FILES, IntakeActivities
from scadbuddy.intake_worker.child import UPLOAD, VERDICT
from scadbuddy.intake_worker.invoice_wire import (
    INVOICE_TEXT_FAILURES,
    InvoiceFileRead,
    InvoiceText,
    InvoiceTextAsk,
)
from scadbuddy.intake_worker.pdf_text import MAX_TEXT_BYTES
from tests.crud.test_client import Source
from tests.intake_worker.test_pdf_text import pdf_with

HEADER = {"X-ScadBuddy-Crud": "1"}
INVOICE = "0f0e0d0c-0000-4000-8000-000000000002"
GET_URL = "https://bucket.example/shop/invoices/abc.pdf?X-Amz-Signature=s"
VECTORS = Path(__file__).resolve().parents[3] / "test-fixtures/inventory/invoice-text-wire.json"
TOKEN = "Zk3q" * 10


class Fake:
    """The CRUD service's invoice-file read and the bucket, answering from what they hold."""

    def __init__(self, data: bytes) -> None:
        self.data = data
        #: What the bucket answers to the presigned GET (another file: the bytes changed).
        self.served = data
        self.sha256 = hashlib.sha256(data).hexdigest()
        #: The read's refusal as (status, reason); None answers the read.
        self.refusal: tuple[int, str] | None = None
        #: Answer the read as a missing route: a 404 without the CRUD header.
        self.missing = False
        #: The answer's zip entry: the blob is a piece that holds the file there.
        self.entry: str | None = None
        self.reads: list[dict[str, Any]] = []

    def crud(self, request: httpx.Request) -> httpx.Response:
        if self.missing:
            return httpx.Response(404, json={"detail": "Not Found"})
        if request.url.path != f"{INVOICE_FILES}/{INVOICE}/read":
            return httpx.Response(404, json={"detail": "Not Found"})
        self.reads.append(json.loads(request.content))
        if self.refusal is not None:
            status, reason = self.refusal
            problem = {"status": status, "detail": "d", "reason": reason}
            return httpx.Response(status, json=problem, headers=HEADER)
        body = {
            "url": GET_URL,
            "size": len(self.data),
            "sha256": self.sha256,
            "media_type": "application/pdf",
        }
        if self.entry is not None:
            body["entry"] = self.entry
        return httpx.Response(200, json=body, headers=HEADER)

    def bucket(self, request: httpx.Request) -> httpx.Response:
        assert str(request.url) == GET_URL
        return httpx.Response(200, content=self.served)


async def read_text(
    fake: Fake,
    tmp_path: Path,
    *,
    sandbox_url: str | None = None,
    beats: list[object] | None = None,
) -> InvoiceText:
    crud = CrudClient(
        "http://api",
        "intake",
        ServiceAuth(Source()),
        transport=httpx.MockTransport(fake.crud),
        unavailable_budget=0.2,
        backoff=0.01,
    )
    http = httpx.AsyncClient(transport=httpx.MockTransport(fake.bucket))
    work = tmp_path / "work"
    work.mkdir(exist_ok=True)
    activities = IntakeActivities(
        crud,
        work,
        http,
        sandbox_url=sandbox_url,
        sandbox_token=TOKEN if sandbox_url else None,
    )
    env = ActivityEnvironment()
    if beats is not None:
        env.on_heartbeat = lambda *details: beats.append(details)
    try:
        ask = InvoiceTextAsk(invoice_id=INVOICE, sha256=fake.sha256)
        result: InvoiceText = await env.run(activities.invoice_text, ask)
        return result
    finally:
        await activities.aclose()
        await crud.aclose()


def assert_names_no_url(error: BaseException) -> None:
    """Neither the error's message, nor its traceback as a log writes it, nor the failure
    Temporal records for it names a presigned URL (its query carries its signature)."""
    failure = Failure()
    DataConverter.default.failure_converter.to_failure(
        error, DataConverter.default.payload_converter, failure
    )
    for text in (str(error), "".join(traceback.format_exception(error)), str(failure)):
        assert "bucket.example" not in text and "Signature" not in text, text


async def failure(fake: Fake, tmp_path: Path) -> ApplicationError:
    with pytest.raises(ApplicationError) as failed:
        await read_text(fake, tmp_path)
    assert failed.value.non_retryable
    return failed.value


@pytest.fixture
def short_read(monkeypatch: pytest.MonkeyPatch) -> None:
    """The read's budget made short, so a missing route fails at once."""
    monkeypatch.setattr(activities_module, "READ_BUDGET", 0.2)


async def test_the_activity_reads_the_file_through_the_presigned_url(tmp_path: Path) -> None:
    pages = ["Order BBLUS0000FIXTURE1", "A06-R0-1.75-1000-SPL"]
    fake = Fake(pdf_with(tmp_path, pages).read_bytes())
    beats: list[object] = []
    assert (await read_text(fake, tmp_path, beats=beats)).pages == pages
    assert fake.reads == [{"sha256": fake.sha256}]
    assert beats
    assert list((tmp_path / "work").iterdir()) == []  # the scratch folder is gone


def piece(entries: dict[str, bytes]) -> bytes:
    """A zip of ``entries``, as the API's piece blob packs an invoice's file."""
    packed = io.BytesIO()
    with zipfile.ZipFile(packed, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries.items():
            archive.writestr(name, data)
    return packed.getvalue()


async def test_a_piece_blob_is_read_through_its_entry(tmp_path: Path) -> None:
    pages = ["Order BBLUS0000FIXTURE1"]
    fake = Fake(piece({"file": pdf_with(tmp_path, pages).read_bytes()}))
    fake.entry = "file"
    assert (await read_text(fake, tmp_path)).pages == pages
    assert list((tmp_path / "work").iterdir()) == []


async def test_a_piece_unpacks_off_the_event_loop_so_the_activity_keeps_beating(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11336: the unpack runs on a thread, so the heartbeat goes on while it inflates.
    The unpack waits for beats past the first; on the event loop none could come."""
    monkeypatch.setattr(heartbeat_module, "HEARTBEAT_EVERY", 0.01)
    beats: list[object] = []
    during: list[int] = []
    unpack = activities_module._unpack

    def slow_unpack(packed: Path, entry: str, file: Path) -> None:
        start = len(beats)
        deadline = time.monotonic() + 5
        while len(beats) < start + 2 and time.monotonic() < deadline:
            time.sleep(0.01)
        during.append(len(beats) - start)
        unpack(packed, entry, file)

    monkeypatch.setattr(activities_module, "_unpack", slow_unpack)
    pages = ["Order BBLUS0000FIXTURE1"]
    fake = Fake(piece({"file": pdf_with(tmp_path, pages).read_bytes()}))
    fake.entry = "file"
    assert (await read_text(fake, tmp_path, beats=beats)).pages == pages
    assert during and during[0] >= 2


async def test_a_cancelled_unpack_ends_before_its_scratch_folder_is_removed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11336: a cancel of the activity during the unpack waits for the unpack's thread, so
    the thread never writes into a scratch folder that was removed under it."""
    started = threading.Event()
    release = threading.Event()
    folder_there: list[bool] = []

    def held_unpack(packed: Path, entry: str, file: Path) -> None:
        started.set()
        release.wait(5)
        folder_there.append(file.parent.is_dir())

    monkeypatch.setattr(activities_module, "_unpack", held_unpack)
    fake = Fake(piece({"file": pdf_with(tmp_path, ["x"]).read_bytes()}))
    fake.entry = "file"
    run = asyncio.ensure_future(read_text(fake, tmp_path))
    while not started.is_set():
        await asyncio.sleep(0.01)
    run.cancel()
    await asyncio.sleep(0.05)
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await run
    assert folder_there == [True]
    assert list((tmp_path / "work").iterdir()) == []


async def test_a_cancelled_unpack_that_fails_logs_no_unretrieved_exception(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11360: an unpack that fails after the activity was cancelled has its exception read,
    so asyncio logs no "Task exception was never retrieved" for its thread."""
    started = threading.Event()
    release = threading.Event()
    handled: list[str] = []
    asyncio.get_running_loop().set_exception_handler(
        lambda _loop, context: handled.append(str(context["message"]))
    )

    def failing_unpack(packed: Path, entry: str, file: Path) -> None:
        started.set()
        release.wait(5)
        raise ValueError("an unreadable zip")

    monkeypatch.setattr(activities_module, "_unpack", failing_unpack)
    fake = Fake(piece({"file": pdf_with(tmp_path, ["x"]).read_bytes()}))
    fake.entry = "file"
    run = asyncio.ensure_future(read_text(fake, tmp_path))
    while not started.is_set():
        await asyncio.sleep(0.01)
    run.cancel()
    await asyncio.sleep(0.05)
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await run
    del run
    gc.collect()
    await asyncio.sleep(0)
    assert handled == []


async def test_a_piece_blob_without_its_entry_is_unreadable(tmp_path: Path) -> None:
    fake = Fake(piece({"other": b"%PDF-1.7"}))
    fake.entry = "file"
    assert (await failure(fake, tmp_path)).type == "unreadable"


async def test_a_piece_blob_that_is_not_a_zip_is_unreadable(tmp_path: Path) -> None:
    fake = Fake(b"%PDF-1.7 not a zip")
    fake.entry = "file"
    assert (await failure(fake, tmp_path)).type == "unreadable"


async def test_a_piece_entry_past_the_cap_is_unreadable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = Fake(piece({"file": b"%PDF-1.7" + b" " * 4096}))
    fake.entry = "file"
    monkeypatch.setattr(activities_module, "MAX_MODEL_FILE_BYTES", 1024)
    assert (await failure(fake, tmp_path)).type == "unreadable"


async def test_a_download_of_other_bytes_is_file_changed(tmp_path: Path) -> None:
    data = pdf_with(tmp_path, ["Order"]).read_bytes()
    fake = Fake(data)
    fake.served = data[:-1] + bytes([data[-1] ^ 1])  # the same size, one bit changed
    assert (await failure(fake, tmp_path)).type == "file_changed"


async def test_a_download_of_another_size_is_file_changed(tmp_path: Path) -> None:
    data = pdf_with(tmp_path, ["Order"]).read_bytes()
    fake = Fake(data)
    fake.served = data + b"\n"
    assert (await failure(fake, tmp_path)).type == "file_changed"


async def test_a_read_of_another_sha256_is_file_changed(tmp_path: Path) -> None:
    fake = Fake(pdf_with(tmp_path, ["Order"]).read_bytes())
    original = fake.crud

    def other(request: httpx.Request) -> httpx.Response:
        answer = original(request)
        body = json.loads(answer.content)
        body["sha256"] = "0" * 64
        return httpx.Response(200, json=body, headers=HEADER)

    fake.crud = other  # type: ignore[method-assign]
    assert (await failure(fake, tmp_path)).type == "file_changed"


@pytest.mark.parametrize("status", [403, 404, 500])
async def test_a_bucket_refusal_fails_the_activity_naming_no_url(
    tmp_path: Path, status: int
) -> None:
    """An expired presign answers 403: the failure says the status, never the signed URL,
    in its message, its log's traceback or the failure Temporal records."""
    fake = Fake(pdf_with(tmp_path, ["Order"]).read_bytes())
    fake.bucket = lambda request: httpx.Response(status)  # type: ignore[method-assign]
    with pytest.raises(Exception, match=str(status)) as failed:
        await read_text(fake, tmp_path)
    assert_names_no_url(failed.value)


async def test_a_bucket_out_of_reach_fails_the_activity_naming_no_url(tmp_path: Path) -> None:
    fake = Fake(pdf_with(tmp_path, ["Order"]).read_bytes())

    def unreachable(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout(f"no answer from {request.url}", request=request)

    fake.bucket = unreachable  # type: ignore[method-assign]
    with pytest.raises(Exception, match="ReadTimeout") as failed:
        await read_text(fake, tmp_path)
    assert_names_no_url(failed.value)


async def test_a_read_answer_of_another_shape_is_unreadable_naming_no_url(tmp_path: Path) -> None:
    """pydantic's error quotes its input: an answer with an extra field holding the URL must
    not put that URL in the failure."""
    fake = Fake(pdf_with(tmp_path, ["Order"]).read_bytes())
    original = fake.crud

    def extra(request: httpx.Request) -> httpx.Response:
        body = json.loads(original(request).content)
        return httpx.Response(200, json={**body, "signed": GET_URL}, headers=HEADER)

    fake.crud = extra  # type: ignore[method-assign]
    failed = await failure(fake, tmp_path)
    assert failed.type == "unreadable"
    assert_names_no_url(failed)


async def test_a_child_crash_is_unreadable_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def silent(*args: Any, **kwargs: Any) -> int:
        return 0  # exits cleanly, writes no verdict

    monkeypatch.setattr(runner, "run_child", silent)
    fake = Fake(pdf_with(tmp_path, ["Order"]).read_bytes())
    assert (await failure(fake, tmp_path)).type == "unreadable"


@pytest.mark.parametrize(
    ("data", "reason"),
    [
        (b"PK\x03\x04" + b"\x00" * 64, "not_a_pdf"),
        (b"%PDF-1.7\n" + b"\xff" * 256, "unreadable"),
    ],
)
async def test_a_childs_refusal_is_its_type(tmp_path: Path, data: bytes, reason: str) -> None:
    assert (await failure(Fake(data), tmp_path)).type == reason


async def test_an_encrypted_pdf_is_encrypted(tmp_path: Path) -> None:
    from reportlab.lib.pdfencrypt import StandardEncryption

    locked = StandardEncryption("user-secret", ownerPassword="owner-secret")
    fake = Fake(pdf_with(tmp_path, ["Order"], encrypt=locked).read_bytes())
    assert (await failure(fake, tmp_path)).type == "encrypted"


async def test_a_404_with_no_area_is_invoice_files_unserved(
    tmp_path: Path, short_read: None
) -> None:
    fake = Fake(pdf_with(tmp_path, ["Order"]).read_bytes())
    fake.missing = True
    assert (await failure(fake, tmp_path)).type == "invoice_files_unserved"


@pytest.mark.parametrize(
    ("status", "reason", "kind"),
    [
        (409, "file_changed", "file_changed"),
        (409, "store_not_s3", "store_not_s3"),
        (404, "invoice_file_not_found", "unreadable"),
        (422, "anything_else", "unreadable"),
    ],
)
async def test_a_refused_read_keeps_task_2s_code_or_is_unreadable(
    tmp_path: Path, short_read: None, status: int, reason: str, kind: str
) -> None:
    fake = Fake(pdf_with(tmp_path, ["Order"]).read_bytes())
    fake.refusal = (status, reason)
    assert (await failure(fake, tmp_path)).type == kind


async def test_non_ascii_text_fits_the_text_verdict_cap(tmp_path: Path) -> None:
    """Escaped as ``\\u00e9``, this page's verdict would be three times its text and past
    `runner.MAX_TEXT_VERDICT_BYTES`; written with ``ensure_ascii=False`` it is read whole."""
    line = "é" * 1000
    page = "\n".join([line] * 250)
    assert len(page.encode()) < MAX_TEXT_BYTES
    assert 3 * len(page.encode()) > runner.MAX_TEXT_VERDICT_BYTES
    fake = Fake(pdf_with(tmp_path, [page], font_size=1, line_step=3).read_bytes())
    assert (await read_text(fake, tmp_path)).pages == [page]


async def test_the_sandbox_answers_a_text_verdict_past_the_model_verdict_cap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The sandbox passes ``kind`` to the child and reads a text verdict with its own cap,
    and the worker reads the answer with that cap too. Quotes are text at its cap that JSON
    doubles, so the verdict is past `runner.MAX_VERDICT_BYTES`."""
    pages = ['"' * (MAX_TEXT_BYTES // 2)] * 2
    verdict = json.dumps({"outcome": "text", "pages": pages}).encode()
    assert runner.MAX_VERDICT_BYTES < len(verdict) <= runner.MAX_TEXT_VERDICT_BYTES
    calls: list[dict[str, Any]] = []

    async def writes_text(box: int, filename: str, **kwargs: Any) -> int:
        calls.append(kwargs)
        fd = os.open(VERDICT, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600, dir_fd=box)
        try:
            os.write(fd, verdict)
        finally:
            os.close(fd)
        return 0

    monkeypatch.setattr(sandbox, "run_child", writes_text)
    spool = tmp_path / "spool"
    spool.mkdir()
    box = sandbox.Sandbox(spool, TOKEN)
    server = await sandbox.start(box, host="127.0.0.1", port=0)
    port = server.sockets[0].getsockname()[1]
    job = tmp_path / "job"
    job.mkdir()
    (job / UPLOAD).write_bytes(b"%PDF-1.7\n")
    try:
        answered = await runner.run_check(
            job / UPLOAD,
            "invoice.pdf",
            job,
            kind="pdf_text",
            sandbox_url=f"http://127.0.0.1:{port}",
            sandbox_token=TOKEN,
        )
    finally:
        server.close()
        await server.wait_closed()
    assert answered.outcome == "text" and answered.pages == pages
    assert [call["kind"] for call in calls] == ["pdf_text"]


def test_an_old_four_key_request_is_a_model_check() -> None:
    request = {
        "filename": "box.stl",
        "timeout": 60.0,
        "address_space": runner.CHILD_ADDRESS_SPACE,
        "id": "ab" * 16,
    }
    assert runner.parse_request(json.dumps(request))["kind"] == "model"
    assert runner.parse_request(json.dumps({**request, "kind": "pdf_text"}))["kind"] == "pdf_text"
    with pytest.raises(ValueError):
        runner.parse_request(json.dumps({**request, "kind": "shell"}))
    with pytest.raises(ValueError):
        runner.parse_request(json.dumps({**request, "kind": 1}))


def test_a_text_verdict_out_of_bounds_fails_the_check() -> None:
    def parse(verdict: object, kind: runner.CheckKind = "pdf_text") -> runner.Verdict:
        return runner.parse_verdict(json.dumps(verdict).encode(), lambda: b"", kind)

    assert parse({"outcome": "text", "pages": ["a"]}).pages == ["a"]
    assert parse({"outcome": "refused", "reason": "no_text"}).reason == "no_text"
    for bad in (
        {"outcome": "text", "pages": "a"},
        {"outcome": "text", "pages": [1]},
        {"outcome": "text", "pages": ["a"] * 51},
        {"outcome": "text", "pages": ["a" * (MAX_TEXT_BYTES + 1)]},
        {"outcome": "refused", "reason": "The file is not a 3MF or an STL."},
        {"outcome": "ready", "facts": {}},
    ):
        with pytest.raises(runner.CheckCrashedError):
            parse(bad)
    with pytest.raises(runner.CheckCrashedError):
        parse({"outcome": "text", "pages": ["a"]}, "model")


def test_the_wire_vectors_load_into_their_models() -> None:
    vectors = json.loads(VECTORS.read_text())
    ask = InvoiceTextAsk.model_validate(vectors["ask"])
    read = InvoiceFileRead.model_validate(vectors["file_read"])
    text = InvoiceText.model_validate(vectors["text"])
    assert ask.sha256 == read.sha256 and text.pages
    failures = vectors["failures"]
    assert [failed["type"] for failed in failures] == list(INVOICE_TEXT_FAILURES)
    assert all(failed["non_retryable"] is True for failed in failures)
    reasons = vectors["reasons"]
    assert set(reasons) == {*INVOICE_TEXT_FAILURES, "temporal_timeout"}
    assert all(reasons[kind] == kind for kind in reasons)
    assert vectors["other_type_reason"] == "unreadable"
    with pytest.raises(ValueError):
        InvoiceTextAsk.model_validate({**vectors["ask"], "extra": 1})


def test_the_worker_does_not_wait_for_the_invoice_files_area() -> None:
    from scadbuddy.intake_worker.invoice_wire import INVOICE_FILES_AREA
    from scadbuddy.intake_worker.wire import INTAKE_AREAS

    assert INVOICE_FILES_AREA == "invoice-files" and INVOICE_FILES_AREA not in INTAKE_AREAS
