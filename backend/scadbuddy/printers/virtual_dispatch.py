"""Printing to one of Bambuddy's virtual printers (#9494; the owner's decision of
2026-12-01, which reverses #4972).

A run on a virtual printer is planned on its target, the registry printer it forwards to:
its model, its trays and its spools. Then the sliced plate goes to the virtual printer as
Bambu Studio sends a print to it: the 3MF over implicit FTPS, then ``print.project_file``
over MQTT with ``ams_mapping`` (`printers/print_activities.py`
``lan_hand_over``).

What a virtual printer answers, read in maziggy/bambuddy v1.3.2 (commit b7d894b5, the
image prod runs, read with ``kubectl -n bambuddy get deploy`` on 2026-12-01):

- FTPS: ``VirtualPrinterFTPServer`` ``cmd_STOR`` answers ``226`` once the whole file is on
  disk and opens as a ZIP, and only then hands it on (``on_file_received``): a ``queue``
  virtual printer adds it to Bambuddy's print queue, one item per plate the file's
  ``slice_info.config`` lists; an ``archive`` one archives it; a ``review`` one keeps it
  for a person to review. So the ``226`` is the hand-over, whatever MQTT says after it.
- MQTT: ``_send_print_response`` answers every ``project_file`` with ``result``
  ``SUCCESS`` and ``gcode_state`` ``PREPARE``, made up on the spot; the reports after it
  say ``FINISH``, or mirror the target's progress under ``FINISH``, and ``print_error`` is
  always 0 (``_send_status_report``). A virtual printer never reports ``RUNNING``.
- A ``queue`` virtual printer keeps the ``project_file``'s options (``ams_mapping``, the
  calibrations, ``nozzle_mapping``) for the file named by its ``file`` key, and waits for
  them up to 5 s after the upload (``on_print_command``, ``_add_to_print_queue``); later
  ones are stamped onto the queue item for 30 s (``_restamp_recent_queue_item``).
- A virtual printer with a target takes its target's access code: Bambuddy overwrites any
  other (``update_virtual_printer`` in ``backend/app/api/routes/virtual_printers.py``).
  ScadBuddy stores no virtual printer's own code, so only one with a target, whose target
  ScadBuddy holds the LAN access code of, can be printed to.
- A ``proxy`` virtual printer passes FTPS through to its target unchanged and ends MQTT's
  TLS under Bambuddy's own certificate (``tcp_proxy.py``): its two ports present two
  certificates, and a print through it is a print on its target, which the dialog already
  lists. It is not offered.
- Its address: ``remote_interface_ip`` when set, else ``bind_ip`` unless that is the any
  address (``_resolve_cert_and_advertise``, ``start_server``).

How a queued file reaches the target (#9500), read at the same commit:

- ``cmd_STOR`` stores the file under the upload's own name (``Path(arg).name``), and
  ``_add_to_print_queue`` archives it under that name (``archive.py`` ``archive_print``:
  ``filename`` is ``source_file.name``). The queue item it adds per plate names the
  archive and the plate (``manager.py`` ``_extract_plate_ids``: every ``<plate>`` of
  ``Metadata/slice_info.config``).
- ``print_scheduler.py`` ``_start_print`` uploads the archive to the target as
  ``derive_remote_filename(archive.filename)`` (``utils/filename.py``: the name less its
  ``.gcode.3mf`` or ``.3mf``, plus ``.3mf``, spaces made ``_``), and ``bambu_mqtt.py``
  ``start_print`` sends ``project_file`` with ``subtask_name`` that name less ``.3mf``
  and ``.gcode``. The target reports that ``subtask_name`` while it prints the file:
  `queued_subtask_name`, which the run follows the target's own LAN report by.
- Only a ``queue`` virtual printer starts a print. An ``archive`` one archives the file
  and a ``review`` one keeps it for a person, so nothing of either is followed: a print a
  person starts from either later is Bambuddy's own.

What ``slice_info.config`` lists in the file handed over: a native slice of a plate
lists that plate alone. Read in BambuStudio's source at tag v02.09.02.62 (the
Dockerfile's ``BAMBU_STUDIO_VERSION`` on 2026-12-04; read, not run): ``CLI::run``
(``src/BambuStudio.cpp``) slices only the plate ``--slice`` names, which the slicer
worker always passes (``workers/rust/crates/sb-slicer/src/runner.rs`` ``command_line``);
``PartPlateList::store_to_3mf_structure`` (``src/slic3r/GUI/PartPlate.cpp``) marks only a
plate with a valid slice result ``is_sliced_valid``; and
``_add_slice_info_config_file_to_archive`` (``src/libslic3r/Format/bbs_3mf.cpp``) writes
a ``<plate>`` only for such a plate. A sliced library file can list several (Bambu
Studio's export of every plate), and a queue virtual printer would queue each of them for
every plate handed over, so the hand-over keeps the plate's own alone (`only_plate`)."""

from __future__ import annotations

import hashlib
import re
import shutil
import xml.etree.ElementTree as ET
import zipfile
from typing import IO

from pydantic import BaseModel

from scadbuddy.printers.models import PrinterRow

#: The modes a print is handed to (module docstring).
DISPATCH_MODES = frozenset({"queue", "archive", "review"})
#: ``bind_ip`` when the virtual printer listens on every address: not one to dial.
ANY_ADDRESS = "0.0.0.0"

PROXY_REFUSAL = (
    "it is a proxy for its target: print on the target, which a proxy only passes the"
    " print through to"
)
NO_TARGET_REFUSAL = (
    "it has no target printer here, so ScadBuddy does not know its access code: give it a"
    " target in Bambuddy"
)
NO_ADDRESS_REFUSAL = (
    "it has no address to send to: set its bind IP or remote interface IP in Bambuddy"
)
NOT_SYNCED_REFUSAL = "Bambuddy has not reported it yet: sync the printers in Settings"
NOT_LISTED_REFUSAL = "Bambuddy no longer lists it"
NEEDS_NATIVE_REFUSAL = (
    "ScadBuddy hands a print to one only with its own slicer, library and store: choose"
    " those in Settings, or print on its target"
)


def vp_address(remote_interface_ip: str | None, bind_ip: str | None) -> str | None:
    """Where a virtual printer is reached (module docstring): ``remote_interface_ip``,
    else ``bind_ip`` unless it is empty or `ANY_ADDRESS`."""
    if remote_interface_ip:
        return remote_interface_ip
    if bind_ip and bind_ip != ANY_ADDRESS:
        return bind_ip
    return None


def offered(row: PrinterRow) -> bool:
    """Whether the dialog lists ``row``: a virtual printer Bambuddy still lists as
    enabled and running."""
    view = row.bambuddy_view
    return (
        row.kind == "bambuddy_virtual"
        and row.bambuddy_active
        and view is not None
        and bool(view.enabled)
        and bool(view.running)
    )


def unprintable(row: PrinterRow, target: PrinterRow | None) -> str | None:
    """Why a run cannot be handed to the virtual printer ``row`` whose target is
    ``target``, or ``None`` when it can."""
    view = row.bambuddy_view
    if not row.bambuddy_active:
        return NOT_LISTED_REFUSAL
    if view is None:
        return NOT_SYNCED_REFUSAL
    if not view.enabled:
        return "it is turned off in Bambuddy"
    if view.running is False:
        return "it is not running in Bambuddy"
    mode = row.vp_mode or view.mode
    if mode == "proxy":
        return PROXY_REFUSAL
    if mode not in DISPATCH_MODES:
        return f"its mode {mode!r} is not one ScadBuddy prints to"
    if target is None:
        return NO_TARGET_REFUSAL
    if not target.has_access_code:
        return (
            f"{target.name}, its target, has no LAN access code here: link it over the LAN"
            " in Settings > Printers"
        )
    if vp_address(view.remote_interface_ip, view.bind_ip) is None:
        return NO_ADDRESS_REFUSAL
    return None


class VirtualTarget(BaseModel):
    """A virtual printer the print dialog lists among its printers, by its own name
    (#9494, the owner's comment of 2026-12-01 on the issue)."""

    #: Its registry row's id: what a run names as ``printer``.
    printer: str
    name: str
    #: Bambuddy's mode for it (``queue``, ``archive``, ``review``, ``proxy``): a detail
    #: the dialog may show beside the name.
    mode: str | None = None
    #: The registry printer it forwards to; trays and spools are that printer's.
    target: str | None = None
    model: str | None = None
    #: Why a run cannot be handed to it (`unprintable`); ``None`` when it can.
    reason: str | None = None


def virtual_targets(rows: list[PrinterRow], *, native: bool) -> list[VirtualTarget]:
    """Each virtual printer of ``rows`` the dialog lists (`offered`), with why a run
    cannot be handed to it when it cannot. ``native`` is whether the stored backends are
    the hot path's (`hot_path.native_backends`): off them no run can be handed to one,
    so each is listed with `NEEDS_NATIVE_REFUSAL`."""
    by_id = {row.id: row for row in rows}
    targets: list[VirtualTarget] = []
    for row in rows:
        if not offered(row):
            continue
        target = by_id.get(row.forwards_to) if row.forwards_to else None
        mode = row.vp_mode or (row.bambuddy_view.mode if row.bambuddy_view else None)
        targets.append(
            VirtualTarget(
                printer=row.id,
                name=row.name,
                mode=mode,
                target=target.id if target else None,
                model=target.model if target else row.model,
                reason=unprintable(row, target) or (None if native else NEEDS_NATIVE_REFUSAL),
            )
        )
    return targets


#: The member a queue virtual printer reads a file's plates from (module docstring).
SLICE_INFO = "Metadata/slice_info.config"
#: The most of `SLICE_INFO` read: a plate's entry is a few kilobytes.
MAX_SLICE_INFO_BYTES = 16 * 1024 * 1024
#: What Bambuddy's ``derive_remote_filename`` takes off a file's name, again and again.
_SUFFIX = re.compile(r"(\.gcode\.3mf|\.3mf)+$")


def queued_subtask_name(remote_name: str) -> str:
    """The ``subtask_name`` the target reports while it prints the file a queue virtual
    printer took as ``remote_name`` (module docstring): ``derive_remote_filename``'s name,
    then ``start_print``'s ``.3mf`` and ``.gcode`` taken out."""
    remote = (_SUFFIX.sub("", remote_name) + ".3mf").replace(" ", "_")
    return remote.replace(".3mf", "").replace(".gcode", "")


def _plate_index(plate: ET.Element) -> int | None:
    """A ``<plate>``'s ``index``, as ``_extract_plate_ids`` reads it: its first
    ``metadata`` with that key."""
    for meta in plate.findall("metadata"):
        value = meta.get("value")
        if meta.get("key") == "index" and value:
            try:
                return int(value)
            except ValueError:
                return None
    return None


def _slice_info(archive: zipfile.ZipFile) -> ET.Element | None:
    """The file's `SLICE_INFO`, parsed; ``None`` when it has none, or one too large or
    unreadable, which Bambuddy reads as plate 1 alone."""
    if SLICE_INFO not in archive.namelist():
        return None
    with archive.open(SLICE_INFO) as member:
        text = member.read(MAX_SLICE_INFO_BYTES + 1)
    if len(text) > MAX_SLICE_INFO_BYTES:
        return None
    try:
        # As `bambuddy/filaments3mf.py` `_xml` reads the same member.
        return ET.fromstring(text)
    except ET.ParseError:
        return None


def listed_plates(file: IO[bytes]) -> list[int]:
    """The plates a queue virtual printer queues of ``file``, one item each: every
    ``<plate>``'s ``index`` in its `SLICE_INFO` (``_extract_plate_ids``); ``[]`` when it
    lists none, and Bambuddy then queues plate 1."""
    file.seek(0)
    with zipfile.ZipFile(file) as archive:
        root = _slice_info(archive)
    if root is None:
        return []
    return [index for plate in root.iter("plate") if (index := _plate_index(plate)) is not None]


NARROW_INFLATED_MAX = 4 * 1024**3
"""The most bytes `only_plate` inflates: the sum of the members' declared sizes. A zip
member's reader stops at its declared size (`zipfile.ZipExtFile`), so this sum bounds
the work."""


class TooLargeToNarrowError(ValueError):
    """The file's members declare more than `NARROW_INFLATED_MAX` bytes in all."""


def only_plate(file: IO[bytes], plate_id: int, out: IO[bytes]) -> tuple[str, int] | None:
    """``file`` written to ``out`` with its `SLICE_INFO` listing ``plate_id`` alone, so a
    queue virtual printer queues that plate once (module docstring), and the copy's MD5
    and size. ``None``, with nothing written, when the file lists no other plate or does
    not list ``plate_id``: it goes as it is. Every other member is copied unchanged.
    `TooLargeToNarrowError`, with nothing written, when the members declare more than
    `NARROW_INFLATED_MAX` bytes in all."""
    file.seek(0)
    with zipfile.ZipFile(file) as archive:
        root = _slice_info(archive)
        if root is None:
            return None
        plates = root.findall("plate")
        others = [plate for plate in plates if _plate_index(plate) != plate_id]
        if not others or len(others) == len(plates):
            return None
        if sum(member.file_size for member in archive.infolist()) > NARROW_INFLATED_MAX:
            raise TooLargeToNarrowError
        for plate in others:
            root.remove(plate)
        info = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        with zipfile.ZipFile(out, "w") as copy:
            for member in archive.infolist():
                entry = zipfile.ZipInfo(member.filename, member.date_time)
                entry.compress_type = member.compress_type
                entry.external_attr = member.external_attr
                if member.filename == SLICE_INFO:
                    copy.writestr(entry, info)
                    continue
                large = member.file_size >= zipfile.ZIP64_LIMIT
                with (
                    archive.open(member) as source,
                    copy.open(entry, "w", force_zip64=large) as target,
                ):
                    shutil.copyfileobj(source, target)
    out.seek(0)
    md5 = hashlib.md5(usedforsecurity=False)
    size = 0
    while chunk := out.read(1024 * 1024):
        md5.update(chunk)
        size += len(chunk)
    out.seek(0)
    return md5.hexdigest(), size
