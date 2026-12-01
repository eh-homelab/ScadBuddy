"""A report that changes nothing a reader reads writes nothing (#7389): `PrinterReportStore.
advance_in` answers it from the stored row, with no row written and so no commit to wait
for, until `REFRESH_EVERY` has passed since the last written report (``report_seen_at``,
which a touch leaves alone); then the report is written whole. The commit of a CRUD
write is a span of its own (`traced_transaction`)."""

from __future__ import annotations

import json
import threading
import time
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import psycopg
import pytest
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from scadbuddy.bambuddy.trays import tray_at
from scadbuddy.camera.models import rtsp_url
from scadbuddy.core.tracing import COMMIT_SPAN, span, traced_transaction
from scadbuddy.filament.capture import tray_projection
from scadbuddy.printers import run_hours
from scadbuddy.printers.ams_slots import nozzle_of
from scadbuddy.printers.lan_models import LanReport
from scadbuddy.printers.models import LanLink, PrinterCreate, PrinterRow
from scadbuddy.printers.reports import (
    REFRESH_EVERY,
    Advance,
    PrintEnd,
    PrinterReportStore,
    read_view,
)
from scadbuddy.printers.status import STALE_AFTER, ams_units, status_from_report
from scadbuddy.printers.store import PrinterStore
from tests.conftest import PgPool

pytestmark = pytest.mark.requires_postgres

JOB = "scadbuddy-0a1b2c3d-p1"
# Near the database's clock, so `stale`'s future tolerance never applies.
T0 = datetime.now(UTC).replace(microsecond=0) - timedelta(hours=1)


def _at(seconds: float) -> datetime:
    return T0 + timedelta(seconds=seconds)


def _report(state: str = "RUNNING", *, nozzle: float = 220.0, **more: Any) -> dict[str, Any]:
    return {
        "gcode_state": state,
        "subtask_name": JOB,
        "mc_percent": 10,
        "nozzle_temper": nozzle,
        "sequence_id": str(nozzle),
        "device": {
            "extruder": {"state": 32770, "info": [{"id": 0, "temp": nozzle}]},
            "bed": {"info": {"temp": 60}},
        },
        **more,
    }


def _linked(printers: PrinterStore) -> str:
    pid = printers.create(PrinterCreate(serial="01P00A000000001", name="H2C")).id
    printers.link_lan(pid, LanLink(host="10.0.0.9", access_code="12345678"), cert_sha256="ab" * 32)
    return pid


def _versions(pg_pool: PgPool, pid: str) -> tuple[str, str]:
    """The row versions of the report and its counter: a write makes new ones."""
    with pg_pool.connection() as conn:
        report = conn.execute(
            "SELECT xmin::text AS v FROM printer_reports WHERE printer_id = %s", (pid,)
        ).fetchone()
        counter = conn.execute(
            "SELECT xmin::text AS v FROM printer_run_hours WHERE printer = %s", (pid,)
        ).fetchone()
    assert report is not None and counter is not None
    return report["v"], counter["v"]


def test_the_refresh_keeps_every_reader_of_seen_at_right() -> None:
    assert REFRESH_EVERY * 3 <= STALE_AFTER
    assert REFRESH_EVERY * 3 <= run_hours.GAP_LIMIT


def test_the_read_view_leaves_out_what_no_reader_reads() -> None:
    assert read_view(_report(nozzle=220.0)) == read_view(_report(nozzle=221.5))
    assert read_view(_report()) != read_view(_report(mc_percent=11))
    assert read_view(_report()) != read_view(_report("PAUSE"))
    nozzle = {"info": [{"id": 0, "diameter": "0.4"}]}
    with_nozzle = _report()
    with_nozzle["device"] = {**with_nozzle["device"], "nozzle": nozzle}
    assert read_view(_report()) != read_view(with_nozzle)
    switched = _report()
    switched["device"] = {**switched["device"], "fila_switch": {"stat": 0}}
    assert read_view(_report()) != read_view(switched)
    assert read_view(_report()) != read_view(_report(ams={"ams": [{"id": "0", "temp": "25"}]}))
    # The camera relay reads the stored ``ipcam`` (#7328).
    camera_a = _report(ipcam={"rtsp_url": "rtsps://10.0.0.9:322/a"})
    assert read_view(camera_a) != read_view(_report(ipcam={"rtsp_url": "rtsps://10.0.0.8:322/a"}))
    # #7276: the AMS slot guard reads ``ams_status``, and load and unload each
    # extruder's ``snow``.
    assert read_view(_report(ams_status=0)) != read_view(_report(ams_status=0x100))
    loaded = _report()
    loaded["device"] = {
        **loaded["device"],
        "extruder": {
            "state": 32770,
            "info": [{"id": 0, "snow": 0x0001}, {"id": 1, "snow": 0xFFFF}],
        },
    }
    empty = _report()
    empty["device"] = {
        **empty["device"],
        "extruder": {
            "state": 32770,
            "info": [{"id": 0, "snow": 0xFFFF}, {"id": 1, "snow": 0xFFFF}],
        },
    }
    assert read_view(loaded) != read_view(empty)


H2C = Path(__file__).parent / "fixtures" / "lan-report-h2c.json"


def test_two_reports_with_one_view_read_alike() -> None:
    """Every reader of a stored report answers the same for two reports with one
    `read_view`, so skipping the second loses nothing; a reader of a field the view leaves
    out fails here until the field joins `READ_FIELDS`."""
    recorded = json.loads(H2C.read_text(encoding="utf-8"))
    first = recorded["print"]
    second = json.loads(json.dumps(first))
    for name in ("nozzle_temper", "bed_temper", "chamber_temper", "cooling_fan_speed"):
        second[name] = 99
    second["sequence_id"] = "9999"
    for info in second["device"]["extruder"]["info"]:
        info["temp"] += 65536
    assert read_view(first) == read_view(second)
    now = datetime.now(UTC)
    row = PrinterRow.model_validate(
        {
            "id": "p1",
            "serial": recorded["serial"],
            "name": "H2C",
            "created_at": now,
            "updated_at": now,
        }
    )

    def status(report: dict[str, Any]) -> Any:
        lan = LanReport(serial=recorded["serial"], received_at=now, print=report)
        return status_from_report(row, lan, now=now)

    # Most live readings of `status.printer_sensors` (the bed and chamber heaters, the
    # fans, the lights, the air duct, the track switch, `hw_switch_state`, each extruder's `spre`, `star` and
    # `stat`) are left out of `read_view`, so they are at most `REFRESH_EVERY` old, as the
    # nozzle temperatures are.
    def without_readings(report: dict[str, Any]) -> Any:
        return status(report).model_copy(update={"sensors": None})

    assert without_readings(first) == without_readings(second)
    assert rtsp_url(first) == rtsp_url(second)
    # #7564: the filament readers of a stored report too. `capture`'s tray projection,
    # the AMS units its sensors read, and for each tray the temperatures and the
    # nozzle `rfid_slots` reads, from the status since #7276.
    assert tray_projection(first) == tray_projection(second)
    units = ams_units(first)
    assert units and units == ams_units(second)
    trays = [(unit.id, tray.id) for unit in units for tray in unit.tray]
    assert trays
    for ams_id, tray_id in trays:
        one, two = tray_at(status(first), ams_id, tray_id), tray_at(status(second), ams_id, tray_id)
        assert one is not None and two is not None
        assert (one.nozzle_temp_min, one.nozzle_temp_max) == (
            two.nozzle_temp_min,
            two.nozzle_temp_max,
        )
        assert nozzle_of(status(first), ams_id, tray_id) == nozzle_of(
            status(second), ams_id, tray_id
        )


def test_an_unchanged_report_writes_nothing_until_the_refresh(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    assert reports.advance(pid, _report(nozzle=220.0), _at(0)) == Advance(started=JOB)
    written = _versions(pg_pool, pid)

    assert reports.advance(pid, _report(nozzle=221.0), _at(1)) == Advance()
    assert reports.advance(pid, _report(nozzle=222.0), _at(29)) == Advance()
    assert _versions(pg_pool, pid) == written
    assert reports.get(pid) == (_report(nozzle=220.0), _at(0))

    refresh = REFRESH_EVERY.total_seconds()
    assert reports.advance(pid, _report(nozzle=223.0), _at(refresh)) == Advance()
    assert reports.get(pid) == (_report(nozzle=223.0), _at(refresh))
    assert _versions(pg_pool, pid)[0] != written[0]


def test_quiet_link_touches_never_put_off_the_refresh(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    """A touch moves ``seen_at`` and ``counted_to`` but writes no report, so the refresh is
    timed from the last written report: an unchanged report repeated every 25 s, with the
    watch's touches (stamped 20 s back) landing between, is written once per refresh."""
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.advance(pid, _report(nozzle=200.0), _at(0))
    refresh = REFRESH_EVERY.total_seconds()
    written_at = 0.0
    for step in range(1, 9):
        heard = step * 25.0
        reports.touch(pid, _at(heard - 15))
        reports.touch(pid, _at(heard - 5))
        reports.advance(pid, _report(nozzle=200.0 + step), _at(heard))
        stored = reports.get(pid)
        assert stored is not None
        if heard - written_at >= refresh:
            assert stored[0] == _report(nozzle=200.0 + step), f"report at {heard} s not written"
            written_at = heard
        else:
            assert stored[0]["nozzle_temper"] != 200.0 + step
    assert written_at >= 8 * 25.0 - refresh


def test_a_change_a_reader_reads_is_written_at_once(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.advance(pid, _report(), _at(0))
    assert reports.advance(pid, _report(mc_percent=11), _at(1)) == Advance()
    assert reports.get(pid) == (_report(mc_percent=11), _at(1))
    assert reports.advance(pid, _report("FINISH"), _at(2)) == Advance(
        ended=PrintEnd(subtask_name=JOB, timed=True)
    )
    assert reports.get(pid) == (_report("FINISH"), _at(2))


def test_a_camera_change_is_written_at_once(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    camera_a = {"rtsp_url": "rtsps://10.0.0.9:322/a"}
    camera_b = {"rtsp_url": "rtsps://10.0.0.8:322/a"}
    reports.advance(pid, _report(ipcam=camera_a), _at(0))
    reports.advance(pid, _report(ipcam=camera_b), _at(1))
    assert reports.get(pid) == (_report(ipcam=camera_b), _at(1))
    # A delta with no ``ipcam`` keeps the stored camera, so it shows nothing new.
    written = _versions(pg_pool, pid)
    assert reports.advance(pid, _report(nozzle=230.0), _at(2)) == Advance()
    assert _versions(pg_pool, pid) == written
    assert reports.get(pid) == (_report(ipcam=camera_b), _at(1))


def test_an_ams_unit_reading_is_written_at_once(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    """The AMS units' drying and humidity are in ``ams`` (`READ_FIELDS`), so a report that
    changes only one of them is written, and the card never shows them `REFRESH_EVERY` old."""
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    unit = {"id": "0", "humidity": "3", "humidity_raw": "29", "temp": "22.7", "dry_time": 0}
    reports.advance(pid, _report(ams={"ams": [unit]}), _at(0))
    drying = _report(ams={"ams": [{**unit, "dry_time": 240}]})
    assert reports.advance(pid, drying, _at(1)) == Advance()
    assert reports.get(pid) == (drying, _at(1))
    damper = _report(ams={"ams": [{**unit, "dry_time": 240, "humidity_raw": "41"}]})
    assert reports.advance(pid, damper, _at(2)) == Advance()
    assert reports.get(pid) == (damper, _at(2))


def test_skipped_reports_count_the_same_hours(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    """The counter's state and subtask are in the read view, so a skipped report never
    changes what the row would count; the next write counts the whole stretch."""
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    for second in range(0, 25, 1):
        reports.advance(pid, _report(nozzle=200.0 + second), _at(second))
    reports.advance(pid, _report("FINISH"), _at(25))
    with pg_pool.connection() as conn:
        counter = run_hours.read(conn, pid)
    assert counter is not None
    assert (counter.run_seconds, counter.unseen_seconds) == (Decimal(25), Decimal(0))
    assert (counter.state, counter.counted_to) == ("FINISH", _at(25))


def test_a_stale_report_is_still_not_written(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.advance(pid, _report(), _at(10))
    assert reports.advance(pid, _report("FINISH"), _at(5)) == Advance()
    assert reports.get(pid) == (_report(), _at(10))


def test_a_report_older_than_a_touch_is_not_written(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.advance(pid, _report(), _at(0))
    reports.touch(pid, _at(10))
    assert reports.advance(pid, _report(mc_percent=11), _at(5)) == Advance()
    assert reports.get(pid) == (_report(), _at(10))


def test_a_touch_between_the_two_reads_makes_the_report_stale(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    """A touch takes no advisory lock: one that commits after `advance_in`'s first read and
    before its ``FOR UPDATE`` read must still stop the older report, or ``seen_at`` moves
    back."""
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.advance(pid, _report(), _at(0))
    answers: list[Advance] = []
    with pg_pool.connection() as touching, touching.transaction():
        touching.execute(
            "UPDATE printer_reports SET seen_at = GREATEST(seen_at, %s) WHERE printer_id = %s",
            (_at(10), pid),
        )
        late = threading.Thread(
            target=lambda: answers.append(reports.advance(pid, _report(mc_percent=11), _at(5)))
        )
        late.start()
        deadline = time.monotonic() + 10
        with pg_pool.connection() as watching:
            while time.monotonic() < deadline:
                waiting = watching.execute(
                    "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'"
                    " AND query LIKE '%FOR UPDATE%' AND query LIKE '%printer_reports%'"
                ).fetchone()
                if waiting is not None:
                    break
                time.sleep(0.01)
            else:
                pytest.fail("the late report never waited for the row lock")
    late.join(timeout=10)
    assert answers == [Advance()]
    assert reports.get(pid) == (_report(), _at(10))


def test_a_skip_never_leaves_a_counter_gap_past_the_refresh() -> None:
    row = run_hours.RunHours(
        run_seconds=Decimal(0),
        unseen_seconds=Decimal(0),
        counted_to=T0,
        state="RUNNING",
        subtask=JOB,
    )
    assert run_hours.unchanged_by(row, T0 + REFRESH_EVERY / 2, _report(), within=REFRESH_EVERY)
    assert not run_hours.unchanged_by(row, T0 + REFRESH_EVERY, _report(), within=REFRESH_EVERY)
    assert not run_hours.unchanged_by(
        row, T0 + run_hours.GAP_LIMIT, _report(), within=run_hours.GAP_LIMIT * 2
    )


def test_the_commit_is_a_span(pg_pool: PgPool, spans: InMemorySpanExporter) -> None:
    spans.clear()
    with pg_pool.connection() as conn:
        with span("request") as request, traced_transaction(conn):
            conn.execute("SELECT 1")
        commits = [s for s in spans.get_finished_spans() if s.name == COMMIT_SPAN]
        assert len(commits) == 1
        assert commits[0].parent is not None
        assert commits[0].parent.span_id == request.get_span_context().span_id
        spans.clear()
        with conn.transaction(), traced_transaction(conn):
            conn.execute("SELECT 1")
        assert COMMIT_SPAN not in [s.name for s in spans.get_finished_spans()]
        spans.clear()
        with pytest.raises(psycopg.errors.DivisionByZero), traced_transaction(conn):
            conn.execute("SELECT 1 / 0")
        assert COMMIT_SPAN not in [s.name for s in spans.get_finished_spans()]
        assert conn.info.transaction_status == psycopg.pq.TransactionStatus.IDLE
