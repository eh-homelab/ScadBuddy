"""#7143 Task 2: capture records the trays no spool holds, and makes a spool for an RFID tray."""

from __future__ import annotations

import logging
from datetime import timedelta
from types import SimpleNamespace
from typing import Any, cast
from uuid import UUID

import pytest

from scadbuddy.filament import bambuddy_pull, capture, prints
from scadbuddy.filament.catalog import CatalogStore
from scadbuddy.filament.inventory import FilamentInventory
from scadbuddy.filament.models import Material, SpoolTypeCreate, TypePreset
from scadbuddy.filament.spools import FilamentSpoolStore
from scadbuddy.filament.types import SpoolTypeStore
from scadbuddy.filament.unknown_resolve import ResolveInput, resolve_unknown_tray
from scadbuddy.filament.unknown_tray_rows import UnknownTrayRow, rows_on
from scadbuddy.printers.reports import PrinterReportStore
from tests.conftest import PgPool
from tests.filament.test_capture import (
    T0,
    U1,
    _events,
    _link,
    _printer,
    _report,
    _row,
    _spool,
    _tray,
    _tray_place,
    _write_report,
)

pytestmark = pytest.mark.requires_postgres


def _advance(pool: PgPool, pid: str, report: dict[str, Any], at: Any = T0) -> None:
    with pool.connection() as conn, conn.transaction():
        PrinterReportStore(pool).advance_in(conn, pid, report, at)


def _rows(pool: PgPool, pid: str) -> list[UnknownTrayRow]:
    with pool.connection() as conn:
        return rows_on(conn, UUID(pid))


def _material(pool: PgPool) -> UUID:
    return next(
        r.id
        for r in CatalogStore(pool).list("materials")
        if isinstance(r, Material) and r.name == "PLA"
    )


def _type(pool: PgPool, code: str, rgba: str = "#FF0000FF", preset: str | None = None) -> UUID:
    store = SpoolTypeStore(pool)
    made = store.create(
        SpoolTypeCreate(code=code, material_id=_material(pool), rgba=rgba, label_weight_g=1000)
    )
    if preset is not None:
        row = TypePreset(
            type_id=made.id,
            printer_model="H2C",
            nozzle_diameter="0.4",
            slicer_filament=preset,
            slicer_filament_name=None,
        )
        store.set_presets(made.id, [row], actor="t")
    return made.id


def _spools(pool: PgPool) -> list[dict[str, Any]]:
    with pool.connection() as conn:
        return [
            dict(r)
            for r in conn.execute(
                "SELECT id, type_id, material_id, rgba, location_id FROM filament_spools"
                " ORDER BY number"
            ).fetchall()
        ]


def test_an_untagged_tray_with_no_holder_gets_a_row(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _report(_tray(2)))
    (row,) = _rows(pg_pool, pid)
    assert (row.ams_id, row.tray_id) == (0, 2)
    assert row.material == "PLA" and row.colour_rgba == "#FF0000FF" and row.remain_pct is None


def test_a_linked_tray_gets_no_row(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    _link(pg_pool, pid, _spool(pg_pool))
    _advance(pg_pool, pid, _report(_tray(1)))
    assert _rows(pg_pool, pid) == []


def test_emptying_the_tray_clears_its_row(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _report(_tray(2)))
    assert len(_rows(pg_pool, pid)) == 1
    _advance(
        pg_pool,
        pid,
        _report(_tray(2, tray_type="", state=0)),
        T0 + timedelta(minutes=1),
    )
    assert _rows(pg_pool, pid) == []


def test_a_loading_tray_keeps_its_row(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _report(_tray(2)))
    (before,) = _rows(pg_pool, pid)
    _advance(pg_pool, pid, _report(_tray(2, state=5)), T0 + timedelta(minutes=1))
    (after,) = _rows(pg_pool, pid)
    assert after.id == before.id


def test_a_unit_the_report_omits_keeps_its_rows(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _report(_tray(2)))
    _advance(pg_pool, pid, _report(_tray(1), unit="1"), T0 + timedelta(minutes=1))
    rows = [(r.ams_id, r.tray_id) for r in _rows(pg_pool, pid)]
    assert (0, 2) in rows


def test_a_tray_that_flips_known_and_back_gets_a_new_row(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _report(_tray(1)))
    (first,) = _rows(pg_pool, pid)
    _link(pg_pool, pid, _spool(pg_pool))
    # `link` deletes the row itself.
    assert _rows(pg_pool, pid) == []
    FilamentInventory(pg_pool).unlink(UUID(pid), 0, 1, actor="t")
    t2 = T0 + timedelta(minutes=2)
    _advance(pg_pool, pid, _report(_tray(1, tray_color="00FF00FF")), t2)
    (second,) = _rows(pg_pool, pid)
    assert second.id != first.id and second.first_seen_at == t2


def test_an_external_holder_gets_no_row(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    report = {"vt_tray": {"id": "254", "tray_type": "PLA", "tray_color": "FF0000FF", "state": 11}}
    _advance(pg_pool, pid, report)
    assert _rows(pg_pool, pid) == []


def test_an_rfid_tray_gets_a_spool_of_the_matching_type(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    kind = _type(pg_pool, "RED", preset="GFA00")
    _advance(pg_pool, pid, _report(_tray(1, U1, tray_info_idx="GFA00", remain=80)))
    (spool,) = _spools(pg_pool)
    assert spool["type_id"] == kind
    assert spool["location_id"] == _tray_place(pg_pool, pid)
    with pg_pool.connection() as conn:
        binding = conn.execute(
            "SELECT 1 FROM filament_tag_bindings b JOIN filament_tags t ON t.id = b.tag_id"
            " WHERE b.spool_id = %s AND b.unbound_at IS NULL AND t.tray_uuid = %s",
            (spool["id"], U1),
        ).fetchone()
    assert binding is not None
    kinds = [e.kind for e in _events(pg_pool, spool["id"])]
    for wanted in ("created", "tag_bound", "loaded", "moved", "ams_reading"):
        assert wanted in kinds
    (created,) = _events(pg_pool, spool["id"], "created")
    assert created.data["by"] == capture.RFID_MADE
    (reading,) = _events(pg_pool, spool["id"], "ams_reading")
    assert reading.data["remain_pct"] == 80
    assert _rows(pg_pool, pid) == []


def test_an_rfid_tray_with_no_type_gets_a_typeless_spool(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _report(_tray(1, U1)))
    (spool,) = _spools(pg_pool)
    assert spool["type_id"] is None
    assert spool["material_id"] == _material(pg_pool)
    assert spool["rgba"] == "#FF0000FF"


def test_an_archived_spools_tag_goes_to_the_new_spool(pg_pool: PgPool) -> None:
    old = _spool(pg_pool, tray_uuid=U1)
    from scadbuddy.filament.spools import FilamentSpoolStore

    FilamentSpoolStore(pg_pool).archive(old, True, actor="t")
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _report(_tray(1, U1)))
    spools = _spools(pg_pool)
    assert len(spools) == 2
    new = spools[1]["id"]
    with pg_pool.connection() as conn:
        open_ = conn.execute(
            "SELECT spool_id FROM filament_tag_bindings WHERE unbound_at IS NULL"
        ).fetchall()
        closed = conn.execute(
            "SELECT reason FROM filament_tag_bindings WHERE spool_id = %s"
            " AND unbound_at IS NOT NULL",
            (old,),
        ).fetchall()
    assert [r["spool_id"] for r in open_] == [new]
    # `archive` closed the old binding, so the new spool took a free tag.
    assert [r["reason"] for r in closed] == ["archived"]


def test_the_pull_links_the_bb_spool_to_the_rfid_spool(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _report(_tray(1, U1)))
    (spool,) = _spools(pg_pool)
    with pg_pool.connection() as conn:
        found = bambuddy_pull._holder(conn, {"tag_uid": None, "tray_uuid": U1}, 7)
    assert found == (spool["id"], False)


def test_no_ams_kind_still_writes_the_rows(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_location_kinds SET archived_at = now() WHERE ams")
    _advance(pg_pool, pid, _report(_tray(1, U1), _tray(2)))
    assert [(r.ams_id, r.tray_id) for r in _rows(pg_pool, pid)] == [(0, 1), (0, 2)]
    assert _spools(pg_pool) == []


def test_a_busy_tray_lock_writes_no_row(pg_pool: PgPool) -> None:
    pid, reports = _printer(pg_pool)
    key = f"filament_tray:{pid}:0:2"
    with pg_pool.connection() as other:
        other.execute("SELECT pg_advisory_lock(hashtext(%s))", (key,))
        try:
            _advance(pg_pool, pid, _report(_tray(2)))
        finally:
            other.execute("SELECT pg_advisory_unlock(hashtext(%s))", (key,))
    assert _rows(pg_pool, pid) == []
    assert reports.get(pid) is not None
    # With the lock free, the next changed report writes the row.
    _advance(pg_pool, pid, _report(_tray(2, tray_color="00FF00FF")), T0 + timedelta(minutes=1))
    assert len(_rows(pg_pool, pid)) == 1


def test_a_busy_tray_lock_leaves_the_row_on_clear(pg_pool: PgPool) -> None:
    """D11: a link or a resolve that holds the tray's lock is settling the row, so capture
    does not delete it; the next report does."""
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _report(_tray(2)))
    (row,) = _rows(pg_pool, pid)
    key = f"filament_tray:{pid}:0:2"
    with pg_pool.connection() as other:
        other.execute("SELECT pg_advisory_lock(hashtext(%s))", (key,))
        try:
            empty = _report(_tray(2, tray_type="", state=0))
            _advance(pg_pool, pid, empty, T0 + timedelta(minutes=1))
        finally:
            other.execute("SELECT pg_advisory_unlock(hashtext(%s))", (key,))
    assert [r.id for r in _rows(pg_pool, pid)] == [row.id]
    again = _report(_tray(2, tray_type="", state=0, tray_color="00000000"))
    _advance(pg_pool, pid, again, T0 + timedelta(minutes=2))
    assert _rows(pg_pool, pid) == []


def test_a_locked_tag_makes_no_spool_and_waits_for_the_next_report(pg_pool: PgPool) -> None:
    """A bind locks the tag before its spools; capture holds spools, so it skips a locked
    tag row instead of waiting on it (no deadlock)."""
    from scadbuddy.filament.spools import FilamentSpoolStore

    FilamentSpoolStore(pg_pool).archive(_spool(pg_pool, tray_uuid=U1), True, actor="t")
    pid, _ = _printer(pg_pool)
    with pg_pool.connection() as holder, holder.transaction():
        holder.execute("SELECT id FROM filament_tags WHERE tray_uuid = %s FOR UPDATE", (U1,))
        _advance(pg_pool, pid, _report(_tray(1, U1)))
    assert len(_spools(pg_pool)) == 1 and _rows(pg_pool, pid) == []
    _advance(pg_pool, pid, _report(_tray(1, U1, remain=50)), T0 + timedelta(minutes=1))
    assert len(_spools(pg_pool)) == 2


def test_a_failing_unknown_step_still_writes_the_report(
    pg_pool: PgPool, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    pid, reports = _printer(pg_pool)

    def boom(*_: Any, **__: Any) -> None:
        raise RuntimeError("secret")

    monkeypatch.setattr(capture, "note_unknown", boom)
    with caplog.at_level(logging.WARNING):
        _advance(pg_pool, pid, _report(_tray(2)))
    assert reports.get(pid) is not None
    (record,) = [r for r in caplog.records if r.message == prints.FILAMENT_CAPTURE_FAILED]
    assert record.__dict__["what"] == "unknown_trays"
    assert "secret" not in caplog.text


def test_the_backstop_writes_a_row_the_watch_missed(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    _write_report(pg_pool, pid, _report(_tray(2)), T0)
    capture.reconcile_all(pg_pool, [pid], now=T0 + timedelta(seconds=1))
    assert len(_rows(pg_pool, pid)) == 1


def test_an_out_of_range_remain_is_dropped_from_the_row(pg_pool: PgPool) -> None:
    """A ``remain`` over 100 is no percent (`note_on` takes 0 to 100): the row keeps none.
    With no AMS kind the RFID tray falls back to a row, which carries the reading."""
    pid, _ = _printer(pg_pool)
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_location_kinds SET archived_at = now() WHERE ams")
    _advance(pg_pool, pid, _report(_tray(1, U1, remain=150)))
    (row,) = _rows(pg_pool, pid)
    assert row.remain_pct is None


def test_match_tray_prefers_the_preset_of_the_trays_idx(pg_pool: PgPool) -> None:
    older = _type(pg_pool, "OLD")
    newer = _type(pg_pool, "NEW", preset="GFA00")
    with pg_pool.connection() as conn:
        found = SpoolTypeStore.match_tray(conn, "PLA", "#FF0000FF", "GFA00")
        plain = SpoolTypeStore.match_tray(conn, "PLA", "#FF0000FF", None)
        other = SpoolTypeStore.match_tray(conn, "PLA", "#00FF00FF", "GFA00")
    assert found is not None and found.id == newer
    assert plain is not None and plain.id == older
    assert other is None


def test_a_folded_uid_finds_its_tag_and_a_locked_one_waits(pg_pool: PgPool) -> None:
    """Review of #8161: an AMS report of a tag's second UID (`filament_tag_uids`, #8148)
    finds that tag for the guard too, so a locked tag is skipped, never waited on, and the
    next report binds the tag it found, with no new tag."""
    from scadbuddy.filament.spools import FilamentSpoolStore

    old = _spool(pg_pool, tray_uuid=U1)
    FilamentSpoolStore(pg_pool).archive(old, True, actor="t")
    second = "DC999BE300000100"
    with pg_pool.connection() as conn:
        tag = conn.execute("SELECT id FROM filament_tags WHERE tray_uuid = %s", (U1,)).fetchone()
        assert tag is not None
        conn.execute(
            "INSERT INTO filament_tag_uids (uid, tag_id, source) VALUES (%s, %s, 'app')",
            (second, tag["id"]),
        )
    pid, _ = _printer(pg_pool)
    with pg_pool.connection() as holder, holder.transaction():
        holder.execute("SELECT id FROM filament_tags WHERE id = %s FOR UPDATE", (tag["id"],))
        _advance(pg_pool, pid, _report(_tray(1, tag_uid=second)))
    assert len(_spools(pg_pool)) == 1 and _rows(pg_pool, pid) == []
    _advance(pg_pool, pid, _report(_tray(1, tag_uid=second, remain=50)), T0 + timedelta(minutes=1))
    spools = _spools(pg_pool)
    assert len(spools) == 2
    with pg_pool.connection() as conn:
        tags = conn.execute("SELECT count(*) AS n FROM filament_tags").fetchone()
        bound = conn.execute(
            "SELECT tag_id FROM filament_tag_bindings WHERE spool_id = %s AND unbound_at IS NULL",
            (spools[1]["id"],),
        ).fetchone()
    assert tags is not None and tags["n"] == 1
    assert bound is not None and bound["tag_id"] == tag["id"]


# --- #8661: a loaded tray that nobody set a type for --------------------------------

ZERO_UUID, ZERO_UID = "0" * 32, "0" * 16


def _untyped_report(bits: str = "1ffff", **tray: Any) -> dict[str, Any]:
    """#8661's report shape (prod's H2C, 2026-11-28): AMS 2 slot 2 holds an untagged spool
    with no type set, ``tray_color`` ``00000000``, state 11, zero keys, its bit set."""
    slot = {
        "id": "1",
        "tray_type": "",
        "tray_color": "00000000",
        "state": 11,
        "tray_uuid": ZERO_UUID,
        "tag_uid": ZERO_UID,
    } | tray
    return {"ams": {"ams": [{"id": "2", "tray": [slot]}], "tray_exist_bits": bits}}


def test_a_loaded_tray_with_no_type_gets_a_row(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _untyped_report())
    (row,) = _rows(pg_pool, pid)
    assert (row.ams_id, row.tray_id) == (2, 1)
    assert row.material == "" and row.colour_rgba is None and row.remain_pct is None
    assert row.tray_uuid is None and row.tag_uid is None
    assert _tray_place(pg_pool, pid, 2, 1) is not None
    assert _spools(pg_pool) == []


def test_a_bit_that_says_empty_wins_over_a_stale_type(pg_pool: PgPool) -> None:
    """Bambuddy #2670: the AMS echoes a stale ``tray_type`` after the spool is pulled. Bit 9
    (AMS 2 slot 2) is clear, so the tray is empty, typed or not."""
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _untyped_report("1fdff", tray_type="PLA", tray_color="FF0000FF"))
    assert _rows(pg_pool, pid) == []
    _advance(pg_pool, pid, _untyped_report("1fdff"), T0 + timedelta(minutes=1))
    assert _rows(pg_pool, pid) == []


def test_a_type_set_later_updates_the_same_row(pg_pool: PgPool) -> None:
    """D1: the row is a version of the tray, so a new material moves ``seen_at`` and keeps
    the row."""
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _untyped_report())
    (before,) = _rows(pg_pool, pid)
    t1 = T0 + timedelta(minutes=1)
    _advance(pg_pool, pid, _untyped_report(tray_type="PLA", tray_color="FF0000FF"), t1)
    (after,) = _rows(pg_pool, pid)
    assert after.id == before.id and after.first_seen_at == before.first_seen_at
    assert after.material == "PLA" and after.colour_rgba == "#FF0000FF" and after.seen_at == t1


def test_an_emptied_untyped_tray_loses_its_row(pg_pool: PgPool) -> None:
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _untyped_report())
    assert len(_rows(pg_pool, pid)) == 1
    _advance(pg_pool, pid, _untyped_report("1fdff", state=10), T0 + timedelta(minutes=1))
    assert _rows(pg_pool, pid) == []


def _resolve_untyped(pool: PgPool, pid: str) -> UUID:
    """#8661's untyped tray, noted and then resolved to a new spool."""
    _advance(pool, pid, _untyped_report())
    (row,) = _rows(pool, pid)
    spool = _spool(pool)
    filament = SimpleNamespace(inventory=FilamentInventory(pool), spools=FilamentSpoolStore(pool))
    body = ResolveInput(
        tray_id=row.id, spool_id=spool, net_weight_g=900, seen_at=row.seen_at, actor="t"
    )
    resolve_unknown_tray(cast(Any, filament), pool, body)
    assert _rows(pool, pid) == []
    assert _row(pool, spool)["tray_fingerprint"] == "|"
    return spool


def test_a_spool_linked_to_an_untyped_tray_stays_in_it(pg_pool: PgPool) -> None:
    """The resolve takes a row with no material and places the spool by the tray's
    fingerprint. A later report that changes the tray but not what it shows finds the
    spool there: no unload, and no new row."""
    pid, _ = _printer(pg_pool)
    spool = _resolve_untyped(pg_pool, pid)
    _advance(pg_pool, pid, _untyped_report(remain=-1), T0 + timedelta(minutes=1))
    assert _rows(pg_pool, pid) == []
    assert _events(pg_pool, spool, "unloaded") == []
    assert _row(pg_pool, spool)["location_id"] == _tray_place(pg_pool, pid, 2, 1)


def test_a_type_set_on_a_resolved_untyped_tray_keeps_its_spool(pg_pool: PgPool) -> None:
    """The owner sets PLA and a colour on the tray after the resolve. The spool placed with
    no material still holds the tray: no unload, no new row, and it takes the new
    fingerprint."""
    pid, _ = _printer(pg_pool)
    spool = _resolve_untyped(pg_pool, pid)
    typed = _untyped_report(tray_type="PLA", tray_color="FF0000FF")
    _advance(pg_pool, pid, typed, T0 + timedelta(minutes=1))
    assert _rows(pg_pool, pid) == []
    assert _events(pg_pool, spool, "unloaded") == []
    row = _row(pg_pool, spool)
    assert row["location_id"] == _tray_place(pg_pool, pid, 2, 1)
    assert row["tray_fingerprint"] == "PLA|#FF0000FF"


def test_a_link_held_tray_whose_fingerprint_matches_is_not_stored_again(
    pg_pool: PgPool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Only a spool that matched by its no-material fingerprint takes the new one. After
    that, the exact match makes no fingerprint write."""
    pid, _ = _printer(pg_pool)
    _resolve_untyped(pg_pool, pid)
    typed = _untyped_report(tray_type="PLA", tray_color="FF0000FF")
    _advance(pg_pool, pid, typed, T0 + timedelta(minutes=1))
    calls: list[UUID] = []
    real = FilamentInventory.place_on

    def counted(conn: Any, spool: UUID, *a: Any, **k: Any) -> Any:
        calls.append(spool)
        return real(conn, spool, *a, **k)

    monkeypatch.setattr(FilamentInventory, "place_on", staticmethod(counted))
    _advance(pg_pool, pid, typed, T0 + timedelta(minutes=2))
    assert calls == []


def test_an_empty_report_before_the_type_unloads_the_untyped_spool(pg_pool: PgPool) -> None:
    """A report that shows the tray empty unloads the spool, so a spool swapped in with a
    type set is a new unknown tray, not the old spool."""
    pid, _ = _printer(pg_pool)
    spool = _resolve_untyped(pg_pool, pid)
    _advance(pg_pool, pid, _untyped_report("1fdff", state=10), T0 + timedelta(minutes=1))
    assert len(_events(pg_pool, spool, "unloaded")) == 1
    typed = _untyped_report(tray_type="PLA", tray_color="FF0000FF")
    _advance(pg_pool, pid, typed, T0 + timedelta(minutes=2))
    (row,) = _rows(pg_pool, pid)
    assert row.material == "PLA" and row.colour_rgba == "#FF0000FF"
    assert _row(pg_pool, spool)["location_id"] != _tray_place(pg_pool, pid, 2, 1)


def test_an_untyped_tray_that_changes_colour_is_asked_again(pg_pool: PgPool) -> None:
    """The fallback needs a material: a tray that still has no type but now shows another
    colour can be another untagged spool, so the old spool leaves and a new row asks."""
    pid, _ = _printer(pg_pool)
    spool = _resolve_untyped(pg_pool, pid)
    _advance(pg_pool, pid, _untyped_report(tray_color="00FF00FF"), T0 + timedelta(minutes=1))
    assert len(_events(pg_pool, spool, "unloaded")) == 1
    (row,) = _rows(pg_pool, pid)
    assert row.material == "" and row.colour_rgba == "#00FF00FF"


# --- #8669: an untyped tray with an RFID key -----------------------------------------

UID_A = "0102030405060708"


def _materials(pool: PgPool) -> list[str]:
    return [r.name for r in CatalogStore(pool).list("materials") if isinstance(r, Material)]


def test_a_bound_tag_holds_its_untyped_tray(pg_pool: PgPool) -> None:
    """A spool bound to the tag the tray reports holds the tray, though the tray shows no
    type: it loads by its tag, and no row asks about it. A report that shows the type
    later keeps it there."""
    spool = _spool(pg_pool, tray_uuid=U1)
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _untyped_report(tray_uuid=U1))
    assert _row(pg_pool, spool)["location_id"] == _tray_place(pg_pool, pid, 2, 1)
    (loaded,) = _events(pg_pool, spool, "loaded")
    assert loaded.data["by"] == "tag"
    assert _rows(pg_pool, pid) == []
    typed = _untyped_report(tray_type="PLA", tray_color="FF0000FF", tray_uuid=U1)
    _advance(pg_pool, pid, typed, T0 + timedelta(minutes=1))
    assert _events(pg_pool, spool, "unloaded") == []
    assert [s["id"] for s in _spools(pg_pool)] == [spool]
    assert _rows(pg_pool, pid) == []


def test_a_bound_tag_whose_type_goes_blank_stays_in_its_tray(pg_pool: PgPool) -> None:
    """Before #8669, a report that showed the tray's tag but no type read the tray as
    empty, so the spool was unloaded."""
    spool = _spool(pg_pool, tray_uuid=U1)
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _untyped_report(tray_type="PLA", tray_color="FF0000FF", tray_uuid=U1))
    place = _tray_place(pg_pool, pid, 2, 1)
    assert place is not None and _row(pg_pool, spool)["location_id"] == place
    _advance(pg_pool, pid, _untyped_report(tray_uuid=U1), T0 + timedelta(minutes=1))
    assert _events(pg_pool, spool, "unloaded") == []
    assert _row(pg_pool, spool)["location_id"] == place
    assert _rows(pg_pool, pid) == []


def test_an_unbound_tag_on_an_untyped_tray_gets_a_row_and_no_spool(pg_pool: PgPool) -> None:
    """No spool holds the tag, and a spool made from the tray would have no material. So
    the tray gets a row with its keys and no material, as an untyped tray does (#8661).
    No spool is made, and no blank material."""
    pid, _ = _printer(pg_pool)
    before = _materials(pg_pool)
    _advance(pg_pool, pid, _untyped_report(tray_uuid=U1, tag_uid=UID_A))
    (row,) = _rows(pg_pool, pid)
    assert (row.ams_id, row.tray_id, row.material) == (2, 1, "")
    assert (row.tray_uuid, row.tag_uid) == (U1, UID_A)
    assert _tray_place(pg_pool, pid, 2, 1) is not None
    assert _spools(pg_pool) == []
    assert _materials(pg_pool) == before


def test_a_type_that_arrives_later_takes_the_tag_path(pg_pool: PgPool) -> None:
    """A Bambu tag whose type the printer has not read yet: the first report gets a row.
    The next report shows the type, so capture makes the tag's spool, as for any RFID
    tray, and clears the row. A later report with no type keeps that one spool."""
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _untyped_report(tray_uuid=U1))
    assert len(_rows(pg_pool, pid)) == 1
    typed = _untyped_report(tray_type="PLA", tray_color="FF0000FF", tray_uuid=U1)
    _advance(pg_pool, pid, typed, T0 + timedelta(minutes=1))
    assert _rows(pg_pool, pid) == []
    (spool,) = _spools(pg_pool)
    assert spool["material_id"] == _material(pg_pool) and spool["rgba"] == "#FF0000FF"
    assert spool["location_id"] == _tray_place(pg_pool, pid, 2, 1)
    (created,) = _events(pg_pool, spool["id"], "created")
    assert created.data["by"] == capture.RFID_MADE
    _advance(pg_pool, pid, _untyped_report(tray_uuid=U1), T0 + timedelta(minutes=2))
    assert [s["id"] for s in _spools(pg_pool)] == [spool["id"]]
    assert _events(pg_pool, spool["id"], "unloaded") == []
    assert _rows(pg_pool, pid) == []


def test_a_keyed_untyped_tray_resolved_binds_its_tag_and_keeps_the_spool(pg_pool: PgPool) -> None:
    """An unbound tag on an untyped tray gets a row. Resolving it links the chosen spool
    and binds the tag to it. A later report of the tray with a type and the same tag keeps
    that spool: no second spool, no unload, no row."""
    pid, _ = _printer(pg_pool)
    _advance(pg_pool, pid, _untyped_report(tray_uuid=U1, tag_uid=UID_A))
    (row,) = _rows(pg_pool, pid)
    spool = _spool(pg_pool)
    filament = SimpleNamespace(
        inventory=FilamentInventory(pg_pool), spools=FilamentSpoolStore(pg_pool)
    )
    body = ResolveInput(
        tray_id=row.id, spool_id=spool, net_weight_g=900, seen_at=row.seen_at, actor="t"
    )
    resolve_unknown_tray(cast(Any, filament), pg_pool, body)
    assert _rows(pg_pool, pid) == []
    place = _tray_place(pg_pool, pid, 2, 1)
    assert place is not None and _row(pg_pool, spool)["location_id"] == place
    with pg_pool.connection() as conn:
        bound = conn.execute(
            "SELECT b.spool_id FROM filament_tag_bindings b JOIN filament_tags t"
            " ON t.id = b.tag_id WHERE t.tray_uuid = %s AND b.unbound_at IS NULL",
            (U1,),
        ).fetchall()
    assert [b["spool_id"] for b in bound] == [spool]
    typed = _untyped_report(tray_type="PLA", tray_color="FF0000FF", tray_uuid=U1, tag_uid=UID_A)
    _advance(pg_pool, pid, typed, T0 + timedelta(minutes=1))
    assert [s["id"] for s in _spools(pg_pool)] == [spool]
    assert _events(pg_pool, spool, "unloaded") == []
    assert _row(pg_pool, spool)["location_id"] == place
    assert _rows(pg_pool, pid) == []
