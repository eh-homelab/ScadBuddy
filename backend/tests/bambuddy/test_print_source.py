"""The print source seam (#313): what the run reads from an output or a library file,
and the one pipeline both go through (#1752)."""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import zipfile
from collections.abc import AsyncGenerator, AsyncIterator
from pathlib import Path
from typing import Any, ClassVar, cast
from xml.etree import ElementTree as ET

import httpx
import psycopg
import pytest
import respx
import trimesh

from scadbuddy.bambuddy import print_source, send
from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.dispatch import QueueOutcome
from scadbuddy.bambuddy.filaments import FilamentPlan
from scadbuddy.bambuddy.filaments3mf import LocalFilaments, SlicedPlate, SlicedProfile
from scadbuddy.bambuddy.models import (
    FilamentRequirements,
    Folder,
    LibraryFile,
    LibraryPlate,
    LibraryPlates,
    Printer,
    SlotChoice,
)
from scadbuddy.bambuddy.print_links import PrintSend
from scadbuddy.bambuddy.print_source import (
    UNKNOWN_COLOUR,
    LibrarySource,
    OutputSource,
    PrintSource,
    given_filaments,
    is_sliced,
    printable,
)
from scadbuddy.bambuddy.send import Target
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.bambuddy.uploads import LibraryCopy, ProjectTarget, SlicedCopy
from scadbuddy.core.problems import ApiError
from scadbuddy.crud.client import CrudRefusedError, CrudUnavailableError
from scadbuddy.library.outputs import PlateSend
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.print_library.reads import LibraryReads, reads_for
from scadbuddy.render.bambu3mf import (
    PROJECT_SETTINGS_NAME,
    ArchiveTooLargeError,
    PlateParts,
    cover_names,
    layout_of,
    write_bambu_3mf,
    write_plates_3mf,
)
from scadbuddy.render.plate import DEFAULT_PLATE, plate_for
from scadbuddy.render.split import ColourPart
from scadbuddy.render.thumbnail import render_plate_thumbnails
from tests.bambuddy.conftest import BASE_URL, recording
from tests.bambuddy.test_ensure_copy import MemoryUploads
from tests.conftest import read_png
from tests.test_objects3mf import at, bambu_project

API = f"{BASE_URL}/api/v1"


class _Meta:
    id = "a" * 32
    slug = "name-keychain"
    colors: ClassVar[list[str]] = ["#FF0000", "#0000FF"]


def test_an_output_source_is_the_models_colors_and_slug(tmp_path: Path) -> None:
    unused: Any = object()
    meta: Any = _Meta()
    source: PrintSource = OutputSource(
        store=unused, uploads=unused, meta=meta, settings=StoredSettings()
    )

    assert source.colours == ["#FF0000", "#0000FF"]
    assert source.options_scope == "name-keychain"


def _file(file_id: int, file_type: str) -> None:
    respx.get(f"{API}/library/files/{file_id}").mock(
        return_value=httpx.Response(
            200, json={"id": file_id, "filename": f"f{file_id}.{file_type}", "file_type": file_type}
        )
    )


def test_a_3mf_a_sliced_3mf_or_an_stl_is_printable() -> None:
    assert printable("3mf")
    # #2671: a sliced file is queued as it is.
    assert printable("gcode.3mf") and is_sliced("GCODE.3MF")
    assert not is_sliced("3mf")
    assert printable("stl")
    assert not printable(None)
    assert not printable("svg")
    assert printable("3MF")


@respx.mock
async def test_a_library_file_is_its_plates_and_its_filaments(bambuddy: BambuddyClient) -> None:
    _file(67, "3mf")
    respx.get(f"{API}/library/files/67/plates").mock(
        return_value=httpx.Response(200, json=recording("library-plates-multi.json"))
    )
    respx.get(f"{API}/library/files/67/filament-requirements").mock(
        return_value=httpx.Response(200, json=recording("filament-requirements.json"))
    )

    source: PrintSource = await LibrarySource.load(bambuddy, 67)

    assert await source.plate_ids(bambuddy) == [1, 2]
    assert source.colours == ["#0047BB", "#FF1493"]
    assert source.options_scope == "library:67"
    assert source.subject == PrintSubject.library(67)
    # Loading only reads: the file is downloaded when a print lays it out.
    assert {call.request.method for call in respx.calls} == {"GET"}
    assert not any(call.request.url.path.endswith("/download") for call in respx.calls)


@respx.mock
async def test_a_library_files_plates_and_filaments_are_read_together(
    bambuddy: BambuddyClient,
) -> None:
    """#2504: the plates read answers only once the filaments read has started, so a
    load that read them one after the other would time out here."""
    _file(67, "3mf")
    asked = asyncio.Event()

    async def plates(request: httpx.Request) -> httpx.Response:
        await asyncio.wait_for(asked.wait(), timeout=5)
        return httpx.Response(200, json=recording("library-plates-multi.json"))

    def requirements(request: httpx.Request) -> httpx.Response:
        asked.set()
        return httpx.Response(200, json=recording("filament-requirements.json"))

    respx.get(f"{API}/library/files/67/plates").mock(side_effect=plates)
    respx.get(f"{API}/library/files/67/filament-requirements").mock(side_effect=requirements)

    source = await LibrarySource.load(bambuddy, 67)

    assert await source.plate_ids(bambuddy) == [1, 2]


@respx.mock
async def test_a_library_files_colors_drop_the_alpha_bambuddy_reads(
    bambuddy: BambuddyClient,
) -> None:
    """Bambuddy reads a file's colors as #RRGGBBAA; the dialog's swatches are #RRGGBB."""
    _file(67, "3mf")
    respx.get(f"{API}/library/files/67/plates").mock(
        return_value=httpx.Response(200, json=recording("library-plates-multi.json"))
    )
    respx.get(f"{API}/library/files/67/filament-requirements").mock(
        return_value=httpx.Response(200, json=recording("filament-requirements-rgba.json"))
    )

    source = await LibrarySource.load(bambuddy, 67)

    assert source.colours == ["#867A93"]


@respx.mock
async def test_a_file_with_no_plates_or_filaments_is_one_plate_one_filament(
    bambuddy: BambuddyClient,
) -> None:
    _file(70, "3mf")
    respx.get(f"{API}/library/files/70/plates").mock(
        return_value=httpx.Response(
            200, json={**recording("library-plates-stl.json"), "file_id": 70}
        )
    )
    respx.get(f"{API}/library/files/70/filament-requirements").mock(
        return_value=httpx.Response(200, json=recording("filament-requirements-stl.json"))
    )

    source = await LibrarySource.load(bambuddy, 70)

    assert await source.plate_ids(bambuddy) == [1]
    assert source.colours == [UNKNOWN_COLOUR]
    assert len(source.colours) == 1


@respx.mock
@pytest.mark.parametrize("file_type", ["svg", "step"])
async def test_a_file_the_dialog_cannot_print_is_a_422(
    bambuddy: BambuddyClient, file_type: str
) -> None:
    _file(104, file_type)

    with pytest.raises(ApiError) as refused:
        await LibrarySource.load(bambuddy, 104)

    assert refused.value.status == 422
    assert f"f104.{file_type}" in refused.value.detail


@respx.mock
async def test_a_sliced_file_prints_only_the_plates_it_holds_and_lays_out_nothing(
    bambuddy: BambuddyClient,
) -> None:
    """#2671: a sliced file is its own print, never downloaded to be laid out, and its
    plates are the ones it was sliced with, not every plate Bambuddy lists."""
    _file(105, "GCODE.3MF")
    respx.get(f"{API}/library/files/105/plates").mock(
        return_value=httpx.Response(200, json=recording("library-plates-multi.json"))
    )
    profile = SlicedProfile(plates=[SlicedPlate(index=2)])

    source = await LibrarySource.load(
        bambuddy, 105, filaments=given_filaments(LocalFilaments(profile=profile))
    )

    assert source.is_sliced and source.sliced_profile == profile
    assert await source.plate_ids(bambuddy) == [2]
    assert await source.fetch_3mf(bambuddy) is None
    assert not await source.states_nozzles(bambuddy)


@respx.mock
async def test_an_stl_is_one_plate_of_one_filament(bambuddy: BambuddyClient) -> None:
    _file(46, "stl")
    respx.get(f"{API}/library/files/46/plates").mock(
        return_value=httpx.Response(200, json=recording("library-plates-stl.json"))
    )
    respx.get(f"{API}/library/files/46/filament-requirements").mock(
        return_value=httpx.Response(200, json=recording("filament-requirements-stl.json"))
    )

    source = await LibrarySource.load(bambuddy, 46)

    assert await source.plate_ids(bambuddy) == [1]
    assert len(source.colours) == 1


@respx.mock
async def test_a_file_deleted_in_bambuddy_is_a_404(bambuddy: BambuddyClient) -> None:
    respx.get(f"{API}/library/files/89").mock(
        return_value=httpx.Response(404, json={"detail": "File not found"})
    )

    with pytest.raises(ApiError) as missing:
        await LibrarySource.load(bambuddy, 89)

    assert missing.value.status == 404


class _Sends:
    """Records `record_sends` as the link store would take it."""

    def __init__(self, error: Exception | None = None) -> None:
        self.recorded: list[tuple[PrintSubject, list[PrintSend]]] = []
        self.error = error

    async def record_sends(self, subject: PrintSubject, sends: list[PrintSend]) -> None:
        if self.error is not None:
            raise self.error
        self.recorded.append((subject, list(sends)))


class _Prints:
    """`OutputPrintStore`: where an output's own last print is kept (#1060)."""

    def __init__(self, error: Exception | None = None) -> None:
        self.sends: list[dict[str, Any]] = []
        self.error = error

    def record(self, output_id: str, **fields: Any) -> None:
        if self.error is not None:
            raise self.error
        self.sends.append({"output_id": output_id, **fields})


class _Uploads:
    def __init__(self) -> None:
        self.sliced: list[tuple[Any, ...]] = []

    async def record_sliced(self, *args: Any) -> None:
        self.sliced.append(args)


OUTCOME = QueueOutcome(
    slice_job_id=9, sliced_library_file_id=21, queue_item_ids=[51, 52], printer_id=2
)
SENT = [
    PrintSend(queue_item_id=51, plate_id=1, printer_id=2, project_id=7, slice_job_id=9),
    PrintSend(queue_item_id=52, plate_id=1, printer_id=2, project_id=7, slice_job_id=9),
]


async def test_an_output_print_records_its_send_by_subject() -> None:
    # #1750 (R1): both sources write one send record; an output's meta keeps its own too.
    sends, prints = _Sends(), _Prints()
    meta: Any = _Meta()
    source = OutputSource(
        store=None,  # type: ignore[arg-type]
        uploads=_Uploads(),  # type: ignore[arg-type]
        meta=meta,
        settings=StoredSettings(),
        prints=prints,  # type: ignore[arg-type]
        sends=sends,  # type: ignore[arg-type]
    )

    sent = await source.record(11, 1, OUTCOME, 7, [])

    assert source.subject == PrintSubject.output(meta.id)
    assert sends.recorded == [(PrintSubject.output(meta.id), SENT)]
    assert [send["queue_item_id"] for send in prints.sends] == [51, 52]
    assert sent == [
        PlateSend(plate_id=1, queue_item_id=51, slice_job_id=9),
        PlateSend(plate_id=1, queue_item_id=52, slice_job_id=9),
    ]


async def test_a_library_print_records_its_send_by_subject() -> None:
    # #1750 (R1, R2): a library file's print is recorded exactly as an output's is.
    sends, uploads = _Sends(), _Uploads()
    source = LibrarySource(41, ["#FF0000"], [1], uploads=uploads, sends=sends)  # type: ignore[arg-type]

    sent = await source.record(141, 1, OUTCOME, 7, [])

    assert source.subject == PrintSubject.library(41)
    assert sends.recorded == [(PrintSubject.library(41), SENT)]
    # The slice is recorded against the copy it was sliced from, as an output's (#1752).
    assert [args[:2] for args in uploads.sliced] == [("library:41", 141)]
    assert sent == [
        PlateSend(plate_id=1, queue_item_id=51, slice_job_id=9),
        PlateSend(plate_id=1, queue_item_id=52, slice_job_id=9),
    ]


async def test_a_send_record_that_fails_does_not_fail_the_queued_plate(
    caplog: pytest.LogCaptureFixture,
) -> None:
    # The plate is on Bambuddy's queue: failing the run over its record would tell the
    # user it was not (#976).
    sends = _Sends(psycopg.OperationalError("connection refused"))
    source = LibrarySource(41, ["#FF0000"], [1], uploads=_Uploads(), sends=sends)  # type: ignore[arg-type]

    sent = await source.record(41, 1, OUTCOME, None, [])

    assert [s.queue_item_id for s in sent] == [51, 52]
    assert "OperationalError" in caplog.text
    assert "connection refused" not in caplog.text


@pytest.mark.parametrize(
    "error",
    [
        psycopg.OperationalError("connection refused"),
        CrudUnavailableError("route missing", "route_missing"),
        CrudRefusedError(422, {"detail": "refused"}),
    ],
)
async def test_a_last_print_record_that_fails_does_not_fail_the_queued_plate(
    error: Exception, caplog: pytest.LogCaptureFixture
) -> None:
    # The plate is queued: failing the activity over the output's last print would queue
    # it again on the retry. Its send is still recorded (#5298 Task 28).
    sends = _Sends()
    meta: Any = _Meta()
    source = OutputSource(
        store=None,  # type: ignore[arg-type]
        uploads=_Uploads(),  # type: ignore[arg-type]
        meta=meta,
        settings=StoredSettings(),
        prints=_Prints(error),  # type: ignore[arg-type]
        sends=sends,  # type: ignore[arg-type]
    )

    sent = await source.record(11, 1, OUTCOME, 7, [])

    assert [s.queue_item_id for s in sent] == [51, 52]
    assert sends.recorded == [(PrintSubject.output(meta.id), SENT)]
    assert type(error).__name__ in caplog.text


# --- #1752: one pipeline; a library file differs only in how its 3MF is obtained -------

FOLDER, INBOX, ORIGIN = 30, 2, 41
SPOOL_COLOUR = "#00C000"
HIGH_FLOW = ["High Flow", "High Flow"]
STATS = ["High Flow#1", "High Flow#0"]


class _Bambuddy:
    """What the pipeline reads of Bambuddy, in memory: the file to download, the
    printer it is laid out for, the project's folder, and each folder's
    files, which uploads add to."""

    def __init__(self, payload: bytes, *, listed: list[LibraryFile] | None = None) -> None:
        self.payload = payload
        self.downloads = 0
        self.files: list[LibraryFile] = list(listed or [])
        self.uploaded: list[tuple[str, bytes, int | None]] = []

    async def download_library_file(self, file_id: int) -> AsyncIterator[bytes]:
        assert file_id == ORIGIN
        self.downloads += 1
        yield self.payload

    async def printers(self) -> list[Printer]:
        return [Printer(id=1, name="H2C", model="H2C")]

    async def folders_by_project(self, project_id: int) -> list[Folder]:
        return [Folder(id=FOLDER, name="Project", project_id=project_id)]

    async def library_files(self, folder_id: int) -> list[LibraryFile]:
        return [file for file in self.files if file.folder_id == folder_id]

    async def library_file(self, file_id: int) -> LibraryFile:
        return next(file for file in self.files if file.id == file_id)

    async def upload_library_file(
        self, filename: str, content: bytes, *, folder_id: int | None = None
    ) -> LibraryFile:
        self.uploaded.append((filename, content, folder_id))
        uploaded = LibraryFile(
            id=100 + len(self.uploaded),
            filename=filename,
            folder_id=folder_id,
            file_size=len(content),
            file_hash=hashlib.sha256(content).hexdigest(),
        )
        self.files.append(uploaded)
        return uploaded


class _Copies(MemoryUploads):
    """The uploads store in memory: copies, slices and project targets."""

    def __init__(self) -> None:
        super().__init__()
        self.sliced: list[tuple[str, int, SlicedCopy]] = []
        self.targets: dict[int, ProjectTarget] = {}

    async def forget(self, output_id: str, library_file_id: int) -> None:
        self.copies[output_id] = [
            copy for copy in self.copies.get(output_id, []) if copy.id != library_file_id
        ]

    async def record_sliced(self, output_id: str, library_file_id: int, sliced: SlicedCopy) -> None:
        self.sliced.append((output_id, library_file_id, sliced))

    async def remember_project_target(self, project_id: int, target: ProjectTarget) -> None:
        self.targets[project_id] = target


def _scadbuddy_3mf(tmp_path: Path) -> bytes:
    out = tmp_path / "critter.3mf"
    write_bambu_3mf(
        [ColourPart(1, "Color 1", "#FF6AC1", trimesh.creation.box(extents=(10, 10, 4)))],
        out,
        thumbnails=None,
        model_name="critter",
    )
    return out.read_bytes()


def _authors_3mf(tmp_path: Path, *, covers: bool = False) -> bytes:
    """A two-plate project its author saved in Bambu Studio for the H2C: their
    placement, their plates, a real printer preset, and with ``covers`` each plate's
    cover images. It is laid out on the H2C's own bed, so a print on the H2C keeps its
    placement (#6820: a file from another bed size is moved, as Bambu Studio moves it)."""
    tray = ColourPart(1, "Tray", "#FF6AC1", trimesh.creation.box(extents=(30, 30, 4)))
    lid = ColourPart(2, "Lid", "#1F6FEB", trimesh.creation.box(extents=(12, 12, 2)))
    out = tmp_path / "maze.3mf"
    write_plates_3mf(
        [PlateParts((tray,), (1,)), PlateParts((lid,), (2,))],
        ["#FF6AC1", "#1F6FEB"],
        out,
        thumbnails=[render_plate_thumbnails([tray]), render_plate_thumbnails([lid])]
        if covers
        else None,
        model_name="maze",
        plate=plate_for("H2C"),
    )
    with zipfile.ZipFile(out) as archive:
        entries = [(name, archive.read(name)) for name in archive.namelist()]
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries:
            if name == PROJECT_SETTINGS_NAME:
                settings = json.loads(data)
                settings["printer_settings_id"] = "Bambu Lab H2C 0.4 nozzle"
                settings["print_settings_id"] = "0.20mm Standard @BBL H2C"
                data = json.dumps(settings).encode()
            archive.writestr(name, data)
    return buffer.getvalue()


def _sliced_3mf() -> bytes:
    """The same bytes on every call. A name alone stamps each entry with the current
    time, which the zip header stores at 2-second resolution, so two calls differed
    only when they straddled a 2-second boundary, and a test comparing them flaked.
    A pinned date_time makes every build byte-identical."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, text in (
            ("3D/3dmodel.model", "<model/>"),
            (PROJECT_SETTINGS_NAME, '{"filament_colour": ["#FFFFFF"]}'),
            ("Metadata/plate_1.gcode", "; sliced\n"),
        ):
            entry = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(entry, text)
    return buffer.getvalue()


def _library(
    uploads: _Copies,
    *,
    filename: str = "critter.3mf",
    file_type: str = "3mf",
    colours: list[str] | None = None,
) -> LibrarySource:
    return LibrarySource(
        ORIGIN,
        colours or ["#FF6AC1"],
        [1],
        filename=filename,
        file_type=file_type,
        uploads=uploads,  # type: ignore[arg-type]
        settings=StoredSettings(library_folder_id=INBOX),
        stem=filename.rsplit(".", 1)[0],
    )


async def _print(
    source: LibrarySource, bambuddy: _Bambuddy, *, project_id: int | None = None
) -> print_source.PrintFile:
    return await source.file_to_print(
        cast(BambuddyClient, bambuddy),
        printer_id=1,
        nozzle_size="0.4",
        plan=FilamentPlan(ids="sb", slots=[SlotChoice(slot_id=1, spool_id=9)]),
        chosen_colours={9: SPOOL_COLOUR},
        project_id=project_id,
        nozzle_stats=STATS,
        nozzle_volume_type=HIGH_FLOW,
    )


def _settings(payload: bytes) -> dict[str, Any]:
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        settings: dict[str, Any] = json.loads(archive.read(PROJECT_SETTINGS_NAME))
    return settings


def _transform(payload: bytes) -> str | None:
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        item = ET.fromstring(archive.read("3D/3dmodel.model")).find(".//{*}item")
    assert item is not None
    return item.get("transform")


async def test_a_scadbuddy_3mf_in_the_library_is_printed_as_an_output_is(tmp_path: Path) -> None:
    """B1-B4, R3: replated for the printer, its nozzle side, flow and spool colours
    stated, uploaded into the project's folder, its slice and project recorded."""
    payload = _scadbuddy_3mf(tmp_path)
    bambuddy, uploads = _Bambuddy(payload), _Copies()
    source = _library(uploads)
    client = cast(BambuddyClient, bambuddy)

    printed = await _print(source, bambuddy, project_id=5)
    sent = await source.record(printed.id, 1, OUTCOME, 5, [])
    await source.remember_project(5, printer_id=1, nozzle_size="0.4")

    [(filename, copy, folder)] = bambuddy.uploaded
    assert (printed.id, printed.folder_id, folder, filename) == (101, FOLDER, FOLDER, "critter.3mf")
    settings = _settings(copy)
    assert settings["nozzle_diameter"] == ["0.4"]
    assert settings["nozzle_volume_type"] == HIGH_FLOW
    assert settings["extruder_nozzle_stats"] == STATS
    assert settings["filament_colour"] == ["#00C000"]
    assert _transform(copy) != _transform(payload)  # re-placed on the H2C's plate
    assert await source.states_nozzles(client)
    assert [copy.id for copy in uploads.copies["library:41"]] == [101]
    assert uploads.sliced == [("library:41", 101, SlicedCopy(id=21))]
    assert [plate.queue_item_id for plate in sent] == [51, 52]
    assert uploads.targets == {5: ProjectTarget(printer_id=1, nozzle_diameter="0.4")}
    assert bambuddy.downloads == 1  # read once for the judgement and the copy

    # Printed again the same way, the copy is reused: nothing new is uploaded.
    again = _library(uploads)
    assert (await _print(again, bambuddy, project_id=5)).id == 101
    assert len(bambuddy.uploaded) == 1
    # The filament step reads that copy, showing the file's own colours (B7).
    read = await again.file_to_read(client)
    assert (read.id, read.own_colours) == (101, ["#FF6AC1"])


async def test_an_authors_multi_plate_layout_is_kept(tmp_path: Path) -> None:
    """The riskiest part of #1752: a file someone laid out keeps every plate and every
    placement; only its settings state the nozzles and the spools' colours."""
    payload = _authors_3mf(tmp_path)
    bambuddy, uploads = _Bambuddy(payload), _Copies()
    source = _library(uploads, filename="maze.3mf", colours=["#FF6AC1", "#1F6FEB"])

    printed = await _print(source, bambuddy)

    [(filename, copy, folder)] = bambuddy.uploaded
    assert (printed.id, folder, filename) == (101, INBOX, "maze (ScadBuddy).3mf")
    with (
        zipfile.ZipFile(io.BytesIO(payload)) as before,
        zipfile.ZipFile(io.BytesIO(copy)) as after,
    ):
        assert after.namelist() == before.namelist()
        for name in before.namelist():
            if name != PROJECT_SETTINGS_NAME:
                assert after.read(name) == before.read(name), name
    settings = _settings(copy)
    assert settings["nozzle_volume_type"] == HIGH_FLOW
    assert settings["extruder_nozzle_stats"] == STATS
    # Slot 1 takes the spool; slot 2 has none chosen and keeps the file's own.
    assert settings["filament_colour"] == ["#00C000", "#1F6FEB"]
    assert settings["printer_settings_id"] == "Bambu Lab H2C 0.4 nozzle"


async def test_an_stl_is_wrapped_and_laid_out_like_a_render(tmp_path: Path) -> None:
    stl = trimesh.creation.box(extents=(20, 10, 5)).export(file_type="stl")
    bambuddy, uploads = _Bambuddy(stl), _Copies()
    source = _library(uploads, filename="bracket.stl", file_type="stl", colours=[UNKNOWN_COLOUR])

    await _print(source, bambuddy)

    [(filename, copy, _)] = bambuddy.uploaded
    assert filename == "bracket (ScadBuddy).3mf"
    assert layout_of(copy) == "scadbuddy"
    settings = _settings(copy)
    assert (settings["nozzle_diameter"], settings["filament_colour"]) == (["0.4"], ["#00C000"])
    assert await source.states_nozzles(cast(BambuddyClient, bambuddy))


async def test_an_stl_too_large_to_wrap_prints_as_it_is_saying_why(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """Running out of memory wrapping an STL for a print falls back to the STL itself,
    which Bambuddy slices as it is (#2502); the log names the memory, not the mesh."""
    stl = trimesh.creation.box(extents=(20, 10, 5)).export(file_type="stl")
    bambuddy, uploads = _Bambuddy(stl), _Copies()
    source = _library(uploads, filename="bracket.stl", file_type="stl", colours=[UNKNOWN_COLOUR])

    def out_of_memory(*_: object, **__: object) -> bytes:
        raise MemoryError

    monkeypatch.setattr(print_source, "stl_3mf", out_of_memory)
    with caplog.at_level("WARNING", logger=print_source.logger.name):
        printed = await _print(source, bambuddy)

    assert printed.id == ORIGIN and bambuddy.uploaded == []
    assert [record.getMessage() for record in caplog.records] == [
        "ran out of memory wrapping the STL; printing it as it is"
    ]


async def test_a_file_nothing_can_be_stated_into_prints_as_it_is() -> None:
    """A sliced 3MF (or another slicer's) has nothing to lay out: in the inbox the file
    itself is sliced, and the run takes it as Standard. Into a project it is copied, as
    it is, so the project's page has it (#79)."""
    bambuddy, uploads = _Bambuddy(_sliced_3mf()), _Copies()
    source = _library(uploads)
    client = cast(BambuddyClient, bambuddy)

    assert not await source.states_nozzles(client)
    assert (await _print(source, bambuddy)).id == ORIGIN
    assert bambuddy.uploaded == []

    filed = await _print(_library(uploads), bambuddy, project_id=5)
    [(_, copy, folder)] = bambuddy.uploaded
    assert (filed.id, folder, copy) == (101, FOLDER, _sliced_3mf())


async def test_the_file_itself_is_never_taken_for_its_own_copy(tmp_path: Path) -> None:
    """The file printed sits in the project's folder already, under the name its copy
    would take and with the bytes it would have: it is still copied, never recorded as a
    copy of itself, so nothing ScadBuddy supersedes could ever delete it."""
    payload = _sliced_3mf()
    origin = LibraryFile(
        id=ORIGIN,
        filename="critter.3mf",
        folder_id=FOLDER,
        file_size=len(payload),
        file_hash=hashlib.sha256(payload).hexdigest(),
    )
    bambuddy, uploads = _Bambuddy(payload, listed=[origin]), _Copies()

    printed = await _print(_library(uploads), bambuddy, project_id=5)

    assert printed.id == 101
    assert ORIGIN not in {copy.id for copy in uploads.copies["library:41"]}


@respx.mock
async def test_a_library_file_over_the_download_cap_prints_as_it_is(
    bambuddy: BambuddyClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A library file is untrusted: one past the cap is never held whole, nor laid out.
    It prints as it is, and is warned of as Standard."""
    payload = _sliced_3mf()
    monkeypatch.setattr(print_source, "MAX_DOWNLOAD_BYTES", len(payload) - 1)
    download = respx.get(f"{API}/library/files/41/download").mock(
        return_value=httpx.Response(200, content=payload)
    )
    respx.get(f"{API}/projects/5/folders").mock(return_value=httpx.Response(200, json=[]))
    source = _library(_Copies())

    assert not await source.states_nozzles(bambuddy)
    printed = await source.file_to_print(
        bambuddy,
        printer_id=1,
        nozzle_size="0.4",
        plan=FilamentPlan(),
        project_id=None,
        nozzle_volume_type=HIGH_FLOW,
    )
    assert printed.id == ORIGIN
    assert download.call_count == 1  # read once, not again for the print


def test_a_rewrite_past_the_cap_falls_back_to_the_file_as_it_is(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Should the rewrite still find the archive too large, the print goes on with the
    file as it is rather than a 500."""

    def too_large(*_: object, **__: object) -> bytes:
        raise ArchiveTooLargeError("the 3MF inflates past the cap")

    monkeypatch.setattr(send, "state_nozzles", too_large)
    payload = _authors_3mf(tmp_path)

    laid_out = send._laid_out_for(
        payload, Target(DEFAULT_PLATE, "0.4", nozzle_volume_type=tuple(HIGH_FLOW))
    )

    assert laid_out == payload


def _rgb(payload: bytes, name: str) -> set[tuple[int, int, int]]:
    """The colours of the opaque pixels of the image ``name`` in ``payload``."""
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        image = read_png(archive.read(name))
    return {(int(r), int(g), int(b)) for r, g, b, _ in image[image[..., 3] == 255]}


def _hue_is(colours: set[tuple[int, int, int]], channel: int) -> bool:
    """Whether some opaque pixel is clearly of ``channel``'s hue (0 red, 1 green, 2 blue)."""
    return any(
        all(rgb[channel] > rgb[other] + 40 for other in range(3) if other != channel)
        for rgb in colours
    )


def test_an_authors_file_gets_its_covers_redrawn_in_the_spools_colours(tmp_path: Path) -> None:
    """#6170: the Bambu Studio CLI keeps the plate images it is handed (it cannot draw
    them headless), so an author's file printed in another spool's colour carried the
    author's colour into the sliced file's ``plate_1.png``, Bambuddy's job cover."""
    payload = _authors_3mf(tmp_path, covers=True)
    assert layout_of(payload) == "author"

    laid_out = send._laid_out_for(
        payload,
        Target(
            DEFAULT_PLATE,
            "0.4",
            colours=("#00C000", "#00C000"),
            nozzle_volume_type=tuple(HIGH_FLOW),
        ),
    )

    for name in ("Metadata/plate_1.png", "Metadata/plate_2.png", "Metadata/top_1.png"):
        colours = _rgb(laid_out, name)
        assert _hue_is(colours, 1), name  # the spool's green
        assert not _hue_is(colours, 2), name  # not the lid's own blue
        assert not _hue_is(colours, 0), name  # nor the tray's own pink


def test_an_authors_file_whose_plates_do_not_read_back_keeps_its_covers(
    tmp_path: Path,
) -> None:
    """A file is the author's also when its plates do not read back (``layout_of``);
    its covers cannot be redrawn then, and the print goes on with them."""
    authors = _authors_3mf(tmp_path, covers=True)
    with zipfile.ZipFile(io.BytesIO(authors)) as archive:
        entries = [(name, archive.read(name)) for name in archive.namelist()]
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries:
            archive.writestr(name, b"<model/>" if name == "3D/3dmodel.model" else data)
    payload = buffer.getvalue()
    assert layout_of(payload) == "author"

    laid_out = send._laid_out_for(
        payload, Target(DEFAULT_PLATE, "0.4", colours=("#00C000", "#00C000"))
    )

    with (
        zipfile.ZipFile(io.BytesIO(payload)) as before,
        zipfile.ZipFile(io.BytesIO(laid_out)) as after,
    ):
        assert after.read("Metadata/plate_1.png") == before.read("Metadata/plate_1.png")
        settings = json.loads(after.read(PROJECT_SETTINGS_NAME))
    assert settings["filament_colour"] == ["#00C000", "#00C000"]


def test_an_authors_file_past_the_cover_budget_keeps_its_covers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """An author's file is untrusted: its meshes are read for the covers only within
    :data:`send.COVER_MAX_TRIANGLES`, counted over every plate. Past it, the print goes
    on with the covers the file has (#6172 review)."""
    # Each plate is a box of 12 triangles: the first plate fits, the second does not.
    monkeypatch.setattr(send, "COVER_MAX_TRIANGLES", 20)
    payload = _authors_3mf(tmp_path, covers=True)

    laid_out = send._laid_out_for(
        payload, Target(DEFAULT_PLATE, "0.4", colours=("#00C000", "#00C000"))
    )

    with (
        zipfile.ZipFile(io.BytesIO(payload)) as before,
        zipfile.ZipFile(io.BytesIO(laid_out)) as after,
    ):
        for name in ("Metadata/plate_1.png", "Metadata/plate_2.png"):
            assert after.read(name) == before.read(name), name
        settings = json.loads(after.read(PROJECT_SETTINGS_NAME))
    assert settings["filament_colour"] == ["#00C000", "#00C000"]


def test_a_bambu_studio_projects_covers_draw_every_part_where_its_build_places_it() -> None:
    """#6172 review: Bambu Studio keeps every part of an object in one object file and
    places each object with its build item. Here one object is a base (the object's
    filament 1) and a text part (filament 2), placed twice by the build. Each part is
    drawn in its spool's colour, and both copies are drawn apart, not stacked."""
    base = trimesh.creation.box(extents=(20, 10, 5))
    base.apply_translation((10, 5, 2.5))
    text = trimesh.creation.box(extents=(8, 4, 2))
    text.apply_translation((10, 5, 6))
    project = bambu_project(
        items=[at(50, 50), at(150, 50)],
        parts={1: (base, "normal_part", None), 2: (text, "normal_part", 2)},
        colours=("#FF0000", "#FF00FF"),
    )
    author = ColourPart(1, "Author", "#FF0000", base)
    covers = render_plate_thumbnails([author])
    with zipfile.ZipFile(io.BytesIO(project)) as archive:
        entries = [(name, archive.read(name)) for name in archive.namelist()]
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries:
            archive.writestr(name, data)
        for name, image in zip(
            cover_names(1),
            (covers.plate, covers.plate_small, covers.top, covers.pick),
            strict=True,
        ):
            archive.writestr(name, image)

    redrawn = send._recoloured_covers(buffer.getvalue(), ["#0000E0", "#00C000"])

    plate = _rgb(redrawn, "Metadata/plate_1.png")
    assert _hue_is(plate, 2)  # the base, in spool 1's blue
    assert _hue_is(plate, 1)  # the text, in spool 2's green
    assert not _hue_is(plate, 0)  # not the author's red or magenta
    with zipfile.ZipFile(io.BytesIO(redrawn)) as archive:
        top = read_png(archive.read("Metadata/top_1.png"))
    rows, columns = (top[..., 3] == 255).nonzero()
    # Two 20 x 10 bases 100 mm apart span 120 x 10 from above.
    assert columns.max() - columns.min() > 6 * (rows.max() - rows.min())


async def test_a_library_files_filament_step_reads_the_file_itself_until_a_copy_exists() -> None:
    """B7: read the way an output's is, from a recorded copy when one exists; before
    any, from the file itself, which Bambuddy has already, so nothing is uploaded."""
    bambuddy, uploads = _Bambuddy(_sliced_3mf()), _Copies()
    source = _library(uploads)

    read = await source.file_to_read(cast(BambuddyClient, bambuddy))
    already = await source.file_read_already(cast(BambuddyClient, bambuddy))

    assert (read.id, read.own_colours) == (ORIGIN, None)
    assert already == read
    assert bambuddy.uploaded == [] and bambuddy.downloads == 0


class _ManySlices(_Copies):
    """Ten recorded slices of the copy, newest first, none of which Bambuddy still has."""

    def __init__(self) -> None:
        super().__init__()
        self.forgotten: list[int] = []

    async def slices_of(
        self, output_id: str, library_file_id: int, preset_key: str
    ) -> list[SlicedCopy]:
        return [SlicedCopy(id=i, file_hash=f"{i:064x}") for i in range(100, 110)]

    async def forget_slice(self, output_id: str, sliced_id: int) -> None:
        self.forgotten.append(sliced_id)


@respx.mock
async def test_a_reprint_checks_only_the_newest_recorded_slices(bambuddy: BambuddyClient) -> None:
    """#2955: each recorded slice is a GET, one after another, and rows of deleted slices
    are kept, so a reprint checks only the newest few before slicing again."""
    gone = respx.get(url__regex=rf"{API}/library/files/1\d\d$").mock(
        return_value=httpx.Response(404, json={"detail": "File not found"})
    )

    uploads = _ManySlices()
    reused = await _library(uploads).recorded_slice(bambuddy, 11, "key")

    assert reused is None
    checked = list(range(100, 100 + print_source.MAX_RECORDED_SLICES))
    assert [call.request.url.path.rsplit("/", 1)[-1] for call in gone.calls] == [
        str(sliced_id) for sliced_id in checked
    ]
    # Each one gone is forgotten, so the next reprint reads the older ones (#2955).
    assert uploads.forgotten == checked


@respx.mock
async def test_a_recorded_slice_whose_id_holds_another_file_is_forgotten_and_one_unread_kept(
    bambuddy: BambuddyClient,
) -> None:
    """#2955: an id that now holds another file never matches again, so its row goes; a
    read that failed some other way may answer next time, so its row stays."""
    respx.get(f"{API}/library/files/100").mock(
        return_value=httpx.Response(
            200,
            json={
                "id": 100,
                "filename": "x.gcode.3mf",
                "file_type": "gcode.3mf",
                "file_hash": "f" * 64,
            },
        )
    )
    respx.get(url__regex=rf"{API}/library/files/10[1-9]$").mock(
        return_value=httpx.Response(503, json={"detail": "busy"})
    )
    uploads = _ManySlices()

    assert await _library(uploads).recorded_slice(bambuddy, 11, "key") is None
    assert uploads.forgotten == [100]


@respx.mock
async def test_a_recorded_slice_read_with_no_hash_or_as_a_plain_3mf_is_kept(
    bambuddy: BambuddyClient,
) -> None:
    """#3896: a reply with no hash, or the recorded hash with a type that is not sliced
    for now, says nothing about another file at the id: skipped, never forgotten."""
    respx.get(f"{API}/library/files/100").mock(
        return_value=httpx.Response(
            200, json={"id": 100, "filename": "x.gcode.3mf", "file_type": "gcode.3mf"}
        )
    )
    respx.get(f"{API}/library/files/101").mock(
        return_value=httpx.Response(
            200,
            json={"id": 101, "filename": "x.3mf", "file_type": "3mf", "file_hash": f"{101:064x}"},
        )
    )
    respx.get(url__regex=rf"{API}/library/files/10[2-9]$").mock(
        return_value=httpx.Response(503, json={"detail": "busy"})
    )
    uploads = _ManySlices()

    assert await _library(uploads).recorded_slice(bambuddy, 11, "key") is None
    assert uploads.forgotten == []


class _ForgetFails(_ManySlices):
    async def forget_slice(self, output_id: str, sliced_id: int) -> None:
        raise RuntimeError("the database is down")


@respx.mock
async def test_a_recorded_slice_that_cannot_be_forgotten_still_plans(
    bambuddy: BambuddyClient,
) -> None:
    """#3495 review: forgetting only spares a later reprint a read, so a failure to
    forget never fails this plan."""
    respx.get(url__regex=rf"{API}/library/files/1\d\d$").mock(
        return_value=httpx.Response(404, json={"detail": "File not found"})
    )

    assert await _library(_ForgetFails()).recorded_slice(bambuddy, 11, "key") is None


# --- #3827: a file in ScadBuddy's own library ------------------------------------------

NATIVE_ID, NATIVE_SLICED_ID, NATIVE_BAD_STL_ID = 1_000_000_001, 1_000_000_002, 1_000_000_003


class _NativeReads:
    """The native library's reads (`LibraryReads`), in memory."""

    def __init__(self, files: dict[int, tuple[str, str, bytes]]) -> None:
        self.files = files
        self.downloads: list[int] = []

    def bytes_of(self, file_id: int) -> bytes:
        return self.files[file_id][2]

    async def library_file(self, file_id: int) -> LibraryFile:
        if file_id not in self.files:
            raise ApiError(404, f"library file {file_id} not found")
        name, kind, payload = self.files[file_id]
        return LibraryFile(
            id=file_id,
            filename=name,
            file_type=kind,
            file_size=len(payload),
            file_hash=hashlib.sha256(payload).hexdigest(),
        )

    async def library_plates(self, file_id: int) -> LibraryPlates:
        await self.library_file(file_id)
        return LibraryPlates(file_id=file_id, plates=[LibraryPlate(index=1)])

    async def download_library_file(self, file_id: int) -> AsyncGenerator[bytes]:
        await self.library_file(file_id)
        self.downloads.append(file_id)
        payload = self.bytes_of(file_id)
        # In two chunks, as a stream is.
        yield payload[: len(payload) // 2]
        yield payload[len(payload) // 2 :]

    async def filament_requirements(
        self, file_id: int, *, plate_id: int | None = None
    ) -> FilamentRequirements:
        file = await self.library_file(file_id)
        return FilamentRequirements(file_id=file_id, filename=file.filename, plate_id=plate_id)


class _NativeBambuddy(_Bambuddy):
    """Bambuddy for a native file's print: it never holds the file, only its copies."""

    def __init__(self) -> None:
        super().__init__(b"")
        self.media_types: list[str] = []
        self.deleted: list[int] = []

    async def download_library_file(self, file_id: int) -> AsyncIterator[bytes]:
        raise AssertionError(f"Bambuddy was asked for file {file_id}")
        yield b""  # pragma: no cover

    async def library_file(self, file_id: int) -> LibraryFile:
        found = next((file for file in self.files if file.id == file_id), None)
        if found is None:
            raise ApiError(404, f"library file {file_id} not found")
        return found

    async def upload_library_file(
        self,
        filename: str,
        content: bytes | io.BufferedIOBase,
        *,
        folder_id: int | None = None,
        media_type: str = "model/3mf",
    ) -> LibraryFile:
        if not isinstance(content, bytes):
            content.seek(0)
            content = content.read()
        self.media_types.append(media_type)
        return await super().upload_library_file(filename, content, folder_id=folder_id)

    async def delete_library_file(self, file_id: int) -> None:
        self.deleted.append(file_id)
        self.files = [file for file in self.files if file.id != file_id]


def _native_reads(tmp_path: Path) -> _NativeReads:
    return _NativeReads(
        {
            NATIVE_ID: ("critter.3mf", "3mf", _scadbuddy_3mf(tmp_path)),
            NATIVE_SLICED_ID: ("critter.gcode.3mf", "gcode.3mf", _sliced_3mf()),
            NATIVE_BAD_STL_ID: ("lump.stl", "stl", b"solid lump\nnot a mesh at all\n"),
        }
    )


async def _load_native(
    file_id: int, native: _NativeReads, bambuddy: _NativeBambuddy, uploads: _Copies
) -> LibrarySource:
    return await LibrarySource.load(
        cast(BambuddyClient, bambuddy),
        file_id,
        files=native,
        uploads=uploads,  # type: ignore[arg-type]
        settings=StoredSettings(library_folder_id=INBOX),
    )


async def test_a_native_source_reads_the_native_file_and_has_no_origin(tmp_path: Path) -> None:
    native, bambuddy = _native_reads(tmp_path), _NativeBambuddy()
    client = cast(BambuddyClient, bambuddy)

    source = await _load_native(NATIVE_ID, native, bambuddy, _Copies())

    assert source.origin_id is None and source.plates == [1]
    assert source.colours == [UNKNOWN_COLOUR]
    assert await source.fetch_3mf(client) == native.bytes_of(NATIVE_ID)
    assert native.downloads == [NATIVE_ID]


async def test_a_native_3mf_prints_a_laid_out_copy(tmp_path: Path) -> None:
    native, bambuddy, uploads = _native_reads(tmp_path), _NativeBambuddy(), _Copies()
    source = await _load_native(NATIVE_ID, native, bambuddy, uploads)

    printed = await _print(source, bambuddy)

    [(filename, copy, folder)] = bambuddy.uploaded
    assert (printed.id, folder, filename) == (101, INBOX, "critter (ScadBuddy).3mf")
    assert _settings(copy)["nozzle_diameter"] == ["0.4"]


async def test_a_native_gcode_3mf_queues_its_raw_copy(tmp_path: Path) -> None:
    native, bambuddy, uploads = _native_reads(tmp_path), _NativeBambuddy(), _Copies()
    source = await _load_native(NATIVE_SLICED_ID, native, bambuddy, uploads)

    printed = await _print(source, bambuddy)

    [(filename, content, folder)] = bambuddy.uploaded
    assert filename == "critter (ScadBuddy).gcode.3mf"
    assert (content, folder) == (native.bytes_of(NATIVE_SLICED_ID), INBOX)
    assert (printed.id, printed.folder_id) == (101, None)
    [recorded] = uploads.copies[f"library:{NATIVE_SLICED_ID}"]
    assert (recorded.id, recorded.folder_id, recorded.target_key) == (101, INBOX, "raw")

    # A reprint reuses the copy while Bambuddy has it.
    again = await _load_native(NATIVE_SLICED_ID, native, bambuddy, uploads)
    assert (await _print(again, bambuddy)).id == 101
    assert len(bambuddy.uploaded) == 1


async def test_a_native_raw_copy_deleted_in_bambuddy_is_uploaded_again(tmp_path: Path) -> None:
    native, bambuddy, uploads = _native_reads(tmp_path), _NativeBambuddy(), _Copies()
    source = await _load_native(NATIVE_SLICED_ID, native, bambuddy, uploads)
    await _print(source, bambuddy)
    bambuddy.files.clear()

    again = await _load_native(NATIVE_SLICED_ID, native, bambuddy, uploads)
    assert (await _print(again, bambuddy)).id == 102
    assert [copy.id for copy in uploads.copies[f"library:{NATIVE_SLICED_ID}"]] == [102]


async def test_a_native_raw_copy_into_a_project_keeps_the_inbox_one(tmp_path: Path) -> None:
    native, bambuddy, uploads = _native_reads(tmp_path), _NativeBambuddy(), _Copies()
    await _print(await _load_native(NATIVE_SLICED_ID, native, bambuddy, uploads), bambuddy)

    filed = await _print(
        await _load_native(NATIVE_SLICED_ID, native, bambuddy, uploads), bambuddy, project_id=5
    )

    assert (filed.id, filed.folder_id) == (102, FOLDER)
    assert bambuddy.deleted == []
    copies = uploads.copies[f"library:{NATIVE_SLICED_ID}"]
    assert {(copy.id, copy.folder_id) for copy in copies} == {(101, INBOX), (102, FOLDER)}


async def test_a_new_inbox_raw_copy_supersedes_the_last(tmp_path: Path) -> None:
    native, bambuddy, uploads = _native_reads(tmp_path), _NativeBambuddy(), _Copies()
    source = await _load_native(NATIVE_SLICED_ID, native, bambuddy, uploads)
    client = cast(BambuddyClient, bambuddy)
    first = await source.raw_copy(client, None)
    # Recorded for another target, as a laid-out copy in the inbox is.
    uploads.copies[f"library:{NATIVE_SLICED_ID}"][0] = uploads.copies[
        f"library:{NATIVE_SLICED_ID}"
    ][0].model_copy(update={"target_key": "other"})

    second = await source.raw_copy(client, None)

    assert second != first and bambuddy.deleted == [first]
    assert [copy.id for copy in uploads.copies[f"library:{NATIVE_SLICED_ID}"]] == [second]


async def test_a_native_stl_that_will_not_wrap_queues_its_raw_copy(tmp_path: Path) -> None:
    native, bambuddy, uploads = _native_reads(tmp_path), _NativeBambuddy(), _Copies()
    source = await _load_native(NATIVE_BAD_STL_ID, native, bambuddy, uploads)

    printed = await _print(source, bambuddy)

    [(filename, content, _)] = bambuddy.uploaded
    assert content == native.bytes_of(NATIVE_BAD_STL_ID)
    assert filename == "lump (ScadBuddy).stl"
    assert bambuddy.media_types == ["model/stl"]
    assert printed.id == 101


async def test_a_native_files_filament_step_reads_its_own_slots(tmp_path: Path) -> None:
    """Slots read from the native file itself need no copy in Bambuddy to read them."""
    native, bambuddy, uploads = _native_reads(tmp_path), _NativeBambuddy(), _Copies()
    local = LocalFilaments()
    source = await LibrarySource.load(
        cast(BambuddyClient, bambuddy),
        NATIVE_ID,
        files=native,
        uploads=uploads,  # type: ignore[arg-type]
        settings=StoredSettings(library_folder_id=INBOX),
        filaments=given_filaments(local),
    )
    client = cast(BambuddyClient, bambuddy)

    assert (await source.file_to_read(client)).id is None
    assert (await source.file_read_already(client)) == print_source.ReadFile(None)
    assert bambuddy.uploaded == []


async def test_a_native_file_with_no_reads_given_is_a_404() -> None:
    with pytest.raises(ApiError) as raised:
        reads_for(NATIVE_ID, cast(BambuddyClient, _NativeBambuddy()), None)
    assert raised.value.status == 404


def test_reads_for_a_bambuddy_id_on_a_native_run_is_the_requests_mistake() -> None:
    with pytest.raises(ApiError) as raised:
        reads_for(ORIGIN, None, cast(LibraryReads, object()))
    assert raised.value.status == 422
    assert "Bambuddy's library" in str(raised.value.detail)


def test_reads_for_a_bambuddy_id_is_the_client() -> None:
    client = cast(BambuddyClient, _NativeBambuddy())
    native = cast(LibraryReads, object())
    assert reads_for(ORIGIN, client, native) is client
    assert reads_for(NATIVE_ID, client, native) is native


async def test_a_raw_copy_is_only_of_a_native_file() -> None:
    with pytest.raises(AssertionError):
        await _library(_Copies()).raw_copy(cast(BambuddyClient, _NativeBambuddy()), None)


class _RecordFailsOnce(_Copies):
    """The first record fails, as an attempt that died after its upload did."""

    def __init__(self) -> None:
        super().__init__()
        self.failed = False

    async def record(self, output_id: str, copy: LibraryCopy, lease: object = None) -> None:
        if not self.failed:
            self.failed = True
            raise RuntimeError("the worker died")
        await super().record(output_id, copy)


async def test_a_raw_copy_an_attempt_left_unrecorded_is_taken(tmp_path: Path) -> None:
    """#1145: the retry finds the first attempt's upload in the folder (same name, size
    and hash, recorded by nothing) and records it rather than uploading twice."""
    native, bambuddy, uploads = _native_reads(tmp_path), _NativeBambuddy(), _RecordFailsOnce()
    source = await _load_native(NATIVE_SLICED_ID, native, bambuddy, uploads)
    client = cast(BambuddyClient, bambuddy)
    with pytest.raises(RuntimeError):
        await source.raw_copy(client, None)
    # Matched by name as `_left_unrecorded` matches, whatever its case.
    [left] = bambuddy.files
    bambuddy.files = [left.model_copy(update={"filename": left.filename.upper()})]

    taken = await source.raw_copy(client, None)

    assert taken == 101 and len(bambuddy.uploaded) == 1
    assert [copy.id for copy in uploads.copies[f"library:{NATIVE_SLICED_ID}"]] == [101]


async def test_a_raw_copy_takes_no_file_of_other_bytes(tmp_path: Path) -> None:
    native, bambuddy, uploads = _native_reads(tmp_path), _NativeBambuddy(), _Copies()
    payload = native.bytes_of(NATIVE_SLICED_ID)
    bambuddy.files.append(
        LibraryFile(
            id=90,
            filename="critter (ScadBuddy).gcode.3mf",
            folder_id=INBOX,
            file_size=len(payload),
            file_hash="0" * 64,
        )
    )
    source = await _load_native(NATIVE_SLICED_ID, native, bambuddy, uploads)

    assert await source.raw_copy(cast(BambuddyClient, bambuddy), None) == 101


async def test_a_native_sliced_files_slots_unread_are_read_from_its_raw_copy(
    tmp_path: Path,
) -> None:
    native, bambuddy, uploads = _native_reads(tmp_path), _NativeBambuddy(), _Copies()
    source = await _load_native(NATIVE_SLICED_ID, native, bambuddy, uploads)
    assert source.local is None

    read = await source.file_to_read(cast(BambuddyClient, bambuddy))

    [(filename, _, folder)] = bambuddy.uploaded
    assert (read.id, folder, filename) == (101, INBOX, "critter (ScadBuddy).gcode.3mf")


async def test_a_native_runs_unread_slots_are_the_native_files_own_with_no_copy(
    tmp_path: Path,
) -> None:
    """A native run builds no client (plan 2026-10-18 D3): a native file whose slots were
    not read is read from the native library itself, and nothing goes to Bambuddy."""
    native, bambuddy, uploads = _native_reads(tmp_path), _NativeBambuddy(), _Copies()
    source = await _load_native(NATIVE_BAD_STL_ID, native, bambuddy, uploads)
    assert source.local is None

    read = await source.file_to_read(None)
    already = await source.file_read_already(None)

    assert read == already == print_source.ReadFile(NATIVE_BAD_STL_ID)
    assert bambuddy.uploaded == []


async def test_a_native_3mf_past_the_download_cap_goes_raw_as_a_3mf(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    native, bambuddy, uploads = _native_reads(tmp_path), _NativeBambuddy(), _Copies()
    monkeypatch.setattr(print_source, "MAX_DOWNLOAD_BYTES", 10)
    source = await _load_native(NATIVE_ID, native, bambuddy, uploads)

    printed = await _print(source, bambuddy)

    [(filename, content, _)] = bambuddy.uploaded
    assert (filename, content) == ("critter (ScadBuddy).3mf", native.bytes_of(NATIVE_ID))
    assert bambuddy.media_types == ["model/3mf"] and printed.id == 101


class _HeldFetch(LibrarySource):
    """A library source whose fetch waits on ``release``, counting each fetch begun."""

    def __init__(self, answer: bytes | BaseException) -> None:
        super().__init__(file_id=41, colours=["#FF0000"], plates=[1], file_type="3mf")
        self.answer = answer
        self.begun = 0
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    async def fetch_3mf(self, client: BambuddyClient | None) -> bytes | None:
        self.begun += 1
        self.started.set()
        await self.release.wait()
        if isinstance(self.answer, BaseException):
            raise self.answer
        return self.answer


async def test_readers_that_arrive_while_the_fetch_runs_share_it() -> None:
    """#4581 review: the check's layout, slot read and preparation may read the file at
    once; `_fetch` kept only a finished fetch, so each that came before it ended fetched
    the file again."""
    source = _HeldFetch(b"not a 3mf")

    readers = [asyncio.ensure_future(source.fetched_3mf(None)) for _ in range(3)]
    await source.started.wait()
    source.release.set()

    assert await asyncio.gather(*readers) == [b"not a 3mf"] * 3
    assert source.begun == 1


async def test_a_fetch_that_runs_out_of_memory_fails_every_reader_and_is_not_made_again() -> None:
    """#4571 review: the check's slot read, given a `MemoryError`, reads from disk, and its
    layout then fetched the file again, to run out of memory again."""
    source = _HeldFetch(MemoryError())
    first = asyncio.ensure_future(source.fetched_3mf(None))
    await source.started.wait()
    source.release.set()

    with pytest.raises(MemoryError):
        await first
    with pytest.raises(MemoryError):
        await source.states_nozzles(None)
    assert source.begun == 1


async def test_a_reader_cancelled_leaves_the_fetch_to_the_others() -> None:
    source = _HeldFetch(b"not a 3mf")
    given_up = asyncio.ensure_future(source.fetched_3mf(None))
    waiting = asyncio.ensure_future(source.fetched_3mf(None))
    await source.started.wait()

    given_up.cancel()
    await asyncio.gather(given_up, return_exceptions=True)
    source.release.set()

    assert await waiting == b"not a 3mf"
    assert source.begun == 1


async def test_a_fetch_every_reader_gave_up_on_is_stopped_and_the_next_starts_anew() -> None:
    """A check refused before its layout read ends cancels that read: nothing would read
    the file, so its download stops rather than run on behind the refusal."""
    source = _HeldFetch(b"not a 3mf")
    given_up = asyncio.ensure_future(source.fetched_3mf(None))
    await source.started.wait()
    fetching = source._fetching
    assert fetching is not None

    given_up.cancel()
    await asyncio.gather(given_up, return_exceptions=True)
    await asyncio.gather(fetching, return_exceptions=True)

    assert fetching.cancelled()
    source.release.set()
    assert await source.fetched_3mf(None) == b"not a 3mf"
    assert source.begun == 2


async def test_a_fetch_given_up_on_takes_its_client_with_it() -> None:
    """#4659 review: once a fetch is stopped and dropped, the next reader starts anew on
    its own client, as it starts a fetch anew."""
    source = _HeldFetch(b"not a 3mf")
    first, other = cast(BambuddyClient, object()), cast(BambuddyClient, object())
    given_up = asyncio.ensure_future(source.fetched_3mf(first))
    await source.started.wait()
    given_up.cancel()
    await asyncio.gather(given_up, return_exceptions=True)
    source.release.set()

    async with asyncio.timeout(5):
        assert await source.fetched_3mf(other) == b"not a 3mf"
    assert source.begun == 2


async def test_a_fetch_cancelled_from_outside_is_started_anew() -> None:
    """#4695 review: a kept fetch that ended cancelled has no answer to give, so a reader
    starts a fetch of its own rather than raise `CancelledError`.

    No real path keeps a cancelled fetch today, so this puts one back by hand and guards
    only the branch; a path that comes to keep one gets a test through that path."""
    source = _HeldFetch(b"not a 3mf")
    first = asyncio.ensure_future(source.fetched_3mf(None))
    await source.started.wait()
    fetching = source._fetching
    assert fetching is not None
    fetching.cancel()
    await asyncio.gather(fetching, first, return_exceptions=True)
    source._fetching = fetching  # kept, as no path here keeps one
    source.release.set()

    async with asyncio.timeout(5):
        assert await source.fetched_3mf(None) == b"not a 3mf"
    assert source.begun == 2


async def test_a_settled_fetch_answers_a_reader_with_another_client() -> None:
    """#4659 review: once the fetch has ended no client is used, so a later reader with
    another client gets the kept answer, not a 500."""
    source = _HeldFetch(b"not a 3mf")
    first, other = cast(BambuddyClient, object()), cast(BambuddyClient, object())
    source.release.set()
    assert await source.fetched_3mf(first) == b"not a 3mf"

    async with asyncio.timeout(5):
        assert await source.fetched_3mf(other) == b"not a 3mf"
    assert source.begun == 1


async def test_every_reader_of_a_fetch_hands_in_its_client() -> None:
    """#4623 review: the fetch runs on the first reader's client, so a reader with
    another (which might close first) is a caller's mistake, said at once."""
    source = _HeldFetch(b"not a 3mf")
    first, other = cast(BambuddyClient, object()), cast(BambuddyClient, object())
    reading = asyncio.ensure_future(source.fetched_3mf(first))
    await source.started.wait()

    # Bounded: without the check, this reader would wait on the held fetch.
    with pytest.raises(ApiError, match="share its client"):
        async with asyncio.timeout(5):
            await source.fetched_3mf(other)
    source.release.set()
    assert await reading == b"not a 3mf"


async def test_a_fresh_output_sources_slots_are_read_from_its_own_3mf(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """#4696: a quote's plan builds its source fresh and reads no slots before planning,
    so every plate asked Bambuddy for the same large copy at once and all timed out.
    ``known_slots`` reads them from the output's own 3MF, for every plate."""
    from scadbuddy.bambuddy.print_run import known_slots
    from scadbuddy.render.bambu3mf import PlateParts, write_plates_3mf

    red = ColourPart(1, "Red", "#FF0000", trimesh.creation.box(extents=(10, 10, 4)))
    blue = ColourPart(2, "Blue", "#0000FF", trimesh.creation.box(extents=(10, 10, 4)))
    path = tmp_path / "two.3mf"
    write_plates_3mf(
        [PlateParts((red,), (1,)), PlateParts((blue,), (2,))],
        ["#FF0000", "#0000FF"],
        path,
        thumbnails=None,
    )
    payload = path.read_bytes()

    async def own_3mf(store: object, meta: object) -> bytes:
        return payload

    monkeypatch.setattr(print_source, "read_3mf", own_3mf)
    meta: Any = _Meta()
    unused: Any = object()
    source = OutputSource(store=unused, uploads=unused, meta=meta, settings=StoredSettings())
    assert source.local is None

    known = await known_slots(source)

    assert known is not None
    used = {
        plate: [f.slot_id for f in known(plate).filaments if f.used_in_plate] for plate in (1, 2)
    }
    assert used == {1: [1], 2: [2]}


async def test_a_refused_part_slots_read_is_kept_and_raised_again(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#5656 (the review of PR #5647): ``part_slots`` keeps an unwritable read's refusal,
    so a second call raises it again without parsing the file again."""
    from scadbuddy.render.bambu3mf import PartSettingsUnwritableError

    async def own_3mf(store: object, meta: object) -> bytes:
        return b"not read"

    reads: list[bytes] = []

    def refuse(payload: bytes) -> set[int] | None:
        reads.append(payload)
        raise PartSettingsUnwritableError("unreadable")

    monkeypatch.setattr(print_source, "read_3mf", own_3mf)
    monkeypatch.setattr(print_source, "part_settings_slots", refuse)
    meta: Any = _Meta()
    unused: Any = object()
    source = OutputSource(store=unused, uploads=unused, meta=meta, settings=StoredSettings())

    for _ in range(2):
        with pytest.raises(PartSettingsUnwritableError):
            await source.part_slots(None)
    assert len(reads) == 1


# --- #6710: a file listing's held copy ---------------------------------------------------


def _held_reads(payload: bytes, *, file_type: str = "3mf") -> _NativeReads:
    """A held copy's reads (`orders/storefront/held_file.py` `HeldFile`), in memory: the
    listed Bambuddy file and a native one, both of these bytes."""
    name = f"critter.{file_type}"
    return _NativeReads({ORIGIN: (name, file_type, payload), NATIVE_ID: (name, file_type, payload)})


async def _load_held(
    file_id: int, reads: _NativeReads, bambuddy: _Bambuddy, uploads: _Copies
) -> LibrarySource:
    return await LibrarySource.load(
        cast(BambuddyClient, bambuddy),
        file_id,
        files=reads,
        uploads=uploads,  # type: ignore[arg-type]
        settings=StoredSettings(library_folder_id=INBOX),
        read_own=True,
        held=True,
    )


def _version(payload: bytes) -> str:
    return f"v={hashlib.sha256(payload).hexdigest()}|"


async def test_a_held_bambuddy_file_has_no_origin_and_names_its_version() -> None:
    """#6710 §7.3.1: a held source reads its held copy only, has no origin (so Bambuddy's
    path never slices the live file in place), and names the pinned sha256 as its
    version. A live source names none."""
    payload = _sliced_3mf()
    reads, bambuddy = _held_reads(payload), _NativeBambuddy()
    source = await _load_held(ORIGIN, reads, bambuddy, _Copies())
    assert source.origin_id is None
    assert source.version == hashlib.sha256(payload).hexdigest()
    assert await source.fetch_3mf(cast(BambuddyClient, bambuddy)) == payload
    assert set(reads.downloads) == {ORIGIN}
    live = await LibrarySource.load(
        cast(BambuddyClient, bambuddy),
        ORIGIN,
        files=reads,
        uploads=_Copies(),  # type: ignore[arg-type]
    )
    assert (live.origin_id, live.version) == (ORIGIN, None)


async def test_a_held_bambuddy_file_is_never_printed_in_place() -> None:
    """#6710 §7.3.1: the live file prints as it is when nothing would change it; its held
    copy never does: its bytes go up as a copy named by its version, and the slot read
    takes that copy, never the live file's id."""
    payload = _sliced_3mf()
    bambuddy, uploads = _NativeBambuddy(), _Copies()
    client = cast(BambuddyClient, bambuddy)
    held = await _load_held(ORIGIN, _held_reads(payload), bambuddy, uploads)

    assert await held.file_read_already(client) is None
    printed = await _print(held, bambuddy)

    [(_, copy, folder)] = bambuddy.uploaded
    assert printed.id == 101 != ORIGIN
    assert (copy, folder) == (payload, INBOX)
    [recorded] = uploads.copies["library:41"]
    assert recorded.target_key.startswith(_version(payload))
    read = await held.file_to_read(client)
    assert read.id == 101


async def test_a_held_copy_and_a_live_copy_are_never_taken_for_each_other(
    tmp_path: Path,
) -> None:
    """#6710 §7.3.1: both are recorded under `library:41`, so the held one's target key
    carries its version: a held slice never reuses a copy of the live file (other bytes,
    maybe), a back-office slice never reuses a held copy, and neither supersedes the
    other in the inbox."""
    live_bytes = _scadbuddy_3mf(tmp_path)
    held_bytes = _sliced_3mf()
    bambuddy, uploads = _Bambuddy(live_bytes), _Copies()
    client = cast(BambuddyClient, bambuddy)

    assert (await _print(_library(uploads), bambuddy)).id == 101
    held = await _load_held(ORIGIN, _held_reads(held_bytes), bambuddy, uploads)
    assert (await held.file_read_already(client)) is None
    assert (await _print(held, bambuddy)).id == 102
    keys = {copy.id: copy.target_key for copy in uploads.copies["library:41"]}
    assert not keys[101].startswith("v=")
    assert keys[102] == _version(held_bytes) + keys[101]

    # Each reuses its own, and the slot read of each takes its own.
    assert (await _print(_library(uploads), bambuddy)).id == 101
    again = await _load_held(ORIGIN, _held_reads(held_bytes), bambuddy, uploads)
    assert (await _print(again, bambuddy)).id == 102
    assert len(bambuddy.uploaded) == 2
    live_read = await _library(uploads).file_read_already(client)
    assert live_read is not None and live_read.id == 101
    held_read = await again.file_read_already(client)
    assert held_read is not None and held_read.id == 102
    # A held copy of another version is not this one's.
    other = await _load_held(ORIGIN, _held_reads(live_bytes), bambuddy, uploads)
    assert (await _print(other, bambuddy)).id == 103


@pytest.mark.parametrize("held_first", [False, True], ids=["held-after-live", "live-after-held"])
async def test_a_held_copy_and_a_live_one_never_supersede_each_other_in_a_project_folder(
    tmp_path: Path, held_first: bool
) -> None:
    """#6710 review: in a project's folder an upload supersedes the key's unprinted
    copies; a held copy and a live copy are of other versions, so neither replaces the
    other there, whichever was filed first."""
    live_bytes = _scadbuddy_3mf(tmp_path)
    bambuddy, uploads = _Bambuddy(live_bytes), _Copies()
    bambuddy.deleted = []  # type: ignore[attr-defined]

    async def delete_library_file(file_id: int) -> None:
        bambuddy.deleted.append(file_id)  # type: ignore[attr-defined]

    async def rename_library_file(file_id: int, filename: str) -> LibraryFile:
        file = await bambuddy.library_file(file_id)
        return file.model_copy(update={"filename": filename})

    bambuddy.delete_library_file = delete_library_file  # type: ignore[attr-defined]
    bambuddy.rename_library_file = rename_library_file  # type: ignore[attr-defined]
    held = await _load_held(ORIGIN, _held_reads(_sliced_3mf()), bambuddy, uploads)
    if held_first:
        first = await _print(held, bambuddy, project_id=5)
        second = await _print(_library(uploads), bambuddy, project_id=5)
    else:
        first = await _print(_library(uploads), bambuddy, project_id=5)
        second = await _print(held, bambuddy, project_id=5)

    assert (first.id, second.id) == (101, 102)
    assert bambuddy.deleted == []  # type: ignore[attr-defined]
    assert {copy.id for copy in uploads.copies["library:41"]} == {101, 102}


async def test_a_held_raw_copy_names_its_version() -> None:
    """#6710 §7.3.1: a held STL that will not wrap goes up as it is, recorded as a raw
    copy of its version; a live raw copy recorded under `library:41` is neither taken nor
    superseded."""
    stl = b"solid lump\nnot a mesh at all\n"
    bambuddy, uploads = _NativeBambuddy(), _Copies()
    uploads.copies["library:41"] = [LibraryCopy(id=77, folder_id=INBOX, target_key="raw")]
    bambuddy.files.append(LibraryFile(id=77, filename="lump (ScadBuddy).stl", folder_id=INBOX))
    held = await _load_held(ORIGIN, _held_reads(stl, file_type="stl"), bambuddy, uploads)

    printed = await _print(held, bambuddy)

    assert printed.id == 101
    keys = {copy.id: copy.target_key for copy in uploads.copies["library:41"]}
    assert keys == {77: "raw", 101: _version(stl) + "raw"}
    assert bambuddy.deleted == []
