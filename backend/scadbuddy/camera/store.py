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
    CameraStill,
    FeedReport,
    LeaseAnswer,
    SegmentIn,
    rtsp_url,
)
from scadbuddy.camera.still import StillMediaType, is_valid_still_name, still_name
from scadbuddy.printers.store import PrinterNotFoundError, PrinterStore, printer_uuid

LEASE_SECONDS = 20

#: The end of a printer's index. It reads only the rows that start in the 5 minutes before
#: the newest start (found through ``camera_segments_printer_started``), not the printer's
#: whole index, on every lease call. The result is the full scan's: MediaMTX cuts a segment
#: at the first key frame after 4 s (``recordSegmentDuration`` is a minimum,
#: https://github.com/bluenviron/mediamtx/blob/v1.21.4/mediamtx.yml), so an older segment
#: that ends after the newest one would have to be more than 5 minutes long.
INDEXED_UNTIL = (
    "(SELECT max(started_at + duration_ms * interval '1 millisecond')"
    " FROM camera_segments WHERE printer_id = %(pid)s AND started_at >="
    " (SELECT max(started_at) FROM camera_segments WHERE printer_id = %(pid)s)"
    " - interval '5 minutes')"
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
            current = conn.execute(
                "SELECT holder, expires_at, " + INDEXED_UNTIL + " AS indexed_until"
                " FROM (SELECT 1) x LEFT JOIN camera_leases ON printer_id = %(pid)s",
                args,
            ).fetchone()
        assert current is not None
        return LeaseAnswer(
            held=won,
            holder=current["holder"],
            expires_at=current["expires_at"],
            indexed_until=current["indexed_until"],
        )

    def recorded(self, printer_id: str) -> bool:
        """Whether the printer qualifies for recording: false for anything else, a printer
        that is gone or an id that is no uuid included."""
        return bool(self._sources(printer_id))

    def camera_state(self, printer_id: str) -> tuple[bool, list[CameraFeed], CameraStill | None]:
        """Whether the printer is recorded, its stored feed states (relay first), and latest still.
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
            still_row = conn.execute(
                "SELECT name, media_type, taken_at FROM camera_stills WHERE printer_id = %s",
                (key,),
            ).fetchone()
        still = (
            CameraStill(
                name=still_row["name"],
                mediaType=still_row["media_type"],
                taken_at=still_row["taken_at"],
            )
            if still_row is not None
            else None
        )
        return recorded, [CameraFeed(**row) for row in rows], still

    def put_still(
        self,
        printer_id: str,
        recorder: str,
        media_type: StillMediaType,
        data: bytes,
        taken_at: datetime,
        now: datetime,
    ) -> CameraStill:
        """Store a captured camera still blob and point ``camera_stills`` at it while leading.

        Prunes blobs for this printer that are older than 5 minutes unless referenced as the
        latest still or by an open task. Raises ``NotLeaderError`` when *recorder* does not
        hold the lease.
        """
        key = printer_uuid(printer_id)
        if key is None:
            raise NotLeaderError(printer_id)
        name = still_name(media_type, data)
        cutoff = now - timedelta(minutes=5)
        with self._pool.connection() as conn, conn.transaction():
            held = conn.execute(
                "SELECT 1 FROM camera_leases WHERE printer_id = %s AND holder = %s"
                " AND expires_at > %s FOR SHARE",
                (key, recorder, now),
            ).fetchone()
            if held is None:
                raise NotLeaderError(printer_id)
            conn.execute(
                "INSERT INTO camera_still_blobs (printer_id, name, media_type, bytes, created_at)"
                " VALUES (%s, %s, %s, %s, %s)"
                " ON CONFLICT (printer_id, name) DO UPDATE SET created_at = EXCLUDED.created_at",
                (key, name, media_type, data, now),
            )
            conn.execute(
                "INSERT INTO camera_stills (printer_id, name, media_type, taken_at, updated_at)"
                " VALUES (%s, %s, %s, %s, %s)"
                " ON CONFLICT (printer_id) DO UPDATE SET"
                " name = EXCLUDED.name, media_type = EXCLUDED.media_type,"
                " taken_at = EXCLUDED.taken_at, updated_at = EXCLUDED.updated_at",
                (key, name, media_type, taken_at, now),
            )
            conn.execute(
                "DELETE FROM camera_still_blobs b"
                " WHERE b.printer_id = %s AND b.created_at < %s"
                " AND NOT EXISTS ("
                "   SELECT 1 FROM camera_stills s"
                "   WHERE s.printer_id = b.printer_id AND s.name = b.name"
                " )"
                " AND NOT EXISTS ("
                "   SELECT 1 FROM tasks t"
                "   WHERE t.state = 'open' AND t.still_printer_id = b.printer_id"
                "     AND t.still_name = b.name"
                " )",
                (key, cutoff),
            )
        return CameraStill(name=name, mediaType=media_type, taken_at=taken_at)

    def get_still_blob(self, printer_id: str, name: str) -> tuple[StillMediaType, bytes] | None:
        """Fetch a stored still blob for *printer_id*.
        Raises ``PrinterNotFoundError`` when the printer is gone."""
        if self._printers is not None:
            self._printers.require(printer_id)
        if not is_valid_still_name(name):
            return None
        key = printer_uuid(printer_id)
        if key is None:
            raise PrinterNotFoundError(printer_id)
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT media_type, bytes FROM camera_still_blobs"
                " WHERE printer_id = %s AND name = %s",
                (key, name),
            ).fetchone()
        if row is None:
            return None
        return row["media_type"], bytes(row["bytes"])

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
