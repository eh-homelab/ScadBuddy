"""#2169 — the dialog's background slice, and #2164 — recording the spool in a tray.

A background slice goes through the run's own path and is never queued; a run of the
same choices queues that slice rather than slicing again. The tray's spool, an SB spool
by its number, is recorded at the tray on the person's own "yes" (#6262 Task 7), then, on
a printer linked over the LAN, its slot configured over that link (#7641).
"""

from __future__ import annotations

import asyncio
import io
import json
import struct
import threading
import time
import tracemalloc
import zipfile
from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any, cast
from uuid import UUID

import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from scadbuddy.bambuddy import preview
from scadbuddy.bambuddy.client import client_for
from scadbuddy.bambuddy.models import PrinterStatus
from scadbuddy.bambuddy.models import Spool as BbSpool
from scadbuddy.bambuddy.output_reader import LocalOutputs, require
from scadbuddy.bambuddy.preview import _TOOLPATHS, PREVIEW_GRACE, sweep_preview_slices
from scadbuddy.bambuddy.print_run import PrintRunRequest
from scadbuddy.bambuddy.print_source import OutputSource, ReadOutOfMemoryError
from scadbuddy.bambuddy.trays import seen_trays
from scadbuddy.core.events import Event, PreviewSliceEvent
from scadbuddy.core.paths import DataPaths
from scadbuddy.filament import unknown_resolve
from scadbuddy.filament.component import FILAMENT, Filament
from scadbuddy.filament.models import Material, SpoolCreate
from scadbuddy.filament.unknown_resolve import ResolveInput, ResolveOutput
from scadbuddy.filament.unknown_tray_rows import note_on
from scadbuddy.main import _unknown_tray_activities
from scadbuddy.operations.component import OPERATIONS
from scadbuddy.preview_follow.component import PREVIEW_FOLLOWS
from scadbuddy.printers import tray_configure
from scadbuddy.printers.lan import LanPrinter
from scadbuddy.printers.models import LanLink
from scadbuddy.render import view_child
from scadbuddy.spools.models import SeenTray
from scadbuddy.workflows import lan_command as lan_command_module
from tests.api.conftest import follow_operation
from tests.api.test_customers import create as create_customer
from tests.api.test_orders import create_order
from tests.api.test_orders_lifecycle import add_item
from tests.api.test_print_filaments import prepared, queue_route
from tests.api.test_print_run_choices import body, run_print, run_routes, two_plate_output
from tests.api.test_printer_slots import SERIAL, idle, pla, printers_of
from tests.api.test_recent_outputs import saved
from tests.api.test_send import BASE, configure, upload_route
from tests.api.test_settings_runtime import _state
from tests.api.test_versions import SLUG, upload
from tests.bambuddy.conftest import recording
from tests.printers.conftest import KEK
from tests.support.lan_script import Scripted, script_printer
from tests.support.operations import press
from tests.support.printers import linked_printer
from tests.support.row_outputs import mark_storefront
from tests.support.sb_rows import seed_sb_spools

pytestmark = [pytest.mark.requires_postgres, pytest.mark.usefixtures("recorded_sb_spools")]

API = f"{BASE}/api/v1"
SLICED = 77
#: The copy the run uploads (``upload_route``), which the slice job slices.
COPY = 41
CREATED = "2026-10-10T23:40:00.123456"


def start_slice(
    client: TestClient, output_id: str, json: dict[str, Any], *, fresh: bool = False
) -> dict[str, Any]:
    """Start the background slice and follow it: the route answers 202 with the running
    operation as soon as it is recorded, never after the slice (#2462), which used to
    hold every start for the whole 10 s command deadline. ``fresh`` is the dialog's
    Reslice (#4433)."""
    started = client.post(
        f"/api/v1/print/outputs/{output_id}/preview-slice",
        json=json,
        headers=press(),
        params={"fresh": "true"} if fresh else None,
    )
    assert started.status_code == 202, started.text
    op: dict[str, Any] = started.json()
    assert op["status"] == "running"
    # At the 0.1 s its own loop polled at, which the shard timings were measured with (#3510).
    op = follow_operation(client, op, timeout=30, poll=0.1)
    assert op["status"] == "succeeded", op
    result: dict[str, Any] = op["result"]
    return result


class Job:
    """Bambuddy's slice job 9 as ``GET /slice-jobs/9`` answers it, changeable mid-test
    the way a Bambuddy restart or a deleted file changes it."""

    def __init__(self) -> None:
        self.body: dict[str, object] = {
            "job_id": 9,
            "status": "completed",
            "kind": "library_file",
            "source_id": COPY,
            "created_at": CREATED,
            "result": {
                "library_file_id": SLICED,
                "name": "demo.gcode.3mf",
                "filament_used_g": 12.0,
            },
        }

    def routes(self) -> respx.Route:
        posted = respx.route(method="POST", path__regex=r"/api/v1/library/files/\d+/slice").mock(
            return_value=httpx.Response(200, json={"job_id": 9, "status": "pending"})
        )
        respx.get(f"{API}/slice-jobs/9").mock(
            side_effect=lambda _: httpx.Response(200, json=self.body)
        )
        return posted


def sliced_file_route(status: int = 200, filename: str = "demo.gcode.3mf") -> None:
    respx.get(f"{API}/library/files/{SLICED}").mock(
        return_value=httpx.Response(status, json={"id": SLICED, "filename": filename})
    )


def sliced_routes() -> None:
    """The sliced file: still in the library, and its G-code loading two filaments, then
    the first again."""
    sliced_file_route()
    gcode = b"G28\nM620 S0A\nG1 X1\nM620 S1A\nG1 X2\nM620 S255A\nM620 S0A\n"
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("Metadata/plate_1.gcode", gcode)
    respx.get(f"{API}/library/files/{SLICED}/download").mock(
        return_value=httpx.Response(200, content=archive.getvalue())
    )


@respx.mock
def test_a_background_slice_is_read_back_and_a_run_of_the_same_choices_queues_it(
    client: TestClient, model: str
) -> None:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = Job().routes()
    sliced_routes()
    queued = queue_route()

    started = start_slice(client, output_id, body())

    assert started["job_id"] == 9
    assert sliced.call_count == 1
    assert not queued.called

    preview = client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/9")
    assert preview.status_code == 200, preview.text
    answer = preview.json()
    assert answer["status"] == "completed"
    assert answer["filament_used_g"] == 12.0
    # Loads of 0, 1 and 0 again (255 is an unload): two changes after the first.
    assert answer["filament_changes"] == 2

    response = run_print(client, output_id, json=body())

    assert response.status_code == 200, response.text
    # The run queued the background slice: nothing was sliced again.
    assert sliced.call_count == 1
    assert json.loads(queued.calls.last.request.content)["library_file_id"] == SLICED


@respx.mock
def test_a_running_background_slice_read_once_is_followed_and_its_end_published(
    client: TestClient, model: str
) -> None:
    """#265: the dialog reads the slice once and then on each event; the route's read
    starts the follow that publishes them."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    job = Job()
    job.routes()
    sliced_routes()
    start_slice(client, output_id, body())
    state = _state(client)
    follows = state.components.get(PREVIEW_FOLLOWS)
    follows.interval = 0.05
    heard: list[Event] = []
    state.events.add_listener(heard.append)

    job.body = {**job.body, "status": "running", "result": None}
    read = client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/9")
    assert (read.json()["status"], read.json()["followed"]) == ("running", True)
    assert follows.following == 1
    # A second read follows nothing twice.
    client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/9")
    assert follows.following == 1

    job.body = Job().body
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and not any(
        isinstance(e, PreviewSliceEvent) and e.kind == "preview_slice.settled" for e in heard
    ):
        time.sleep(0.05)
    settled = [e for e in heard if isinstance(e, PreviewSliceEvent)]
    assert [(e.kind, e.slicer, e.job_id) for e in settled] == [
        ("preview_slice.settled", "bambuddy", 9)
    ]


@respx.mock
def test_reslice_slices_again_where_a_finished_slice_would_answer(
    client: TestClient, model: str
) -> None:
    """#4433: the dialog's Reslice asks for a fresh slice. A second start of the same
    choices reuses the finished slice; a fresh one slices again, and a run of the same
    choices then queues a finished slice without slicing a third time."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    sliced = Job().routes()
    sliced_routes()
    queued = queue_route()

    start_slice(client, output_id, body())
    start_slice(client, output_id, body())
    assert sliced.call_count == 1

    started = start_slice(client, output_id, body(), fresh=True)

    assert started["job_id"] == 9
    assert sliced.call_count == 2
    assert not queued.called
    read = client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/9")
    assert read.status_code == 200, read.text
    assert read.json()["status"] == "completed"

    response = run_print(client, output_id, json=body())

    assert response.status_code == 200, response.text
    assert sliced.call_count == 2
    assert json.loads(queued.calls.last.request.content)["library_file_id"] == SLICED


@respx.mock
def test_a_background_slice_totals_its_slots_not_bambuddys_first_filament(
    client: TestClient, model: str
) -> None:
    """#2450: Bambuddy's ``filament_used_g`` is the first filament's grams alone, so the
    dialog's "Filament" read less than the slots listed above it."""
    output_id = prepared(client, model)
    slots = [(1, 5.2), (2, 5.6), (3, 0.3)]
    # Registered first, so it answers for the sliced file ahead of the copy's route.
    respx.get(f"{API}/library/files/{SLICED}/filament-requirements").mock(
        return_value=httpx.Response(
            200,
            json={
                "file_id": SLICED,
                "filaments": [
                    {"slot_id": slot, "used_grams": grams, "used_in_plate": True}
                    for slot, grams in slots
                ],
            },
        )
    )
    upload_route()
    run_routes()
    job = Job()
    job.body["result"] = {**job.body["result"], "filament_used_g": 5.2}  # type: ignore[dict-item]
    job.routes()
    sliced_routes()

    start_slice(client, output_id, body())
    answer = client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/9").json()

    assert [slot["grams"] for slot in answer["slots"]] == [5.2, 5.6, 0.3]
    assert answer["filament_used_g"] == pytest.approx(11.1)


@respx.mock
def test_a_background_slice_with_a_slot_of_unknown_grams_gives_bambuddys_total(
    client: TestClient, model: str
) -> None:
    """#2702 review: a slot without grams cannot be summed, so the total falls back to
    Bambuddy's own figure rather than to a sum that leaves that slot out."""
    output_id = prepared(client, model)
    respx.get(f"{API}/library/files/{SLICED}/filament-requirements").mock(
        return_value=httpx.Response(
            200,
            json={
                "file_id": SLICED,
                "filaments": [
                    {"slot_id": 1, "used_grams": 5.2, "used_in_plate": True},
                    # Bambuddy's 0 for a slot it has no grams for reads as unknown.
                    {"slot_id": 2, "used_grams": 0, "used_in_plate": True},
                ],
            },
        )
    )
    upload_route()
    run_routes()
    job = Job()
    job.body["result"] = {**job.body["result"], "filament_used_g": 5.2}  # type: ignore[dict-item]
    job.routes()
    sliced_routes()

    start_slice(client, output_id, body())
    answer = client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/9").json()

    assert [slot["grams"] for slot in answer["slots"]] == [5.2, None]
    assert answer["filament_used_g"] == 5.2


@respx.mock
def test_a_background_slice_with_a_project_chosen_files_nothing_in_the_project(
    client: TestClient, model: str
) -> None:
    """The dialog slices on every change; a copy in a project's folder is that project's
    record and is never removed (#317), so the preview's copy goes to the inbox."""
    output_id = prepared(client, model)
    folder = respx.get(f"{API}/library/folders/by-project/7").mock(
        return_value=httpx.Response(200, json=[{"id": 9, "name": "Kids' room", "project_id": 7}])
    )
    upload = upload_route()
    run_routes()
    Job().routes()
    sliced_routes()

    start_slice(client, output_id, {**body(), "project_id": 7})

    assert upload.call_count == 1
    assert upload.calls.last.request.url.params.get("folder_id") != "9"
    assert not folder.called


@pytest.mark.requires_git
@respx.mock
def test_a_storefront_output_on_an_order_item_opens_in_the_dialog_and_slices(
    client: TestClient,
) -> None:
    """#6371: only lists leave the storefront slice run's outputs out. Read by its id (an
    order item's ``output_id``, the print dialog's routes, the slice) it is found as any
    other output."""
    configure(client)
    upload(client)
    output_id = saved(client, SLUG, {"width": 12}, "Storefront: Keychain")
    outputs = _state(client).outputs
    mark_storefront(outputs, output_id)
    assert client.get("/api/v1/outputs").json() == []
    order = create_order(client, create_customer(client)["id"])
    item = add_item(client, order["id"], output_id=output_id, quantity=1)
    assert item["output_id"] == output_id
    detail = client.get(f"/api/v1/outputs/{output_id}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["source"] == "storefront"
    upload_route()
    run_routes()
    sliced = Job().routes()
    sliced_routes()

    started = start_slice(client, output_id, body())

    assert sliced.call_count == 1
    preview = client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/{started['job_id']}")
    assert preview.status_code == 200, preview.text
    assert preview.json()["status"] == "completed"


@respx.mock
def test_an_unknown_background_slice_is_a_404(client: TestClient, model: str) -> None:
    output_id = prepared(client, model)
    assert client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/12345").status_code == 404
    # Nor is one read through another source.
    assert client.get("/api/v1/print/library/5/preview-slices/12345").status_code == 404


@respx.mock
def test_a_background_slice_with_object_conflicts_names_the_plate(
    client: TestClient, model: str
) -> None:
    """#6732: Bambuddy's slice that Bambu Studio refused with "Object conflicts were
    detected" (#3770, Knitted Cat) is also one ``object-conflict`` warning for the plate."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    job = Job()
    job.routes()
    started = start_slice(client, output_id, body())
    conflict = (
        "Object conflicts were detected. Please verify the slicing of all plates in Bambu"
        " Studio before uploading."
    )
    job.body = {**job.body, "status": "failed", "result": None, "error_status": 400}
    job.body["error_detail"] = conflict

    answer = client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/9").json()

    assert (answer["status"], answer["failure"]) == ("failed", conflict)
    [warning] = answer["slice_warnings"]
    assert (warning["kind"], warning["plate_id"]) == ("object-conflict", started["plate_id"])


@pytest.fixture(autouse=True)
def _no_toolpaths_kept() -> Iterator[None]:
    """Toolpaths are kept per process by the slice's row id, which each test's fresh
    database hands out again."""
    _TOOLPATHS.clear()
    yield
    _TOOLPATHS.clear()


TOOLPATH_GCODE = (
    b"G28\nM83\n; CHANGE_LAYER\n; Z_HEIGHT: 0.2\nG1 Z0.2 F600\n; FEATURE: Outer wall\n"
    b"G1 X10 Y0 E1 F3000\nG1 X10 Y10 E1\n"
)


def _toolpath_slice(
    client: TestClient, model: str, gcode: bytes = TOOLPATH_GCODE
) -> tuple[str, Job, respx.Route]:
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    job = Job()
    job.routes()
    sliced_file_route()
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as zipped:
        zipped.writestr("Metadata/plate_1.gcode", gcode)
    download = respx.get(f"{API}/library/files/{SLICED}/download").mock(
        return_value=httpx.Response(200, content=archive.getvalue())
    )
    start_slice(client, output_id, body())
    return output_id, job, download


@respx.mock
def test_a_finished_background_slice_answers_its_toolpath_read_once(
    client: TestClient, model: str
) -> None:
    """#2072: the plate's G-code as segments, for the preview's Speed, Movement and
    Layers views; read from the sliced file once, then from memory."""
    output_id, _, download = _toolpath_slice(client, model)
    url = f"/api/v1/print/outputs/{output_id}/preview-slices/9/toolpath"

    first = client.get(url)

    assert first.status_code == 200, first.text
    assert first.headers["content-type"] == "application/octet-stream"
    (size,) = struct.unpack_from("<I", first.content)
    header = json.loads(first.content[4 : 4 + size])
    assert header["features"] == ["Outer wall"]
    assert header["layers"] == [{"z": 0.2, "first_segment": 0}]
    # The Z move, then the two walls.
    assert header["segment_count"] == 3
    assert len(first.content) == 4 + size + 3 * 32
    calls = download.call_count
    assert client.get(url).content == first.content
    assert download.call_count == calls, "read once"


@respx.mock
def test_a_toolpath_waits_for_the_slice_and_needs_its_g_code(
    client: TestClient, model: str
) -> None:
    output_id, job, _ = _toolpath_slice(client, model, gcode=b"")
    url = f"/api/v1/print/outputs/{output_id}/preview-slices/9/toolpath"
    job.body = {**job.body, "status": "running", "result": None}
    assert client.get(url).status_code == 409

    job.body = Job().body
    respx.get(f"{API}/library/files/{SLICED}/download").mock(
        return_value=httpx.Response(200, content=b"not a zip")
    )
    refused = client.get(url)
    assert refused.status_code == 422, refused.text

    assert (
        client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/123/toolpath").status_code
        == 404
    )
    assert client.get("/api/v1/print/library/5/preview-slices/9/toolpath").status_code == 404


@respx.mock
def test_a_toolpath_read_with_no_turn_free_is_told_to_come_back(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Reads are bounded: one that cannot get a turn soon is a 503, not a queue."""
    output_id, _, _ = _toolpath_slice(client, model)
    monkeypatch.setattr(preview, "TOOLPATH_WAIT_SECONDS", 0.05)
    monkeypatch.setattr(preview, "_READING_TOOLPATHS", asyncio.Semaphore(0))

    busy = client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/9/toolpath")

    assert busy.status_code == 503, busy.text


@respx.mock
def test_a_stalled_download_is_a_504_and_gives_its_turn_back(
    client: TestClient, model: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2886: a read whose download stalls past `TOOLPATH_DOWNLOAD_SECONDS` answers 504
    and frees its turn, so the next read is not refused."""
    output_id, _, download = _toolpath_slice(client, model)
    monkeypatch.setattr(preview, "TOOLPATH_DOWNLOAD_SECONDS", 0.1)
    turns = asyncio.Semaphore(1)
    monkeypatch.setattr(preview, "_READING_TOOLPATHS", turns)
    _TOOLPATHS.clear()

    async def stalls(_request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(5)
        return httpx.Response(200)

    served = download.side_effect, download.return_value
    download.side_effect = stalls
    url = f"/api/v1/print/outputs/{output_id}/preview-slices/9/toolpath"

    assert client.get(url).status_code == 504
    assert not turns.locked(), "the turn was given back"
    download.side_effect, download.return_value = served
    assert client.get(url).status_code == 200


async def test_a_cancelled_read_keeps_its_turn_until_the_parse_ends(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#2886: the parse thread cannot be stopped, so a request cancelled while it runs
    leaves the turn with it: no more than `TOOLPATH_READS` parses hold memory at once."""
    turns = asyncio.Semaphore(1)
    monkeypatch.setattr(preview, "_READING_TOOLPATHS", turns)
    _TOOLPATHS.clear()
    started, finish = threading.Event(), threading.Event()

    def slow_parse(_gcode: bytes) -> bytes:
        started.set()
        finish.wait(5)
        return b"encoded"

    class Row:
        id = 1
        plate_id = 1

    class Uploads:
        async def preview(self, _job_id: int, _subject: str) -> Row:
            return Row()

    async def still_sliced(*_args: object) -> Any:
        return SimpleNamespace(
            status="completed", result=SimpleNamespace(library_file_id=7, name="p.gcode.3mf")
        )

    async def plate_gcode(*_args: object) -> bytes:
        return b"G1 X1"

    monkeypatch.setattr(preview, "_still_sliced", still_sliced)
    monkeypatch.setattr(preview, "_plate_gcode", plate_gcode)
    monkeypatch.setattr(preview, "_encode_toolpath", slow_parse)

    reading = asyncio.create_task(
        preview.read_toolpath(cast(Any, None), cast(Any, Uploads()), 9, "output:x")
    )
    await asyncio.to_thread(started.wait, 5)
    reading.cancel()
    with pytest.raises(asyncio.CancelledError):
        await reading
    assert turns.locked(), "the parse still holds the turn"
    finish.set()
    for _ in range(100):
        if not turns.locked():
            break
        await asyncio.sleep(0.01)
    assert not turns.locked(), "given back once the parse ended"


async def test_the_downloaded_archive_is_held_once_while_its_gcode_is_read() -> None:
    """#2886: the download buffer is dropped once copied, so a read peaks near twice the
    file (the archive and its G-code), not three times."""
    size = 8 * 1024 * 1024
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_STORED) as zipped:
        zipped.writestr("Metadata/plate_1.gcode", b"G" * size)
    payload = archive.getvalue()

    class Client:
        async def download_library_file(self, _file_id: int) -> AsyncIterator[bytes]:
            for at in range(0, len(payload), 1 << 20):
                yield payload[at : at + (1 << 20)]

    tracemalloc.start()
    try:
        gcode = await preview._plate_gcode(cast(Any, Client()), 7, 1)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert gcode is not None and len(gcode) == size
    assert peak < 2.6 * size, peak


def _preview_then_change(client: TestClient, model: str, change: str) -> tuple[str, respx.Route]:
    """A background slice, then Bambuddy's job 9 or its file changed by ``change``."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    job = Job()
    sliced = job.routes()
    sliced_routes()
    queue_route()
    start_slice(client, output_id, body())
    if change == "another-file":
        job.body = {**job.body, "source_id": 999}
    elif change == "restart":
        # Bambuddy restarted: job 9 is a new job, of the same copy, created since.
        job.body = {**job.body, "created_at": "2026-10-11T08:00:00.000001"}
    elif change == "deleted":
        sliced_file_route(status=404)
    elif change == "replaced":
        sliced_file_route(filename="someone-else.gcode.3mf")
    return output_id, sliced


@respx.mock
@pytest.mark.parametrize("change", ["another-file", "restart", "deleted", "replaced"])
def test_a_job_that_no_longer_is_the_background_slice_is_sliced_again(
    client: TestClient, model: str, change: str
) -> None:
    """Bambuddy's slice jobs live in its memory and their ids restart from 1, and a
    sliced file can be deleted: a recorded job is queued only while it is still the
    slice shown."""
    output_id, sliced = _preview_then_change(client, model, change)

    run_print(client, output_id, json=body())

    # Sliced again rather than queueing the recorded job.
    assert sliced.call_count == 2
    # Nor is it read back as this output's slice: the stale row is retired.
    read = client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/9")
    assert read.status_code == 404, read.text


#: Tray 2/3 of the recorded rack status (``printer-status-rack.json``): filled.
TRAY = "/api/v1/print/printers/1/trays/2/3/spool"


def _filament(client: TestClient) -> Filament:
    return _state(client).components.get(FILAMENT)


def _tray_answer_setup(client: TestClient, *, bb_link: int | None) -> int:
    """Bambuddy configured, its printer 1 in the registry with the rack's status, and an
    SB spool (linked to Bambuddy's spool ``bb_link``, or to none): that spool's number."""
    configure(client)
    linked_printer(client, 1)
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=recording("printer-status-rack.json"))
    )
    filament = _filament(client)
    if bb_link is not None:
        # An SB number no Bambuddy id shares (review I5): the route must map it.
        seed_sb_spools(filament, [BbSpool(id=bb_link, material="PLA")], offset=100)
        found = filament.inventory.bb_to_sb([bb_link])
        return found[bb_link]
    material = next(
        r.id
        for r in filament.catalog.list("materials")
        if isinstance(r, Material) and r.name == "PLA"
    )
    made = filament.spools.create(SpoolCreate(material_id=material), actor="ann")
    return made.number


def _trays_of(client: TestClient, number: int) -> set[tuple[int, int]]:
    """The trays of the registry's printer 1 that hold SB spool #``number``, as the
    native path's tray view reads the rack's status (a Bambuddy-only printer has no
    report for `FilamentInventory.rows` to read). The recording redacts every tray's tag
    to one value, so a link that binds the tag is held by every tray."""
    status = PrinterStatus.model_validate(recording("printer-status-rack.json"))
    view = _filament(client).inventory.trays(UUID(linked_printer(client, 1)), seen_trays(status))
    return {
        (tray.ams_id, tray.tray_id)
        for tray in view.trays
        if tray.spool is not None and tray.spool.number == number
    }


@respx.mock
@pytest.mark.parametrize("bb_link", [16, None])
def test_yes_records_the_sb_spool_in_the_tray_and_writes_nothing_to_bambuddy(
    client: TestClient, bb_link: int | None
) -> None:
    """#6262 Task 7, #7641: the answer names the SB spool's number, and ScadBuddy places
    it at the tray. Bambuddy's assignment configures the tray, so it is never written, even
    for a spool linked to a Bambuddy spool (16). Printer 1 is not linked over the LAN, so
    the slot is not configured either."""
    number = _tray_answer_setup(client, bb_link=bb_link)
    assigned = respx.post(f"{API}/inventory/assignments")

    response = client.post(TRAY, json={"spool_id": number}, headers=press())

    assert response.status_code == 200, response.text
    answer = response.json()
    assert {k: answer[k] for k in ("spool_id", "printer_id", "ams_id", "tray_id")} == {
        "spool_id": number,
        "printer_id": 1,
        "ams_id": 2,
        "tray_id": 3,
    }
    assert (answer["configure"]["outcome"], answer["configure"]["code"]) == (
        "skipped",
        "not_lan_linked",
    )
    assert not assigned.called
    assert (2, 3) in _trays_of(client, number)
    with _state(client).components.get(OPERATIONS).store._pool.connection() as conn:
        rows = conn.execute("SELECT 1 FROM operations WHERE kind = 'assign_tray_spool'").fetchall()
    assert rows == []


@respx.mock
def test_yes_for_an_unknown_spool_or_an_empty_tray_is_refused(client: TestClient) -> None:
    number = _tray_answer_setup(client, bb_link=None)

    unknown = client.post(TRAY, json={"spool_id": 999_999}, headers=press())
    assert unknown.status_code == 404, unknown.text

    empty = client.post(
        "/api/v1/print/printers/1/trays/3/3/spool", json={"spool_id": number}, headers=press()
    )
    assert empty.status_code == 409, empty.text
    assert _trays_of(client, number) == set()


#: AMS 0's tray 2: filled in Bambuddy's recorded rack status and in the recorded H2C's LAN
#: report, where AMS 0 feeds the left extruder's 0.4 nozzle.
LAN_TRAY = "/api/v1/print/printers/1/trays/0/2/spool"


def _lan_answer_setup(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, report: dict[str, Any]
) -> tuple[str, UUID, int, Scripted]:
    """Bambuddy's printer 1 as a registry H2C linked over the LAN too, whose stored report
    is ``report``; a PLA spool of its own colour and temperatures, linked to no Bambuddy
    spool; the scripted printer. The printer's id, the spool's id and number."""
    configure(client)
    respx.get(f"{API}/printers/1/status").mock(
        return_value=httpx.Response(200, json=recording("printer-status-rack.json"))
    )
    printers = printers_of(client)
    printers.store.kek = KEK
    row = printers.store.create_linked(
        serial=SERIAL, name="H2C", model="H2C", bambuddy_printer_id=1
    )
    printers.store.link_lan(
        row.id, LanLink(host="10.0.0.9", access_code="12345678"), cert_sha256="ab" * 32
    )
    printers.reports.put(row.id, report, datetime.now(UTC))
    store = _filament(client)
    spool = store.spools.create(
        SpoolCreate(
            material_id=pla(store), rgba="#112233FF", nozzle_temp_min=190, nozzle_temp_max=220
        ),
        actor="ann",
    )
    return row.id, spool.id, spool.number, script_printer(monkeypatch)


@respx.mock
def test_yes_on_a_lan_printer_configures_the_slot_over_the_lan(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#7641: the spool's values go to the slot over ScadBuddy's own link, once per key,
    and the link follows what was sent, so the report that shows it still holds the
    spool."""
    pid, spool, number, scripted = _lan_answer_setup(client, monkeypatch, idle())
    assigned = respx.post(f"{API}/inventory/assignments")
    key = press()

    response = client.post(LAN_TRAY, json={"spool_id": number}, headers=key)
    again = client.post(LAN_TRAY, json={"spool_id": number}, headers=key)

    assert response.status_code == 200, response.text
    assert again.status_code == 200, again.text
    assert response.json()["configure"] == {
        "outcome": "sent",
        "code": None,
        "detail": None,
        "workflow_id": None,
        "printer_id": None,
    }
    assert again.json()["configure"]["outcome"] == "sent"
    [setting] = scripted.sent("ams_filament_setting")
    assert (setting["tray_type"], setting["tray_color"]) == ("PLA", "112233FF")
    assert (setting["nozzle_temp_min"], setting["nozzle_temp_max"]) == (190, 220)
    assert scripted.sent("extrusion_cali_sel")[0]["nozzle_diameter"] == "0.4"
    assert not assigned.called
    shown = SeenTray(ams_id=0, tray_id=2, material="PLA", colour="#112233", rgba="#112233FF")
    view = _filament(client).inventory.trays(UUID(pid), [shown])
    assert [tray.spool.id for tray in view.trays if tray.spool is not None] == [spool]


CONFIGURED = SeenTray(ams_id=0, tray_id=2, material="PLA", colour="#112233", rgba="#112233FF")
"""Tray 0/2 as the report shows it once the printer applied the spool's configure."""


def _holds_configured(client: TestClient, pid: str, spool: UUID) -> bool:
    view = _filament(client).inventory.trays(UUID(pid), [CONFIGURED])
    return [tray.spool.id for tray in view.trays if tray.spool is not None] == [spool]


def _follows_done() -> None:
    """Waits for the in-process follows of open configures (`tray_configure._follow`)."""
    deadline = time.monotonic() + 30
    while tray_configure._following:
        assert time.monotonic() < deadline, "a configure's follow did not end"
        time.sleep(0.05)


@respx.mock
def test_a_resend_while_the_printer_prints_answers_the_first_configure(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The same key sent again once the printer is busy joins the first run: it answers
    that run's outcome, sends nothing again and keeps the link."""
    pid, spool, number, scripted = _lan_answer_setup(client, monkeypatch, idle())
    key = press()
    first = client.post(LAN_TRAY, json={"spool_id": number}, headers=key)
    printers_of(client).reports.put(pid, idle(gcode_state="RUNNING"), datetime.now(UTC))

    again = client.post(LAN_TRAY, json={"spool_id": number}, headers=key)

    assert first.status_code == 200, first.text
    assert again.status_code == 200, again.text
    assert again.json()["configure"] == first.json()["configure"]
    assert again.json()["configure"]["outcome"] == "sent"
    assert len(scripted.sent("ams_filament_setting")) == 1
    assert _holds_configured(client, pid, spool)


@respx.mock
def test_an_unacknowledged_configure_still_moves_the_link(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Sent and refused by no command, it reaches the slot as a rule: the link follows what
    was sent, or the spool would drop from the tray once the report shows it."""
    pid, spool, number, scripted = _lan_answer_setup(client, monkeypatch, idle())
    scripted.silent("ams_filament_setting")

    response = client.post(LAN_TRAY, json={"spool_id": number}, headers=press())

    assert response.status_code == 200, response.text
    assert response.json()["configure"]["outcome"] == "unconfirmed"
    assert _holds_configured(client, pid, spool)


@respx.mock
def test_a_configure_still_open_moves_the_link_when_it_ends(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid, spool, number, _ = _lan_answer_setup(client, monkeypatch, idle())
    monkeypatch.setattr(lan_command_module, "LAN_ROUTE_WAIT_S", 0)

    response = client.post(LAN_TRAY, json={"spool_id": number}, headers=press())

    assert response.status_code == 200, response.text
    configured = response.json()["configure"]
    assert configured["outcome"] == "pending"
    assert configured["workflow_id"]
    _follows_done()
    assert _holds_configured(client, pid, spool)


@respx.mock
def test_a_configure_still_open_moves_the_link_the_watch_unloaded(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """While the configure runs, the printer's report shows the sent values: the watch
    unloads the spool, as its fingerprint no longer matches. The run's end links it to the
    tray again, as the watch is not a person."""
    pid, spool, number, _ = _lan_answer_setup(client, monkeypatch, idle())
    monkeypatch.setattr(lan_command_module, "LAN_ROUTE_WAIT_S", 0)
    hold = threading.Event()
    request = LanPrinter.request

    async def held(self: LanPrinter, command: dict[str, Any], **kwargs: Any) -> Any:
        await asyncio.to_thread(hold.wait, 30)
        return await request(self, command, **kwargs)

    monkeypatch.setattr(LanPrinter, "request", held)

    response = client.post(LAN_TRAY, json={"spool_id": number}, headers=press())
    assert response.status_code == 200, response.text
    assert response.json()["configure"]["outcome"] == "pending"
    shown = idle()
    tray = shown["ams"]["ams"][0]["tray"][2]
    tray["tray_color"], tray["cols"] = "112233FF", ["112233FF"]
    printers_of(client).reports.put(pid, shown, datetime.now(UTC))
    unloaded = _filament(client).spools.get(spool)
    assert unloaded is not None and unloaded.location_id is None
    hold.set()
    _follows_done()

    assert _holds_configured(client, pid, spool)


@respx.mock
@pytest.mark.parametrize("change", ["linked_another", "took_it_out"])
def test_a_configure_still_open_leaves_a_tray_the_person_changed_meanwhile(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    """While the configure runs, the person links another spool to the tray or takes the
    spool out: the run's end keeps their choice and puts the first spool back nowhere."""
    pid, spool, number, scripted = _lan_answer_setup(client, monkeypatch, idle())
    monkeypatch.setattr(lan_command_module, "LAN_ROUTE_WAIT_S", 0)
    hold = threading.Event()
    request = LanPrinter.request

    async def held(self: LanPrinter, command: dict[str, Any], **kwargs: Any) -> Any:
        await asyncio.to_thread(hold.wait, 30)
        return await request(self, command, **kwargs)

    monkeypatch.setattr(LanPrinter, "request", held)
    store = _filament(client)
    other = store.spools.create(SpoolCreate(material_id=pla(store), rgba="#445566FF"), actor="ann")
    other_seen = SeenTray(ams_id=0, tray_id=2, material="PLA", colour="#445566", rgba="#445566FF")

    response = client.post(LAN_TRAY, json={"spool_id": number}, headers=press())
    assert response.status_code == 200, response.text
    configured = response.json()["configure"]
    assert (configured["outcome"], configured["printer_id"]) == ("pending", pid)
    if change == "linked_another":
        store.inventory.link(UUID(pid), 0, 2, other.id, other_seen, actor="ann")
    else:
        assert store.inventory.unlink(UUID(pid), 0, 2, actor="ann") == 1
    hold.set()
    _follows_done()

    assert scripted.sent("ams_filament_setting")
    assert not _holds_configured(client, pid, spool)
    first = store.spools.get(spool)
    assert first is not None and first.location_id is None
    if change == "linked_another":
        view = store.inventory.trays(UUID(pid), [other_seen])
        assert [tray.spool.id for tray in view.trays if tray.spool is not None] == [other.id]


@respx.mock
def test_a_configure_still_open_and_then_refused_leaves_the_link(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The printer refused the configure: its report keeps the tray's old values, and so
    does the link."""
    pid, spool, number, scripted = _lan_answer_setup(client, monkeypatch, idle())
    scripted.refuse("ams_filament_setting", "no")
    monkeypatch.setattr(lan_command_module, "LAN_ROUTE_WAIT_S", 0)

    response = client.post(LAN_TRAY, json={"spool_id": number}, headers=press())

    assert response.status_code == 200, response.text
    assert response.json()["configure"]["outcome"] == "pending"
    _follows_done()
    assert not _holds_configured(client, pid, spool)
    assert scripted.sent("ams_filament_setting")


@respx.mock
@pytest.mark.parametrize("open_at_answer", [False, True], ids=["ended", "pending"])
def test_a_configure_refused_after_its_setting_still_moves_the_link(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, open_at_answer: bool
) -> None:
    """The printer confirmed ``ams_filament_setting``, then refused the K selection: the
    slot shows the sent material and colour, so the link follows them, whether the run
    ended before the answer or after it."""
    pid, spool, number, scripted = _lan_answer_setup(client, monkeypatch, idle())
    scripted.refuse("extrusion_cali_sel", "no")
    if open_at_answer:
        monkeypatch.setattr(lan_command_module, "LAN_ROUTE_WAIT_S", 0)

    response = client.post(LAN_TRAY, json={"spool_id": number}, headers=press())

    assert response.status_code == 200, response.text
    configured = response.json()["configure"]
    if open_at_answer:
        assert configured["outcome"] == "pending"
        _follows_done()
    else:
        assert (configured["outcome"], configured["code"]) == ("skipped", "printer_refused")
        assert "confirmed ams_filament_setting" in configured["detail"]
    assert scripted.sent("extrusion_cali_sel")
    assert _holds_configured(client, pid, spool)


@respx.mock
def test_yes_on_a_busy_lan_printer_links_and_sends_nothing(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A printer that prints refuses a slot write (`ams_slots.guard`): the link stands and
    the answer says why the slot was not configured."""
    _, _, number, scripted = _lan_answer_setup(client, monkeypatch, idle(gcode_state="RUNNING"))

    response = client.post(LAN_TRAY, json={"spool_id": number}, headers=press())

    assert response.status_code == 200, response.text
    configured = response.json()["configure"]
    assert (configured["outcome"], configured["code"]) == ("skipped", "printer_busy")
    assert scripted.published == []


def _resolve_unknown(client: TestClient, pid: str, spool: UUID) -> ResolveOutput:
    """Tray 0/2 noted as unknown, then linked to ``spool`` by the activity as the API's own
    library worker serves it."""
    state = _state(client)
    seen_at = datetime.now(UTC)
    seen = SeenTray(ams_id=0, tray_id=2, material="", colour="", rgba="")
    with state.settings_store.pool.connection() as conn:
        row = note_on(conn, UUID(pid), seen, seen_at)
    [resolve] = _unknown_tray_activities(state)
    assert client.portal is not None
    answer: ResolveOutput = client.portal.call(
        resolve,
        ResolveInput(
            tray_id=row.id, spool_id=spool, net_weight_g=900, seen_at=row.seen_at, actor="ann"
        ),
    )
    return answer


@respx.mock
def test_an_unknown_tray_linked_to_a_spool_is_configured_over_the_lan(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11774: the answer to "which spool is in this slot" sends the slot the spool's values,
    as the print dialog's answer does, and the link follows what was sent."""
    pid, spool, number, scripted = _lan_answer_setup(client, monkeypatch, idle())

    answer = _resolve_unknown(client, pid, spool)

    assert answer.number == number
    assert answer.configure is not None and answer.configure.outcome == "sent"
    [setting] = scripted.sent("ams_filament_setting")
    assert (setting["ams_id"], setting["tray_id"]) == (0, 2)
    assert (setting["tray_type"], setting["tray_color"]) == ("PLA", "112233FF")
    assert (setting["nozzle_temp_min"], setting["nozzle_temp_max"]) == (190, 220)
    assert _holds_configured(client, pid, spool)


@respx.mock
def test_an_unknown_tray_on_a_busy_printer_is_linked_and_not_configured(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11774: a configure that cannot go out leaves the link, and the answer says why."""
    pid, spool, _, scripted = _lan_answer_setup(client, monkeypatch, idle(gcode_state="RUNNING"))

    answer = _resolve_unknown(client, pid, spool)

    assert answer.configure is not None
    assert (answer.configure.outcome, answer.configure.code) == ("skipped", "printer_busy")
    assert scripted.published == []
    linked = _filament(client).spools.get(spool)
    assert linked is not None and linked.location_id == answer.location_id is not None


@respx.mock
def test_a_configure_that_does_not_end_answers_pending_and_keeps_the_link(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#11774: the link is committed, so a slow configure never costs the resolve its answer."""
    pid, spool, _, _ = _lan_answer_setup(client, monkeypatch, idle())
    monkeypatch.setattr(unknown_resolve, "CONFIGURE_WAIT_S", 0.0)

    answer = _resolve_unknown(client, pid, spool)

    assert answer.configure is not None and answer.configure.outcome == "pending"
    linked = _filament(client).spools.get(spool)
    assert linked is not None and linked.location_id == answer.location_id is not None


def test_a_plate_clicked_in_the_dialog_is_previewed_on_its_own(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#2169: the pane shows the plate clicked, read from the output's 3MF."""
    output_id = two_plate_output(client, model, paths)

    # ``add_plate`` adds a plate with nothing on it, so plate 1 holds the model.
    plate = client.get(f"/api/v1/outputs/{output_id}/preview.glb?plate=1")
    assert plate.status_code == 200, plate.text
    assert plate.headers["content-type"] == "model/gltf-binary"
    assert plate.content[:4] == b"glTF"
    assert client.get(f"/api/v1/outputs/{output_id}/preview.glb?plate=2").status_code == 422
    assert client.get(f"/api/v1/outputs/{output_id}/preview.glb?plate=9").status_code == 404


def test_a_plate_too_big_to_read_is_refused_as_a_library_plate_is(
    client: TestClient, model: str, paths: DataPaths, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#2767: out of memory reading an output's plate is the library's 422, not a 500."""
    output_id = two_plate_output(client, model, paths)

    def oom(*_: object) -> object:
        raise MemoryError

    # Out of memory inside the read itself: plate_glb maps it (test_library_view.py), the
    # route only refuses. Only this patch is undone: the autouse fixtures' patches stay.
    with monkeypatch.context() as patched:
        patched.setattr(view_child, "read_plate_parts", oom)
        response = client.get(f"/api/v1/outputs/{output_id}/preview.glb?plate=1")
    assert response.status_code == 422, response.text
    assert response.json()["detail"] == str(ReadOutOfMemoryError())

    # The route has no cache to clear; this only checks the patch above was undone.
    again = client.get(f"/api/v1/outputs/{output_id}/preview.glb?plate=1")
    assert again.status_code == 200, again.text


def _sweep(client: TestClient, grace: timedelta = PREVIEW_GRACE) -> int:
    state = _state(client)
    settings = state.settings_store.load()

    async def sweep() -> int:
        async with client_for(settings) as bambuddy:
            return await sweep_preview_slices(bambuddy, state.uploads, grace=grace)

    return asyncio.run(sweep())


def _previewed(client: TestClient, model: str) -> tuple[str, Job, respx.Route]:
    """A background slice of job 9, its sliced file 77 readable and deletable."""
    output_id = prepared(client, model)
    upload_route()
    run_routes()
    job = Job()
    job.routes()
    sliced_routes()
    queue_route()
    deleted = respx.delete(f"{API}/library/files/{SLICED}").mock(
        return_value=httpx.Response(200, json={"trashed": True})
    )
    start_slice(client, output_id, body())
    return output_id, job, deleted


@respx.mock
def test_a_background_slice_no_run_queued_is_removed_after_its_grace(
    client: TestClient, model: str
) -> None:
    """Every settled change slices in Bambuddy's library; one never printed is removed
    once past its grace, with its row, and one within it is kept."""
    output_id, _, deleted = _previewed(client, model)

    assert _sweep(client) == 0
    assert not deleted.called

    assert _sweep(client, grace=timedelta(0)) == 1
    assert deleted.call_count == 1
    assert client.get(f"/api/v1/print/outputs/{output_id}/preview-slices/9").status_code == 404
    assert _sweep(client, grace=timedelta(0)) == 0


@respx.mock
def test_a_background_slice_a_run_queued_is_left_to_the_print(
    client: TestClient, model: str
) -> None:
    output_id, _, deleted = _previewed(client, model)
    assert run_print(client, output_id, json=body()).status_code == 200

    assert _sweep(client, grace=timedelta(0)) == 0
    assert not deleted.called


@respx.mock
def test_a_retired_background_slice_is_removed_at_once_while_its_file_is_its_own(
    client: TestClient, model: str
) -> None:
    """A Bambuddy restart retires the row; its sliced file, still under the name the job
    gave it, goes on the next sweep."""
    output_id, job, deleted = _previewed(client, model)
    read = f"/api/v1/print/outputs/{output_id}/preview-slices/9"
    assert client.get(read).status_code == 200  # learns the sliced file and its name
    job.body = {**job.body, "created_at": "2026-10-11T08:00:00.000001"}
    assert client.get(read).status_code == 404

    assert _sweep(client) == 1
    assert deleted.call_count == 1


@respx.mock
def test_a_sliced_file_replaced_under_its_id_is_never_removed(
    client: TestClient, model: str
) -> None:
    output_id, _, deleted = _previewed(client, model)
    read = f"/api/v1/print/outputs/{output_id}/preview-slices/9"
    assert client.get(read).status_code == 200
    sliced_file_route(filename="someone-else.gcode.3mf")
    assert client.get(read).status_code == 404

    assert _sweep(client) == 0
    assert not deleted.called


def _start_every_plate(client: TestClient, output_id: str, subject: str) -> list[Any]:
    """``start_preview_plates`` as the quote's run calls it (#4250 Ruling 2)."""
    state = _state(client)
    settings = state.settings_store.load()

    async def start() -> list[Any]:
        outputs = LocalOutputs(state.outputs, state.catalogue)
        meta = await require(outputs, output_id)
        naming = await outputs.naming(meta)
        source = OutputSource(
            store=outputs,
            meta=meta,
            uploads=state.uploads,
            settings=settings,
            stem=None,
            print_settings=naming.print_settings,
        )
        async with client_for(settings) as bambuddy:
            return await preview.start_preview_plates(
                bambuddy,
                source,
                settings,
                state.uploads,
                PrintRunRequest.model_validate(body()),
                subject=subject,
                reads=_filament(client).reads,
            )

    return asyncio.run(start())


@respx.mock
def test_start_preview_plates_slices_every_plate(
    client: TestClient, model: str, paths: DataPaths
) -> None:
    """#4250 Ruling 2: a quote is every plate the output lays out, each sliced and
    recorded under the one subject; ``start_preview`` still slices the first alone."""
    output_id = two_plate_output(client, model, paths)
    upload_route()
    run_routes()
    jobs = iter((9, 10, 11))
    sliced = respx.route(method="POST", path__regex=r"/api/v1/library/files/\d+/slice").mock(
        side_effect=lambda _: httpx.Response(200, json={"job_id": next(jobs), "status": "pending"})
    )
    for job_id in (9, 10, 11):
        respx.get(f"{API}/slice-jobs/{job_id}").mock(
            return_value=httpx.Response(
                200,
                json={
                    "job_id": job_id,
                    "status": "running",
                    "kind": "library_file",
                    "source_id": COPY,
                    "created_at": CREATED,
                },
            )
        )

    started = _start_every_plate(client, output_id, "order_item:i-1")

    assert [(one.job_id, one.plate_id) for one in started] == [(9, 1), (10, 2)]
    assert sliced.call_count == 2
    plates = [json.loads(call.request.content)["plate"] for call in sliced.calls]
    assert plates == [1, 2]
    state = _state(client)
    for one in started:
        row = asyncio.run(state.uploads.preview(one.job_id, "order_item:i-1"))
        assert row is not None and row.plate_id == one.plate_id

    # The dialog's own start is unchanged: the first plate only.
    first = start_slice(client, output_id, body())
    assert first["plate_id"] == 1
    assert sliced.call_count == 3
