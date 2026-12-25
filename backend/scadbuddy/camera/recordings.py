"""Print recordings (#7329, camera phase 2, spec 2026-11-23 §6.4): one job as the printer's
LAN report shows it, whoever started it, and the camera footage of its time range.

The report write (`printers/reports.py` `advance_in`) calls `advance_on` in its own
transaction, under the printer's report lock, with what `advance_print` decided: the job
running after the report, and the job it ended. So a recording starts and ends
once per job, also across a reconnect's ``pushall``, a new attempt of the watch, a handover
between print workers and an owed report sent again (the CRUD route's ledger answers that one
from its row). Its only reads outside the report write's own rows are `link_on`'s, at a
recording's end.

- A report that ends the job closes the printer's open recording at the report's time, with
  the report's ``gcode_state`` (`end_state`), stores its links (`link_on`) and publishes
  ``print.recording.ended`` in the transaction.
- A report that starts a job, or shows one running while the printer has no open recording
  (a job that started while the API's replicas rolled out), opens one at the report's time and
  publishes ``print.recording.started`` (#11617).
- While a recording is open, each new ``layer_num`` is a row of ``print_recording_layers``
  (phase 4's timelapse reads them).
- A recording's start and end keep the printer's bed and chamber as that report shows them
  (`heaters_of`) in ``print_recording_conditions`` (#9261), whose AMS readings core works out
  once the recording ended (`tools/go/core/internal/printrecordings` `conditions.go`).
- Each report keeps the time at which each AMS unit dries (``ams_unit_drying``,
  `note_drying_on`); a recording's start keeps each unit's drying state then
  (`start_drying_on`): the minutes of drying left, and when it last dried.

The footage a recording uses (the retention sweep's rule, phase 5, #7333): a kept recording
(``deleted_at`` null) covers ``[video_from, video_to]`` once frozen, else
``[started_at - lead, coalesce(ended_at, infinity) + tail]``, with spec §6.6's lead and tail
(``camera_print_lead_seconds``, ``camera_print_tail_seconds``).
"""

from __future__ import annotations

import logging
import re
from datetime import datetime, timedelta
from typing import Any

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg.types.json import Jsonb

from scadbuddy.bambuddy.trays import EXTERNAL
from scadbuddy.core.events import PrintRecordingEnded, PrintRecordingStarted
from scadbuddy.core.pg_events import notify_payload, write_event
from scadbuddy.printers.status import ams_units, printer_sensors

logger = logging.getLogger(__name__)

Conn = Connection[DictRow]

#: Logged, with the step and the error's type, when a recording step failed. The report
#: write goes on: a recording never fails it.
RECORDING_FAILED = "a print recording could not be written"

_STATE = re.compile(r"^[A-Z_]{1,32}$")
#: The longest ``subtask_name`` a recording stores (the table's CHECK). Every comparison
#: with a stored name bounds the other side to it first.
SUBTASK_MAX = 500

#: The least time between two drying times kept for one unit (`note_drying_on`).
DRYING_EVERY = timedelta(minutes=1)

#: The link kinds, and the event field each one's first ref goes in.
LINK_FIELDS = {"print_run": "run_id", "order_attempt": "order_attempt_id", "archive": "archive_id"}

#: How long before a recording's start a ScadBuddy LAN start of the same job may be: the run
#: records its start when it sends the print, and the report that shows ``PREPARE`` comes
#: after the printer took the file.
RUN_START_SLACK = "15 minutes"

#: The links of one recording (`link_on`): each LAN start of a ScadBuddy run on the same
#: printer with the recording's ``subtask_name``, started from `RUN_START_SLACK` before the
#: recording to its end; each order attempt (``order_item_fulfilments``) of such a run; and
#: each Bambuddy archive ``lan_print_archives`` records for the run and job.
LINK_SQL = f"""
WITH rec AS (
    SELECT id, printer_id, started_at, ended_at, subtask_name
    FROM print_recordings WHERE id = %(id)s
),
runs AS (
    SELECT DISTINCT r.id AS run_id
    FROM rec
    JOIN print_runs r ON r.printer = rec.printer_id
    CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(r.result->'lan') = 'array' THEN r.result->'lan' END) AS e(x)
    WHERE left(e.x->>'subtask_name', {SUBTASK_MAX}) = rec.subtask_name
      AND pg_input_is_valid(e.x->>'started_at', 'timestamptz')
      AND (e.x->>'started_at')::timestamptz >= rec.started_at - interval '{RUN_START_SLACK}'
      AND (e.x->>'started_at')::timestamptz <= COALESCE(rec.ended_at, 'infinity')
),
found AS (
    SELECT 'print_run' AS kind, run_id AS ref FROM runs
    UNION
    SELECT 'order_attempt', f.id::text FROM order_item_fulfilments f
    JOIN runs ON f.print_run_id = runs.run_id
    UNION
    SELECT 'archive', a.archive_id::text FROM lan_print_archives a
    JOIN runs ON a.run_id = runs.run_id
    JOIN rec ON left(a.subtask_name, {SUBTASK_MAX}) = rec.subtask_name
)
INSERT INTO print_recording_links (recording_id, kind, ref)
SELECT %(id)s, kind, ref FROM found
ON CONFLICT DO NOTHING
"""


def link_on(conn: Conn, recording_id: str) -> dict[str, str]:
    """Store the links `LINK_SQL` finds for the recording, and answer the first ref of each
    kind it has (stored now or before), keyed by `LINK_FIELDS`' event field."""
    conn.execute(LINK_SQL, {"id": recording_id})
    rows = conn.execute(
        "SELECT kind, min(ref) AS ref FROM print_recording_links"
        " WHERE recording_id = %s GROUP BY kind",
        (recording_id,),
    ).fetchall()
    return {LINK_FIELDS[row["kind"]]: row["ref"] for row in rows}


def end_state_of(report: dict[str, Any], ended_subtask: str) -> str:
    """How the report ended the job: its ``gcode_state`` when it names that job, else
    ``REPLACED`` (the printer moved on to another job)."""
    named, state = report.get("subtask_name"), report.get("gcode_state")
    if not isinstance(named, str) or named[:SUBTASK_MAX] != ended_subtask[:SUBTASK_MAX]:
        return "REPLACED"
    return state if isinstance(state, str) and _STATE.match(state) else "UNKNOWN"


def _layer(report: dict[str, Any]) -> int | None:
    value = report.get("layer_num")
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value


def advance_on(
    conn: Conn,
    printer_id: str,
    *,
    running: str | None,
    ended_subtask: str | None,
    old_report: dict[str, Any] | None,
    report: dict[str, Any],
    seen_at: datetime,
) -> None:
    """Move the printer's recordings on by one written report (the module's docstring).
    Each step runs in a savepoint of its own; a failure is logged by its type and dropped.
    A job's name is bounded to `SUBTASK_MAX`, as the row stores it."""
    running = None if running is None else running[:SUBTASK_MAX]
    ended_subtask = None if ended_subtask is None else ended_subtask[:SUBTASK_MAX]
    heaters = heaters_of(report)
    drying = drying_of(report)
    if any(left is not None for left in drying.values()):
        _step(conn, printer_id, "drying", lambda: note_drying_on(conn, printer_id, drying, seen_at))
    if ended_subtask is not None:

        def end() -> None:
            _end(conn, printer_id, report, ended_subtask, seen_at, heaters=heaters)

        _step(conn, printer_id, "end", end)
    if running is None:
        return
    task_id = report.get("task_id")
    task = task_id if isinstance(task_id, str) and 0 < len(task_id) <= 100 else None

    def start() -> None:
        _start(
            conn,
            printer_id,
            running,
            task,
            seen_at,
            layer=_layer(report),
            old=old_report,
            heaters=heaters,
            drying=drying,
        )

    _step(conn, printer_id, "start", start)


def _step(conn: Conn, printer_id: str, what: str, step: Any) -> None:
    try:
        with conn.transaction():
            step()
    except Exception as error:
        logger.warning(
            RECORDING_FAILED,
            extra={"printer_id": printer_id, "what": what, "error": type(error).__name__},
        )


def heaters_of(report: dict[str, Any]) -> dict[str, dict[str, int | None]]:
    """The report's bed and chamber, each ``{"temp", "target"}`` (`printers/status.py`
    `printer_sensors`); a heater the report does not show is left out."""
    sensors = printer_sensors(report)
    shown = {"bed": sensors.bed, "chamber": sensors.chamber}
    return {name: heater.model_dump() for name, heater in shown.items() if heater is not None}


def drying_of(report: dict[str, Any]) -> dict[int, int | None]:
    """Each AMS unit of the report (not the external holders), with the minutes of drying
    its report says are left; ``None`` for a unit that does not dry."""
    return {
        unit.id: unit.dry_time if unit.dry_time and unit.dry_time > 0 else None
        for unit in ams_units(report)
        if unit.id != EXTERNAL
    }


def note_drying_on(
    conn: Conn, printer_id: str, drying: dict[int, int | None], seen_at: datetime
) -> None:
    """Keep ``seen_at`` as the last drying time of each unit that dries, unless the kept
    one is less than `DRYING_EVERY` older."""
    for ams_id, left in drying.items():
        if left is None:
            continue
        conn.execute(
            "INSERT INTO ams_unit_drying (printer_id, ams_id, last_drying_at) VALUES (%s, %s, %s)"
            " ON CONFLICT (printer_id, ams_id)"
            " DO UPDATE SET last_drying_at = EXCLUDED.last_drying_at"
            " WHERE ams_unit_drying.last_drying_at <= EXCLUDED.last_drying_at - %s",
            (printer_id, ams_id, seen_at, DRYING_EVERY),
        )


def start_drying_on(
    conn: Conn, printer_id: str, drying: dict[int, int | None]
) -> dict[str, dict[str, Any]]:
    """Each unit of ``drying`` as a recording's start keeps it, by its id as text:
    ``{"drying_minutes_left", "last_drying_at"}``, a unit with neither left out."""
    last = {
        row["ams_id"]: row["last_drying_at"]
        for row in conn.execute(
            "SELECT ams_id, last_drying_at FROM ams_unit_drying WHERE printer_id = %s",
            (printer_id,),
        ).fetchall()
    }
    found: dict[str, dict[str, Any]] = {}
    for ams_id, left in drying.items():
        at = last.get(ams_id)
        if left is None and at is None:
            continue
        found[str(ams_id)] = {
            "drying_minutes_left": left,
            "last_drying_at": None if at is None else at.isoformat(),
        }
    return found


def _end(
    conn: Conn,
    printer_id: str,
    report: dict[str, Any],
    ended_subtask: str,
    seen_at: datetime,
    *,
    heaters: dict[str, Any],
) -> None:
    state = end_state_of(report, ended_subtask)
    rows = conn.execute(
        "UPDATE print_recordings SET ended_at = GREATEST(%s, started_at), end_state = %s"
        " WHERE printer_id = %s AND ended_at IS NULL RETURNING id::text AS id",
        (seen_at, state, printer_id),
    ).fetchall()
    for row in rows:
        # A recording opened before its conditions row existed gets one here.
        conn.execute(
            "INSERT INTO print_recording_conditions (recording_id, end_heaters) VALUES (%s, %s)"
            " ON CONFLICT (recording_id) DO UPDATE SET end_heaters = EXCLUDED.end_heaters",
            (row["id"], Jsonb(heaters)),
        )
        links = link_on(conn, row["id"])
        _publish(
            conn,
            PrintRecordingEnded(
                recording_id=row["id"],
                printer_id=printer_id,
                end_state=state,
                run_id=links.get("run_id"),
                order_attempt_id=links.get("order_attempt_id"),
                archive_id=links.get("archive_id"),
            ),
        )


def _start(
    conn: Conn,
    printer_id: str,
    running: str,
    task_id: str | None,
    seen_at: datetime,
    *,
    layer: int | None,
    old: dict[str, Any] | None,
    heaters: dict[str, Any],
    drying: dict[int, int | None],
) -> None:
    """Open a recording for ``running`` unless the printer has one open, with its conditions
    row: the report's ``heaters`` and its units' ``drying`` (`start_drying_on`); then record
    the report's layer when it is new. An open recording of another job (none should be: the
    report that moved on ended it) is closed ``REPLACED`` first, with the same ``heaters``."""
    found = conn.execute(
        "SELECT id::text AS id, subtask_name FROM print_recordings"
        " WHERE printer_id = %s AND ended_at IS NULL",
        (printer_id,),
    ).fetchone()
    if found is not None and found["subtask_name"] != running:
        _end(
            conn,
            printer_id,
            {"subtask_name": running},
            found["subtask_name"],
            seen_at,
            heaters=heaters,
        )
        found = None
    opened = False
    if found is None:
        found = conn.execute(
            "INSERT INTO print_recordings (printer_id, started_at, subtask_name, task_id, source)"
            " VALUES (%s, %s, %s, %s, 'report') ON CONFLICT DO NOTHING RETURNING id::text AS id",
            (printer_id, seen_at, running, task_id),
        ).fetchone()
        opened = found is not None
        if found is not None:
            conn.execute(
                "INSERT INTO print_recording_conditions"
                " (recording_id, start_heaters, start_drying)"
                " VALUES (%s, %s, %s) ON CONFLICT DO NOTHING",
                (found["id"], Jsonb(heaters), Jsonb(start_drying_on(conn, printer_id, drying))),
            )
            _publish(conn, PrintRecordingStarted(recording_id=found["id"], printer_id=printer_id))
    if found is None or layer is None:
        return
    if not opened and old is not None and _layer(old) == layer:
        return
    conn.execute(
        "INSERT INTO print_recording_layers (recording_id, layer_num, at) VALUES (%s, %s, %s)"
        " ON CONFLICT DO NOTHING",
        (found["id"], layer, seen_at),
    )


def _publish(conn: Conn, event: PrintRecordingStarted | PrintRecordingEnded) -> None:
    """Log and NOTIFY ``event`` in the report write's transaction (`pg_events.write_event`),
    so it is heard once, on commit, however often the report is sent."""
    payload = notify_payload(event)
    if payload is not None:
        write_event(conn, event, payload)
