"""Print recordings from the report write (#7329, `camera/recordings.py`): a job's start and
end, its layers, its links and ``print.recording.ended``, once per job whatever is sent
again."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from scadbuddy.camera import recordings
from scadbuddy.entities.registry import KINDS
from scadbuddy.printers.models import LanLink, PrinterCreate
from scadbuddy.printers.reports import PrinterReportStore
from scadbuddy.printers.store import PrinterStore, _repoint_ams_drying, _repoint_recordings
from tests.conftest import PgPool

pytestmark = pytest.mark.requires_postgres

JOB = "scadbuddy-0a1b2c3d-p1"
OTHER = "Cube.gcode.3mf"
T0 = datetime.now(UTC).replace(microsecond=0) - timedelta(hours=1)


def _at(seconds: float) -> datetime:
    return T0 + timedelta(seconds=seconds)


def _report(state: str, job: str = JOB, **more: Any) -> dict[str, Any]:
    return {"gcode_state": state, "subtask_name": job, "task_id": "3568", **more}


def _linked(printers: PrinterStore, serial: str = "01P00A000000001") -> str:
    pid = printers.create(PrinterCreate(serial=serial, name="H2C")).id
    printers.link_lan(pid, LanLink(host="10.0.0.9", access_code="12345678"), cert_sha256="ab" * 32)
    return pid


def _recordings(pg_pool: PgPool, pid: str) -> list[dict[str, Any]]:
    with pg_pool.connection() as conn:
        return conn.execute(
            "SELECT id::text AS id, started_at, ended_at, end_state, subtask_name, task_id, source"
            " FROM print_recordings WHERE printer_id = %s ORDER BY started_at",
            (pid,),
        ).fetchall()


def _layers(pg_pool: PgPool, recording_id: str) -> list[tuple[int, datetime]]:
    with pg_pool.connection() as conn:
        rows = conn.execute(
            "SELECT layer_num, at FROM print_recording_layers WHERE recording_id = %s"
            " ORDER BY layer_num",
            (recording_id,),
        ).fetchall()
    return [(row["layer_num"], row["at"]) for row in rows]


def _started_events(pg_pool: PgPool) -> list[dict[str, Any]]:
    with pg_pool.connection() as conn:
        rows = conn.execute(
            "SELECT payload FROM events WHERE kind = 'print.recording.started' ORDER BY seq"
        ).fetchall()
    return [dict(row["payload"]) for row in rows]


def _ended_events(pg_pool: PgPool) -> list[dict[str, Any]]:
    with pg_pool.connection() as conn:
        rows = conn.execute(
            "SELECT payload FROM events WHERE kind = 'print.recording.ended' ORDER BY seq"
        ).fetchall()
    return [dict(row["payload"]) for row in rows]


def test_a_job_is_one_recording_from_its_start_to_its_end(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, _report("IDLE", job=""), _at(0))
    reports.put(pid, _report("PREPARE", layer_num=0), _at(10))
    reports.put(pid, _report("RUNNING", layer_num=1), _at(60))
    reports.put(pid, _report("PAUSE", layer_num=1), _at(90))
    reports.put(pid, _report("RUNNING", layer_num=2), _at(120))
    reports.put(pid, _report("RUNNING", layer_num=2), _at(121))
    [open_] = _recordings(pg_pool, pid)
    assert (open_["started_at"], open_["ended_at"], open_["subtask_name"]) == (_at(10), None, JOB)
    assert (open_["task_id"], open_["source"]) == ("3568", "report")
    assert _ended_events(pg_pool) == []
    [started] = _started_events(pg_pool)
    assert (started["recording_id"], started["printer_id"]) == (open_["id"], pid)

    reports.put(pid, _report("FINISH", layer_num=2), _at(200))
    [done] = _recordings(pg_pool, pid)
    assert (done["ended_at"], done["end_state"]) == (_at(200), "FINISH")
    assert _layers(pg_pool, done["id"]) == [(0, _at(10)), (1, _at(60)), (2, _at(120))]
    [event] = _ended_events(pg_pool)
    assert event["recording_id"] == done["id"]
    assert (event["printer_id"], event["end_state"]) == (pid, "FINISH")
    assert event["run_id"] is None


def test_a_report_sent_again_starts_and_ends_nothing_more(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    for _ in range(2):
        reports.put(pid, _report("RUNNING", layer_num=3), _at(10))
    for _ in range(2):
        reports.put(pid, _report("FAILED", layer_num=3), _at(20))
    [done] = _recordings(pg_pool, pid)
    assert (done["started_at"], done["end_state"]) == (_at(10), "FAILED")
    assert len(_started_events(pg_pool)) == 1
    assert len(_ended_events(pg_pool)) == 1


def test_another_job_ends_the_open_one_and_starts_its_own(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, _report("RUNNING"), _at(10))
    reports.put(pid, _report("PREPARE", job=OTHER), _at(30))
    first, second = _recordings(pg_pool, pid)
    assert (first["ended_at"], first["end_state"]) == (_at(30), "REPLACED")
    assert (second["started_at"], second["ended_at"], second["subtask_name"]) == (
        _at(30),
        None,
        OTHER,
    )


def test_a_job_name_longer_than_the_row_holds_is_one_recording(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    """The row keeps `SUBTASK_MAX` characters; a later report of the same long name is the
    same job, and its end names it (#10480 review)."""
    long_job = "j" * (recordings.SUBTASK_MAX + 100)
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, _report("RUNNING", job=long_job, layer_num=1), _at(10))
    reports.put(pid, _report("RUNNING", job=long_job, layer_num=2), _at(20))
    reports.put(pid, _report("FINISH", job=long_job, layer_num=2), _at(30))
    [done] = _recordings(pg_pool, pid)
    assert (done["started_at"], done["ended_at"], done["end_state"]) == (_at(10), _at(30), "FINISH")
    assert done["subtask_name"] == long_job[: recordings.SUBTASK_MAX]
    assert len(_ended_events(pg_pool)) == 1


def test_an_idle_printer_ends_the_job(printers_with_kek: PrinterStore, pg_pool: PgPool) -> None:
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, _report("RUNNING"), _at(10))
    reports.put(pid, _report("IDLE"), _at(40))
    [done] = _recordings(pg_pool, pid)
    assert (done["ended_at"], done["end_state"]) == (_at(40), "IDLE")


def test_a_job_running_with_no_open_recording_gets_one(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    """A job whose start an older replica wrote (the API rolling out) is still recorded,
    from the first report this build writes."""
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, _report("RUNNING", layer_num=4), _at(10))
    with pg_pool.connection() as conn:
        conn.execute("DELETE FROM print_recordings WHERE printer_id = %s", (pid,))
    reports.put(pid, _report("RUNNING", layer_num=5), _at(20))
    [late] = _recordings(pg_pool, pid)
    assert (late["started_at"], late["ended_at"]) == (_at(20), None)
    assert _layers(pg_pool, late["id"]) == [(5, _at(20))]


def test_the_end_links_the_run_its_order_attempt_and_its_archive(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = _linked(printers_with_kek)
    run_id = "a" * 32
    lan = [{"subtask_name": JOB, "started_at": (_at(5)).isoformat()}]
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO print_runs (id, output_id, idempotency_key, status, result, printer)"
            " VALUES (%s, 'out', 'key', 'succeeded', %s, %s)",
            (run_id, json.dumps({"lan": lan}), pid),
        )
        conn.execute(
            "INSERT INTO lan_print_archives (archive_id, run_id, subtask_name) VALUES (77, %s, %s)",
            (run_id, JOB),
        )
        # Another job of the same run is not this recording's archive.
        conn.execute(
            "INSERT INTO lan_print_archives (archive_id, run_id, subtask_name)"
            " VALUES (78, %s, 'other')",
            (run_id,),
        )
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, _report("RUNNING"), _at(10))
    reports.put(pid, _report("FINISH"), _at(50))
    [event] = _ended_events(pg_pool)
    assert (event["run_id"], event["archive_id"]) == (run_id, "77")
    with pg_pool.connection() as conn:
        links = conn.execute(
            "SELECT kind, ref FROM print_recording_links ORDER BY kind, ref"
        ).fetchall()
    assert [(row["kind"], row["ref"]) for row in links] == [
        ("archive", "77"),
        ("print_run", run_id),
    ]


def test_a_run_started_long_before_is_not_linked(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    """A reprint repeats a job's name: only a start near the recording's is the same job."""
    pid = _linked(printers_with_kek)
    lan = [{"subtask_name": JOB, "started_at": (_at(-3600)).isoformat()}]
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO print_runs (id, output_id, idempotency_key, status, result, printer)"
            " VALUES (%s, 'out', 'key', 'succeeded', %s, %s)",
            ("b" * 32, json.dumps({"lan": lan}), pid),
        )
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, _report("RUNNING"), _at(10))
    reports.put(pid, _report("FINISH"), _at(50))
    [event] = _ended_events(pg_pool)
    assert event["run_id"] is None


def test_a_long_job_name_is_one_recording_and_keeps_its_links(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    """#10513: a name past `SUBTASK_MAX` is stored cut; each report and each link compares
    the cut name, so the job stays one recording and links its run and archive."""
    pid = _linked(printers_with_kek)
    job = "x" * (recordings.SUBTASK_MAX + 100)
    run_id = "c" * 32
    lan = [{"subtask_name": job, "started_at": (_at(5)).isoformat()}]
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO print_runs (id, output_id, idempotency_key, status, result, printer)"
            " VALUES (%s, 'out', 'key', 'succeeded', %s, %s)",
            (run_id, json.dumps({"lan": lan}), pid),
        )
        conn.execute(
            "INSERT INTO lan_print_archives (archive_id, run_id, subtask_name) VALUES (79, %s, %s)",
            (run_id, job),
        )
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, _report("RUNNING", job=job, layer_num=1), _at(10))
    reports.put(pid, _report("RUNNING", job=job, layer_num=2), _at(20))
    reports.put(pid, _report("FINISH", job=job, layer_num=2), _at(50))
    [done] = _recordings(pg_pool, pid)
    assert done["subtask_name"] == job[: recordings.SUBTASK_MAX]
    assert (done["started_at"], done["ended_at"], done["end_state"]) == (_at(10), _at(50), "FINISH")
    [event] = _ended_events(pg_pool)
    assert (event["run_id"], event["archive_id"]) == (run_id, "79")


def test_a_failed_recording_step_never_fails_the_report(
    printers_with_kek: PrinterStore, pg_pool: PgPool, monkeypatch: pytest.MonkeyPatch
) -> None:
    pid = _linked(printers_with_kek)

    def broken(*args: Any, **kwargs: Any) -> None:
        raise RuntimeError("broken")

    monkeypatch.setattr(recordings, "_start", broken)
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, _report("RUNNING"), _at(10))
    assert reports.get(pid) is not None
    assert _recordings(pg_pool, pid) == []


def test_a_merge_moves_the_recordings_and_keeps_one_open(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    gone = _linked(printers_with_kek, "01P00A000000002")
    kept = _linked(printers_with_kek, "01P00A000000003")
    reports = PrinterReportStore(pg_pool)
    reports.put(gone, _report("RUNNING"), _at(10))
    reports.put(kept, _report("RUNNING"), _at(10))
    reports.put(gone, _report("FINISH"), _at(20))
    reports.put(gone, _report("RUNNING", job=OTHER), _at(30))
    with pg_pool.connection() as conn, conn.transaction():
        _repoint_recordings(conn, gone, kept, None)  # type: ignore[arg-type]
    rows = _recordings(pg_pool, kept)
    # The gone printer's first recording started when the kept one's did: the kept one stands.
    assert [(r["started_at"], r["end_state"]) for r in rows] == [
        (_at(10), None),
        (_at(30), "MERGED"),
    ]
    assert _recordings(pg_pool, gone) == []


def test_a_print_recording_is_an_entity_kind() -> None:
    kind = KINDS["print_recording"]
    assert (kind.table, kind.id_cast) == ("print_recordings", "uuid")


def _heated(
    state: str, bed: tuple[int, int], chamber: tuple[int, int], **more: Any
) -> dict[str, Any]:
    """A report whose bed and chamber read ``(temp, target)``, packed as the H2C packs them
    (`printers/status.py` `split_temp`)."""
    device = {
        "bed": {"info": {"temp": bed[1] << 16 | bed[0]}},
        "ctc": {"info": {"temp": chamber[1] << 16 | chamber[0]}},
    }
    return _report(state, device=device, **more)


def _conditions(pg_pool: PgPool, recording_id: str) -> dict[str, Any] | None:
    with pg_pool.connection() as conn:
        return conn.execute(
            "SELECT start_heaters, end_heaters, ams FROM print_recording_conditions"
            " WHERE recording_id = %s",
            (recording_id,),
        ).fetchone()


def test_a_recording_keeps_the_heaters_at_its_start_and_its_end(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    """#9261: the bed and chamber as the report showed them when the job started and ended;
    the AMS readings are core's, so they stay owed."""
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, _heated("PREPARE", bed=(31, 65), chamber=(28, 0)), _at(10))
    reports.put(pid, _heated("FINISH", bed=(64, 0), chamber=(39, 0)), _at(200))
    [done] = _recordings(pg_pool, pid)
    assert _conditions(pg_pool, done["id"]) == {
        "start_heaters": {
            "bed": {"temp": 31, "target": 65},
            "chamber": {"temp": 28, "target": None},
        },
        "end_heaters": {
            "bed": {"temp": 64, "target": None},
            "chamber": {"temp": 39, "target": None},
        },
        "ams": None,
    }


def test_a_replaced_job_ends_with_the_report_that_replaced_it(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, _report("RUNNING"), _at(10))
    reports.put(pid, _heated("PREPARE", bed=(55, 60), chamber=(30, 0), subtask_name=OTHER), _at(30))
    first, second = _recordings(pg_pool, pid)
    heaters = {"bed": {"temp": 55, "target": 60}, "chamber": {"temp": 30, "target": None}}
    replaced = _conditions(pg_pool, first["id"])
    started = _conditions(pg_pool, second["id"])
    assert replaced is not None and started is not None
    assert (replaced["start_heaters"], replaced["end_heaters"]) == ({}, heaters)
    assert (started["start_heaters"], started["end_heaters"]) == (heaters, None)


def _ams(*units: tuple[int, int | None]) -> dict[str, Any]:
    """An ``ams`` block of units ``(id, dry_time)``, each with a humidity."""
    return {
        "ams": {
            "ams": [
                {"id": str(ams_id), "humidity_raw": "20", "dry_time": dry} for ams_id, dry in units
            ]
        }
    }


def _start_drying(pg_pool: PgPool, recording_id: str) -> Any:
    with pg_pool.connection() as conn:
        row = conn.execute(
            "SELECT start_drying FROM print_recording_conditions WHERE recording_id = %s",
            (recording_id,),
        ).fetchone()
    assert row is not None
    return row["start_drying"]


def _drying(pg_pool: PgPool, pid: str) -> dict[int, datetime]:
    with pg_pool.connection() as conn:
        rows = conn.execute(
            "SELECT ams_id, last_drying_at FROM ams_unit_drying WHERE printer_id = %s", (pid,)
        ).fetchall()
    return {row["ams_id"]: row["last_drying_at"] for row in rows}


def test_a_recording_keeps_each_units_drying_at_its_start(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    """#9261: a unit that dries keeps the report's time, at most once a minute; a job's start
    keeps each unit's minutes of drying left and when it last dried. A unit that never dried
    and does not dry is left out, and so is the external holder."""
    pid = _linked(printers_with_kek)
    reports = PrinterReportStore(pg_pool)
    reports.put(pid, _report("IDLE", job="", **_ams((0, 120), (1, 0))), _at(0))
    reports.put(pid, _report("IDLE", job="", **_ams((0, 119), (1, 0))), _at(30))
    assert _drying(pg_pool, pid) == {0: _at(0)}
    reports.put(pid, _report("IDLE", job="", **_ams((0, 118), (1, 0))), _at(90))
    reports.put(pid, _report("IDLE", job="", **_ams((0, 0), (1, 0), (128, 45))), _at(100))
    assert _drying(pg_pool, pid) == {0: _at(90), 128: _at(100)}
    reports.put(pid, _report("PREPARE", **_ams((0, 0), (1, 0), (128, 40), (255, 9))), _at(150))
    [started] = _recordings(pg_pool, pid)
    assert _start_drying(pg_pool, started["id"]) == {
        "0": {"drying_minutes_left": None, "last_drying_at": _at(90).isoformat()},
        "128": {"drying_minutes_left": 40, "last_drying_at": _at(100).isoformat()},
    }


def test_a_merge_keeps_the_later_drying_time_of_a_unit(
    printers_with_kek: PrinterStore, pg_pool: PgPool
) -> None:
    gone = _linked(printers_with_kek, "01P00A000000002")
    kept = _linked(printers_with_kek, "01P00A000000003")
    reports = PrinterReportStore(pg_pool)
    reports.put(gone, _report("IDLE", job="", **_ams((0, 30), (1, 30))), _at(50))
    reports.put(kept, _report("IDLE", job="", **_ams((0, 30))), _at(10))
    with pg_pool.connection() as conn, conn.transaction():
        _repoint_ams_drying(conn, gone, kept, None)  # type: ignore[arg-type]
    assert _drying(pg_pool, kept) == {0: _at(50), 1: _at(50)}
    assert _drying(pg_pool, gone) == {}
