"""#9457: Bambu Studio's text for an HMS code, by the printer's type.

The fixture tables are entries copied from Bambu Studio v02.09.02.62's
`resources/hms/hms_en_31B.json` (the H2C) and `hms_en_093.json`, trimmed to the codes below."""

from __future__ import annotations

from pathlib import Path

from scadbuddy.bambuddy.printers_now import HmsNote, PrinterNow, PrintersNow, with_hms_texts
from scadbuddy.printers.hms_text import HmsEntry, HmsTexts, module_of, severity_word

TABLES = Path(__file__).resolve().parents[1] / "fixtures" / "hms_tables"
H2C = "31B00A000000001"
HEATBED = "The heatbed temperature is abnormal; the sensor may have an open circuit."


def test_a_code_reads_its_text_from_the_printer_types_table() -> None:
    texts = HmsTexts(TABLES)
    assert texts.lookup(H2C, "0300010000010007") == HmsEntry(HEATBED)
    assert texts.lookup(H2C, "0300_0100_0001_0007") == HmsEntry(HEATBED)
    assert texts.lookup(H2C, "hms_0300_0100_0001_0007") == HmsEntry(HEATBED)
    # A print error is an 8-digit code of the same table.
    spaghetti = texts.lookup(H2C, "0C008042")
    assert spaghetti is not None and spaghetti.text and "spaghetti" in spaghetti.text


def test_each_type_reads_its_own_text_for_one_code() -> None:
    texts = HmsTexts(TABLES)
    h2c, x1 = texts.lookup(H2C, "0C00020000010001"), texts.lookup("09300A0", "0C00020000010001")
    assert h2c is not None and x1 is not None
    assert h2c.text != x1.text


def test_a_listed_code_with_no_text_is_listed_with_none() -> None:
    assert HmsTexts(TABLES).lookup(H2C, "0500060000020005") == HmsEntry(None)


def test_an_unknown_code_or_type_has_no_entry() -> None:
    texts = HmsTexts(TABLES)
    assert texts.lookup(H2C, "0700220000020025") is None
    assert texts.lookup("22E00A0", "0300010000010007") is None
    assert texts.lookup("bambuddy-2", "0300010000010007") is None
    assert texts.lookup("", "0300010000010007") is None


def test_a_table_that_is_not_json_answers_no_code(tmp_path: Path) -> None:
    (tmp_path / "hms").mkdir()
    (tmp_path / "hms" / "hms_en_31B.json").write_text("{nope")
    assert HmsTexts(tmp_path).lookup(H2C, "0300010000010007") is None


def test_module_and_severity_in_words() -> None:
    assert module_of("0700220000020025") == "AMS"
    assert module_of("0500_0600_0002_0005") == "Mainboard"
    assert module_of("0C008042") is None
    assert module_of("1200220000020025") is None
    assert (severity_word(2), severity_word(3), severity_word(9), severity_word(None)) == (
        "serious",
        "common",
        None,
        None,
    )


def test_the_strip_takes_bambu_studios_text_only_where_bambuddy_gave_none() -> None:
    card = PrinterNow(
        id="p1",
        path="native",
        printer_id=None,
        name="H2C",
        activity="paused",
        hms=[
            HmsNote(code="0300010000010007", description_source=None),
            HmsNote(
                code="0C008042", description="Spaghetti detected", description_source="bambuddy"
            ),
            HmsNote(code="0500060000020005"),
            HmsNote(code="0700220000020025"),
        ],
    )
    other = card.model_copy(update={"id": "p2"})

    now = with_hms_texts(PrintersNow(printers=[card, other]), {"p1": H2C}, HmsTexts(TABLES))

    shown = [
        (note.description, note.description_source, note.listed, note.table)
        for note in now.printers[0].hms
    ]
    assert shown == [
        (HEATBED, "bambu_studio", True, True),
        ("Spaghetti detected", "bambuddy", True, True),
        (None, None, True, True),
        (None, None, False, True),
    ]
    # A card whose row has no serial keeps its notes as they were.
    assert now.printers[1].hms == card.hms


def test_a_printer_type_with_no_table_says_no_table_was_read(tmp_path: Path) -> None:
    """#10952: a type Bambu ships no table for, a serial with no type and a profile tree
    with no `hms/` all leave ``table`` false, so the page does not call the code unknown."""
    texts = HmsTexts(TABLES)
    assert texts.has_table(H2C)
    assert not texts.has_table("22E00A0")
    assert not texts.has_table("bambuddy-2")
    assert not HmsTexts(tmp_path).has_table(H2C)
    card = PrinterNow(
        id="p1",
        path="native",
        printer_id=None,
        name="P2S",
        activity="paused",
        hms=[HmsNote(code="0300010000010007")],
    )
    for serial, root in (("22E00A0", TABLES), ("bambuddy-2", TABLES), (H2C, tmp_path)):
        now = with_hms_texts(PrintersNow(printers=[card]), {"p1": serial}, HmsTexts(root))
        note = now.printers[0].hms[0]
        assert (note.listed, note.table, note.description) == (False, False, None)
