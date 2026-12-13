"""#2164 — a filled tray Bambuddy has no spool for: found, and its likely spools ranked.

The recorded printer (``printer-status-fts.json``) has AMS 0 slot 3 (``tray_id`` 2)
loaded with an untagged black PLA, ``27272C``, as the maintainer's AMS-D slot 4 was."""

from __future__ import annotations

from uuid import uuid4

import pytest
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from scadbuddy.bambuddy.filaments import (
    FilamentOptions,
    LoadedAt,
    SlotNeed,
    SpoolOption,
    colours_match,
    family,
    suggest,
)
from scadbuddy.bambuddy.models import AmsTray, AmsUnit, PrinterStatus, SlotChoice
from scadbuddy.bambuddy.trays import (
    colour_word,
    loaded_trays,
    loading_trays,
    seen_trays,
    tray_label,
    tray_material_colour,
    tray_of_spool_id,
    tray_spool_id,
    unknown_trays,
    untyped_trays,
    with_trays,
)
from scadbuddy.core.tracing import span
from scadbuddy.filament.catalog import CatalogStore
from scadbuddy.filament.inventory import FilamentInventory
from scadbuddy.filament.models import (
    Brand,
    BrandCreate,
    Material,
    SpoolCreate,
    SpoolEventAdd,
    SpoolTypeCreate,
)
from scadbuddy.filament.spools import FilamentSpoolStore
from scadbuddy.filament.types import SpoolTypeStore
from tests.bambuddy.test_extruders import fts_status
from tests.conftest import PgPool

UUID_A = "A1B2C3D4E5F60718293A4B5C6D7E8F90"


def _loaded(spool_id: int, ams_id: int, tray_id: int, **extra: object) -> SpoolOption:
    return SpoolOption.model_validate(
        {
            "spool_id": spool_id,
            "material": "PLA",
            "loaded": LoadedAt(printer_id=1, ams_id=ams_id, tray_id=tray_id),
            **extra,
        }
    )


def _every_other_tray_assigned() -> list[SpoolOption]:
    """Every filled tray of the recording has a spool, but AMS 0 slot 3 and AMS 1 slot 1."""
    status = fts_status()
    spools: list[SpoolOption] = []
    for unit in status.ams:
        for tray in unit.tray:
            if (unit.id, tray.id) not in ((0, 2), (1, 0)):
                spools.append(_loaded(100 + unit.id * 4 + tray.id, unit.id, tray.id))
    return spools


INLAND_BLACK = SpoolOption(
    spool_id=16,
    material="PLA",
    brand="Inland",
    color_name="Black",
    colour="#1A1A1A",
    remaining_g=515,
)
EMPTY_BLACK = SpoolOption(
    spool_id=18, material="PLA", brand="Inland", color_name="Black", colour="#1A1A1A", remaining_g=0
)
BLACK_PETG = SpoolOption(spool_id=20, material="PETG", colour="#1A1A1A", remaining_g=900)
WHITE_PLA = SpoolOption(spool_id=21, material="PLA", colour="#FFFFFF", remaining_g=900)


def test_a_filled_tray_with_no_spool_is_found_with_its_likely_spools() -> None:
    spools = [*_every_other_tray_assigned(), EMPTY_BLACK, INLAND_BLACK, BLACK_PETG, WHITE_PLA]

    trays = {(tray.ams_id, tray.tray_id): tray for tray in unknown_trays(fts_status(), 1, spools)}

    black = trays[(0, 2)]
    assert black.label == "AMS-A slot 3"
    assert black.material == "PLA"
    assert black.colour == "#27272C"
    assert black.colour_word == "black"
    # Same material, close colour, on the shelf; the empty one last.
    assert black.candidates == [16, 18]
    assert black.spool_id == tray_spool_id(0, 2)
    assert (1, 0) in trays


def test_each_bambuddy_tray_question_leaves_a_span_event(spans: InMemorySpanExporter) -> None:
    """#9102: each question names its tray and why it is asked on the current span, so
    Tempo alone tells which tray the dialog asked about."""
    spans.clear()
    with span("test.choices"):
        asked = unknown_trays(fts_status(), 1, _every_other_tray_assigned())
    (read,) = [s for s in spans.get_finished_spans() if s.name == "test.choices"]
    events = [dict(e.attributes or {}) for e in read.events if e.name == "scadbuddy.tray_question"]
    assert events == [
        {
            "scadbuddy.printer_id": 1,
            "scadbuddy.ams_id": tray.ams_id,
            "scadbuddy.tray_id": tray.tray_id,
            "scadbuddy.tray_path": "bambuddy",
            "scadbuddy.reason": "not_taken",
        }
        for tray in asked
    ]
    assert len(events) == 2


def test_an_assigned_or_empty_tray_is_not_asked_about() -> None:
    spools = _every_other_tray_assigned()
    spools += [_loaded(1, 0, 2), _loaded(2, 1, 0)]
    assert unknown_trays(fts_status(), 1, spools) == []
    assert unknown_trays(None, 1, []) == []


def test_a_tray_goes_by_a_negative_id_that_names_it() -> None:
    assert tray_of_spool_id(tray_spool_id(3, 3)) == (3, 3)
    assert tray_of_spool_id(tray_spool_id(128, 0)) == (128, 0)
    assert tray_of_spool_id(16) is None
    assert tray_material_colour(tray_spool_id(0, 2), fts_status()) == ("PLA", "#27272C")


def test_trays_are_named_as_bambuddy_names_them() -> None:
    assert tray_label(3, 3) == "AMS-D slot 4"
    assert tray_label(128, 0) == "HT-A"
    # #10306: a rack AMS by its reported type, as Bambu Studio names it; with no type, its id.
    assert tray_label(32, 1, ams_type=6) == "AMS-3H slot 2"
    assert tray_label(32, 1) == "Unit 32 slot 2"
    assert tray_label(255, 0) == "External slot 1"


def test_colour_words_and_families() -> None:
    assert colour_word("#F5F5F0") == "white"
    assert colour_word("#3F8E43") == "green"
    assert colour_word(None) is None
    assert family("PETG HF") == "PETG"


def test_each_unknown_tray_is_also_offered_as_itself() -> None:
    options = FilamentOptions(
        library_file_id=1, printer_id=1, spools=[*_every_other_tray_assigned(), INLAND_BLACK]
    )

    with_trays(options, fts_status(), 1)

    offered = {spool.spool_id: spool for spool in options.spools if spool.tray_only}
    black = offered[tray_spool_id(0, 2)]
    assert black.material == "PLA"
    assert black.colour == "#27272C"
    assert black.color_name == "what's in AMS-A slot 3"
    assert black.remaining_g is None
    # The switch is fitted: AMS 0 rests on inlet B, the right.
    assert black.side == "R"
    # Not twice.
    with_trays(options, fts_status(), 1)
    assert len([spool for spool in options.spools if spool.tray_only]) == len(offered)


def test_a_translucent_tray_is_offered_with_its_alpha() -> None:
    """#6349: the print dialog draws the choice see-through; `colour` stays six digits."""
    status = PrinterStatus(
        id=1,
        name="Garage",
        connected=True,
        ams=[
            AmsUnit(
                id=0,
                tray=[
                    AmsTray.model_validate(
                        {"id": 0, "tray_type": "PETG", "tray_color": "E8532F80", "state": 11}
                    ),
                    AmsTray.model_validate(
                        {"id": 1, "tray_type": "PLA", "tray_color": "27272C", "state": 11}
                    ),
                ],
            )
        ],
    )
    options = FilamentOptions(library_file_id=1, printer_id=1, spools=[])

    with_trays(options, status, 1)

    offered = {spool.spool_id: spool for spool in options.spools if spool.tray_only}
    clear = offered[tray_spool_id(0, 0)]
    assert clear.colour == "#E8532F"
    assert clear.rgba == "#E8532F80"
    assert offered[tray_spool_id(0, 1)].rgba == "#27272CFF"


# --- a native run's trays over the SB spools (#6262 Task 5) ---------------------------


def _native_status(*trays: AmsTray) -> PrinterStatus:
    return PrinterStatus(id=0, name="Garage", connected=True, ams=[AmsUnit(id=0, tray=list(trays))])


def _filled(tray_id: int, colour: str, **extra: object) -> AmsTray:
    return AmsTray.model_validate(
        {"id": tray_id, "tray_type": "PLA", "tray_color": colour, "state": 11, **extra}
    )


@pytest.mark.requires_postgres
def test_a_tray_option_carries_its_sb_spool(pg_pool: PgPool) -> None:
    """The tagged tray holds SB spool #N: the option names it, with the brand its type
    gives, the ledger's grams and the spool's own alpha; the tray's colour stays its
    ``#RRGGBB`` (the render splits by RGB). The untagged tray holds none."""
    catalog = CatalogStore(pg_pool)
    material = next(
        r.id for r in catalog.list("materials") if isinstance(r, Material) and r.name == "PLA"
    )
    brand = catalog.create("brands", BrandCreate(name="Polymaker"))
    assert isinstance(brand, Brand)
    kind = SpoolTypeStore(pg_pool).create(
        SpoolTypeCreate(
            code="PM-TEAL",
            brand_id=brand.id,
            material_id=material,
            colour_name="Teal",
            rgba="#00808080",
            label_weight_g=1000,
        )
    )
    spools = FilamentSpoolStore(pg_pool)
    spool = spools.create(SpoolCreate(type_id=kind.id), actor="ann")
    spools.add_event(spool.id, SpoolEventAdd(kind="weighed", grams=640), actor="ann")
    spools.bind_tag(spool.id, tray_uuid=UUID_A, kind="bambu_mifare", actor="ann")
    printer = uuid4()
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO printers (id, serial, name) VALUES (%s, %s, 'Garage')",
            (printer, f"SN{printer.hex[:8]}"),
        )
    status = _native_status(_filled(0, "00808080", tray_uuid=UUID_A), _filled(1, "FFFFFFFF"))
    held = FilamentInventory(pg_pool).trays(printer, seen_trays(status))

    tagged, plain = loaded_trays(status, 0, "Garage", held)

    assert (tagged.sb_spool_id, tagged.sb_number) == (spool.id, spool.number)
    assert (tagged.brand, tagged.color_name) == ("Polymaker", "Teal")
    assert (tagged.remaining_g, tagged.label_weight_g) == (640, 1000)
    assert (tagged.rgba, tagged.colour, tagged.needs_type) == ("#00808080", "#008080", False)
    assert (plain.sb_spool_id, plain.sb_number, plain.brand, plain.remaining_g) == (
        None,
        None,
        None,
        None,
    )
    assert plain.rgba == "#FFFFFFFF"


def test_an_opaque_slot_does_not_suggest_a_translucent_spool() -> None:
    """Review Focus 2, plan Decision 12: a white slot opens on the opaque white tray, not
    the translucent one, though their RGB is the same and the translucent tray is first."""
    status = _native_status(_filled(0, "FFFFFF80"), _filled(1, "FFFFFFFF"))
    translucent, opaque = loaded_trays(status, 0, "Garage")
    assert (translucent.rgba, opaque.rgba) == ("#FFFFFF80", "#FFFFFFFF")
    slot = SlotNeed(slot_id=1, colour="#FFFFFF")

    assert suggest([slot], [translucent, opaque], printer_id=0) == [
        SlotChoice(slot_id=1, spool_id=opaque.spool_id)
    ]
    assert not colours_match("#FFFFFF", translucent.colour, spool_rgba=translucent.rgba)
    assert colours_match("#FFFFFF", opaque.colour, spool_rgba=opaque.rgba)


@pytest.mark.parametrize(
    ("state", "loading"),
    [(0, False), (1, True), (2, False), (3, False), (5, True), (11, False), (27, False)],
)
def test_loading_trays_reads_the_legacy_and_the_bitfield_states(state: int, loading: bool) -> None:
    """A state up to ``TRAY_STATE_LEGACY_MAX`` (3) is an older firmware's: SPOOL set and
    not that max is loading (1), the max is loaded (3), no SPOOL bit is empty (0, 2).
    Above it, SPOOL set and STEADY clear is loading (5)."""
    tray = _filled(1, "FF0000FF", state=state)
    assert loading_trays(_native_status(tray)) == ({(0, 1)} if loading else set())


def _untyped(**extra: object) -> AmsTray:
    """#8661's report: an untagged spool fed into a slot that nobody set a type for."""
    return AmsTray.model_validate(
        {
            "id": 1,
            "tray_type": "",
            "tray_color": "00000000",
            "state": 11,
            "tray_uuid": "0" * 32,
            "tag_uid": "0" * 16,
            "exists": True,
        }
        | extra
    )


def test_a_loaded_tray_with_no_type_is_an_untyped_tray() -> None:
    """The tray is loaded, so `untyped_trays` lists it with no material and no colour.
    The paths that need a material (`seen_trays`, `loaded_trays`) still leave it out."""
    status = _native_status(_untyped())
    (seen,) = untyped_trays(status)
    assert (seen.ams_id, seen.tray_id, seen.material) == (0, 1, "")
    assert seen.colour is None and seen.rgba is None and seen.remain is None
    assert seen.tray_uuid is None and seen.tag_uid is None
    assert seen_trays(status) == [] and loaded_trays(status, 1, "Garage") == []
    assert loading_trays(status) == set()


@pytest.mark.parametrize(
    "extra",
    [
        {"exists": False},  # the presence bit says no spool: it wins
        {"exists": None},  # no presence bit: the state alone does not tell
        {"state": 0},  # no SPOOL bit
        {"tray_type": "PLA"},  # a type: `seen_trays` reads it
    ],
)
def test_an_untyped_tray_needs_the_bit_and_a_loaded_state(extra: dict[str, object]) -> None:
    assert untyped_trays(_native_status(_untyped(**extra))) == []


def test_an_untyped_tray_with_an_rfid_key_keeps_its_keys() -> None:
    """#8669: a third-party chip, or a Bambu tag whose type the printer has not read yet.
    The tray holds a spool, so it is untyped with its keys, so a spool bound to its tag
    holds it. It has no ``remain``, and the paths that need a material leave it out."""
    status = _native_status(_untyped(tray_uuid=UUID_A, tag_uid="0102030405060708", remain=40))
    (seen,) = untyped_trays(status)
    assert (seen.tray_uuid, seen.tag_uid) == (UUID_A, "0102030405060708")
    assert seen.material == "" and seen.remain is None
    assert seen_trays(status) == [] and loaded_trays(status, 1, "Garage") == []


def test_an_untyped_tray_keeps_a_colour_set_on_the_printer() -> None:
    (seen,) = untyped_trays(_native_status(_untyped(tray_color="FF0000FF")))
    assert (seen.colour, seen.rgba) == ("#FF0000", "#FF0000FF")


def test_only_eight_zeros_is_no_colour_on_an_untyped_tray() -> None:
    """``00000000`` is "no colour set"; a six-digit ``000000`` is black."""
    (seen,) = untyped_trays(_native_status(_untyped(tray_color="000000")))
    assert (seen.colour, seen.rgba) == ("#000000", "#000000FF")
    (unset,) = untyped_trays(_native_status(_untyped(tray_color="#00000000")))
    assert unset.colour is None and unset.rgba is None


def test_an_untyped_tray_that_feeds_is_loading() -> None:
    """With the bit set, an untyped tray between SPOOL and STEADY is no news either."""
    assert loading_trays(_native_status(_untyped(state=5))) == {(0, 1)}
    assert loading_trays(_native_status(_untyped(state=5, exists=None))) == set()


# --- #6885: the measured H2C trays ---------------------------------------------------


def _h2c_trays() -> list[SpoolOption]:
    """The trays of prod's H2C that #6885 names (read in the print dialog for
    ``library:1000001627`` on 2026-11-21): PLA in the AMS units, grey PETG in HT-A."""
    return [
        _loaded(-1, 0, 2, colour="#C12E1F", rgba="#C12E1FFF"),  # AMS-A slot 3, Bambu Red
        _loaded(-2, 2, 0, colour="#00B1B7", rgba="#00B1B7FF"),  # AMS-C slot 1, Turquoise
        _loaded(-3, 1, 3, colour="#000080", rgba="#000080FF"),  # AMS-B slot 4, Navy Blue
        _loaded(-4, 128, 0, material="PETG", colour="#A7AEB2", rgba="#A7AEB2FF"),  # HT-A
    ]


def test_a_close_colour_in_another_material_is_suggested_rather_than_nothing() -> None:
    """#6885: the file's one filament is grey PLA ``#A7AEB2``. No PLA tray is close, and
    HT-A holds a PETG of exactly that grey. The slot opened empty; HT-A is suggested now."""
    slot = SlotNeed(slot_id=1, material="PLA", colour="#A7AEB2")
    assert suggest([slot], _h2c_trays(), printer_id=1) == [SlotChoice(slot_id=1, spool_id=-4)]


def test_a_close_colour_in_the_files_material_still_wins() -> None:
    trays = [*_h2c_trays(), _loaded(-5, 3, 0, colour="#A0A8AC", rgba="#A0A8ACFF")]
    slot = SlotNeed(slot_id=1, material="PLA", colour="#A7AEB2")
    assert suggest([slot], trays, printer_id=1) == [SlotChoice(slot_id=1, spool_id=-5)]


def test_a_slot_with_no_close_colour_takes_the_nearest_loaded_tray_of_its_material() -> None:
    """No tray is close to a green: the nearest loaded PLA, not an empty slot."""
    slot = SlotNeed(slot_id=1, material="PLA", colour="#3F8E43")
    assert suggest([slot], _h2c_trays(), printer_id=1) == [SlotChoice(slot_id=1, spool_id=-2)]


def test_a_later_slot_takes_a_free_tray_before_it_shares_one() -> None:
    slots = [
        SlotNeed(slot_id=1, material="PLA", colour="#A7AEB2"),
        SlotNeed(slot_id=2, material="PLA", colour="#A7AEB2"),
    ]
    chosen = suggest(slots, _h2c_trays(), printer_id=1)
    assert chosen[0] == SlotChoice(slot_id=1, spool_id=-4)
    assert chosen[1].spool_id != -4


def test_nothing_loaded_in_this_printer_leaves_the_slot_for_the_user() -> None:
    """The fallback takes loaded trays only: a shelf spool of another material and colour
    needs a reload as well as a second look."""
    shelf = [SpoolOption(spool_id=7, material="PETG", colour="#00FF00")]
    slot = SlotNeed(slot_id=1, material="PLA", colour="#A7AEB2")
    assert suggest([slot], shelf, printer_id=1) == []


@pytest.mark.parametrize(
    ("colour", "words"),
    [
        # #6885: Bambu Lab Turquoise read "grey", DEEPLEE Navy Blue read "purple".
        ("#00B1B7", {"teal", "turquoise"}),
        ("#000080", {"navy"}),
        ("#C12E1F", {"red"}),
        ("#A7AEB2", {"grey", "light grey"}),
        ("#0000FF", {"blue"}),
    ],
)
def test_a_colour_word_is_the_nearest_of_enough_words(colour: str, words: set[str]) -> None:
    assert colour_word(colour) in words
