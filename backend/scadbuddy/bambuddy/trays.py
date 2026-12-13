"""A filled tray Bambuddy has no spool for (#2164).

A tray loaded with third-party filament has no RFID tag: the printer reports what
someone set on it (a material and a colour) but no ``tag_uid`` or ``tray_uuid``, so
Bambuddy cannot tell which inventory spool is in it and assigns none. The spool in it
then shows as a shelf spool. ScadBuddy cannot know which spool it is either, so the
print dialog asks one plain question, and on the person's "yes" records the answer:
the SB spool at the tray first (`FilamentInventory.link`, #6262 Task 7), then, for a
spool linked to a Bambuddy spool, in Bambuddy (``POST /inventory/assignments``,
:meth:`BambuddyClient.assign_spool`; ``api/printing.py`` ``post_tray_spool``).

Until then, the tray itself is a choice: a :class:`~scadbuddy.bambuddy.filaments.SpoolOption`
with a negative :func:`tray_spool_id`, of the tray's material and colour, with no
weight tracked. Bambuddy's scheduler maps a queue item by type and colour, so the
print draws from that tray.

On a native run (#3818 tier A, plan 2026-10-18 D1) every filled tray is a choice of its
own (:func:`loaded_trays`), with the SB spool it holds (#6262: `filament/inventory.py`
`FilamentInventory.trays`, which reads :func:`seen_trays`, or the background slice's
`SbSpools`). After the trays come the SB spools no tray of the printer holds
(:func:`other_options`, #8683), which a slice takes as they are and the run maps to the
tray that holds each at send (:func:`held_tray_plan`).
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from typing import Any, Literal

from opentelemetry import trace

from scadbuddy.bambuddy.extruders import Side, extruder_of, side_of, track_switch, two_nozzles
from scadbuddy.bambuddy.filaments import (
    FilamentOptions,
    FilamentPlan,
    LoadedAt,
    SpoolOption,
    UnknownTray,
    colour_distance,
    family,
    normalise_colour,
    spool_label,
)
from scadbuddy.bambuddy.models import AmsTray, PrinterStatus, SlotChoice
from scadbuddy.filament.colour import normalise_rgba, same_opacity
from scadbuddy.filament.models import (
    FilamentInventorySpool,
    HeldSpool,
    HeldTrays,
    OtherSpool,
    Spool,
)
from scadbuddy.printers.ams_types import rack_name
from scadbuddy.printers.lan_models import AwaitedSpool
from scadbuddy.spools.models import SeenTray, clean_tag_uid, clean_tray_uuid

#: A tray's ``state`` is a bitfield, not an enum (ha-bambulab ``pybambu/const.py:321-328``
#: at ``0e027ff1``, ``AMSTrayStateFlags``): SPOOL 0x01, METADATA 0x02, MOTION 0x04,
#: STEADY 0x08, RFID 0x10; states up to ``AMS_TRAY_STATE_LEGACY_MAX`` (3) are an older
#: firmware's. Read as ha-bambulab's ``utils.py:487-493`` ``ams_tray_spool_loaded``
#: reads it (:func:`spool_loaded`). The enum this replaced (``{10, 11}``, after Bambuddy's
#: ``assign_spool`` comment "11=loaded, 9=empty, 10=spool present but filament not in
#: feeder", ``backend/app/api/routes/inventory.py:2134`` at maziggy/bambuddy
#: ``0d427510``) read the recorded RFID tray at 27 (0x1B) as empty, and an AMS-HT's
#: loaded tray, which reports 9 (Bambuddy's own #2594, the same file, ``:2245-2248``).
TRAY_SPOOL = 0x01
TRAY_STEADY = 0x08
TRAY_STATE_LEGACY_MAX = 3
#: The CIEDE2000 distance under which a spool's colour is "close" to the tray's: wider
#: than the auto-match's, since a colour someone set on the printer by hand is rough.
CLOSE_COLOUR = 20.0
#: The external spool holder's ``ams_id``, whose trays arrive in ``vt_tray``.
EXTERNAL = 255

#: Basic colour words, for "black PLA" (#2164's question). :func:`colour_word` takes the
#: nearest by CIEDE2000, so a hue with no word near it falls to a wrong one: with eleven
#: words, Bambu Lab Turquoise ``#00B1B7`` read "grey" and DEEPLEE Navy Blue ``#000080``
#: read "purple" (#6885, prod's H2C on 2026-11-21). Light grey, beige, teal, light blue
#: and navy fill those gaps; ``tests/bambuddy/test_trays.py`` pins both cases.
_WORDS: dict[str, tuple[int, int, int]] = {
    "black": (25, 25, 25),
    "white": (245, 245, 245),
    "grey": (128, 128, 128),
    "light grey": (190, 190, 190),
    "beige": (225, 200, 160),
    "red": (200, 30, 30),
    "orange": (240, 130, 30),
    "yellow": (240, 220, 40),
    "green": (40, 160, 60),
    "teal": (0, 160, 160),
    "light blue": (140, 190, 230),
    "blue": (30, 70, 220),
    "navy": (20, 30, 110),
    "purple": (130, 50, 170),
    "pink": (240, 120, 180),
    "brown": (110, 70, 40),
}


def _asked(
    printer_id: int,
    ams_id: int,
    tray_id: int,
    path: Literal["native", "bambuddy"],
    reason: Literal["keyless_no_holder", "not_taken"],
) -> None:
    """A span event on the current span for one tray question (#9102): which tray, on
    which path, and why it is asked. ``reason`` is ``keyless_no_holder`` for
    :func:`tray_questions` and ``not_taken`` for :func:`unknown_trays`."""
    trace.get_current_span().add_event(
        "scadbuddy.tray_question",
        {
            "scadbuddy.printer_id": printer_id,
            "scadbuddy.ams_id": ams_id,
            "scadbuddy.tray_id": tray_id,
            "scadbuddy.tray_path": path,
            "scadbuddy.reason": reason,
        },
    )


def tray_spool_id(ams_id: int, tray_id: int) -> int:
    """The negative id a tray with no spool goes by in the picker and the plan."""
    return -(ams_id * 16 + tray_id + 1)


def tray_of_spool_id(spool_id: int) -> tuple[int, int] | None:
    """``(ams_id, tray_id)`` of a :func:`tray_spool_id`, else ``None``."""
    if spool_id >= 0:
        return None
    index = -spool_id - 1
    return index // 16, index % 16


def colour_word(colour: str | None) -> str | None:
    """The nearest basic colour word for ``#RRGGBB``, as a person would say it."""
    hex_ = normalise_colour(colour)
    if hex_ is None:
        return None
    best = min(
        _WORDS.items(),
        key=lambda item: colour_distance(hex_, "#{:02X}{:02X}{:02X}".format(*item[1])) or 0.0,
    )
    return best[0]


def unit_label(ams_id: int, ams_type: int | None = None) -> str:
    """An AMS unit as Bambuddy names it (#2163): AMS-A, AMS-D, HT-A, External; a rack AMS
    by its reported type as Bambu Studio names it (`ams_types.rack_name`: AMS-3H, #10306).
    A unit with neither has its id: "Unit 40". A place's name never takes the type
    (`place_label`)."""
    if (name := rack_name(ams_type)) is not None:
        return name
    if ams_id == EXTERNAL:
        return "External"
    if 128 <= ams_id <= 135:
        return f"HT-{chr(65 + ams_id - 128)}"
    if 0 <= ams_id <= 15:
        return f"AMS-{chr(65 + ams_id)}"
    return f"Unit {ams_id}"


def tray_label(ams_id: int, tray_id: int, ams_type: int | None = None) -> str:
    """ "AMS-D slot 4": the slot counted from 1, as Bambu's own UI counts it."""
    if 128 <= ams_id <= 135 and rack_name(ams_type) is None:
        return unit_label(ams_id)
    return f"{unit_label(ams_id, ams_type)} slot {tray_id + 1}"


def place_label(printer_name: str, ams_id: int, tray_id: int) -> str:
    """The name of a tray's place in the SB inventory: the printer and :func:`tray_label`
    by the ids alone. Several paths make places, some with no report at hand, and the
    first names the place for good, so none passes a unit's type (#10306). Go's copy is
    `tools/go/core/internal/unknowntrays/labels.go`, held to it by
    `tests/fixtures/unknown-tray-vectors.json`."""
    return f"{printer_name} {tray_label(ams_id, tray_id)}"


def unit_type(status: PrinterStatus, ams_id: int) -> int | None:
    """The type the printer reports for unit ``ams_id`` (`AmsUnit.ams_type`), else ``None``."""
    return next((unit.ams_type for unit in status.ams if unit.id == ams_id), None)


def spool_loaded(state: int) -> bool:
    """Whether ``state`` says a spool is in the slot and the tray is not loading or
    scanning: ha-bambulab's ``ams_tray_spool_loaded``, as cited at :data:`TRAY_SPOOL`."""
    if not state & TRAY_SPOOL:
        return False
    if state <= TRAY_STATE_LEGACY_MAX:
        return state == TRAY_STATE_LEGACY_MAX
    return bool(state & TRAY_STEADY)


def _filled(tray: AmsTray) -> bool:
    """A tray with a material whose spool is loaded. A presence bit that says no spool
    (``exists`` false: the firmware's ``tray_exist_bits``, "authoritative where it
    exists", Bambuddy ``services/ams_slot_presence.py`` at ``0d427510``) vetoes before the
    state is read: an AMS-HT echoes a stale ``tray_type`` after its spool is pulled
    (Bambuddy #2670). A ``True`` bit does not overrule a state without SPOOL (10), as
    Bambuddy lets it overrule only its own stamped 9 (``inventory.py:2270-2283``)."""
    if not (tray.tray_type or "").strip():
        return False
    if tray.exists is False:
        return False
    if tray.state is not None:
        return spool_loaded(tray.state)
    return True


def _loaded_untyped(ams_id: int, tray: AmsTray) -> bool:
    """A tray of an AMS unit that holds a spool with no type (#8661): no ``tray_type``, a
    presence bit that says a spool is there (``exists`` true, not only "not false": with
    no type, the state alone does not tell an empty tray from a full one) and a loaded
    state (`spool_loaded`). The tray can have an RFID key (#8669): a third-party chip, or
    a Bambu tag whose type the printer has not read yet. `_filled` leaves it out, because
    the paths that need a material (the print mapping, the SB tray resolution) cannot use
    it. The external holders have no presence bit, so they never count."""
    return (
        ams_id != EXTERNAL
        and not (tray.tray_type or "").strip()
        and tray.exists is True
        and tray.state is not None
        and spool_loaded(tray.state)
    )


def _untyped_colour(raw: str | None) -> str | None:
    """An untyped tray's ``tray_color``: ``00000000`` (black with alpha 0) is the
    printer's "no colour set". A six-digit ``000000`` is black, a colour."""
    return None if raw is None or raw.strip().removeprefix("#") == "00000000" else raw


def untyped_trays(status: PrinterStatus) -> list[SeenTray]:
    """Every loaded tray that has no type (`_loaded_untyped`), as `seen_trays` writes a
    tray: material ``""``, its colour (none for ``00000000``), its RFID keys (cleaned, so
    zeros are no key) and no ``remain``. Capture reads these with `seen_trays`
    (:func:`occupied_trays`), so an untyped spool is an unknown tray (#7143), a spool
    linked to it stays in it, and a spool bound to its tag holds it (#8669)."""
    found = sorted(
        ((ams_id, tray) for ams_id, tray in _trays(status) if _loaded_untyped(ams_id, tray)),
        key=lambda item: (item[0], item[1].id),
    )
    return [
        SeenTray(
            ams_id=ams_id,
            ams_type=unit_type(status, ams_id),
            tray_id=tray.id,
            tray_uuid=clean_tray_uuid(tray.tray_uuid),
            tag_uid=clean_tag_uid(tray.tag_uid),
            material="",
            colour=normalise_colour(_untyped_colour(tray.tray_color)),
            tray_info_idx=(tray.tray_info_idx or "").strip() or None,
            rgba=tray_rgba(_untyped_colour(tray.tray_color)),
        )
        for ams_id, tray in found
    ]


def occupied_trays(status: PrinterStatus) -> list[SeenTray]:
    """Every tray that holds a spool: :func:`seen_trays`, then :func:`untyped_trays`
    (#8661). Capture reads it, and so do the SB tray view's shelf, `FilamentInventory.rows`,
    `reconcile_trays`, `tray_presets`, `view` and the manual link (#8668). The print
    mapping reads `seen_trays` alone: it needs a material."""
    return [*seen_trays(status), *untyped_trays(status)]


def _loading(tray: AmsTray) -> bool:
    """A tray with a spool that is loading or scanning: the SPOOL bit is set, the STEADY
    bit is not (`spool_loaded`), and no presence bit says it is empty. A tray with no
    material counts only when its presence bit says a spool is there, as
    `_loaded_untyped` reads it (#8661)."""
    typed = bool((tray.tray_type or "").strip())
    return (
        (tray.exists is not False if typed else tray.exists is True)
        and tray.state is not None
        and bool(tray.state & TRAY_SPOOL)
        and not spool_loaded(tray.state)
    )


def loading_trays(status: PrinterStatus) -> set[tuple[int, int]]:
    """The ``(ams_id, tray_id)`` of every tray that is loading or scanning (`_loading`):
    neither filled nor empty, so what holds it says nothing."""
    return {(unit, tray.id) for unit, tray in _trays(status) if _loading(tray)}


def _trays(status: PrinterStatus) -> list[tuple[int, AmsTray]]:
    found = [(unit.id, tray) for unit in status.ams for tray in unit.tray]
    # The external holders: vt_tray ids 254 and 255 are Ext-L and Ext-R, trays 0 and 1.
    found += [(EXTERNAL, tray.model_copy(update={"id": tray.id - 254})) for tray in status.vt_tray]
    return found


def every_tray(status: PrinterStatus) -> list[tuple[int, AmsTray]]:
    """Every slot the status reports, filled or not, by unit: the external holders as unit
    `EXTERNAL`, trays 0 and 1 (#7153)."""
    return _trays(status)


def tray_at(status: PrinterStatus, ams_id: int, tray_id: int) -> AmsTray | None:
    """The tray an assignment's ``ams_id`` and ``tray_id`` name, the external holders
    included (their trays 0 and 1)."""
    return next((t for unit, t in _trays(status) if unit == ams_id and t.id == tray_id), None)


def close_spools(
    spools: Iterable[SpoolOption], material: str, colour: str | None
) -> list[SpoolOption]:
    """The spools an untagged tray of ``material`` and ``colour`` may hold: the same
    material family, a colour within :data:`CLOSE_COLOUR`, most filament first and empty
    ones last."""
    found = [
        spool
        for spool in spools
        if family(spool.material) == family(material)
        and (distance := colour_distance(spool.colour, colour)) is not None
        and distance <= CLOSE_COLOUR
    ]
    found.sort(key=lambda spool: (not spool.remaining_g, -(spool.remaining_g or 0), spool.spool_id))
    return found


def unknown_trays(
    status: PrinterStatus | None, printer_id: int, spools: list[SpoolOption]
) -> list[UnknownTray]:
    """Every filled tray of ``printer_id`` no spool is assigned to (#2164)."""
    if status is None:
        return []
    taken = {
        (spool.loaded.ams_id, spool.loaded.tray_id)
        for spool in spools
        if spool.loaded is not None and spool.loaded.printer_id == printer_id
    }
    found: list[UnknownTray] = []
    for ams_id, tray in _trays(status):
        if (ams_id, tray.id) in taken or not _filled(tray):
            continue
        material = (tray.tray_type or "").strip()
        colour = normalise_colour(tray.tray_color)
        candidates = close_spools(
            (spool for spool in spools if spool.loaded is None and spool.spool_id > 0),
            material,
            colour,
        )
        found.append(
            UnknownTray(
                ams_id=ams_id,
                tray_id=tray.id,
                label=tray_label(ams_id, tray.id),
                material=material,
                colour=colour,
                rgba=tray_rgba(tray.tray_color),
                colour_word=colour_word(colour),
                fingerprint=f"{material}|{colour or ''}|{'' if tray.state is None else tray.state}",
                spool_id=tray_spool_id(ams_id, tray.id),
                candidates=[spool.spool_id for spool in candidates],
            )
        )
        _asked(printer_id, ams_id, tray.id, "bambuddy", "not_taken")
    return found


def with_trays(
    options: FilamentOptions, status: PrinterStatus | None, printer_id: int
) -> FilamentOptions:
    """``options`` with the printer's unknown trays (#2164), each also offered as a
    choice of its own (:func:`tray_option`), labelled with its side as a spool is."""
    if any(spool.tray_only for spool in options.spools):
        return options
    options.trays = unknown_trays(status, printer_id, options.spools)
    for tray in options.trays:
        option = tray_option(tray, printer_id, options.printer_name)
        option.extruder = extruder_of(tray.ams_id, tray.tray_id, status)
        option.side = side_of(option.extruder)
        options.spools.append(option)
    return options


def tray_colours(spool_ids: list[int], status: PrinterStatus | None) -> dict[int, str]:
    """The colour of each tray a :func:`tray_spool_id` among ``spool_ids`` names."""
    found: dict[int, str] = {}
    for spool_id in spool_ids:
        tray = tray_material_colour(spool_id, status)
        if tray is not None and tray[1] is not None:
            found[spool_id] = tray[1]
    return found


def tray_option(tray: UnknownTray, printer_id: int, printer_name: str | None) -> SpoolOption:
    """The tray itself as a choice: its material and colour, no weight tracked."""
    return SpoolOption(
        spool_id=tray.spool_id,
        material=tray.material,
        colour=tray.colour,
        rgba=tray.rgba,
        color_name=f"what's in {tray.label}",
        # The picker's tile names the colour by this, not by the place above (#6885).
        colour_word=tray.colour_word,
        loaded=LoadedAt(
            printer_id=printer_id,
            printer_name=printer_name,
            ams_id=tray.ams_id,
            tray_id=tray.tray_id,
        ),
        tray_only=True,
    )


def tray_material_colour(
    spool_id: int, status: PrinterStatus | None
) -> tuple[str, str | None] | None:
    """The material and colour of the tray a :func:`tray_spool_id` names, from the
    printer's status, else ``None``."""
    where = tray_of_spool_id(spool_id)
    if where is None or status is None:
        return None
    for ams_id, tray in _trays(status):
        if (ams_id, tray.id) == where and (tray.tray_type or "").strip():
            return (tray.tray_type or "").strip(), normalise_colour(tray.tray_color)
    return None


def _external_label(side: str | None, status: PrinterStatus) -> str:
    """The external holder as a person reads it: "External", or "External L"/"R" by the
    side it feeds on a printer with two nozzles (254 the left, 255 the right,
    `extruders.extruder_of`), so the label never disagrees with ``side``."""
    return f"External {side}" if side is not None and two_nozzles(status) else "External"


def _native_label(ams_id: int, tray_id: int, status: PrinterStatus) -> str:
    """A native run's tray as a person reads it: :func:`tray_label`, an external holder
    by its side (:func:`_external_label`)."""
    if ams_id == EXTERNAL:
        return _external_label(side_of(extruder_of(ams_id, tray_id, status)), status)
    return tray_label(ams_id, tray_id)


def _sorted_trays(status: PrinterStatus) -> list[tuple[int, AmsTray]]:
    """The filled trays in AMS order, the external holders last: units arrive unsorted."""
    return sorted(
        ((ams_id, tray) for ams_id, tray in _trays(status) if _filled(tray)),
        key=lambda found: (found[0] == EXTERNAL, found[0], found[1].id),
    )


def seen_trays(status: PrinterStatus) -> list[SeenTray]:
    """Every filled tray as the SB tray resolution (`FilamentInventory.trays`) reads it:
    its RFID keys (cleaned there, so zeros are no key), material, colour and
    ``tray_info_idx``; its fingerprint is `spools.models.tray_fingerprint`, never its
    state. ``rgba`` keeps the alpha the report gives (`tray_rgba`) for the SB tray
    fingerprint."""
    return [
        SeenTray(
            ams_id=ams_id,
            ams_type=unit_type(status, ams_id),
            tray_id=tray.id,
            tray_uuid=clean_tray_uuid(tray.tray_uuid),
            tag_uid=clean_tag_uid(tray.tag_uid),
            material=(tray.tray_type or "").strip(),
            colour=normalise_colour(tray.tray_color),
            tray_info_idx=(tray.tray_info_idx or "").strip() or None,
            rgba=tray_rgba(tray.tray_color),
            remain=_remain(ams_id, tray),
        )
        for ams_id, tray in _sorted_trays(status)
    ]


def _remain(ams_id: int, tray: AmsTray) -> int | None:
    """The AMS's remaining percent, only where it is the spool's own: a tray with RFID
    keys, not an external holder (whose ``remain`` is 0 in `lan-report-h2c.json`), whose
    report sent the key (`AmsTray.remain` is 0 when it did not) and not ``-1`` (#6263
    preflight C4)."""
    if (
        ams_id == EXTERNAL
        or "remain" not in tray.model_fields_set
        or tray.remain < 0
        or (clean_tray_uuid(tray.tray_uuid) is None and clean_tag_uid(tray.tag_uid) is None)
    ):
        return None
    return tray.remain


def tray_rgba(raw: str | None) -> str | None:
    """A report's ``tray_color`` (``RRGGBBAA``) as ``#RRGGBBAA`` (`normalise_rgba`; six
    digits read as opaque), or ``None`` for no colour or one that is not hex."""
    if not raw:
        return None
    try:
        return normalise_rgba(raw)
    except ValueError:
        return None


def loaded_trays(
    status: PrinterStatus,
    printer_id: int,
    printer_name: str | None,
    held: HeldTrays | None = None,
) -> list[SpoolOption]:
    """The native run's filament choices (#3818 tier A, plan 2026-10-18 D1): every filled
    tray as itself, under its :func:`tray_spool_id`, with the SB spool ``held`` says it
    holds (#6262: the inventory's `TrayView`, or the background slice's `SbSpools`).
    ``slicer_filament`` is the tray's
    ``tray_info_idx`` (the BBL preset's ``filament_id``, `resolver.by_filament_id`); the
    brand, colour name, grams left, label weight and ``rgba`` are the held spool's
    effective values (:func:`_from_spool`), else the tray's own ``rgba`` and nothing
    else. The material and ``colour`` stay the tray's: what the AMS feeds."""
    by_tray = {(tray.ams_id, tray.tray_id): tray.spool for tray in (held.trays if held else [])}
    options: list[SpoolOption] = []
    for ams_id, tray in _sorted_trays(status):
        spool = by_tray.get((ams_id, tray.id))
        extruder = extruder_of(ams_id, tray.id, status)
        option = SpoolOption(
            spool_id=tray_spool_id(ams_id, tray.id),
            material=(tray.tray_type or "").strip(),
            colour=normalise_colour(tray.tray_color),
            rgba=tray_rgba(tray.tray_color),
            slicer_filament=(tray.tray_info_idx or "").strip() or None,
            loaded=LoadedAt(
                printer_id=printer_id,
                printer_name=printer_name,
                ams_id=ams_id,
                tray_id=tray.id,
            ),
            extruder=extruder,
            side=side_of(extruder),
            tray_only=True,
            label=_native_label(ams_id, tray.id, status),
            colour_word=colour_word(tray.tray_color),
            remain_percent=tray.remain if tray.remain >= 0 else None,
        )
        options.append(option if spool is None else option.model_copy(update=_from_spool(spool)))
    return options


def _from_spool(spool: Spool | HeldSpool) -> dict[str, Any]:
    """What a picker row says of SB spool ``spool``: its effective values (its own over
    its type's) and the names behind them (`Spool.names`), with the ledger's grams, as
    :class:`HeldSpool` keeps them. Its material and subtype go to ``sb_material`` and
    ``sb_subtype``, which only the rack's Glow and abrasive tests read (#6876)."""
    held = HeldSpool.of(spool) if isinstance(spool, Spool) else spool
    return {
        "sb_spool_id": held.id,
        "sb_number": held.number,
        "sb_material": held.material,
        "sb_subtype": held.subtype,
        "brand": held.brand,
        "color_name": held.colour_name,
        "remaining_g": held.grams_left,
        "label_weight_g": held.label_weight_g,
        "rgba": held.rgba,
        "needs_type": held.needs_type,
    }


def shelf_options(shelf: Sequence[Spool]) -> list[SpoolOption]:
    """The SB spools no tray holds (`TrayView.shelf`) as picker rows, each under its SB
    number (``spool_id`` = ``sb_number``): for an untagged tray's question to name. The
    print choices are :func:`other_options` (#8683). The link a person makes names the
    row's ``sb_spool_id``
    (``PUT /printers/{id}/trays/{ams}/{tray}/spool``)."""
    return [
        SpoolOption(
            spool_id=spool.number,
            material=spool.names.material or "",
            colour=normalise_colour(spool.effective.rgba),
        ).model_copy(update=_from_spool(spool))
        for spool in shelf
    ]


def other_options(others: Sequence[OtherSpool], printer_id: int) -> list[SpoolOption]:
    """A native run's print choices after this printer's trays (#8683): each SB spool
    no tray of it holds, under its SB number (``spool_id`` = ``sb_number``), as on
    Bambuddy's path (`filaments.build_options`). The spools loaded in another printer come
    first, then the shelf, each band with most filament first (print-flow spec §5).

    ``loaded`` names the other printer's tray. Its ``printer_id`` is a label only: that
    printer's Bambuddy id when it has one other than ``printer_id``, else a negative id
    of its own (one per registry printer), so a LAN-only printer's spool never reads as
    loaded here, where a LAN-only printer is 0 (`printers.status.status_from_report`).
    At send, the run maps each chosen spool to the tray of this printer that holds it
    then (:func:`held_tray_plan`), and refuses one that none holds."""
    labels: dict[str, int] = {}
    options: list[SpoolOption] = []
    for other in others:
        place = other.loaded
        loaded = None
        if place is not None:
            label = place.bambuddy_printer_id
            if label is None or label == printer_id:
                label = labels.setdefault(place.printer_id or "", -(len(labels) + 1))
            loaded = LoadedAt(
                printer_id=label,
                printer_name=place.printer_name,
                ams_id=place.ams_id,
                tray_id=place.tray_id,
            )
        options.append(
            SpoolOption(
                spool_id=other.spool.number,
                material=other.spool.material or "",
                colour=normalise_colour(other.spool.rgba),
                storage_location=other.storage_location,
                loaded=loaded,
            ).model_copy(update=_from_spool(other.spool))
        )
    options.sort(key=lambda option: (option.loaded is None, -(option.remaining_g or 0.0)))
    return options


def held_tray_plan(
    plan: FilamentPlan,
    held: HeldTrays | None,
    status: PrinterStatus | None = None,
    sides: Mapping[int, Side] | None = None,
) -> FilamentPlan:
    """``plan`` with each SB spool it names (a positive ``spool_id``, an SB number on a
    native run, #8683) replaced by the tray of this printer that ``held`` says holds it
    (:func:`tray_spool_id`), so ``ams_mapping`` gets tray ids only. A spool no tray holds
    stays as it is: a slice takes its own presets, and the run refuses it
    (:func:`unheld_numbers`). With ``sides`` (the slice's side per slot, at a start) and
    the report ``status``, a tray that cannot feed the slot's side (:func:`feeds_side`)
    does not count: the spool stays unheld."""
    trays = {
        tray.spool.number: tray_spool_id(tray.ams_id, tray.tray_id)
        for tray in (held.trays if held is not None else [])
        if tray.spool is not None
    }

    def mapped(slot: SlotChoice) -> SlotChoice:
        found = trays.get(slot.spool_id) if slot.spool_id > 0 else None
        if found is None or not feeds_side(found, sides_of(slot.slot_id, sides, status), status):
            return slot
        return slot.model_copy(update={"spool_id": found})

    if not any(slot.spool_id in trays for slot in plan.slots):
        return plan
    return plan.model_copy(update={"slots": [mapped(slot) for slot in plan.slots]})


def sides_of(
    slot_id: int, sides: Mapping[int, Side] | None, status: PrinterStatus | None
) -> Side | None:
    """The side a tray must feed for slot ``slot_id`` at a start (#8683, the owner's
    decision of 2026-11-29): the slice's (``sides``, `NozzlePlan` as the 3MF states it),
    but none on a printer with one nozzle or with the Filament Track Switch, where any
    tray reaches the nozzle (Bambuddy issue #2186, print-flow spec §4)."""
    if not sides or status is None or not two_nozzles(status) or track_switch(status):
        return None
    return sides.get(slot_id)


def feeds_side(spool_id: int, side: Side | None, status: PrinterStatus | None) -> bool:
    """Whether tray ``spool_id`` (:func:`tray_spool_id`) feeds the nozzle ``side``: true
    for no side, and for a tray whose extruder the report cannot tell, as the start
    mapped it before."""
    place = tray_of_spool_id(spool_id)
    if side is None or place is None:
        return True
    found = side_of(extruder_of(*place, status))
    return found is None or found == side


def unheld_numbers(plan: FilamentPlan) -> list[int]:
    """The SB numbers a native ``plan`` still names after :func:`held_tray_plan`: the
    spools no tray of the printer holds, each once, in slot order."""
    return list(dict.fromkeys(slot.spool_id for slot in plan.slots if slot.spool_id > 0))


def side_word(side: Side) -> str:
    """ "left" or "right", as a person names a nozzle."""
    return "left" if side == "L" else "right"


def not_loaded_refusal(number: int, printer_name: str | None, side: Side | None = None) -> str:
    """The run's refusal for SB spool ``number``, which no tray of the printer holds
    (#8683): the 422's detail, and the dialog's check before Print, word for word. With
    ``side``, no tray on the nozzle the slice prints it from holds it."""
    where = printer_name or "the printer"
    if side is not None:
        word = side_word(side)
        return (
            f"S-{number} is not loaded in {where}'s {word} AMS, which feeds the {word} nozzle"
            " the slice prints it from. Load it into a tray there, then print."
        )
    return f"S-{number} is not loaded in {where}. Load it into a tray there, then print."


def _same_filament(option: SpoolOption, tray: SpoolOption) -> bool:
    """Whether ``tray`` (a :func:`loaded_trays` row) holds the material and colour of
    ``option``, the tray a plan chose: what an untracked tray is judged by."""
    return (
        option.material.strip().casefold() == tray.material.strip().casefold()
        and normalise_colour(option.colour) == normalise_colour(tray.colour)
    )


def spools_in_trays(
    plan: FilamentPlan,
    planned: Mapping[int, SpoolOption],
    status: PrinterStatus,
    held: HeldTrays | None,
    sides: Mapping[int, Side] | None = None,
) -> tuple[FilamentPlan, list[int]]:
    """A native ``plan`` mapped to the trays of the printer as ``status`` reports them
    now (#8683, ``force_colour_match`` on), and the slots no tray can take yet.

    ``planned`` is each slot's choice as the run planned it (`PlatePlan.spools`). A slot
    that names an SB spool by its number takes the tray that holds that spool now
    (``held``). A slot that names a tray which held an SB spool when the run was planned
    follows that spool, while ``held`` is read. Any other tray choice keeps its tray while
    it holds the planned material and colour, else takes another tray that does. Only a
    tray that feeds the slot's side counts (``sides``, :func:`sides_of`). A slot that no
    tray can take keeps its id and is listed: the run waits for it. A slot with no
    planned choice to compare stays as it is."""
    trays = {
        tray.spool.number: tray_spool_id(tray.ams_id, tray.tray_id)
        for tray in (held.trays if held is not None else [])
        if tray.spool is not None
    }
    now = loaded_trays(status, 0, None)
    slots: list[SlotChoice] = []
    waiting: list[int] = []
    for slot in plan.slots:
        option = planned.get(slot.slot_id)
        side = sides_of(slot.slot_id, sides, status)
        found: int | None
        if slot.spool_id > 0:
            found = trays.get(slot.spool_id)
        elif option is None:
            found = slot.spool_id
        elif option.sb_number is not None and held is not None:
            found = trays.get(option.sb_number)
        else:
            same = [
                tray.spool_id
                for tray in now
                if _same_filament(option, tray) and feeds_side(tray.spool_id, side, status)
            ]
            found = slot.spool_id if slot.spool_id in same else next(iter(same), None)
        if found is not None and not feeds_side(found, side, status):
            found = None
        if found is None:
            waiting.append(slot.slot_id)
            slots.append(slot)
        else:
            slots.append(slot.model_copy(update={"spool_id": found}))
    return plan.model_copy(update={"slots": slots}), waiting


def awaited_spool(
    slot_id: int,
    number: int | None,
    option: SpoolOption | None,
    row: FilamentInventorySpool | None,
    printer_id: str,
    side: Side | None = None,
) -> AwaitedSpool:
    """What a native run waits for in ``slot_id`` (#8683, :func:`spools_in_trays`): SB
    spool ``number``, with where ``row`` (`FilamentInventory.rows`) says it is now (a
    shelf's name, or another printer's tray), else the planned tray's material and
    colour. ``side`` is the nozzle the tray must feed (:func:`sides_of`)."""
    if number is None:
        material = option.material if option is not None else ""
        colour = (option.colour_word or option.colour) if option is not None else None
        return AwaitedSpool(
            slot_id=slot_id,
            label=" ".join(part for part in (material, colour) if part),
            side=side,
        )
    name = spool_label(option) if option is not None else None
    loaded = row.loaded if row is not None else None
    elsewhere = loaded is not None and loaded.printer_id != printer_id
    stored = row.spool.names.location if row is not None and loaded is None else None
    if row is None and option is not None and option.loaded is None:
        stored = option.storage_location
    return AwaitedSpool(
        slot_id=slot_id,
        sb_number=number,
        label=f"S-{number} {name}" if name else f"S-{number}",
        storage_location=stored,
        loaded_in=(loaded.printer_name or "another printer") if elsewhere and loaded else None,
        side=side,
    )


def tray_questions(
    status: PrinterStatus, held: HeldTrays | None
) -> tuple[list[UnknownTray], list[SpoolOption]]:
    """A native run's questions (#4504): each filled, untagged tray that holds no SB spool
    (``held``, #6262), with the shelf's spools it may hold (:func:`close_spools`: its
    material family, a colour within :data:`CLOSE_COLOUR`, most filament first, empty
    last) whose opacity is the tray's (`same_opacity`), and the shelf rows those
    questions name. A tray with no such spool is not asked about: it is a choice of its
    own already, and there is nothing to link it to."""
    if held is None:
        return [], []
    shelf = shelf_options(held.shelf)
    holding = {(tray.ams_id, tray.tray_id) for tray in held.trays if tray.spool is not None}
    questions: list[UnknownTray] = []
    offered: set[int] = set()
    for seen in seen_trays(status):
        if seen.tray_uuid or seen.tag_uid or (seen.ams_id, seen.tray_id) in holding:
            continue
        # A tray reporting no material says nothing to match on: an empty material
        # would match a shelf spool with none (#4511).
        if not (material := seen.material or ""):
            continue
        candidates = [
            spool
            for spool in close_spools(shelf, material, seen.colour)
            if same_opacity(seen.rgba, spool.rgba)
        ]
        if not candidates:
            continue
        offered.update(spool.spool_id for spool in candidates)
        questions.append(
            UnknownTray(
                ams_id=seen.ams_id,
                tray_id=seen.tray_id,
                label=_native_label(seen.ams_id, seen.tray_id, status),
                material=material,
                colour=seen.colour,
                rgba=seen.rgba,
                colour_word=colour_word(seen.colour),
                fingerprint=seen.fingerprint,
                spool_id=tray_spool_id(seen.ams_id, seen.tray_id),
                candidates=[spool.spool_id for spool in candidates],
            )
        )
        _asked(status.id, seen.ams_id, seen.tray_id, "native", "keyless_no_holder")
    return questions, [spool for spool in shelf if spool.spool_id in offered]
