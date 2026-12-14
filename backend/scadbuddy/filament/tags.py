"""One read function for every tag reading (#7273): a phone, an agent job or an AMS report
each hand it a `TagRead`; it finds or makes the tag, marks it seen, may bind it, and names
the spool that holds it."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Final, Literal
from uuid import UUID

from psycopg.types.json import Jsonb
from pydantic import ValidationError

from scadbuddy.filament import models as m
from scadbuddy.filament.catalog import find_by_key
from scadbuddy.filament.spools import Conn, FilamentDefaults, FilamentSpoolStore, NoSpoolError
from scadbuddy.filament.tag_codes import resolve_records
from scadbuddy.filament.tag_formats import (
    KIND_OF,
    ORIGIN_OF,
    TagFormat,
    decode,
    encode,
    facts_of,
    format_of,
    pick_format,
)
from scadbuddy.spools.models import clean_tag_uid, clean_tray_uuid


class SpoolNotFoundError(LookupError):
    """The ``bind_spool_id`` names no spool."""

    def __init__(self, spool_id: UUID) -> None:
        super().__init__(f"no spool {spool_id}")
        self.spool_id = spool_id


class BindWithoutUidError(ValueError):
    """A ``bind_spool_id`` with no UID to bind."""

    code = "no_uid"

    def __init__(self) -> None:
        super().__init__("a tag with no UID cannot be bound to a spool")


#: How old a backup may be and still cover a write (#7273 R5).
BACKUP_TTL: Final = timedelta(minutes=10)

#: How long an armed job runs: arming sets its ``expires_at`` this far ahead, so the time
#: that ended the wait for a page never ends a run early (`claim_job`, #7419 review).
ARM_SECONDS: Final = 60

#: How often an AMS report may mark the same tag seen again (`seen_on`): a report write
#: inside it changes nothing it would write, so it skips the UPDATE.
AMS_SEEN_THROTTLE_SECONDS: Final = 60


class NoUidError(ValueError):
    """A backup of a tag with no UID."""

    code = "no_uid"

    def __init__(self) -> None:
        super().__init__("a tag with no UID cannot be backed up")


class BackupMismatchError(ValueError):
    """The backup does not cover this write: unknown, another UID, too old, another reason
    or another job."""

    code = "backup_mismatch"

    def __init__(self) -> None:
        super().__init__("no current backup of this tag covers this write")


@dataclass(frozen=True)
class TagRead:
    """One reading of one tag, whoever made it."""

    source: m.TagSource
    uid: str | None
    tray_uuid: str | None = None
    tag_type: str | None = None
    records: tuple[m.NdefRecord, ...] = ()
    printer_id: UUID | None = None
    ams_id: int | None = None
    tray_id: int | None = None
    #: What the ScadBuddy app read of the tag beside its records (#8366); None when the read
    #: did not tell it.
    chip: str | None = None
    max_ndef_bytes: int | None = None
    writable: bool | None = None

    @property
    def tells_chip(self) -> bool:
        return self.chip is not None or self.max_ndef_bytes is not None or self.writable is not None


#: The tag a tray UUID names, and the tag a UID names: any of a tag's UIDs, through
#: `filament_tag_uids` (#8148, spec G3), so both sides of a Bambu spool find one tag.
_TAG_BY_KEY: Final = {
    "tray_uuid": "SELECT id FROM filament_tags WHERE tray_uuid = %s",
    "tag_uid": "SELECT tag_id FROM filament_tag_uids WHERE uid = %s",
}


def holder_by_keys(conn: Conn, tray_uuid: str | None, tag_uid: str | None) -> UUID | None:
    """The unarchived spool with an open binding of the tray UUID, else of the UID, on
    ``conn``. The keys are cleaned already."""
    for column, key in (("tray_uuid", tray_uuid), ("tag_uid", tag_uid)):
        if key is None:
            continue
        row = conn.execute(
            "SELECT b.spool_id FROM filament_tag_bindings b"
            " JOIN filament_spools s ON s.id = b.spool_id AND s.archived_at IS NULL"
            f" WHERE b.unbound_at IS NULL AND b.tag_id = ({_TAG_BY_KEY[column]})",
            (key,),
        ).fetchone()
        if row is not None:
            holder: UUID = row["spool_id"]
            return holder
    return None


def kind_of(read: TagRead) -> m.TagKind:
    """The kind a reading claims: a Bambu tray UUID is a MIFARE tag; else the kind of the
    format its records hold (`tag_formats.format_of`), else ``other``."""
    if clean_tray_uuid(read.tray_uuid) is not None:
        return "bambu_mifare"
    fmt = format_of(read.records)
    return "other" if fmt is None else KIND_OF[fmt]


def _set_kind(conn: Conn, tag_id: UUID, read: TagRead) -> None:
    """Give the tag the kind its records' format names (R13), or ``other`` when it holds
    records in no spool format, such as a place's url (#10365). A read of no records
    keeps the kind. A Bambu tag keeps its kind."""
    if not read.records:
        return
    fmt = format_of(read.records)
    kind: m.TagKind = "other" if fmt is None else KIND_OF[fmt]
    conn.execute(
        "UPDATE filament_tags SET kind = %s"
        " WHERE id = %s AND kind <> 'bambu_mifare' AND kind <> %s",
        (kind, tag_id, kind),
    )


#: The decoded values a draft copies as they are.
_DRAFT_FIELDS: Final = (
    "colour_name",
    "rgba",
    "extra_colours",
    "diameter_mm",
    "density_g_cm3",
    "nozzle_temp_min",
    "nozzle_temp_max",
    "bed_temp_min",
    "bed_temp_max",
    "drying_temp_c",
    "drying_hours",
    "label_weight_g",
)


def draft_of(conn: Conn, decoded: m.DecodedSpool) -> m.SpoolCreate | None:
    """A new spool as ``decoded`` describes it, its material, brand and subtype found in
    the catalog by key (R12); ``None`` when no material is found. A value a spool cannot
    hold (a temperature over 1000) is left out."""
    material_id = None if not decoded.material else find_by_key(conn, "materials", decoded.material)
    if material_id is None:
        return None
    values: dict[str, object] = {
        "material_id": material_id,
        "brand_id": None if not decoded.brand else find_by_key(conn, "brands", decoded.brand),
        "subtype_id": None
        if not decoded.subtype
        else find_by_key(conn, "subtypes", decoded.subtype, material=material_id),
    }
    values |= {f: getattr(decoded, f) for f in _DRAFT_FIELDS}
    try:
        return m.SpoolCreate.model_validate(values)
    except ValidationError as exc:
        for error in exc.errors():
            # An empty `loc` is a model-level error: no one field to leave out.
            if error["loc"]:
                values.pop(str(error["loc"][0]), None)
    return m.SpoolCreate.model_validate(values)


def seen_on(conn: Conn, read: TagRead) -> tuple[UUID | None, UUID | None]:
    """``(tag_id, holder_spool_id)`` of a reading, on ``conn``'s transaction, with the
    tag marked seen. A phone or an agent with a UID makes the tag; an AMS report only
    finds it. An AMS report skips the mark when the tag row is locked: its caller holds
    spools, and binding locks the tag before them, so waiting could deadlock. An AMS mark
    keeps the records a phone or an agent last read, and is skipped when the tag was last
    seen by an AMS within `AMS_SEEN_THROTTLE_SECONDS`, which leaves `last_seen_at` at most
    that much behind."""
    uid = clean_tag_uid(read.uid)
    tray = clean_tray_uuid(read.tray_uuid)
    if read.source == "ams":
        tag_id = _find(conn, uid, tray)
        if tag_id is not None:
            locked = conn.execute(
                "SELECT id FROM filament_tags WHERE id = %s"
                " AND (last_seen_source IS DISTINCT FROM 'ams' OR last_seen_at IS NULL"
                " OR last_seen_at < now() - make_interval(secs => %s))"
                " FOR UPDATE SKIP LOCKED",
                (tag_id, AMS_SEEN_THROTTLE_SECONDS),
            ).fetchone()
            if locked is not None:
                conn.execute(
                    "UPDATE filament_tags SET last_seen_at = now(), last_seen_source = 'ams'"
                    " WHERE id = %s",
                    (tag_id,),
                )
    elif uid is None:
        return None, None
    else:
        tag_id = FilamentSpoolStore.tag_on(conn, uid, tray, kind_of(read))
        _set_kind(conn, tag_id, read)
        _mark(conn, tag_id, read)
    if tag_id is None:
        return None, None
    return tag_id, holder_by_keys(conn, tray, uid)


def _find(conn: Conn, uid: str | None, tray: str | None) -> UUID | None:
    """The tag the tray UUID names, else the one the UID names (as `holder_by_keys`)."""
    for column, key in (("tray_uuid", tray), ("tag_uid", uid)):
        if key is None:
            continue
        row = conn.execute(f"SELECT ({_TAG_BY_KEY[column]}) AS id", (key,)).fetchone()
        if row is not None and row["id"] is not None:
            found: UUID = row["id"]
            return found
    return None


def _mark(conn: Conn, tag_id: UUID, read: TagRead) -> None:
    conn.execute(
        "UPDATE filament_tags SET last_seen_at = now(), last_seen_source = %s,"
        " last_seen_records = %s WHERE id = %s",
        (read.source, Jsonb([r.model_dump() for r in read.records]), tag_id),
    )
    if read.tells_chip:
        # The last known values (#8366): a value the read left out stays as it was.
        conn.execute(
            "UPDATE filament_tags SET chip = COALESCE(%s, chip),"
            " max_ndef_bytes = COALESCE(%s, max_ndef_bytes),"
            " writable = COALESCE(%s, writable), chip_read_at = now() WHERE id = %s",
            (read.chip, read.max_ndef_bytes, read.writable, tag_id),
        )


def read_on(
    conn: Conn,
    read: TagRead,
    *,
    actor: str,
    bind_spool_id: UUID | None = None,
    marks_origin: bool = True,
    defaults: FilamentDefaults,
) -> m.TagReadResult:
    """Record a reading on ``conn``'s transaction and say what to do next. With
    ``bind_spool_id`` the tag is bound to that spool, which then holds it."""
    if bind_spool_id is not None:
        if read.source == "ams":
            raise ValueError("an AMS report never binds a tag")
        if clean_tag_uid(read.uid) is None:
            raise BindWithoutUidError()
    tag_id, holder = seen_on(conn, read)
    if bind_spool_id is not None:
        try:
            FilamentSpoolStore.bind_on(
                conn,
                bind_spool_id,
                clean_tag_uid(read.uid),
                None,
                kind_of(read),
                None,
                actor,
                marks_origin=marks_origin,
            )
        except NoSpoolError:
            raise SpoolNotFoundError(bind_spool_id) from None
        holder = bind_spool_id
    spool = None if holder is None else FilamentSpoolStore.read(conn, holder, defaults=defaults)
    tag = None if tag_id is None else FilamentSpoolStore.tag_row_on(conn, tag_id)
    # A tag a spool holds opens the spool: the binding is the stronger claim, whatever the
    # records say. Otherwise a code or spool id in the records opens what it names (#6955).
    resolved = None if spool is not None else resolve_records(conn, read.records)
    next_step: Literal["open_spool", "open_code", "bind_or_create", "none"] = (
        "open_spool" if spool else "open_code" if resolved else "bind_or_create" if tag else "none"
    )
    decoded = decode(read.records)
    draft = None if decoded is None or holder is not None else draft_of(conn, decoded)
    return m.TagReadResult(
        tag=tag, spool=spool, decoded=decoded, draft=draft, resolved=resolved, next=next_step
    )


def read(
    spools: FilamentSpoolStore,
    read: TagRead,
    *,
    actor: str,
    bind_spool_id: UUID | None = None,
    defaults: FilamentDefaults,
) -> m.TagReadResult:
    """`read_on` in one transaction."""
    with spools.transaction() as conn:
        return read_on(conn, read, actor=actor, bind_spool_id=bind_spool_id, defaults=defaults)


_BACKUP_COLUMNS: Final = "id, tag_id, uid, records, reason, job_id, actor, at"


def _backup_of(row: dict[str, Any]) -> m.TagBackup:
    return m.TagBackup.model_validate(row)


def back_up(spools: FilamentSpoolStore, body: m.TagBackupIn, *, actor: str) -> m.TagBackup:
    """Keep what a tag holds, before a write. The tag is found or made by its UID. An
    ``agent_write`` backup needs its job to be an armed ``write`` (`JobNotArmedError`)."""
    uid = clean_tag_uid(body.uid)
    if uid is None:
        raise NoUidError()
    # `seen_on` finds or makes the tag row the backup points at, and marks it seen with the
    # pre-write records: they are what the reader saw just now, from the phone, or from the
    # agent's job for an `agent_write`.
    source: m.TagSource = "agent" if body.reason == "agent_write" else "phone"
    with spools.transaction() as conn:
        if body.reason == "agent_write":
            # Before `seen_on`: a job's lock comes before its tag's, as in `finish_job`.
            expire_jobs(conn)
            job = conn.execute(
                "SELECT kind, state FROM filament_nfc_jobs WHERE id = %s FOR SHARE",
                (body.job_id,),
            ).fetchone()
            if job is None or job["kind"] != "write" or job["state"] != "armed":
                raise JobNotArmedError()
        tag_id, _ = seen_on(conn, TagRead(source=source, uid=uid, records=tuple(body.records)))
        row = conn.execute(
            "INSERT INTO filament_tag_backups (tag_id, uid, records, reason, job_id, actor)"
            f" VALUES (%s, %s, %s, %s, %s, %s) RETURNING {_BACKUP_COLUMNS}",
            (
                tag_id,
                uid,
                Jsonb([r.model_dump() for r in body.records]),
                body.reason,
                body.job_id,
                actor,
            ),
        ).fetchone()
    assert row is not None
    return _backup_of(row)


def backups(
    spools: FilamentSpoolStore, tag_id: UUID, *, limit: int = 50, before: UUID | None = None
) -> list[m.TagBackup] | None:
    """Up to ``limit`` of a tag's backups, newest first, those older than backup ``before``
    when it is given (R18); ``None`` for no such tag."""
    with spools.transaction() as conn:
        if conn.execute("SELECT 1 FROM filament_tags WHERE id = %s", (tag_id,)).fetchone() is None:
            return None
        rows = conn.execute(
            f"SELECT {_BACKUP_COLUMNS} FROM filament_tag_backups WHERE tag_id = %s"
            " AND (%s::uuid IS NULL OR (at, id) < (SELECT at, id FROM filament_tag_backups AS b"
            "  WHERE b.id = %s AND b.tag_id = %s))"
            " ORDER BY at DESC, id DESC LIMIT %s",
            (tag_id, before, before, tag_id, limit),
        ).fetchall()
    return [_backup_of(r) for r in rows]


def valid_backup(
    conn: Conn,
    backup_id: UUID,
    uid: str,
    reason: m.BackupReason,
    *,
    job_id: UUID | None = None,
) -> m.TagBackup:
    """The backup, when it covers one write of this UID for this reason (#7273 R5)."""
    row = conn.execute(
        f"SELECT {_BACKUP_COLUMNS}, now() - at AS age FROM filament_tag_backups WHERE id = %s",
        (backup_id,),
    ).fetchone()
    if row is None:
        raise BackupMismatchError()
    age = row.pop("age")
    found = _backup_of(row)
    if (
        clean_tag_uid(uid) != found.uid
        or age > BACKUP_TTL
        or found.reason != reason
        or (reason == "agent_write" and found.job_id != job_id)
    ):
        raise BackupMismatchError()
    return found


class ReadBackMismatchError(ValueError):
    """The tag does not hold what the phone sent."""

    code = "read_back_mismatch"

    def __init__(self) -> None:
        super().__init__("the tag does not hold what was sent")


class SentMismatchError(ValueError):
    """What the phone sent is not what ScadBuddy would write for this spool now."""

    code = "sent_mismatch"

    def __init__(self) -> None:
        super().__init__("the records sent are not what ScadBuddy writes for this spool now")


class UnknownFormatError(ValueError):
    """The records sent are not one OpenSpool or OpenTag3D record."""

    code = "unknown_format"

    def __init__(self) -> None:
        super().__init__("the records sent are not one OpenSpool or OpenTag3D record")


class TagBackupNotFoundError(LookupError):
    """No such tag, or no such backup of it."""


#: The URI record's prefixes, by identifier code (NFC Forum URI RTD), as Web NFC expands
#: them (https://w3c.github.io/web-nfc/, "Parsing NDEF well-known U records"); the page's
#: ``URI_PREFIXES`` (``frontend/src/lib/webNfc.ts``) is the same list.
_URI_PREFIXES: Final = (
    "", "http://www.", "https://www.", "http://", "https://", "tel:", "mailto:",
    "ftp://anonymous:anonymous@", "ftp://ftp.", "ftps://", "sftp://", "smb://", "nfs://",
    "ftp://", "dav://", "news:", "telnet://", "imap:", "rtsp://", "urn:", "pop:", "sip:",
    "sips:", "tftp:", "btspp://", "btl2cap://", "btgoep://", "tcpobex://", "irdaobex://",
    "file://", "urn:epc:id:", "urn:epc:tag:", "urn:epc:pat:", "urn:epc:raw:", "urn:epc:",
    "urn:nfc:",
)  # fmt: skip


def _nested_records(data: bytes) -> list[tuple[int, bytes, bytes]] | None:
    """The ``(tnf, type, payload)`` of each record of a raw NDEF message (a smart poster's
    payload), from each header's MB, ME, CF, SR, IL and TNF (NFC Forum NDEF 1.0, 3.2).
    ``None`` when the bytes are cut short or a record is chunked, as the page's
    ``parseMessage`` answers."""
    out: list[tuple[int, bytes, bytes]] = []
    at = 0

    def take(n: int) -> bytes | None:
        nonlocal at
        if at + n > len(data):
            return None
        part = data[at : at + n]
        at += n
        return part

    while at < len(data):
        head = take(2)
        if head is None:
            return None
        flags = head[0]
        if flags & 0x20:
            return None
        size = take(1 if flags & 0x10 else 4)
        if size is None:
            return None
        id_length = 0
        if flags & 0x08:
            il = take(1)
            if il is None:
                return None
            id_length = il[0]
        type_ = take(head[1])
        id_ = take(id_length)
        payload = take(int.from_bytes(size, "big"))
        if type_ is None or id_ is None or payload is None:
            return None
        out.append((flags & 0x07, type_, payload))
        if flags & 0x40:
            break
    return out if out and at == len(data) else None


def _nested_key(tnf: int, type_: bytes, payload: bytes) -> tuple[object, ...]:
    """A record in a smart poster as it is compared: a "U" record by its URL, its prefix
    code expanded; any other by its payload. Its id is not compared, as at the top level."""
    if tnf == 1 and type_ == b"U" and payload and payload[0] < len(_URI_PREFIXES):
        try:
            # "utf-8-sig" drops a leading BOM, as the page's TextDecoder does.
            rest = payload[1:].decode("utf-8-sig")
        except UnicodeDecodeError:
            pass
        else:
            return (tnf, type_.hex(), "url", _URI_PREFIXES[payload[0]] + rest)
    return (tnf, type_.hex(), "hex", payload.hex())


def _compared(record: m.NdefRecord) -> tuple[object, ...]:
    body: object = record.data_hex
    if record.record_type == "smart-poster":
        nested = _nested_records(bytes.fromhex(record.data_hex))
        if nested is not None:
            body = tuple(_nested_key(*one) for one in nested)
    return (record.record_type, record.media_type, body)


def same_records(a: Sequence[m.NdefRecord], b: Sequence[m.NdefRecord]) -> bool:
    """Two record lists are equal when their ``(record_type, media_type, data_hex)``
    triples are, in order (``data_hex`` is lower case already). A smart poster's data is
    compared by the records it holds (`_nested_key`): Web NFC writes the nested message
    itself, with its own URI prefix codes and SR/IL flags (https://w3c.github.io/web-nfc/,
    "map a URL to NDEF"), so a correct write can read back as other bytes. A poster that
    does not parse, and every other type, is compared byte for byte. The page's
    ``sameRecords`` (``frontend/src/lib/webNfc.ts``) uses the same rule."""
    return [_compared(r) for r in a] == [_compared(r) for r in b]


def _encoded(
    spool: m.Spool, fmt: TagFormat, empty_weight_g: Callable[[UUID], int | None]
) -> m.TagRecords:
    insert = spool.effective.insert_type_id
    weight = None if insert is None else empty_weight_g(insert)
    encoded = encode(fmt, facts_of(spool, weight))
    return m.TagRecords(format=encoded.format, records=encoded.records, warnings=encoded.warnings)


def ndef_message_bytes(records: Sequence[m.NdefRecord], lang: str = "en") -> int:
    """The bytes of the NDEF message these records make, as Android counts it against
    ``Ndef.getMaxSize()`` (NFC Forum NDEF 1.0, section 3.2: a header byte, the type length, a
    payload length of 1 byte (SR) or 4, an id length when there is an id, then the type, id
    and payload). The page's ``ndefMessageBytes`` (``frontend/src/lib/webNfc.ts``) counts the
    same way: a text record's payload is its status byte, its language and its text; a URL is
    counted with no prefix code saved, so the count is never low; no records is one empty
    record (3 bytes)."""

    def one(record: m.NdefRecord) -> int:
        data = len(record.data_hex) // 2
        kind = record.record_type
        type_len, payload = 0, data
        if kind == "empty":
            payload = 0
        elif kind == "text":
            type_len, payload = 1, 1 + len((record.lang or lang).encode()) + data
        elif kind == "url":
            type_len, payload = 1, 1 + data
        elif kind == "smart-poster":
            type_len = 2
        elif kind == "mime":
            type_len = len((record.media_type or "application/octet-stream").encode())
        elif kind == "absolute-url":
            type_len, payload = data, 0
        elif kind.startswith(":"):
            type_len = len(kind) - 1
        elif ":" in kind:
            type_len = len(kind)
        id_len = len(record.id.encode()) if record.id else 0
        return 2 + (1 if payload < 256 else 4) + (1 if id_len else 0) + type_len + id_len + payload

    return 3 if not records else sum(one(r) for r in records)


def _capacity_of(conn: Conn, uid: str) -> tuple[int | None, str | None]:
    """The tag's last known ``(max_ndef_bytes, chip)`` by its UID (#8366)."""
    tag_id = _find(conn, clean_tag_uid(uid), None)
    if tag_id is None:
        return None, None
    row = conn.execute(
        "SELECT max_ndef_bytes, chip FROM filament_tags WHERE id = %s", (tag_id,)
    ).fetchone()
    return (None, None) if row is None else (row["max_ndef_bytes"], row["chip"])


def records_for_spool(
    spools: FilamentSpoolStore,
    spool_id: UUID,
    body: m.TagRecordsIn,
    *,
    default: TagFormat,
    empty_weight_g: Callable[[UUID], int | None],
    defaults: FilamentDefaults,
) -> m.TagRecords | None:
    """The records that put the spool on the tag, in the tag's own format, else
    ``default``; ``None`` for no such spool, before the backup is checked. The backup must
    cover this write: it holds the records the tag holds now (R19). A message larger than
    the tag's last known capacity gets a warning (#8366); the phone refuses that write."""
    with spools.transaction() as conn:
        spool = FilamentSpoolStore.read(conn, spool_id, defaults=defaults)
        if spool is None:
            return None
        backup = valid_backup(conn, body.backup_id, body.uid, "spool_write")
        if not same_records(body.records, backup.records):
            raise BackupMismatchError()
        holds, chip = _capacity_of(conn, body.uid)
    out = _encoded(spool, pick_format(body.records, default), empty_weight_g)
    needs = ndef_message_bytes(out.records)
    if holds is not None and needs > holds:
        name = f"this {chip}" if chip else "this tag"
        out.warnings.append(
            f"The records need {needs} bytes, and {name} holds {holds}: the write would fail."
            " Use a tag that holds more."
        )
    return out


def written(
    spools: FilamentSpoolStore,
    spool_id: UUID,
    body: m.TagWrittenIn,
    *,
    actor: str,
    default: TagFormat,
    defaults: FilamentDefaults,
    empty_weight_g: Callable[[UUID], int | None],
) -> m.TagReadResult:
    """Check a write and bind the tag, in one transaction: the backup covers it, the tag
    holds what was sent, and what was sent is what `records_for_spool` gives now, in the
    format it would choose (R20). The check runs after the bind, which holds the spool's
    lock, so no edit slips in between; a refusal rolls the bind back. The spool then
    holds the tag, with the format's origin and the write's time (R11).
    `SpoolNotFoundError` for no such spool, before the backup is checked."""
    with spools.transaction() as conn:
        if (
            conn.execute("SELECT 1 FROM filament_spools WHERE id = %s", (spool_id,)).fetchone()
            is None
        ):
            raise SpoolNotFoundError(spool_id)
        backup = valid_backup(conn, body.backup_id, body.uid, "spool_write")
        if not same_records(body.sent, body.read_back):
            raise ReadBackMismatchError()
        fmt = format_of(body.sent) if len(body.sent) == 1 else None
        if fmt is None:
            raise UnknownFormatError()
        result = read_on(
            conn,
            TagRead(source="phone", uid=body.uid, records=tuple(body.read_back)),
            actor=actor,
            bind_spool_id=spool_id,
            marks_origin=False,
            defaults=defaults,
        )
        assert result.spool is not None
        want = _encoded(result.spool, pick_format(backup.records, default), empty_weight_g)
        if not same_records(body.sent, want.records):
            raise SentMismatchError()
        FilamentSpoolStore.set_origin(
            conn,
            spool_id,
            actor,
            data_origin=ORIGIN_OF[fmt],
            tag_encoded_at=datetime.now(UTC),
        )
        # The origin changed the spool row after `read_on` read it.
        return result.model_copy(
            update={"spool": FilamentSpoolStore.read(conn, spool_id, defaults=defaults)}
        )


def restore_records(
    spools: FilamentSpoolStore, tag_id: UUID, backup_id: UUID, body: m.TagRecordsIn
) -> m.TagRecords:
    """The records of an old backup, to write back. ``body.backup_id`` is the fresh
    backup (reason ``restore``) of the tag as it is now, and is of this tag.
    `TagBackupNotFoundError` for no such tag or backup."""
    with spools.transaction() as conn:
        old = conn.execute(
            "SELECT records FROM filament_tag_backups WHERE id = %s AND tag_id = %s",
            (backup_id, tag_id),
        ).fetchone()
        if old is None:
            raise TagBackupNotFoundError()
        fresh = valid_backup(conn, body.backup_id, body.uid, "restore")
        if fresh.tag_id != tag_id or not same_records(body.records, fresh.records):
            raise BackupMismatchError()
    records = [m.NdefRecord.model_validate(r) for r in old["records"]]
    return m.TagRecords(format=format_of(records), records=records)


class NfcJobNotFoundError(LookupError):
    """No such NFC job."""


class JobNotPendingError(ValueError):
    """Only a pending NFC job can be armed."""

    code = "job_not_pending"

    def __init__(self) -> None:
        super().__init__("the NFC job is not pending: another page armed it, or it ended")


class JobNotArmedError(ValueError):
    """Only an armed NFC job takes a result, and only an armed write job a backup."""

    code = "job_not_armed"

    def __init__(self) -> None:
        super().__init__("no armed NFC job of this kind: it is pending, ended or unknown")


class RecordsMismatchError(ValueError):
    """A write job's claim names no hash, or not the hash of the job's records (#7273 R22)."""

    code = "records_mismatch"

    def __init__(self) -> None:
        super().__init__(
            "`records_sha256` is not the hash of this write job's records: show the job again"
        )


class RecordsHashNotTakenError(ValueError):
    """A read job's claim names a records hash; a read job has no records."""

    code = "records_sha256_not_taken"

    def __init__(self) -> None:
        super().__init__("a read job has no records, so its claim takes no `records_sha256`")


_JOB_COLUMNS: Final = (
    "id, kind, records, created_by, state, result, created_at, expires_at, armed_by,"
    " EXISTS (SELECT 1 FROM filament_tag_backups AS b WHERE b.job_id = filament_nfc_jobs.id"
    " AND b.reason = 'agent_write') AS write_begun"
)

#: The error a begun write ends with when no read-back came within `BACKUP_TTL`.
NO_READ_BACK: Final = (
    f"no read-back came within {BACKUP_TTL.total_seconds() / 60:g} minutes of the backup:"
    " the tag may hold the new records, and its backup can restore it"
)


class WriteBegunError(ValueError):
    """A write job whose backup exists has begun: only its result ends it."""

    code = "write_begun"

    def __init__(self) -> None:
        super().__init__(
            "the write has begun (its tag is backed up): the job ends only with its result"
        )


def _job_of(row: dict[str, Any]) -> m.NfcJob:
    return m.NfcJob.model_validate(row)


def expire_jobs(conn: Conn) -> None:
    """End every open job whose time is up. Every job function runs it first. An armed job
    whose ``agent_write`` backup exists has begun its write (``write_begun``), so it never
    ends ``expired``: `finish_job` takes its result whenever it comes (#7419 review). Once
    its newest backup is past `BACKUP_TTL`, which no result can be checked against, it ends
    ``failed`` with the code ``no_read_back`` and that backup's id.

    The due jobs are locked first, in id order, with ``SKIP LOCKED``: a job another
    transaction holds (`back_up`'s ``FOR SHARE``, a finish or a cancel) is left for the next
    call, so this never waits on a job's lock, and a read never queues behind a begun
    write. A caller that then locks its own job can still meet a rare deadlock, which
    Postgres ends by aborting one of the two. The backups are read after, in later
    statements, so each one sees what committed before its job was locked (#7419 rounds 3
    and 4)."""
    due = [
        row["id"]
        for row in conn.execute(
            "SELECT id FROM filament_nfc_jobs WHERE state IN ('pending', 'armed')"
            " AND expires_at <= now() ORDER BY id FOR UPDATE SKIP LOCKED"
        ).fetchall()
    ]
    if not due:
        return
    conn.execute(
        "UPDATE filament_nfc_jobs AS j SET state = 'failed', result = jsonb_build_object("
        "'error', %s::text, 'code', 'no_read_back', 'backup_id',"
        " (SELECT b.id::text FROM filament_tag_backups AS b WHERE b.job_id = j.id"
        " AND b.reason = 'agent_write' ORDER BY b.at DESC, b.id DESC LIMIT 1))"
        " WHERE j.id = ANY(%s) AND j.state = 'armed'"
        " AND (SELECT max(b.at) FROM filament_tag_backups AS b WHERE b.job_id = j.id"
        " AND b.reason = 'agent_write') <= now() - make_interval(secs => %s)",
        (NO_READ_BACK, due, BACKUP_TTL.total_seconds()),
    )
    conn.execute(
        "UPDATE filament_nfc_jobs AS j SET state = 'expired'"
        " WHERE j.id = ANY(%s) AND j.state IN ('pending', 'armed')"
        " AND NOT EXISTS (SELECT 1 FROM filament_tag_backups AS b"
        " WHERE b.job_id = j.id AND b.reason = 'agent_write')",
        (due,),
    )


def create_job(spools: FilamentSpoolStore, body: m.NfcJobIn, *, actor: str) -> m.NfcJob:
    """Queue a job for the phone page. ``ttl_s`` is how long it waits for a person to arm
    it; arming gives the run `ARM_SECONDS` to finish (`claim_job`), and a write whose
    backup exists is waited for until its result or `BACKUP_TTL` (`expire_jobs`)."""
    records = None if body.records is None else Jsonb([r.model_dump() for r in body.records])
    with spools.transaction() as conn:
        expire_jobs(conn)
        row = conn.execute(
            "INSERT INTO filament_nfc_jobs (kind, records, created_by, expires_at)"
            " VALUES (%s, %s, %s, now() + make_interval(secs => %s))"
            f" RETURNING {_JOB_COLUMNS}",
            (body.kind, records, actor, body.ttl_s),
        ).fetchone()
    assert row is not None
    return _job_of(row)


def pending_jobs(spools: FilamentSpoolStore) -> list[m.NfcJob]:
    """The jobs no page armed yet, oldest first."""
    with spools.transaction() as conn:
        expire_jobs(conn)
        rows = conn.execute(
            f"SELECT {_JOB_COLUMNS} FROM filament_nfc_jobs WHERE state = 'pending'"
            " ORDER BY created_at, id"
        ).fetchall()
    return [_job_of(r) for r in rows]


def get_job(spools: FilamentSpoolStore, job_id: UUID) -> m.NfcJob | None:
    with spools.transaction() as conn:
        expire_jobs(conn)
        row = conn.execute(
            f"SELECT {_JOB_COLUMNS} FROM filament_nfc_jobs WHERE id = %s", (job_id,)
        ).fetchone()
    return None if row is None else _job_of(row)


def _locked_job(conn: Conn, job_id: UUID) -> m.NfcJob:
    """The job, locked ``FOR UPDATE``. Its row, ``write_begun`` included, is read in a
    statement after the lock, so a backup `back_up` committed while this waited counts
    (#7419 round 3)."""
    if (
        conn.execute(
            "SELECT id FROM filament_nfc_jobs WHERE id = %s FOR UPDATE", (job_id,)
        ).fetchone()
        is None
    ):
        raise NfcJobNotFoundError()
    row = conn.execute(
        f"SELECT {_JOB_COLUMNS} FROM filament_nfc_jobs WHERE id = %s", (job_id,)
    ).fetchone()
    assert row is not None
    return _job_of(row)


def _set_job(conn: Conn, job_id: UUID, state: m.NfcJobState, result: dict[str, Any]) -> m.NfcJob:
    row = conn.execute(
        f"UPDATE filament_nfc_jobs SET state = %s, result = %s WHERE id = %s"
        f" RETURNING {_JOB_COLUMNS}",
        (state, Jsonb(result), job_id),
    ).fetchone()
    assert row is not None
    return _job_of(row)


def claim_job(
    spools: FilamentSpoolStore, job_id: UUID, body: m.NfcJobClaimIn | None, *, actor: str
) -> m.NfcJob:
    """Arm a pending job for the page whose person tapped Arm. `JobNotPendingError` for a
    job in any other state, so one page runs it; `NfcJobNotFoundError` for no such job. A
    write job is armed only with the hash of its records (#7273 R22): a missing or other
    one is `RecordsMismatchError`, and the job stays pending. A read job takes no hash
    (`RecordsHashNotTakenError`). Arming sets ``expires_at`` `ARM_SECONDS` ahead: the run
    has its own time, whatever was left of the wait."""
    sent = None if body is None else body.records_sha256
    with spools.transaction() as conn:
        expire_jobs(conn)
        job = _locked_job(conn, job_id)
        if job.state != "pending":
            raise JobNotPendingError()
        if job.records is None:
            if sent is not None:
                raise RecordsHashNotTakenError()
        elif sent != m.records_sha256(job.records):
            raise RecordsMismatchError()
        row = conn.execute(
            "UPDATE filament_nfc_jobs SET state = 'armed', armed_by = %s,"
            " expires_at = now() + make_interval(secs => %s) WHERE id = %s"
            f" RETURNING {_JOB_COLUMNS}",
            (actor, ARM_SECONDS, job_id),
        ).fetchone()
    assert row is not None
    return _job_of(row)


def finish_job(
    spools: FilamentSpoolStore,
    job_id: UUID,
    body: m.NfcJobResultIn,
    *,
    actor: str,
    defaults: FilamentDefaults,
) -> m.NfcJob:
    """End an armed job with what the page got from the tag. `NfcJobNotFoundError` for no
    such job, `JobNotArmedError` for a job that is not armed. A read goes through `read_on`. A write
    needs its own ``agent_write`` backup (`BackupMismatchError`), and is done only when the
    read-back equals the records the job sent. Either way the tag is marked seen with the
    read-back, so a failed write still records what the tag holds."""
    with spools.transaction() as conn:
        expire_jobs(conn)
        job = _locked_job(conn, job_id)
        if job.state != "armed":
            raise JobNotArmedError()
        if body.error is not None:
            return _set_job(conn, job_id, "failed", {"error": body.error})
        records = [r.model_dump() for r in body.records]
        uid = clean_tag_uid(body.uid)
        reading = TagRead(
            source="agent",
            uid=body.uid,
            records=tuple(body.records),
            chip=body.chip,
            max_ndef_bytes=body.max_ndef_bytes,
            writable=body.writable,
        )
        if job.kind == "read":
            found = read_on(conn, reading, actor=actor, defaults=defaults)
            result = found.model_dump(mode="json") | {
                "uid": uid,
                "records": records,
                # What this read told of the chip (#8366), None where it told nothing.
                "chip": body.chip,
                "max_ndef_bytes": body.max_ndef_bytes,
                "writable": body.writable,
            }
            return _set_job(conn, job_id, "done", result)
        if body.backup_id is None or body.uid is None:
            raise BackupMismatchError()
        valid_backup(conn, body.backup_id, body.uid, "agent_write", job_id=job_id)
        result = {"uid": uid, "records": records, "backup_id": str(body.backup_id)}
        seen_on(conn, reading)
        if not same_records(job.records or [], body.records):
            return _set_job(
                conn, job_id, "failed", {"error": str(ReadBackMismatchError())} | result
            )
        return _set_job(conn, job_id, "done", result)


def cancel_job(spools: FilamentSpoolStore, job_id: UUID) -> m.NfcJob:
    """End a pending or armed job as ``cancelled``: its agent stopped waiting, so no page
    may arm it or post its result (#7273 M1). A job that has ended already is answered as
    it is, unchanged. `WriteBegunError` for a write whose backup exists: the tag may hold
    the new records, so only its result (or `expire_jobs`) ends it (#7419 review).
    `NfcJobNotFoundError` for no such job."""
    with spools.transaction() as conn:
        expire_jobs(conn)
        job = _locked_job(conn, job_id)
        if job.state not in ("pending", "armed"):
            return job
        if job.write_begun:
            raise WriteBegunError()
        row = conn.execute(
            f"UPDATE filament_nfc_jobs SET state = 'cancelled' WHERE id = %s"
            f" RETURNING {_JOB_COLUMNS}",
            (job_id,),
        ).fetchone()
    assert row is not None
    return _job_of(row)
