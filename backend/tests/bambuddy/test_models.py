"""Bambuddy's ``Printer`` carries its serial and address (#3823, plan 2026-10-16
printer-identity, Task 1): what links a Bambuddy printer to the registry by serial."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest

from scadbuddy.api.settings import BambuddyTargets, ConnectionTest
from scadbuddy.bambuddy.choices import ChoicesView
from scadbuddy.bambuddy.models import (
    Archive,
    ArchiveRun,
    BambuddyModel,
    Printer,
    PrinterFile,
    QueueItem,
    QueueItemCreate,
)
from tests.bambuddy.conftest import recording


def test_printer_parses_serial_and_address() -> None:
    rows = recording("printers.json")
    printer = Printer.model_validate({**rows[0], "serial_number": "01P00A000000001"})
    assert printer.serial_number == "01P00A000000001"
    assert printer.ip_address == rows[0]["ip_address"]
    # The recording's redaction (``REDACTED-SERIAL``) is no serial (M6): withheld.
    assert Printer.model_validate(rows[0]).serial_number is None


def test_one_printer_route_parses_the_same_fields() -> None:
    body = recording("printer.json")
    printer = Printer.model_validate(body)
    assert printer.serial_number == "REDACTED"
    assert printer.ip_address == body["ip_address"]


def test_printer_without_serial_is_not_linkable() -> None:
    for withheld in ("", "   ", None):
        printer = Printer.model_validate({"id": 3, "name": "x", "serial_number": withheld})
        assert printer.serial_number is None
    assert Printer.model_validate({"id": 3, "name": "x"}).serial_number is None


def test_a_serial_never_reaches_the_repr() -> None:
    printer = Printer.model_validate({"id": 3, "name": "x", "serial_number": "01P00A000000001"})
    assert "01P00A000000001" not in repr(printer)


def test_the_serial_and_address_are_never_serialised() -> None:
    """Security review of Task 1: read server-side only. Every response model that
    embeds a `Printer` dumps it without them."""
    printer = Printer.model_validate(
        {**recording("printers.json")[0], "serial_number": "01P00A000000001"}
    )
    assert printer.serial_number and printer.ip_address
    assert "serial_number" not in printer.model_dump()
    assert "ip_address" not in printer.model_dump()
    for view in (
        ConnectionTest(ok=True, detail="ok", printers=[printer]),
        BambuddyTargets(printers=[printer]),
        ChoicesView.model_construct(printers=[printer]),
    ):
        text = view.model_dump_json()
        assert "01P00A000000001" not in text and "10.0.0.1" not in text


def test_a_serial_is_upper_cased_and_anything_else_is_withheld() -> None:
    """#4186 M6: a serial names the MQTT topics, so only `[0-9A-Z]{8,32}` is one."""
    assert (
        Printer.model_validate(
            {"id": 1, "name": "x", "serial_number": " 01p00a000000001 "}
        ).serial_number
        == "01P00A000000001"
    )
    for bad in ("01P00A/#", "01P+0000000", "short", "x" * 33, "REDACTED-SERIAL"):
        assert (
            Printer.model_validate({"id": 1, "name": "x", "serial_number": bad}).serial_number
            is None
        )


#: Bambuddy writes its times naive, in UTC: an archive's start as
#: ``2026-11-28T16:40:57.990768`` (#8654, measured on prod 2026-11-28).
NAIVE = "2026-11-28T16:40:57.990768"
AWARE = datetime(2026, 11, 28, 16, 40, 57, 990768, tzinfo=UTC)


@pytest.mark.parametrize(
    ("model", "body", "fields"),
    [
        (Archive, {"id": 1}, ("started_at", "completed_at", "created_at")),
        (ArchiveRun, {"id": 1, "status": "completed"}, ("started_at", "completed_at")),
        (QueueItem, {"id": 1}, ("started_at", "completed_at", "scheduled_time", "created_at")),
        (PrinterFile, {"name": "a", "path": "/a"}, ("mtime",)),
    ],
)
def test_a_naive_bambuddy_time_reads_as_utc(
    model: type[BambuddyModel], body: dict[str, object], fields: tuple[str, ...]
) -> None:
    """#8654: a naive time on the wire made the browser read a UTC time as local."""
    row = model.model_validate({**body, **dict.fromkeys(fields, NAIVE)})
    dumped = row.model_dump(mode="json")
    for field in fields:
        assert getattr(row, field) == AWARE, field
        assert dumped[field] == "2026-11-28T16:40:57.990768Z", field


def test_every_bambuddy_model_reads_a_naive_time_as_utc() -> None:
    """The rule is the base model's, so a time field added later is UTC too, and an
    aware time keeps its instant."""

    class Later(BambuddyModel):
        at: datetime
        maybe: datetime | None = None

    row = Later.model_validate({"at": NAIVE, "maybe": "2026-11-28T11:40:57.990768-05:00"})
    assert row.at == AWARE and row.at.tzinfo is UTC
    assert row.maybe == AWARE
    assert Later.model_validate({"at": NAIVE}).maybe is None


def test_a_queue_item_sends_its_time_naive_utc_as_bambuddy_stores_it() -> None:
    """The one outbound time (#8654 review): Bambuddy's column is naive UTC, so an aware
    time, in any zone, goes out as that instant in UTC with no offset."""
    item = QueueItemCreate.model_validate({"scheduled_time": "2026-11-28T11:40:57.990768-05:00"})
    body = item.model_dump(mode="json", exclude_none=True)
    assert body["scheduled_time"] == "2026-11-28T16:40:57.990768"
    assert "scheduled_time" not in QueueItemCreate().model_dump(mode="json", exclude_none=True)
