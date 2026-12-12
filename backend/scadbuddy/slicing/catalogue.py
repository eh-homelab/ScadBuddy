"""The preset catalogue a native run offers: the image's own BBL profiles (#3818 tier A
Task 2, spec 2026-10-16 §5.3), in the shape Bambuddy's catalogue has, so the resolver
and the dialog read either one the same way and a native run asks Bambuddy nothing.

What it holds, measured 2026-10-18 on the v02.08.02.61 tree (``/opt/slicer-profiles``
copied out of the Dockerfile's ``slicer-dist`` stage, every file of each kind read):

- Every preset ``BBL.json`` lists whose ``instantiation`` is not ``"false"``: 56 of 148
  machine, 233 of 278 process and 1928 of 2050 filament presets (none has an empty
  ``instantiation``). Bambu Studio loads an ``instantiation: "false"`` preset only as a
  parent: ``PresetBundle::load_vendor_configs_from_json``'s ``parse_subfile`` keeps it in
  ``config_maps`` and returns before it becomes a preset
  (https://github.com/bambulab/BambuStudio/blob/v02.08.02.61/src/libslic3r/PresetBundle.cpp#L5159-L5170).
  A preset :func:`~scadbuddy.slicing.profiles.flatten` refuses (a missing parent, a
  loop, ``includes``, a short per-filament list) is not offered either, since the native
  slicer would refuse it; none of the tree's is.
- Each row's fields come from the preset flattened: ``compatible_printers`` (every
  instantiable filament and process preset has one; no machine preset does),
  ``filament_type`` and ``default_filament_colour`` (the first value of each; no BBL
  filament sets a colour, so ``filament_colour`` is ``None``, as Bambuddy's rows have it
  in ``tests/bambuddy/recordings/slicer-presets-h2c.json``) and ``filament_id``, which
  every instantiable filament inherits.
- ``ref`` is ``PresetRef(source="standard", id=<name>)``, which is what Bambuddy's
  ``standard`` ids are (``slicing/profiles.py``'s docstring), so a remembered standard ref
  resolves unchanged. A ``cloud`` ref is the preset's ``setting_id``
  (:func:`native_ref`); no ``setting_id`` and no name is shared between two kinds.
- An AMS tray's ``tray_info_idx`` is the BBL filament's ``filament_id``: of the indexes in
  ``tests/bambuddy/recordings/printer-status*.json``, ``GFA00``, ``GFA05``, ``GFG00``,
  ``GFL99`` and ``GFS05`` are each the ``filament_id`` of 24 to 42 presets (one per printer
  and nozzle), exactly one of them compatible with ``Bambu Lab H2C 0.4 nozzle``
  (``GFA00``: ``Bambu PLA Basic @BBL H2C``). ``OFDSrzZ8`` is in none: a user's own
  preset, which a native run cannot slice (D5).
- After the tree's rows, :func:`catalogue_for` adds ScadBuddy's own filament and process
  presets (#7176, #9991, :func:`with_own`), each a ``local`` ref ``sb-<id>`` in the field
  of its kind; that part is read from Postgres on every call, never kept here. No
  Bambuddy local preset is offered (#7244).
- Building it reads each listed file once and flattens every instantiable preset: 4.7 s
  on a loaded WSL2 machine (2.9 s of it the filaments' flattening), so it is built in a
  thread and kept for the life of the process per tree and version. The tree is fixed in
  an image; nothing is written to disk.
"""

from __future__ import annotations

import asyncio
import logging
import re
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any, NamedTuple

from scadbuddy.bambuddy.catalogue import Catalogue, PresetChoice, _catalogue
from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.models import PresetRef
from scadbuddy.bambuddy.slot_presets import is_slot_preset
from scadbuddy.slicing.own_presets import OwnRow, PresetKind, sb_ref, split_process_values
from scadbuddy.slicing.profiles import (
    Flat,
    Kind,
    ProfileError,
    ProfileImageError,
    Profiles,
    flatten,
)

if TYPE_CHECKING:
    from scadbuddy.library.settings_store import SettingsReader

logger = logging.getLogger(__name__)

#: The catalogue's field for each of the tree's kinds.
_FIELDS: dict[Kind, str] = {"machine": "printer", "process": "process", "filament": "filament"}

#: Built catalogues, by the tree's root and version.
_built: dict[tuple[Path, str], Catalogue] = {}
#: A build that failed, by the same key: when, and the error, answered again until
#: :data:`FAILED_RETRY` has passed, so a broken tree is not rebuilt on every open.
_failed: dict[tuple[Path, str], tuple[float, ProfileImageError]] = {}
#: The process rows alone, by the same key, for :func:`native_process_rows` when no
#: catalogue is built.
_process_rows: dict[tuple[Path, str], list[PresetChoice]] = {}
_lock = threading.Lock()

#: How long a failed build is answered from memory before it is tried again.
FAILED_RETRY = 60.0
#: The clock :data:`FAILED_RETRY` is measured on; the catalogue's own, so a test can
#: move it without moving every other clock in the process.
_now = time.monotonic


def native_catalogue(profiles: Profiles) -> Catalogue:
    """Every preset of the image's tree a native slice can read, as :class:`Catalogue`
    rows (the module's docstring). File I/O and seconds of work on its first call per tree
    and version: an async caller runs it in a thread (:func:`catalogue_for`), and the app
    and the print worker start it at start (:func:`warm_catalogue`). A tree that cannot be
    read raises :class:`ProfileImageError`, the same one for :data:`FAILED_RETRY`."""
    key = (profiles.root, profiles.version)
    with _lock:
        built = _built.get(key)
        if built is not None:
            return built
        failed = _failed.get(key)
        if failed is not None and _now() - failed[0] < FAILED_RETRY:
            raise ProfileImageError(str(failed[1]))
        try:
            built = _built[key] = _build(profiles)
        except ProfileImageError as error:
            _failed[key] = (_now(), error)
            raise
        _failed.pop(key, None)
    return built


def native_process_rows(profiles: Profiles) -> list[PresetChoice]:
    """The image's process rows, as :func:`native_catalogue` holds them, without building
    the rest of it: the built catalogue's when there is one, else the process presets
    flattened alone and kept per tree and version. So the system list (#9991) on an
    install whose slices are not native flattens no filament preset. File I/O on a first
    call: an async caller runs it in a thread."""
    key = (profiles.root, profiles.version)
    with _lock:
        built = _built.get(key)
        if built is not None:
            return built.process
        rows = _process_rows.get(key)
        if rows is None:
            rows = _process_rows[key] = _kind_rows(profiles, "process")[0]
    return rows


def slices_native(store: SettingsReader) -> Callable[[], bool]:
    """Whether ``slicer_backend`` is ``native`` now, read from ``store`` (blocking): what
    the API and the print worker give :func:`warm_catalogue`, so both read it alike."""
    return lambda: store.load().slicer_backend == "native"


def warm_catalogue(
    profiles: Profiles | None, native: Callable[[], bool]
) -> asyncio.Task[None] | None:
    """Build the image's catalogue, with ScadBuddy's own presets (:func:`with_own`), in
    the background, so the first native dialog does not wait the seconds it takes;
    ``None`` without a tree. Only when ``native`` (a
    blocking read of ``slicer_backend``, run in a thread) says the slices are native:
    otherwise nothing reads it, and the build would hold the GIL for seconds while the
    first requests are served (#4348). Never raises: a failure is logged once, by type,
    and the first open that needs the catalogue raises it again. The caller keeps the
    task and cancels it at shutdown, which stops waiting on the build, not the build's
    thread (it finishes on its own)."""
    if profiles is None:
        return None
    return asyncio.create_task(_warm(profiles, native), name="native-catalogue-warm")


async def _warm(profiles: Profiles, native: Callable[[], bool]) -> None:
    try:
        wanted = await asyncio.to_thread(native)
    except Exception as error:
        logger.warning(
            "could not read slicer_backend to warm the native preset catalogue",
            extra={"error": type(error).__name__},
        )
        return
    if not wanted:
        return
    try:
        image = await asyncio.to_thread(native_catalogue, profiles)
    except Exception as error:
        # By type only: the message names files under the image's tree.
        logger.warning(
            "could not build the native preset catalogue", extra={"error": type(error).__name__}
        )
        return
    try:
        # ScadBuddy's own presets too: `_own_choices` reads each one's document from the
        # blob store once per process, which a first check would otherwise wait on.
        await with_own(image, profiles)
    except Exception as error:
        logger.warning(
            "could not read ScadBuddy's own presets for the native catalogue",
            extra={"error": type(error).__name__},
        )


def _build(profiles: Profiles) -> Catalogue:
    rows: dict[Kind, list[PresetChoice]] = {}
    setting_ids: dict[str, dict[str, str]] = {}
    for kind, field in _FIELDS.items():
        rows[kind], setting_ids[field] = _kind_rows(profiles, kind)
    return Catalogue(
        printer=rows["machine"],
        process=rows["process"],
        filament=rows["filament"],
        native_setting_ids=setting_ids,
    )


def _kind_rows(profiles: Profiles, kind: Kind) -> tuple[list[PresetChoice], dict[str, str]]:
    """Every instantiable ``kind`` preset of the tree flattened, as rows, and their
    ``setting_id`` -> name map; a preset that does not flatten is left out and counted."""
    docs = profiles.documents(kind)
    rows: list[PresetChoice] = []
    setting_ids: dict[str, str] = {}
    refused = 0
    for name, doc in docs.items():
        if doc.get("instantiation") == "false":
            continue
        try:
            flat = flatten(name, docs.get)
        except ProfileError:
            refused += 1
            continue
        rows.append(_row(name, flat))
        setting_id = flat.get("setting_id")
        if isinstance(setting_id, str) and setting_id:
            setting_ids[setting_id] = name
    if refused:
        logger.warning(
            "presets the native slicer cannot read are not offered",
            extra={"kind": kind, "count": refused},
        )
    return rows, setting_ids


def _first(value: str | list[str] | None) -> str | None:
    if isinstance(value, list):
        value = value[0] if value else None
    return value or None


def _temp(value: str | list[str] | None) -> int | None:
    text = _first(value)
    try:
        return int(text) if text is not None else None
    except ValueError:
        return None


def _row(name: str, flat: Flat) -> PresetChoice:
    printers = flat.get("compatible_printers")
    return PresetChoice(
        ref=PresetRef(source="standard", id=name),
        name=name,
        filament_type=_first(flat.get("filament_type")),
        filament_colour=_first(flat.get("default_filament_colour")),
        compatible_printers=list(printers) if isinstance(printers, list) else [],
        filament_id=_first(flat.get("filament_id")),
        nozzle_temp_min=_temp(flat.get("nozzle_temperature_range_low")),
        nozzle_temp_max=_temp(flat.get("nozzle_temperature_range_high")),
    )


def native_ref(profiles: Profiles, ref: PresetRef) -> PresetRef | None:
    """:meth:`Catalogue.native_ref` on the image's catalogue. It builds the catalogue on
    a first call (seconds of file I/O), so never call it on the event loop: an async
    caller holds the catalogue from :func:`catalogue_for` and asks it."""
    return native_catalogue(profiles).native_ref(ref)


async def catalogue_for(client: BambuddyClient | None, *, native: Profiles | None) -> Catalogue:
    """The catalogue a run resolves against: the image's BBL profiles when ``native`` is
    given (no Bambuddy call, #3818 tier A), with ScadBuddy's own presets after them
    (:func:`with_own`), else Bambuddy's, read fresh, with every row saying which
    printers it fits (#4717)."""
    if native is not None:
        return await with_own(await asyncio.to_thread(native_catalogue, native), native)
    if client is None:
        raise ValueError("the preset catalogue needs a Bambuddy client or the native profiles")
    return await _catalogue(client)


class _Flattened(NamedTuple):
    """What one of ScadBuddy's presets flattened to over a tree (:data:`_flattens`)."""

    #: The row it was answered for (:func:`_own_answered_for`).
    answered_for: tuple[str, str, PresetKind]
    ok: bool
    #: The flattened ``filament_id`` (a slot's ``tray_info_idx``, #7276 R-7276-15).
    filament_id: str | None = None
    nozzle_temp_min: int | None = None
    nozzle_temp_max: int | None = None
    #: The flattened ``compatible_printers``: a process preset fits these (#9991).
    compatible_printers: tuple[str, ...] = ()
    #: Why it does not flatten (:func:`drop_reason`), when it does not (#10020).
    reason: str | None = None


#: Whether each of ScadBuddy's presets flattens over a tree, by the tree's root and
#: version and the preset's ``sb-`` ref (#7176): what it was answered for (the document's
#: digest, and the row's name and kind, which `flatten_over` reads beside it), the
#: answer, and what the catalogue's row takes from the flattened preset. Only the latest
#: is kept per preset, so an edit replaces its entry rather than adding one.
_flattens: dict[tuple[Path, str, str], _Flattened] = {}


async def with_own(image: Catalogue, profiles: Profiles) -> Catalogue:
    """``image`` with ScadBuddy's own filament and process presets (:attr:`Profiles.own`,
    #7176, #9991) that the native slicer can read: a Postgres read, never Bambuddy. Each
    is a ``local`` row with the ref ``sb-<id>``, in the field of its kind; a ``local`` ref
    to the Bambuddy id an offered one came from resolves to it (`Catalogue.local_aliases`),
    so a remembered choice still finds it. A preset that does not flatten over this tree
    (a parent this Bambu Studio lacks, no settings) is not offered, as the tree's own are
    not (the module's docstring); nor is a slot's own copy (#3962). No Bambuddy local
    preset is offered (#7244). ``image`` itself without any."""
    own = profiles.own
    if own is None:
        return image
    own_rows = await own.rows()
    root, version = profiles.root, await asyncio.to_thread(lambda: profiles.version)
    offered, dropped = await _own_choices(own_rows, profiles, root, version)
    if not offered and not dropped:
        return image
    shown = {choice.ref.id for choice in offered}
    aliases = {
        str(row.bb_preset_id): sb_ref(row.id)
        for row in own_rows
        if row.bb_preset_id is not None and sb_ref(row.id) in shown
    }
    kinds = {sb_ref(row.id): row.kind for row in own_rows}
    return image.with_own(
        [choice for choice in offered if kinds[choice.ref.id] == "filament"],
        aliases,
        process=[choice for choice in offered if kinds[choice.ref.id] == "process"],
        dropped=dropped,
    )


async def _own_choices(
    rows: list[OwnRow], profiles: Profiles, root: Path, version: str
) -> tuple[list[PresetChoice], dict[str, str]]:
    """ScadBuddy's own presets (#7176, #9991) the native slicer can read, as ``local``
    rows. A filament row fits the printers its row names; a process row, those its
    flattened document names (a copy of a system preset inherits its parent's). Beside
    them, each process preset that does not flatten, by ``sb-<id>`` ref, with why
    (#10020)."""
    if not rows or profiles.own is None:
        return [], {}
    unknown = [
        row
        for row in rows
        if (found := _flattens.get((root, version, sb_ref(row.id)))) is None
        or found.answered_for != _own_answered_for(row)
    ]
    kinds: tuple[PresetKind, ...] = ("filament", "process")
    for kind in kinds:
        of_kind = [row for row in unknown if row.kind == kind]
        if not of_kind:
            continue
        docs = await profiles.own.documents([row.id for row in of_kind], kind)
        for row in of_kind:
            doc = docs.get(row.id)
            _flattens[(root, version, sb_ref(row.id))] = (
                await asyncio.to_thread(_own_flattens_over, profiles, row, doc)
                if doc
                else _Flattened(_own_answered_for(row), False, reason="it holds no settings")
            )
    offered: list[PresetChoice] = []
    dropped: dict[str, str] = {}
    for row in rows:
        found = _flattens.get((root, version, sb_ref(row.id)))
        if found is None or found.answered_for != _own_answered_for(row):
            continue
        if not found.ok:
            if row.kind == "process":
                dropped[sb_ref(row.id)] = found.reason or "it does not flatten"
            continue
        if is_slot_preset(row.name):
            continue
        printers = found.compatible_printers if row.kind == "process" else row.compatible_printers
        offered.append(
            PresetChoice(
                ref=PresetRef(source="local", id=sb_ref(row.id)),
                name=row.name,
                filament_type=row.filament_type,
                filament_colour=row.filament_colour,
                compatible_printers=list(printers),
                filament_id=found.filament_id,
                nozzle_temp_min=found.nozzle_temp_min,
                nozzle_temp_max=found.nozzle_temp_max,
            )
        )
    return offered, dropped


#: An absolute path of two or more parts, not inside a word ("PLA/PETG" is not one).
_PATH = re.compile(r"(?<![\w.])/(?:[\w.@+-]+/)+[\w.@+-]+")


def drop_reason(error: ProfileError, root: Path) -> str:
    """``error``'s text for a person (#10020): a path under the tree ``root`` as its part
    below the root, and any other absolute path as its file name."""
    text = str(error).replace(f"{root}/", "")
    return _PATH.sub(lambda found: Path(found.group()).name, text)


def _own_answered_for(row: OwnRow) -> tuple[str, str, PresetKind]:
    return (row.sha256, row.name, row.kind)


def _own_flattens_over(profiles: Profiles, row: OwnRow, doc: dict[str, Any]) -> _Flattened:
    """Whether ``doc``, ``row``'s document, flattens over the tree, and what the
    catalogue's row takes from the flattened preset. A filament preset's process values
    are taken out first (`split_process_values`), as the slice takes them out."""
    answered_for = _own_answered_for(row)
    try:
        if row.kind == "filament":
            doc, _ = split_process_values(doc, where=f"filament preset {sb_ref(row.id)}")
        flat = profiles.flatten_over(row.kind, row.name, doc)
    except ProfileImageError:
        raise
    except ProfileError as error:
        return _Flattened(answered_for, False, reason=drop_reason(error, profiles.root))
    printers = flat.get("compatible_printers")
    return _Flattened(
        answered_for,
        True,
        _first(flat.get("filament_id")),
        _temp(flat.get("nozzle_temperature_range_low")),
        _temp(flat.get("nozzle_temperature_range_high")),
        tuple(printers) if isinstance(printers, list) else (),
    )
