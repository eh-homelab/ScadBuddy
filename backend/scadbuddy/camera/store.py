"""The camera store: which printers record, the segment index, the feed leases and the
feed state (plan 2026-11-23 camera recording, phase 1).

A printer qualifies when it is a physical printer (``printers.kind`` ``physical``), its LAN
link has a sealed code, its last report names an ``rtsps://`` camera (`models.rtsp_url`) and
``printers.camera_recording`` is on. One
recorder at a time holds a printer's lease. The lease is one statement, so two recorders
that ask at once cannot both get it."""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any, Literal
from urllib.parse import urlsplit
from uuid import UUID

from psycopg import Connection, errors
from psycopg.rows import DictRow
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool
from pydantic import SecretStr

from scadbuddy.camera.models import (
    CameraFeed,
    CameraSource,
    CameraSourceWithCode,
    FeedReport,
    LeaseAnswer,
    SegmentIn,
    rtsp_url,
)
from scadbuddy.printers.store import PrinterNotFoundError, PrinterStore, printer_uuid

#: How long a recorder's lease holds without a new acquire or renew (#10488).
LEASE_SECONDS = 60
#: The lease left under which the holder's call writes a full lease again. Above it, the
#: holder's call is a read: one commit every ``LEASE_SECONDS - RENEW_BELOW`` seconds, not
#: one per renewal. A standby's call is always a read while the lease is live: an
#: ``INSERT … ON CONFLICT`` whose ``WHERE`` is false still locks the row, and so commits.
RENEW_BELOW = 45

#: How many of a printer's newest segments `INDEXED_UNTIL` reads. MediaMTX cuts a segment at
#: the first key frame after 4 s (``recordSegmentDuration`` is a minimum,
#: https://github.com/bluenviron/mediamtx/blob/v1.21.4/mediamtx.yml), so one recorder starts
#: at most 75 full segments in 5 minutes. One recorder at a time indexes a printer, and a new
#: leader drops the segments that end by the index's end (`recorder.Recorder._handover`), so
#: the copies of two recorders overlap by little. The limit holds 5 minutes of full segments
#: from four recorders: room for overlaps and for the short segments of a broken stream.
INDEXED_UNTIL_ROWS = 300

#: The end of a printer's index: the last end among its newest `INDEXED_UNTIL_ROWS` starts.
#: The ``ORDER BY … LIMIT`` matches ``camera_segments_printer_started``, so the planner's
#: cost follows the limit and not its guess of how many rows a time range holds (#11392).
#: The result is the full scan's unless `INDEXED_UNTIL_ROWS` segments start after a segment
#: that ends last. With full segments from at most four recorders, that segment would have
#: to be about 5 minutes long or more.
INDEXED_UNTIL = (
    "(SELECT max(s.started_at + s.duration_ms * interval '1 millisecond')"
    " FROM (SELECT started_at, duration_ms FROM camera_segments"
    " WHERE printer_id = %(pid)s ORDER BY started_at DESC"
    f" LIMIT {INDEXED_UNTIL_ROWS}) s)"
)


class NotLeaderError(Exception):
    """The recorder holds no live lease for the printer."""


class ObjectKeyError(Exception):
    """A segment's object key is not in the printer's camera folder."""


def in_camera_folder(printer_id: str, key: str) -> bool:
    """Whether ``key`` is a ``.mp4`` under ``[<prefix>/]camera/<printer_id>/``, the folder
    `uploads.object_key` puts the printer's segments in. The API does not know the
    recorders' prefix, so any prefix passes; an empty, ``.`` or ``..`` part does not."""
    parts = key.split("/")
    if not key.endswith(".mp4") or any(part in ("", ".", "..") for part in parts):
        return False
    return any(
        parts[at] == "camera" and parts[at + 1] == printer_id for at in range(len(parts) - 2)
    )


class CameraStore:
    def __init__(
        self,
        pool: ConnectionPool[Connection[DictRow]],
        printers: PrinterStore | None = None,
    ) -> None:
        self._pool = pool
        self._printers = printers

    def sources(self, printer_id: str | None = None) -> list[CameraSource]:
        return [CameraSource(**s) for s in self._sources(printer_id)]

    def sources_with_codes(self, printer_id: str | None = None) -> list[CameraSourceWithCode]:
        if self._printers is None:
            raise RuntimeError("CameraStore needs a PrinterStore to open access codes")
        return [
            CameraSourceWithCode(
                **s, access_code=SecretStr(self._printers.open_access_code(s["printer_id"]))
            )
            for s in self._sources(printer_id)
        ]

    def _sources(self, printer_id: str | None) -> list[dict[str, Any]]:
        where = ""
        args: tuple[object, ...] = ()
        if printer_id is not None:
            key = printer_uuid(printer_id)
            if key is None:
                return []
            where = " AND p.id = %s"
            args = (key,)
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT p.id, p.lan_host, p.lan_cert_sha256, r.report FROM printers p"
                " JOIN printer_reports r ON r.printer_id = p.id"
                # A Bambuddy virtual printer has the forwarded printer's report, so an
                # RTSP URL, but no camera (#7996).
                " WHERE p.kind = 'physical' AND p.camera_recording AND p.lan_host IS NOT NULL"
                " AND p.access_code_sealed IS NOT NULL AND p.lan_cert_sha256 IS NOT NULL"
                f"{where} ORDER BY p.created_at, p.id",
                args,
            ).fetchall()
        found: list[dict[str, Any]] = []
        for row in rows:
            url = rtsp_url(row["report"])
            if url is None:
                continue
            parts = urlsplit(url)
            try:
                port = 322 if parts.port is None else parts.port
            except ValueError:
                continue
            if not 1 <= port <= 65535:
                continue
            found.append(
                {
                    "printer_id": str(row["id"]),
                    "host": row["lan_host"],
                    "port": port,
                    "path": parts.path,
                    "cert_sha256": row["lan_cert_sha256"],
                }
            )
        return found

    def index(
        self, printer_id: str, recorder: str, segments: list[SegmentIn], now: datetime
    ) -> int:
        key = printer_uuid(printer_id)
        if key is None:
            raise NotLeaderError(printer_id)
        if not all(in_camera_folder(str(key), s.object_key) for s in segments):
            raise ObjectKeyError(printer_id)
        with self._pool.connection() as conn, conn.transaction():
            held = conn.execute(
                "SELECT 1 FROM camera_leases WHERE printer_id = %s AND holder = %s"
                " AND expires_at > %s FOR SHARE",
                (key, recorder, now),
            ).fetchone()
            if held is None:
                raise NotLeaderError(printer_id)
            inserted = 0
            for s in segments:
                cur = conn.execute(
                    "INSERT INTO camera_segments (printer_id, started_at, duration_ms,"
                    " object_key, bytes, init_bytes, init_sha256, recorder, discontinuity)"
                    " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)"
                    " ON CONFLICT (object_key) DO NOTHING",
                    (
                        key,
                        s.started_at,
                        s.duration_ms,
                        s.object_key,
                        s.bytes,
                        s.init_bytes,
                        s.init_sha256,
                        recorder,
                        s.discontinuity,
                    ),
                )
                inserted += cur.rowcount
        return inserted

    def lease(
        self,
        printer_id: str,
        recorder: str,
        action: Literal["acquire", "renew", "release"],
        now: datetime,
    ) -> LeaseAnswer:
        key = printer_uuid(printer_id)
        if key is None:
            return LeaseAnswer(held=False)
        args = {
            "pid": key,
            "rec": recorder,
            "now": now,
            "until": now + timedelta(seconds=LEASE_SECONDS),
        }
        try:
            return self._lease(args, action)
        except errors.ForeignKeyViolation:
            raise PrinterNotFoundError(printer_id) from None

    def _lease(
        self, args: dict[str, Any], action: Literal["acquire", "renew", "release"]
    ) -> LeaseAnswer:
        with self._pool.connection() as conn, conn.transaction():
            if action == "release":
                conn.execute(
                    "DELETE FROM camera_leases WHERE printer_id = %(pid)s AND holder = %(rec)s",
                    args,
                )
                won = False
            else:
                row = _lease_row(conn, args)
                expires_at = row["expires_at"]
                live = expires_at is not None and expires_at >= args["now"]
                if live and row["holder"] != args["rec"]:
                    return _lease_answer(row, False, args["now"])
                if live and expires_at - args["now"] >= timedelta(seconds=RENEW_BELOW):
                    return _lease_answer(row, True, args["now"])
                won = (
                    conn.execute(
                        "INSERT INTO camera_leases AS l (printer_id, holder, expires_at)"
                        " VALUES (%(pid)s, %(rec)s, %(until)s)"
                        " ON CONFLICT (printer_id) DO UPDATE SET holder = EXCLUDED.holder,"
                        " expires_at = EXCLUDED.expires_at"
                        " WHERE l.holder = EXCLUDED.holder OR l.expires_at < %(now)s"
                        " RETURNING holder",
                        args,
                    ).fetchone()
                    is not None
                )
            # Read again, the index's end too: the write waits for an `index` call that holds
            # the lease row, and that call's segments are not in the first read.
            current = _lease_row(conn, args)
        return _lease_answer(current, won, args["now"])

    def recorded(self, printer_id: str) -> bool:
        """Whether the printer qualifies for recording: false for anything else, a printer
        that is gone or an id that is no uuid included."""
        return bool(self._sources(printer_id))

    def camera_state(self, printer_id: str) -> tuple[bool, list[CameraFeed]]:
        """Whether the printer is recorded, and its stored feed states (relay first).
        Raises `PrinterNotFoundError` when the printer is gone."""
        if self._printers is not None:
            self._printers.require(printer_id)
        recorded = bool(self._sources(printer_id))
        key = printer_uuid(printer_id)
        if key is None:
            raise PrinterNotFoundError(printer_id)
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT part, report->>'state' AS state, report->>'error' AS detail, updated_at"
                " FROM camera_feeds WHERE printer_id = %s ORDER BY part DESC",
                (key,),
            ).fetchall()
        return recorded, [CameraFeed(**row) for row in rows]

    def report_feed(self, printer_id: str, report: FeedReport) -> bool:
        """Store the part's feed state; true when its state changed. Raises
        `PrinterNotFoundError` when the printer is gone."""
        key = printer_uuid(printer_id)
        if key is None:
            return False
        try:
            return self._report_feed(key, report)
        except errors.ForeignKeyViolation:
            raise PrinterNotFoundError(printer_id) from None

    def _report_feed(self, key: UUID, report: FeedReport) -> bool:
        with self._pool.connection() as conn, conn.transaction():
            old = conn.execute(
                "SELECT report->>'state' AS state FROM camera_feeds"
                " WHERE printer_id = %s AND part = %s FOR UPDATE",
                (key, report.part),
            ).fetchone()
            conn.execute(
                "INSERT INTO camera_feeds (printer_id, part, report) VALUES (%s, %s, %s)"
                " ON CONFLICT (printer_id, part) DO UPDATE SET report = EXCLUDED.report,"
                " updated_at = now()",
                (key, report.part, Jsonb(report.model_dump(mode="json"))),
            )
        return old is None or old["state"] != report.state


def _lease_row(conn: Connection[DictRow], args: dict[str, Any]) -> DictRow:
    """The printer's lease row (nulls for none) and the end of its index."""
    row = conn.execute(
        "SELECT holder, expires_at, " + INDEXED_UNTIL + " AS indexed_until"
        " FROM (SELECT 1) x LEFT JOIN camera_leases ON printer_id = %(pid)s",
        args,
    ).fetchone()
    assert row is not None
    return row


def _lease_answer(row: DictRow, held: bool, now: datetime) -> LeaseAnswer:
    """The answer to a lease call. ``expires_in`` is the seconds the lease has left at
    ``now``, which the API read after the recorder sent its call."""
    expires_at = row["expires_at"]
    return LeaseAnswer(
        held=held,
        holder=row["holder"],
        expires_at=expires_at,
        expires_in=None if expires_at is None else max((expires_at - now).total_seconds(), 0.0),
        indexed_until=row["indexed_until"],
    )
