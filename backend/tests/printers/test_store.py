"""The printer registry's store (#3823, plan 2026-10-16-printer-identity-native-path,
Task 2): one row per serial, the Bambuddy and LAN links, and the access code sealed so
only its own row opens it."""

from __future__ import annotations

import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import UTC, datetime
from typing import Any

import psycopg
import pytest
from psycopg.types.json import Jsonb
from psycopg_pool import PoolTimeout
from pydantic import ValidationError

from scadbuddy.core.secrets import SealError
from scadbuddy.orders.models import Actor
from scadbuddy.printers import store as store_module
from scadbuddy.printers.models import (
    ACCESS_CODE_MAX_LENGTH,
    LanLink,
    PrinterCreate,
    PrinterPatch,
    model_from_serial,
)
from scadbuddy.printers.reports import PrinterReportStore
from scadbuddy.printers.store import (
    PRINTER_REFERENCES,
    BambuddyLinkTakenError,
    KekMissingError,
    NoAccessCodeError,
    PrinterDeleteConflictError,
    PrinterNotFoundError,
    PrinterPlaceNameClashError,
    PrinterPlacesReferencedError,
    PrinterReference,
    PrinterStore,
    SerialTakenError,
    SerialUnknownError,
)
from tests.conftest import PgPool
from tests.printers.conftest import RecordingBus
from tests.support.printers import MERGED_BY

pytestmark = pytest.mark.requires_postgres

SERIAL = "01P00A000000001"
CODE = "12345678"
CERT = "ab" * 32


def test_create_and_lookup_by_serial(printers: PrinterStore) -> None:
    row = printers.create(PrinterCreate(serial=SERIAL, name="H2C", model="H2C"))
    assert row.preferred_path == "auto" and not row.has_access_code
    assert printers.by_serial(SERIAL) == row
    assert printers.get(row.id) == row
    assert printers.get("nope") is None
    assert [r.id for r in printers.list()] == [row.id]


def test_a_bounded_get_gives_up_on_a_locked_read(printers: PrinterStore, pg_conninfo: str) -> None:
    """#6037: the print watcher's nudge reads the row with a bound, so a read Postgres
    holds (here behind a table lock) ends with ``QueryCanceled`` and frees its thread."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="H2C"))
    with psycopg.connect(pg_conninfo) as holder, holder.transaction():
        holder.execute("LOCK TABLE printers IN ACCESS EXCLUSIVE MODE")
        started = time.monotonic()
        with pytest.raises(psycopg.errors.QueryCanceled):
            printers.get(row.id, timeout=0.2)
        assert time.monotonic() - started < 5
    assert printers.get(row.id, timeout=1.0) == row


def test_a_bounded_get_gives_up_on_a_full_pool(printers: PrinterStore) -> None:
    """#6037: when every connection of the store's pool is out, a bounded read ends with
    ``PoolTimeout`` instead of waiting for one."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="H2C"))
    with ExitStack() as held:
        for _ in range(printers.pool.max_size):
            held.enter_context(printers.pool.connection())
        started = time.monotonic()
        with pytest.raises(PoolTimeout):
            printers.get(row.id, timeout=0.2)
        assert time.monotonic() - started < 5
    assert printers.get(row.id, timeout=1.0) == row


def test_list_is_by_name(printers: PrinterStore) -> None:
    printers.create(PrinterCreate(serial="01P00A000000002", name="B"))
    printers.create(PrinterCreate(serial="01P00A000000003", name="A"))
    assert [r.name for r in printers.list()] == ["A", "B"]


def test_duplicate_serial_refused(printers: PrinterStore) -> None:
    first = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with pytest.raises(SerialTakenError) as raised:
        printers.create(PrinterCreate(serial=SERIAL, name="B"))
    assert raised.value.existing_id == first.id


def test_a_serial_is_upper_case_digits_and_letters() -> None:
    for bad in ("short", "01p00a000000001", "01P00A-00000001", "bambuddy-4"):
        with pytest.raises(ValidationError):
            PrinterCreate(serial=bad, name="x")


def test_patch_renames_and_sets_the_path(printers: PrinterStore) -> None:
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    patched = printers.patch(row.id, PrinterPatch(preferred_path="native"))
    assert (patched.name, patched.preferred_path) == ("A", "native")
    assert printers.patch(row.id, PrinterPatch(name="B")).preferred_path == "native"
    with pytest.raises(PrinterNotFoundError):
        printers.patch("nope", PrinterPatch(name="B"))


def test_patch_camera_recording(printers: PrinterStore) -> None:
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    assert row.camera_recording is True
    off = printers.patch(row.id, PrinterPatch(camera_recording=False))
    assert off.camera_recording is False
    assert printers.get(row.id) == off
    assert printers.patch(row.id, PrinterPatch(name="B")).camera_recording is False
    assert printers.patch(row.id, PrinterPatch(camera_recording=True)).camera_recording is True


def test_lan_link_seals_and_opens(printers_with_kek: PrinterStore, pg_pool: PgPool) -> None:
    pid = printers_with_kek.create(PrinterCreate(serial=SERIAL, name="A")).id
    row = printers_with_kek.link_lan(
        pid, LanLink(host="10.0.0.9", access_code=CODE), cert_sha256=CERT
    )
    assert row.has_access_code and row.lan_host == "10.0.0.9" and row.lan_cert_sha256 == CERT
    assert CODE not in repr(row) and CODE not in row.model_dump_json()
    assert printers_with_kek.open_access_code(pid) == CODE
    with pg_pool.connection() as conn:
        stored = conn.execute("SELECT * FROM printers WHERE id = %s", (pid,)).fetchone()
    assert stored is not None
    assert CODE.encode() not in bytes(stored["access_code_sealed"])


def test_a_lan_link_repr_hides_the_code() -> None:
    assert CODE not in repr(LanLink(host="h", access_code=CODE))


@pytest.mark.parametrize("code", ["1234567x", "abc123", "12345678901234", "a b-C_d"])
def test_a_lan_link_takes_the_code_as_typed(code: str) -> None:
    """#4434: the printer decides whether a code is right, not a format."""
    assert LanLink(host="h", access_code=code).access_code == code


def test_a_lan_link_takes_a_code_of_the_whole_bound() -> None:
    assert LanLink(host="h", access_code="x" * ACCESS_CODE_MAX_LENGTH).access_code


@pytest.mark.parametrize(
    "code",
    ["", "x" * (ACCESS_CODE_MAX_LENGTH + 1), "1234\r\n5678", "12\x0034", "12\x7f34", "\taB3"],
)
def test_a_lan_link_refuses_an_empty_unbounded_or_control_code(code: str) -> None:
    with pytest.raises(ValidationError):
        LanLink(host="h", access_code=code)


def test_lan_link_without_kek_refused(printers: PrinterStore) -> None:
    pid = printers.create(PrinterCreate(serial=SERIAL, name="A")).id
    with pytest.raises(KekMissingError):
        printers.link_lan(pid, LanLink(host="10.0.0.9", access_code=CODE), cert_sha256=CERT)
    with pytest.raises(KekMissingError):
        printers.open_access_code(pid)


def test_no_code_until_linked(printers_with_kek: PrinterStore) -> None:
    pid = printers_with_kek.create(PrinterCreate(serial=SERIAL, name="A")).id
    with pytest.raises(NoAccessCodeError):
        printers_with_kek.open_access_code(pid)


def test_opened_code_bound_to_row(printers_with_kek: PrinterStore, pg_pool: PgPool) -> None:
    a = printers_with_kek.create(PrinterCreate(serial=SERIAL, name="A")).id
    b = printers_with_kek.create(PrinterCreate(serial="01P00A000000002", name="B")).id
    printers_with_kek.link_lan(a, LanLink(host="10.0.0.9", access_code=CODE), cert_sha256=CERT)
    with pg_pool.connection() as conn:
        conn.execute(
            "UPDATE printers SET (access_code_sealed, access_code_dek_sealed, access_code_kek_id)"
            " = (SELECT access_code_sealed, access_code_dek_sealed, access_code_kek_id"
            " FROM printers WHERE id = %s) WHERE id = %s",
            (a, b),
        )
    with pytest.raises(SealError) as raised:
        printers_with_kek.open_access_code(b)
    assert CODE not in str(raised.value)


def test_unlink_lan_forgets_the_code(printers_with_kek: PrinterStore) -> None:
    pid = printers_with_kek.create(PrinterCreate(serial=SERIAL, name="A")).id
    printers_with_kek.link_lan(pid, LanLink(host="10.0.0.9", access_code=CODE), cert_sha256=CERT)
    row = printers_with_kek.unlink_lan(pid)
    assert (row.lan_host, row.lan_cert_sha256, row.has_access_code) == (None, None, False)
    with pytest.raises(NoAccessCodeError):
        printers_with_kek.open_access_code(pid)


def test_a_synthetic_serial_takes_no_lan_link(printers_with_kek: PrinterStore) -> None:
    row = printers_with_kek.ensure_bambuddy(4, serial=None, name="H2C", model="H2C", by=MERGED_BY)
    with pytest.raises(SerialUnknownError):
        printers_with_kek.link_lan(
            row.id, LanLink(host="10.0.0.9", access_code=CODE), cert_sha256=CERT
        )


def test_ensure_bambuddy_is_idempotent_and_adopts_serial(printers: PrinterStore) -> None:
    a = printers.ensure_bambuddy(4, serial=None, name="H2C", model="H2C", by=MERGED_BY)
    assert a.serial == "bambuddy-4" and a.preferred_path == "bambuddy"
    assert (
        printers.ensure_bambuddy(4, serial=None, name="H2C", model="H2C", by=MERGED_BY).id == a.id
    )
    b = printers.ensure_bambuddy(4, serial=SERIAL, name="H2C", model="H2C", by=MERGED_BY)
    assert a.id == b.id and b.serial == SERIAL
    assert len(printers.list()) == 1


def test_ensure_bambuddy_links_the_row_holding_the_serial(printers: PrinterStore) -> None:
    mine = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))
    row = printers.ensure_bambuddy(4, serial=SERIAL, name="H2C", model="H2C", by=MERGED_BY)
    assert row.id == mine.id and row.bambuddy_printer_id == 4 and row.name == "Mine"


def test_a_synthetic_row_gives_way_to_the_row_holding_the_serial(printers: PrinterStore) -> None:
    printers.ensure_bambuddy(4, serial=None, name="H2C", model="H2C", by=MERGED_BY)
    mine = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))
    row = printers.ensure_bambuddy(4, serial=SERIAL, name="H2C", model="H2C", by=MERGED_BY)
    assert row.id == mine.id and row.bambuddy_printer_id == 4
    assert [r.id for r in printers.list()] == [mine.id]


def test_a_re_added_printer_gets_a_row_of_its_own(printers: PrinterStore) -> None:
    first = printers.ensure_bambuddy(1, serial=SERIAL, name="Old", model="H2C", by=MERGED_BY)
    second = printers.ensure_bambuddy(2, serial=SERIAL, name="New", model="H2C", by=MERGED_BY)
    assert first.id != second.id and second.serial == "bambuddy-2"
    assert printers.by_bambuddy_id(1) == first


def test_concurrent_ensures_make_one_row(printers: PrinterStore) -> None:
    with ThreadPoolExecutor(4) as pool:
        rows = list(
            pool.map(
                lambda _: printers.ensure_bambuddy(
                    7, serial=SERIAL, name="x", model=None, by=MERGED_BY
                ),
                range(8),
            )
        )
    assert len({row.id for row in rows}) == 1


def test_link_bambuddy_refuses_a_taken_id(printers: PrinterStore) -> None:
    a = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    b = printers.create(PrinterCreate(serial="01P00A000000002", name="B"))
    printers.link_bambuddy(a.id, 3, by=MERGED_BY)
    assert printers.link_bambuddy(a.id, 3, by=MERGED_BY).bambuddy_printer_id == 3
    with pytest.raises(BambuddyLinkTakenError) as raised:
        printers.link_bambuddy(b.id, 3, by=MERGED_BY)
    assert raised.value.existing_id == a.id
    with pytest.raises(BambuddyLinkTakenError) as again:
        printers.link_bambuddy(a.id, 5, by=MERGED_BY)
    assert again.value.existing_id == a.id


def test_link_bambuddy_takes_over_a_synthetic_row(printers: PrinterStore) -> None:
    synthetic = printers.ensure_bambuddy(3, serial=None, name="H2C", model=None, by=MERGED_BY)
    mine = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))
    assert printers.link_bambuddy(mine.id, 3, by=MERGED_BY).bambuddy_printer_id == 3
    assert printers.get(synthetic.id) is None


def test_unlink_bambuddy(printers: PrinterStore) -> None:
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    printers.link_bambuddy(row.id, 3, by=MERGED_BY)
    assert printers.by_bambuddy_id(3) == printers.get(row.id)
    assert printers.unlink_bambuddy(row.id).bambuddy_printer_id is None
    assert printers.by_bambuddy_id(3) is None


def test_delete(printers: PrinterStore) -> None:
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    printers.delete(row.id)
    assert printers.get(row.id) is None
    with pytest.raises(PrinterNotFoundError):
        printers.delete(row.id)


def test_a_delete_moves_the_spools_out_of_the_printers_places(printers: PrinterStore) -> None:
    """#7143: the printer's places go with its row, so a spool in one would fail the
    delete on its foreign key. Capture puts a tagged tray's spool there at once. The
    delete moves it to no place first, with a ``moved`` event."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        place = conn.execute(
            "INSERT INTO filament_locations (name, kind_id, printer_id, ams_id, tray_id)"
            " VALUES ('A AMS-A slot 1', (SELECT id FROM filament_location_kinds LIMIT 1),"
            " %s, 0, 0) RETURNING id",
            (row.id,),
        ).fetchone()
        assert place is not None
        spool = conn.execute(
            "INSERT INTO filament_spools (location_id, material_id)"
            " VALUES (%s, (SELECT id FROM filament_materials LIMIT 1)) RETURNING id",
            (place["id"],),
        ).fetchone()
        assert spool is not None
    printers.delete(row.id)
    assert printers.get(row.id) is None
    with printers.pool.connection() as conn:
        after = conn.execute(
            "SELECT location_id FROM filament_spools WHERE id = %s", (spool["id"],)
        ).fetchone()
        moved = conn.execute(
            "SELECT actor, data FROM filament_spool_events WHERE spool_id = %s AND kind = 'moved'",
            (spool["id"],),
        ).fetchall()
    assert after is not None and after["location_id"] is None
    assert [(m["actor"], m["data"]["reason"]) for m in moved] == [
        ("system:printer-delete", "printer_deleted")
    ]


def _place(
    conn: psycopg.Connection[Any],
    name: str,
    *,
    parent: uuid.UUID | None = None,
    printer: str | None = None,
    root: bool = False,
    tray: int | None = None,
) -> uuid.UUID:
    """A place row; a printer's tray place (unit 0) when ``tray`` is given."""
    row = conn.execute(
        "INSERT INTO filament_locations"
        " (name, kind_id, parent_id, printer_id, printer_root, ams_id, tray_id)"
        " VALUES (%s, (SELECT id FROM filament_location_kinds LIMIT 1), %s, %s, %s, %s, %s)"
        " RETURNING id",
        (name, parent, printer, root, None if tray is None else 0, tray),
    ).fetchone()
    assert row is not None
    place: uuid.UUID = row["id"]
    return place


def _spool_in(conn: psycopg.Connection[Any], place: uuid.UUID) -> uuid.UUID:
    row = conn.execute(
        "INSERT INTO filament_spools (location_id, material_id)"
        " VALUES (%s, (SELECT id FROM filament_materials LIMIT 1)) RETURNING id",
        (place,),
    ).fetchone()
    assert row is not None
    spool: uuid.UUID = row["id"]
    return spool


def _row(conn: psycopg.Connection[Any], table: str, row_id: uuid.UUID) -> Any:
    found = conn.execute(f"SELECT * FROM {table} WHERE id = %s", (row_id,)).fetchone()
    assert found is not None
    return found


def test_a_delete_moves_a_child_place_under_the_printer_roots_parent(
    printers: PrinterStore,
) -> None:
    """#8177: a person's place under one of the printer's places would fail the delete on
    `filament_locations.parent_id`. It moves under the printer root's own parent, through
    the location store's write path, in the delete's transaction."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        room = _place(conn, "Room")
        root = _place(conn, "A", parent=room, printer=row.id, root=True)
        tray = _place(conn, "A AMS-A slot 1", parent=root, printer=row.id, tray=0)
        bin_ = _place(conn, "Bin", parent=tray)
        shelf = _place(conn, "Shelf", parent=root)
    printers.delete(row.id)
    assert printers.get(row.id) is None
    with printers.pool.connection() as conn:
        assert _row(conn, "filament_locations", bin_)["parent_id"] == room
        assert _row(conn, "filament_locations", shelf)["parent_id"] == room
        gone = conn.execute(
            "SELECT count(*) AS n FROM filament_locations WHERE id = ANY(%s)", ([root, tray],)
        ).fetchone()
    assert gone == {"n": 0}


def test_a_child_place_goes_to_no_parent_when_the_printer_root_has_none(
    printers: PrinterStore,
) -> None:
    """#8177: the printer root has no parent, so its child place goes to the top level."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        root = _place(conn, "A", printer=row.id, root=True)
        bin_ = _place(conn, "Bin", parent=root)
    printers.delete(row.id)
    with printers.pool.connection() as conn:
        assert _row(conn, "filament_locations", bin_)["parent_id"] is None


def test_a_delete_whose_child_place_would_clash_by_name_is_refused(
    printers: PrinterStore,
) -> None:
    """#8177: the move would put two unarchived places of one name under one parent
    (`filament_locations_name`). The delete is refused, naming the place, and writes
    nothing: the spool stays in its tray and the printer stays."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        _place(conn, "BIN")
        root = _place(conn, "A", printer=row.id, root=True)
        tray = _place(conn, "A AMS-A slot 1", parent=root, printer=row.id, tray=0)
        bin_ = _place(conn, "Bin", parent=tray)
        spool = _spool_in(conn, tray)
    with pytest.raises(PrinterPlaceNameClashError) as refused:
        printers.delete(row.id)
    assert refused.value.place_id == bin_ and refused.value.name == "Bin"
    assert str(bin_) in str(refused.value)
    assert printers.get(row.id) is not None
    with printers.pool.connection() as conn:
        assert _row(conn, "filament_locations", bin_)["parent_id"] == tray
        assert _row(conn, "filament_spools", spool)["location_id"] == tray
        events = conn.execute(
            "SELECT count(*) AS n FROM filament_spool_events WHERE spool_id = %s", (spool,)
        ).fetchone()
    assert events == {"n": 0}


def _item(conn: psycopg.Connection[Any], kind: str) -> uuid.UUID:
    row = conn.execute(
        "INSERT INTO items (kind_id, name) VALUES (%s, %s) RETURNING id", (kind, kind)
    ).fetchone()
    assert row is not None
    item: uuid.UUID = row["id"]
    return item


def _assert_refused_naming(
    printers: PrinterStore, printer_id: str, tray: uuid.UUID, kind: str, ref: uuid.UUID
) -> None:
    """The delete is refused, naming ``kind`` and ``ref``, and writes nothing: a spool in
    the tray stays there."""
    with printers.pool.connection() as conn:
        spool = _spool_in(conn, tray)
    with pytest.raises(PrinterPlacesReferencedError) as refused:
        printers.delete(printer_id)
    assert refused.value.references == [(kind, ref)]
    assert kind in str(refused.value) and str(ref) in str(refused.value)
    assert printers.get(printer_id) is not None
    with printers.pool.connection() as conn:
        assert _row(conn, "filament_spools", spool)["location_id"] == tray


def test_a_delete_is_refused_while_a_stock_lot_is_in_a_printers_place(
    printers: PrinterStore,
) -> None:
    """#8177: `stock_lots.location_id` has no move path that writes an event (the lot's
    patch sets it with none), so the delete is refused with the lot named."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        tray = _place(conn, "A AMS-A slot 1", printer=row.id, tray=0)
        lot = conn.execute(
            "INSERT INTO stock_lots (item_id, location_id, received_qty, on_hand,"
            " unit_cost_minor, origin, created_by) VALUES (%s, %s, 1, 1, 0, 'manual', '{}')"
            " RETURNING id",
            (_item(conn, "part"), tray),
        ).fetchone()
        assert lot is not None
    _assert_refused_naming(printers, row.id, tray, "stock_lots.location_id", lot["id"])


def test_a_delete_is_refused_while_a_stock_unit_is_in_a_printers_place(
    printers: PrinterStore,
) -> None:
    """#8177: `stock_units.location_id`, as the lot's: no move path writes an event."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        tray = _place(conn, "A AMS-A slot 1", printer=row.id, tray=0)
        unit = conn.execute(
            "INSERT INTO stock_units (item_id, location_id, cost_minor, origin, created_by)"
            " VALUES (%s, %s, 0, 'manual', '{}') RETURNING id",
            (_item(conn, "nozzle"), tray),
        ).fetchone()
        assert unit is not None
    _assert_refused_naming(printers, row.id, tray, "stock_units.location_id", unit["id"])


def test_a_delete_is_refused_while_a_stock_unit_is_one_of_the_printers_places(
    printers: PrinterStore,
) -> None:
    """#8177: `stock_units.location_ref_id` (a unit that is a place) has no write path at
    all yet, so the delete is refused with the unit named."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        tray = _place(conn, "A AMS-A slot 1", printer=row.id, tray=0)
        unit = conn.execute(
            "INSERT INTO stock_units (item_id, location_ref_id, cost_minor, origin, created_by)"
            " VALUES (%s, %s, 0, 'manual', '{}') RETURNING id",
            (_item(conn, "nozzle"), tray),
        ).fetchone()
        assert unit is not None
    _assert_refused_naming(printers, row.id, tray, "stock_units.location_ref_id", unit["id"])


def test_a_grandchild_place_keeps_its_parent(printers: PrinterStore) -> None:
    """#8177 review M2: only the place right under the printer's place moves; a place
    under that one stays under it."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        room = _place(conn, "Room")
        root = _place(conn, "A", parent=room, printer=row.id, root=True)
        tray = _place(conn, "A AMS-A slot 1", parent=root, printer=row.id, tray=0)
        bin_ = _place(conn, "Bin", parent=tray)
        inner = _place(conn, "Inner", parent=bin_)
    printers.delete(row.id)
    with printers.pool.connection() as conn:
        assert _row(conn, "filament_locations", bin_)["parent_id"] == room
        assert _row(conn, "filament_locations", inner)["parent_id"] == bin_


def test_another_printers_place_under_a_tray_moves_out_and_stays_its_printers(
    printers: PrinterStore,
) -> None:
    """#8177 review M2: a place of printer B under printer A's tray moves like a person's
    place, and B keeps it."""
    a = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    b = printers.create(PrinterCreate(serial="01P00A000000002", name="B"))
    with printers.pool.connection() as conn:
        room = _place(conn, "Room")
        root = _place(conn, "A", parent=room, printer=a.id, root=True)
        tray = _place(conn, "A AMS-A slot 1", parent=root, printer=a.id, tray=0)
        other = _place(conn, "B", parent=tray, printer=b.id, root=True)
    printers.delete(a.id)
    with printers.pool.connection() as conn:
        moved = _row(conn, "filament_locations", other)
    assert moved["parent_id"] == room and str(moved["printer_id"]) == b.id


def test_a_root_under_the_printers_own_place_climbs_past_it(printers: PrinterStore) -> None:
    """#8177 review M2: a person hung the printer's root under one of the printer's own
    places. The child goes to the first place above them that is not the printer's."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        room = _place(conn, "Room")
        unit = _place(conn, "A AMS-A", parent=room, printer=row.id)
        root = _place(conn, "A", parent=unit, printer=row.id, root=True)
        bin_ = _place(conn, "Bin", parent=root)
    printers.delete(row.id)
    with printers.pool.connection() as conn:
        assert _row(conn, "filament_locations", bin_)["parent_id"] == room


def test_a_printer_with_only_an_archived_root_puts_its_child_at_the_top(
    printers: PrinterStore,
) -> None:
    """#8177 review M2: with no unarchived root there is no place above it, so the child
    goes to the top level."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        room = _place(conn, "Room")
        root = _place(conn, "A", parent=room, printer=row.id, root=True)
        conn.execute("UPDATE filament_locations SET archived_at = now() WHERE id = %s", (root,))
        bin_ = _place(conn, "Bin", parent=root)
    printers.delete(row.id)
    with printers.pool.connection() as conn:
        assert _row(conn, "filament_locations", bin_)["parent_id"] is None


def test_a_child_whose_target_is_archived_goes_to_the_top(printers: PrinterStore) -> None:
    """#8177 review M6: the place above the printer's root is archived. An archived place
    is out of the tree, so the child goes to the top level, as a printer's unit with an
    archived parent counts as one with none (`LocationStore.ensure_ams_unit_on`)."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        room = _place(conn, "Room")
        root = _place(conn, "A", parent=room, printer=row.id, root=True)
        bin_ = _place(conn, "Bin", parent=root)
        conn.execute("UPDATE filament_locations SET archived_at = now() WHERE id = %s", (room,))
    printers.delete(row.id)
    with printers.pool.connection() as conn:
        assert _row(conn, "filament_locations", bin_)["parent_id"] is None


def test_two_child_places_of_one_name_refuse_the_delete_naming_both(
    printers: PrinterStore,
) -> None:
    """#8177 review M3: "Bin" under two trays would both move to one parent. No place of
    that name is there now, so the refusal names the two places, not one already there."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        root = _place(conn, "A", printer=row.id, root=True)
        one = _place(conn, "A AMS-A slot 1", parent=root, printer=row.id, tray=0)
        two = _place(conn, "A AMS-A slot 2", parent=root, printer=row.id, tray=1)
        first = _place(conn, "Bin", parent=one)
        second = _place(conn, "BIN", parent=two)
    with pytest.raises(PrinterPlaceNameClashError) as refused:
        printers.delete(row.id)
    lo, hi = sorted([first, second])
    assert refused.value.place_id == hi and refused.value.other_id == lo
    assert str(lo) in str(refused.value) and str(hi) in str(refused.value)
    assert "already" not in str(refused.value)
    assert printers.get(row.id) is not None


def test_a_spool_moved_into_a_printers_place_before_its_lock_moves_out_too(
    printers: PrinterStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#8177 review I2: a spool moves into the printer's tray after the delete moved the
    tray's spools out and before it locked the places. The delete moves it out again under
    the place lock, so the cascade never fails on `filament_spools.location_id`."""
    from scadbuddy.filament import locations

    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        tray = _place(conn, "A AMS-A slot 1", printer=row.id, tray=0)
        shelf = _place(conn, "Shelf")
        late = _spool_in(conn, shelf)
    real = locations.lock_printer_places_on

    def moved_in_first(conn: psycopg.Connection[Any], printer_id: uuid.UUID) -> None:
        locations.LocationStore(printers.pool).move(late, tray, actor="ann")
        real(conn, printer_id)

    monkeypatch.setattr(locations, "lock_printer_places_on", moved_in_first)
    printers.delete(row.id)
    assert printers.get(row.id) is None
    with printers.pool.connection() as conn:
        assert _row(conn, "filament_spools", late)["location_id"] is None


@pytest.mark.parametrize("with_row", [True, False], ids=["report", "no-report"])
def test_a_delete_waits_for_a_report_write_before_it_locks_a_spool_or_a_place(
    printers: PrinterStore, pg_conninfo: str, with_row: bool
) -> None:
    """#8177 review I1: the watch's write (`PrinterReportStore.advance_in`) takes the
    printer's report lock and its report row, then the spools, then the places. The delete
    takes them in that order too: while a write holds the report, the delete waits and
    holds no spool, no place and no place lock, so the write never waits on the delete.
    Without a report row the report lock alone stands for a write that would insert one."""
    from scadbuddy.printers.reports import REPORT_LOCK_CLASS

    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        root = _place(conn, "A", printer=row.id, root=True)
        tray = _place(conn, "A AMS-A slot 1", parent=root, printer=row.id, tray=0)
        spool = _spool_in(conn, tray)
        if with_row:
            conn.execute(
                "INSERT INTO printer_reports (printer_id, report, seen_at)"
                " VALUES (%s, '{}', now())",
                (row.id,),
            )
    with psycopg.connect(pg_conninfo) as holder, ThreadPoolExecutor(1) as ex:
        with holder.transaction():
            holder.execute(
                "SELECT pg_advisory_xact_lock(%s::integer, hashtext(%s))",
                (REPORT_LOCK_CLASS, row.id),
            )
            if with_row:
                holder.execute(
                    "SELECT 1 FROM printer_reports WHERE printer_id = %s FOR UPDATE", (row.id,)
                )
            done = ex.submit(printers.delete, row.id)
            _wait_until_blocked_by(printers, holder.info.backend_pid, done)
            # What the write takes next: none of it is the delete's yet.
            holder.execute(
                "SELECT 1 FROM filament_spools WHERE id = %s FOR UPDATE NOWAIT", (spool,)
            )
            holder.execute(
                "SELECT 1 FROM filament_locations WHERE printer_id = %s FOR UPDATE NOWAIT",
                (row.id,),
            )
            took = holder.execute(
                "SELECT pg_try_advisory_xact_lock(hashtext(%s))",
                (f"filament_printer_places:{row.id}",),
            ).fetchone()
            assert took is not None and took[0]
        done.result(timeout=30)
    assert printers.get(row.id) is None


def _wait_until_blocked_by(printers: PrinterStore, holder: int, done: Any) -> None:
    for _ in range(600):
        with printers.pool.connection() as conn:
            row = conn.execute(
                "SELECT count(*) AS n FROM pg_stat_activity WHERE %s = ANY(pg_blocking_pids(pid))",
                (holder,),
            ).fetchone()
        if row is not None and row["n"] > 0:
            return
        if done.done():
            done.result()
            raise AssertionError("the delete never waited on the report write")
        threading.Event().wait(0.05)
    raise AssertionError("the delete never waited on the report write")


def test_a_delete_that_deadlocks_is_a_typed_conflict(
    printers: PrinterStore, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """#8177 review I2 backstop: a deadlock during the delete ends it with
    `PrinterDeleteConflictError` (try again), never a raw database error, and is logged.
    Injected: no race makes one on demand. Nothing is written."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        tray = _place(conn, "A AMS-A slot 1", printer=row.id, tray=0)
        spool = _spool_in(conn, tray)

    def raises(*_: Any) -> list[Any]:
        raise psycopg.errors.DeadlockDetected("injected")

    monkeypatch.setattr(store_module, "_place_references", raises)
    with pytest.raises(PrinterDeleteConflictError) as refused:
        printers.delete(row.id)
    assert "try again" in str(refused.value)
    assert any("deadlock" in r.getMessage() for r in caplog.records)
    assert printers.get(row.id) is not None
    with printers.pool.connection() as conn:
        assert _row(conn, "filament_spools", spool)["location_id"] == tray


def test_a_row_that_reaches_a_printer_place_before_the_cascade_is_a_logged_conflict(
    printers: PrinterStore, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """#8177 re-review N1: a row the checks did not see (here the reference check finds none,
    as when a write lands between it and the cascade) fails the cascade's foreign key. That
    is a conflict, logged with the constraint's name. Nothing is written."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    with printers.pool.connection() as conn:
        tray = _place(conn, "A AMS-A slot 1", printer=row.id, tray=0)
        conn.execute(
            "INSERT INTO stock_lots (item_id, location_id, received_qty, on_hand,"
            " unit_cost_minor, origin, created_by) VALUES (%s, %s, 1, 1, 0, 'manual', '{}')",
            (_item(conn, "part"), tray),
        )
    monkeypatch.setattr(store_module, "_place_references", lambda *_: [])
    with pytest.raises(PrinterDeleteConflictError):
        printers.delete(row.id)
    assert any("stock_lots" in r.getMessage() for r in caplog.records)
    assert printers.get(row.id) is not None


def test_a_foreign_key_error_outside_the_cascade_is_not_a_conflict(
    printers: PrinterStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#8177 re-review N1: only the printer row's own DELETE maps a foreign key error to a
    conflict. One from another step is a bug, and it stays a database error (a 500)."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))

    def raises(*_: Any) -> list[Any]:
        raise psycopg.errors.ForeignKeyViolation("injected")

    monkeypatch.setattr(store_module, "_place_references", raises)
    with pytest.raises(psycopg.errors.ForeignKeyViolation):
        printers.delete(row.id)
    assert printers.get(row.id) is not None


# ── #4186 review ─────────────────────────────────────────────────────────────────────


def test_ids_are_uuids_and_a_malformed_id_is_not_found(printers: PrinterStore) -> None:
    """M1: `printers.id` is a uuid (spec §6.1)."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="A"))
    assert str(uuid.UUID(row.id)) == row.id
    assert printers.get("nope") is None
    with pytest.raises(PrinterNotFoundError):
        printers.delete("nope")


def test_every_reference_to_a_printer_is_merged(pg_pool: PgPool) -> None:
    """I7: every foreign key to `printers.id` is in `PRINTER_REFERENCES`, so a merge
    repoints it, but the stock's, which Go repoints. A table that names a printer without
    one (Task 8's activity attribution) must add itself too."""
    with pg_pool.connection() as conn:
        rows = conn.execute(
            "SELECT cl.relname AS t, a.attname AS c FROM pg_constraint co"
            " JOIN pg_class cl ON cl.oid = co.conrelid"
            " JOIN pg_attribute a ON a.attrelid = co.conrelid AND a.attnum = ANY(co.conkey)"
            " WHERE co.contype = 'f' AND co.confrelid = 'printers'::regclass"
        ).fetchall()
    fks = {(row["t"], row["c"]) for row in rows}
    assert fks
    listed = {
        (ref.table, ref.column) for ref in PRINTER_REFERENCES if isinstance(ref, PrinterReference)
    }
    # Go writes the stock rows: its `inventory.Repoint` moves a unit's printer before the
    # merge commits (`MergePrinter`, #6949 K1 Task 16; `tests/printers/test_merge_stock.py`).
    assert fks - {("stock_units", "printer_id")} <= listed


def test_a_synthetic_row_merges_into_the_row_holding_the_serial(
    printers: PrinterStore, pg_pool: PgPool, bus: RecordingBus
) -> None:
    """I7: the synthetic row's dependents move to the row that keeps the printer, and
    both ids are announced so a page drops the gone one."""
    synthetic = printers.ensure_bambuddy(4, serial=None, name="H2C", model="H2C", by=MERGED_BY)
    reports = PrinterReportStore(pg_pool)
    with pg_pool.connection() as conn:  # a synthetic row takes no LAN link; a report is
        conn.execute(  # the dependent at hand, written as a merge would find it
            "INSERT INTO printer_reports (printer_id, report, seen_at) VALUES (%s, '{}', now())",
            (synthetic.id,),
        )
    mine = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))
    bus.events.clear()

    kept = printers.ensure_bambuddy(4, serial=SERIAL, name="H2C", model="H2C", by=MERGED_BY)

    assert kept.id == mine.id and kept.bambuddy_printer_id == 4
    assert printers.get(synthetic.id) is None
    assert reports.get(mine.id) is not None and reports.get(synthetic.id) is None
    assert set(bus.changed()) == {synthetic.id, mine.id}


def test_a_merge_drops_the_gone_printers_override_slots_and_keeps_the_kept_ones(
    printers: PrinterStore, pg_pool: PgPool
) -> None:
    """#6264: a slot row is an attempt guard; the gone printer's are dropped, the kept
    printer's stay."""
    from scadbuddy.filament.catalog import CatalogStore
    from scadbuddy.filament.models import Material, SpoolCreate
    from scadbuddy.filament.spools import FilamentSpoolStore

    synthetic = printers.ensure_bambuddy(4, serial=None, name="H2C", model="H2C", by=MERGED_BY)
    mine = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))
    material = next(
        r.id
        for r in CatalogStore(pg_pool).list("materials")
        if isinstance(r, Material) and r.name == "PLA"
    )
    spool = FilamentSpoolStore(pg_pool).create(SpoolCreate(material_id=material), actor="ann").id
    with pg_pool.connection() as conn:
        for printer, tray in ((synthetic.id, 1), (mine.id, 2)):
            conn.execute(
                "INSERT INTO filament_override_slots (printer_id, ams_id, tray_id, spool_id)"
                " VALUES (%s, 0, %s, %s)",
                (printer, tray, spool),
            )

    printers.ensure_bambuddy(4, serial=SERIAL, name="H2C", model="H2C", by=MERGED_BY)

    with pg_pool.connection() as conn:
        rows = conn.execute("SELECT printer_id::text AS p, tray_id FROM filament_override_slots")
        assert [(r["p"], r["tray_id"]) for r in rows] == [(mine.id, 2)]


def _lan_import(conn: Any, printer_id: str, name: str, started: datetime) -> None:
    conn.execute(
        "INSERT INTO print_lan_imports (printer, printer_key, subtask_name, started_at,"
        " state, reason) VALUES (%s, %s, %s, %s, 'inbox', 'x')",
        (printer_id, printer_id, name, started),
    )


def test_a_merge_moves_a_lan_records_key_unless_the_kept_printer_has_the_job(
    printers: PrinterStore, pg_pool: PgPool
) -> None:
    """#6045: a LAN-only printer's print record is found by ``printer_key``. A merge moves
    the key with the row, so a job recorded again under the kept id finds it. A job the
    kept printer recorded too keeps its old key: the unique index takes a job once."""
    synthetic = printers.ensure_bambuddy(4, serial=None, name="H2C", model="H2C", by=MERGED_BY)
    mine = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))
    started = datetime(2026, 11, 11, 9, 0, tzinfo=UTC)
    with pg_pool.connection() as conn:
        _lan_import(conn, synthetic.id, "moves", started)
        _lan_import(conn, synthetic.id, "clash", started)
        _lan_import(conn, mine.id, "clash", started)

    printers.ensure_bambuddy(4, serial=SERIAL, name="H2C", model="H2C", by=MERGED_BY)

    with pg_pool.connection() as conn:
        rows = conn.execute(
            "SELECT subtask_name AS n, printer::text AS p, printer_key AS k"
            " FROM print_lan_imports ORDER BY id"
        ).fetchall()
    assert [(r["n"], r["p"], r["k"]) for r in rows] == [
        ("moves", mine.id, mine.id),
        ("clash", mine.id, synthetic.id),
        ("clash", mine.id, mine.id),
    ]


def test_a_merge_moves_one_key_of_two_gone_lan_records_of_one_job(
    printers: PrinterStore, pg_pool: PgPool
) -> None:
    """#6045: a gone printer may hold two rows of one job (an earlier merge left one with
    its old key). Only one moves to the kept key, the one keyed by the gone printer."""
    synthetic = printers.ensure_bambuddy(4, serial=None, name="H2C", model="H2C", by=MERGED_BY)
    mine = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))
    earlier = str(uuid.uuid4())
    started = datetime(2026, 11, 11, 9, 0, tzinfo=UTC)
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO print_lan_imports (printer, printer_key, subtask_name, started_at,"
            " state, reason) VALUES (%s, %s, 'job', %s, 'inbox', 'x')",
            (synthetic.id, earlier, started),
        )
        _lan_import(conn, synthetic.id, "job", started)

    printers.ensure_bambuddy(4, serial=SERIAL, name="H2C", model="H2C", by=MERGED_BY)

    with pg_pool.connection() as conn:
        keys = conn.execute("SELECT printer_key AS k FROM print_lan_imports ORDER BY id").fetchall()
    assert [r["k"] for r in keys] == [earlier, mine.id]


def test_a_merge_moves_a_lone_gone_lan_record_keyed_by_an_older_id(
    printers: PrinterStore, pg_pool: PgPool
) -> None:
    """#6049: a gone printer's row keyed by an older id (an earlier merge left it), of a
    job the kept printer has no row of, moves to the kept key."""
    synthetic = printers.ensure_bambuddy(4, serial=None, name="H2C", model="H2C", by=MERGED_BY)
    mine = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))
    earlier = str(uuid.uuid4())
    started = datetime(2026, 11, 11, 9, 0, tzinfo=UTC)
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO print_lan_imports (printer, printer_key, subtask_name, started_at,"
            " state, reason) VALUES (%s, %s, 'job', %s, 'inbox', 'x')",
            (synthetic.id, earlier, started),
        )

    printers.ensure_bambuddy(4, serial=SERIAL, name="H2C", model="H2C", by=MERGED_BY)

    with pg_pool.connection() as conn:
        rows = conn.execute(
            "SELECT printer::text AS p, printer_key AS k FROM print_lan_imports"
        ).fetchall()
    assert [(r["p"], r["k"]) for r in rows] == [(mine.id, mine.id)]


def test_a_merge_moves_the_runs_that_printed_on_the_gone_row(
    printers: PrinterStore, pg_pool: PgPool
) -> None:
    """#3823 Task 8: a run names its registry printer in ``print_runs.printer`` and in its
    activity row's ``printer`` facet; a merge repoints both, as it does every reference."""
    synthetic = printers.ensure_bambuddy(4, serial=None, name="H2C", model="H2C", by=MERGED_BY)
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO print_runs (id, output_id, idempotency_key, status, printer)"
            " VALUES ('r1', 'o', 'k', 'running', %s)",
            (synthetic.id,),
        )
        conn.execute(
            "INSERT INTO activity (id, kind, status, title, facets, source, source_id)"
            " VALUES ('print_run:r1', 'print_run', 'running', 'Print', %s, 'print_run', 'r1')",
            (Jsonb({"subject": "o", "printer": synthetic.id}),),
        )
    mine = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))

    printers.ensure_bambuddy(4, serial=SERIAL, name="H2C", model="H2C", by=MERGED_BY)

    with pg_pool.connection() as conn:
        run = conn.execute("SELECT printer::text AS p FROM print_runs WHERE id = 'r1'").fetchone()
        facets = conn.execute("SELECT facets FROM activity WHERE id = 'print_run:r1'").fetchone()
    assert run is not None and run["p"] == mine.id
    assert facets is not None and facets["facets"] == {"subject": "o", "printer": mine.id}


def test_deleting_a_printer_forgets_it_on_its_runs(printers: PrinterStore, pg_pool: PgPool) -> None:
    """#4442 M3: the run keeps no printer that is gone, nor does its activity facet."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO print_runs (id, output_id, idempotency_key, status, printer)"
            " VALUES ('r1', 'o', 'k', 'running', %s)",
            (row.id,),
        )
        conn.execute(
            "INSERT INTO activity (id, kind, status, title, facets, source, source_id)"
            " VALUES ('print_run:r1', 'print_run', 'running', 'Print', %s, 'print_run', 'r1')",
            (Jsonb({"subject": "o", "printer": row.id}),),
        )

    printers.delete(row.id)

    with pg_pool.connection() as conn:
        run = conn.execute("SELECT printer FROM print_runs WHERE id = 'r1'").fetchone()
        facets = conn.execute("SELECT facets FROM activity WHERE id = 'print_run:r1'").fetchone()
    assert run is not None and run["printer"] is None
    assert facets is not None and facets["facets"] == {"subject": "o"}


def test_link_bambuddy_takeover_merges_and_announces(
    printers: PrinterStore, bus: RecordingBus
) -> None:
    synthetic = printers.ensure_bambuddy(3, serial=None, name="H2C", model=None, by=MERGED_BY)
    mine = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))
    bus.events.clear()
    printers.link_bambuddy(mine.id, 3, by=MERGED_BY)
    assert set(bus.changed()) == {synthetic.id, mine.id}


def test_a_re_added_printer_moves_the_link_when_the_old_one_is_gone(
    printers: PrinterStore,
) -> None:
    """M7: Bambuddy lists the printer under a new id only; its row moves to it."""
    first = printers.ensure_bambuddy(1, serial=SERIAL, name="Old", model="H2C", by=MERGED_BY)
    moved = printers.ensure_bambuddy(
        2, serial=SERIAL, name="New", model="H2C", listed={2}, by=MERGED_BY
    )
    assert moved.id == first.id and moved.bambuddy_printer_id == 2
    assert [row.id for row in printers.list()] == [first.id]


def test_a_report_after_unlink_is_not_written(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    """M2: an attempt still running after the unlink writes nothing."""
    pid = printers_with_kek.create(PrinterCreate(serial=SERIAL, name="A")).id
    printers_with_kek.link_lan(pid, LanLink(host="10.0.0.9", access_code=CODE), cert_sha256=CERT)
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, {"mc_percent": 1}, datetime.now(UTC))
    printers_with_kek.unlink_lan(pid)
    reports.put(pid, {"mc_percent": 2}, datetime.now(UTC))
    assert reports.get(pid) is None


def test_ensure_takes_no_lock_when_nothing_changes(printers: PrinterStore, pg_pool: PgPool) -> None:
    """M13: a strip read for a known printer waits on no writer."""
    printers.ensure_bambuddy(4, serial=SERIAL, name="H2C", model=None, by=MERGED_BY)
    with pg_pool.connection() as conn, conn.transaction():
        conn.execute("SELECT pg_advisory_xact_lock(hashtextextended('scadbuddy:printers', 0))")
        with ThreadPoolExecutor(1) as pool:
            found = pool.submit(
                printers.ensure_bambuddy, 4, serial=SERIAL, name="H2C", model=None, by=MERGED_BY
            ).result(timeout=5)
    assert found.bambuddy_printer_id == 4


# ── #4186 re-review ──────────────────────────────────────────────────────────────────


def _two_rows(printers: PrinterStore) -> tuple[str, str]:
    synthetic = printers.ensure_bambuddy(4, serial=None, name="H2C", model="H2C", by=MERGED_BY)
    mine = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))
    return synthetic.id, mine.id


def test_a_repoint_hook_runs_inside_the_merge_transaction(
    printers: PrinterStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    """N2: a reference with a key of its own (an AMS tray place, #6261) registers a
    hook, called with the merge's connection while both rows still exist."""
    gone, kept = _two_rows(printers)
    calls: list[tuple[str, str, bool, bool]] = []

    def hook(conn: Any, merged: str, into: str, by: Actor) -> None:
        in_tx = conn.info.transaction_status == psycopg.pq.TransactionStatus.INTRANS
        both = conn.execute(
            "SELECT count(*) AS n FROM printers WHERE id IN (%s, %s)", (merged, into)
        ).fetchone()["n"]
        calls.append((merged, into, in_tx, both == 2))

    monkeypatch.setattr(store_module, "PRINTER_REFERENCES", (*PRINTER_REFERENCES, hook))
    printers.ensure_bambuddy(4, serial=SERIAL, name="H2C", model="H2C", by=MERGED_BY)
    assert calls == [(gone, kept, True, True)]


def test_a_failing_repoint_hook_undoes_the_merge(
    printers: PrinterStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    gone, kept = _two_rows(printers)

    def hook(conn: Any, merged: str, into: str, by: Actor) -> None:
        raise RuntimeError("conflict")

    monkeypatch.setattr(store_module, "PRINTER_REFERENCES", (*PRINTER_REFERENCES, hook))
    with pytest.raises(RuntimeError):
        printers.ensure_bambuddy(4, serial=SERIAL, name="H2C", model="H2C", by=MERGED_BY)
    assert printers.get(gone) is not None
    assert printers.require(kept).bambuddy_printer_id is None


def test_the_rows_remember_which_bambuddy_printers_were_active(printers: PrinterStore) -> None:
    """N4: what Bambuddy last listed as active, for when it is down."""
    a = printers.ensure_bambuddy(1, serial=None, name="A", model=None, by=MERGED_BY)
    b = printers.ensure_bambuddy(2, serial=None, name="B", model=None, by=MERGED_BY)
    printers.mark_bambuddy_active({1})
    assert printers.require(a.id).bambuddy_active is True
    assert printers.require(b.id).bambuddy_active is False
    printers.mark_bambuddy_active({1, 2})
    assert printers.require(b.id).bambuddy_active is True


def test_an_unlinked_serial_is_not_linked_again_by_ensure(printers: PrinterStore) -> None:
    """The unlink is remembered (`bambuddy_unlinked_id`): the Bambuddy printer gets its
    synthetic row instead, and a later link by the user clears the memory."""
    row = printers.create(PrinterCreate(serial=SERIAL, name="Mine"))
    printers.link_bambuddy(row.id, 1, by=MERGED_BY)
    printers.unlink_bambuddy(row.id)
    for _ in range(2):
        other = printers.ensure_bambuddy(1, serial=SERIAL, name="P1", model=None, by=MERGED_BY)
        assert other.id != row.id and other.serial == "bambuddy-1"
        assert printers.require(row.id).bambuddy_printer_id is None
    relinked = printers.link_bambuddy(row.id, 1, by=MERGED_BY)
    assert relinked.bambuddy_printer_id == 1 and relinked.bambuddy_unlinked_id is None
    assert printers.get(other.id) is None  # the synthetic row merged into it


def test_an_unlink_racing_an_ensure_stays_unlinked(printers: PrinterStore) -> None:
    for attempt in range(8):
        serial = f"01P00A00000010{attempt}"
        row = printers.create(PrinterCreate(serial=serial, name=f"R{attempt}"))
        printers.link_bambuddy(row.id, 100 + attempt, by=MERGED_BY)
        barrier = threading.Barrier(2)

        def unlink(row_id: str = row.id, barrier: threading.Barrier = barrier) -> None:
            barrier.wait()
            printers.unlink_bambuddy(row_id)

        def ensure(
            bid: int = 100 + attempt, serial: str = serial, barrier: threading.Barrier = barrier
        ) -> None:
            barrier.wait()
            printers.ensure_bambuddy(bid, serial=serial, name="P", model=None, by=MERGED_BY)

        with ThreadPoolExecutor(2) as pool:
            for done in [pool.submit(unlink), pool.submit(ensure)]:
                done.result(timeout=10)
        printers.ensure_bambuddy(100 + attempt, serial=serial, name="P", model=None, by=MERGED_BY)
        assert printers.require(row.id).bambuddy_printer_id is None


H3C_SERIAL = "32X00A000000000001"


@pytest.mark.parametrize(
    ("serial", "model"),
    [
        (H3C_SERIAL, "H3C"),
        ("31B00A000000001", "H2C"),
        ("00M00A000000001", "X1 Carbon"),
        ("ZZZ00A000000001", None),
        ("bambuddy-7", None),
    ],
)
def test_a_serial_names_its_model_by_bambu_studios_prefix(serial: str, model: str | None) -> None:
    """#10308: `resources/printers/N10.json` at v02.09.02.62 gives the H3C `sn_prefix`
    32X; a synthetic serial or an unknown prefix names none."""
    assert model_from_serial(serial) == model


def test_a_printer_made_without_a_model_takes_its_serials(printers: PrinterStore) -> None:
    """#10308: a printer added over the LAN only had no model, so no plate."""
    assert printers.create(PrinterCreate(serial=H3C_SERIAL, name="H3C")).model == "H3C"
    kept = printers.create(PrinterCreate(serial="31B00A000000001", name="B", model="Mine"))
    assert kept.model == "Mine"


def _clear_model(pg_pool: PgPool, printer_id: str) -> None:
    with pg_pool.connection() as conn:
        conn.execute("UPDATE printers SET model = NULL WHERE id = %s", (printer_id,))


def test_the_fill_gives_each_printer_with_no_model_its_serials(
    printers: PrinterStore, pg_pool: PgPool, bus: RecordingBus
) -> None:
    """#10308: the rows made before the serial named the model get it at the API's start;
    a model already set and a serial no prefix names are left alone."""
    h3c = printers.create(PrinterCreate(serial=H3C_SERIAL, name="H3C")).id
    unknown = printers.create(PrinterCreate(serial="ZZZ00A000000001", name="Z")).id
    set_ = printers.create(PrinterCreate(serial="31B00A000000001", name="B", model="H2C")).id
    _clear_model(pg_pool, h3c)
    bus.events.clear()
    assert printers.fill_models() == (h3c,)
    assert printers.require(h3c).model == "H3C"
    assert printers.require(unknown).model is None
    assert printers.require(set_).model == "H2C"
    assert bus.changed() == [h3c]
    assert printers.fill_models() == ()


def test_a_lan_link_fills_a_missing_model(printers_with_kek: PrinterStore, pg_pool: PgPool) -> None:
    """#10308: linking a printer over the LAN gives it its serial's model, and keeps one set."""
    pid = printers_with_kek.create(PrinterCreate(serial=H3C_SERIAL, name="H3C")).id
    _clear_model(pg_pool, pid)
    link = LanLink(host="10.0.0.9", access_code=CODE)
    assert printers_with_kek.link_lan(pid, link, cert_sha256=CERT).model == "H3C"
    other = printers_with_kek.create(
        PrinterCreate(serial="31B00A000000001", name="B", model="Mine")
    ).id
    link = LanLink(host="10.0.0.10", access_code=CODE)
    assert printers_with_kek.link_lan(other, link, cert_sha256=CERT).model == "Mine"
