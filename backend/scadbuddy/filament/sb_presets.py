"""ScadBuddy's own filament presets (#7176, plan 2026-11-23-scadbuddy-filament-presets.md),
and its process presets in the same table, by ``kind`` (#9991).

ScadBuddy is the record of a filament preset. A preset is a row of ``filament_presets``
whose current document is a blob (``blob_refs`` holder `HOLDER`, holder id
``<id>:<version>``, one hold per version); a changed document is a new version of the
same preset (`FilamentPresetStore.version_on`), so every binding that names it
(``sb-<id>``, `slicing/own_presets.py`) takes the change. ``source`` says who owns it:
``3dfp`` and ``manual`` are ScadBuddy's, and Bambuddy gets only a mirror; ``bambuddy``
(made in Bambuddy) is Bambuddy's, and each refresh takes a new version of it when
Bambuddy's ``updated_at`` moved (`refresh_bambuddy`).

`adopt_held` turns each binding that still names a Bambuddy local preset into an
``sb-`` ref (Decision 6): to the ScadBuddy preset with that Bambuddy id, else to a new one
made from Bambuddy's document. `import_presets` runs `refresh_bambuddy` and then
`adopt_held`, and nothing else imports Bambuddy's presets (#7244, the owner's decisions of
2026-11-23: ScadBuddy owns its presets, and Bambuddy is at most a mirror target or the
source of a one-time import). Every import reads Bambuddy itself (`LivePresets`: the
list, then each preset it needs), never a copy: no copy of Bambuddy's local presets is
kept, and a native slice never reads one. It runs in three places only:

- the Schedule's pull (`spools/activities.py` `filament_pull_activity`), after the spools,
  only while ``filament_sync.presets`` pulls (``bb_to_sb`` or ``two_way``) and the links
  are the configured Bambuddy's;
- a person's or the agent's one-time import (``POST /filament/presets/bambuddy-import``),
  whatever the direction is;
- the API's start (`adopt_at_start`): only `adopt_held`, only while a binding still names a
  Bambuddy local id, whatever the direction is. It is how the bindings made before #7244
  became ``sb-`` refs when the copy went; afterwards a binding that names a Bambuddy local
  id is an error the print dialog shows (`bambuddy/resolver.py`).

The bytes go to the blob store, which SQL cannot write, so the import is code that the
deployed API runs.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import logging
from collections.abc import Callable, Collection
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Final, Literal, Protocol
from uuid import UUID

from fastapi import status
from psycopg import Connection
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool
from pydantic import BaseModel

from scadbuddy.bambuddy.client import BambuddyClient, client_for
from scadbuddy.bambuddy.models import LocalPresetDetail
from scadbuddy.core.credentials import strip_credentials
from scadbuddy.core.problems import ApiError
from scadbuddy.filament.bb_sync_nudge import instance_for
from scadbuddy.filament.preset_forks import ForkPin
from scadbuddy.filament.preset_history import (
    FROM_BAMBUDDY,
    PresetHistory,
    commit_written,
    import_message,
)
from scadbuddy.filament.rfid_push import acquire_lock
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.orders.attachments import keep_file, read_blob
from scadbuddy.slicing.own_presets import OwnRow, PresetKind, facts, sb_id, sb_ref
from scadbuddy.store import BlobStore

logger = logging.getLogger(__name__)

Conn = Connection[DictRow]
Source = Literal["3dfp", "bambuddy", "manual"]
#: A version's commit message (`filament_preset_versions.message`): the text, one made
#: from the preset's id (`preset_history.import_message`), or None for the default one.
Message = str | Callable[[int], str] | None

#: The ``blob_refs`` holder of a preset's versions.
HOLDER: Final = "filament_preset"
#: The transaction lock every write of a preset row takes, so two adoptions of one
#: Bambuddy id make one preset.
LOCK: Final = "scadbuddy:filament:presets"
#: The binding tables, each with the column of its owner.
BINDINGS: Final = ("filament_spool_type_presets", "filament_spool_presets")
#: How many preset documents `FilamentPresetStore.documents` reads from the blob store at
#: once. Each cold read pays its own round trips (the index row, then the object), so
#: the native catalogue's first build (`slicing/catalogue.py`
#: `_own_choices`) asks for every preset at once.
DOCUMENT_READS: Final = 8


class PresetSource(Protocol):
    """Where an import reads Bambuddy's local presets (`LivePresets`; a test's is in
    memory)."""

    async def stamps(self) -> dict[int, str | None]:
        """Each preset's ``updated_at``, by id."""
        ...

    async def documents(self, ids: Collection[int]) -> dict[int, LocalPresetDetail]:
        """The presets of ``ids`` with their documents; an id it lacks is left out."""
        ...


class LivePresets:
    """Bambuddy's filament local presets read now, for a one-time import: one list, then
    ``GET /local-presets/{id}`` only for a listed id the import asks for. A preset gone
    since the list is left out."""

    def __init__(self, client: BambuddyClient) -> None:
        self._client = client
        self._listed: dict[int, str | None] | None = None

    async def stamps(self) -> dict[int, str | None]:
        if self._listed is None:
            listing = await self._client.local_presets()
            self._listed = {row.id: row.updated_at for row in listing.filament}
        return dict(self._listed)

    async def documents(self, ids: Collection[int]) -> dict[int, LocalPresetDetail]:
        listed = await self.stamps()
        found: dict[int, LocalPresetDetail] = {}
        for preset_id in sorted(set(ids) & listed.keys()):
            try:
                found[preset_id] = await self._client.local_preset(preset_id)
            except ApiError as error:
                if error.status != status.HTTP_404_NOT_FOUND:
                    raise
        return found


class FilamentPreset(BaseModel):
    """A ScadBuddy filament preset, without its document."""

    id: int
    name: str
    source: Source
    type_id: UUID | None
    printer_model: str | None
    nozzle_diameter: str | None
    tdfp_id: int | None
    fetch_run_id: UUID | None
    version: int
    blob_key: str
    sha256: str
    filament_type: str | None
    filament_colour: str | None
    compatible_printers: list[str]
    bb_preset_id: int | None
    #: The Bambuddy ``bb_preset_id`` belongs to (`bb_sync_nudge.instance_for`); ``None``
    #: for a row from before it was kept, taken for the configured one's.
    bb_instance: str | None
    #: Bambuddy's ``updated_at`` of ``bb_preset_id``, as it sent it: for a ``bambuddy``
    #: preset when its document was last taken (`refresh_bambuddy`); for a ``3dfp`` or
    #: ``manual`` one, of the mirror's last write (`preset_mirror._mirrored`; ``None`` for a
    #: preset sent before the mirror kept it, until its next mirror write), which the links'
    #: reset compares to prove the same Bambuddy (#7343).
    bb_updated_at: str | None
    mirrored_sha256: str | None
    #: Why the mirror's last send failed, or, after a successful send, a note that is no
    #: failure: the untracked copy a lost create left in Bambuddy (`preset_mirror._mirrored`).
    mirror_error: str | None
    mirror_error_at: datetime | None
    #: The pin of a fork (`preset_forks.py`): the base preset, the base's version it
    #: follows and the keys it sets itself; all three ``None`` on a preset that is no fork.
    base_id: int | None
    base_version: int | None
    own_keys: list[str] | None
    #: What the preset is for; a ``process`` one is manual and never bound, mirrored or
    #: fetched (migration ``process_presets``).
    kind: PresetKind
    created_at: datetime
    updated_at: datetime


_COLUMNS = ", ".join(FilamentPreset.model_fields)


def document_bytes(doc: dict[str, Any]) -> bytes:
    """A document as the store keeps it: JSON, indented as a profile fetch writes it."""
    return json.dumps(doc, indent=4, ensure_ascii=False).encode()


async def keep_document(blobs: BlobStore, body: bytes) -> tuple[str, str]:
    """``body`` kept as a blob; its key and sha256. Held by no row yet: the caller's
    write holds it (`create_on`, `version_on`) before the sweep's grace ends."""
    sha256 = hashlib.sha256(body).hexdigest()
    return await keep_file(blobs, io.BytesIO(body), sha256), sha256


def _hold(conn: Conn, key: str, preset_id: int, version: int) -> None:
    conn.execute(
        "INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES (%s, %s, %s)"
        " ON CONFLICT DO NOTHING",
        (key, HOLDER, f"{preset_id}:{version}"),
    )


def lock_presets_on(conn: Conn) -> None:
    """`LOCK` for ``conn``'s transaction: every write of a preset row takes it."""
    _lock(conn)


class NameTakenError(Exception):
    """A write would give a preset a name another preset of its kind has (#10093): a name
    names one preset, so a list that shows presets by name never shows one for another.
    ``holder`` is that other preset's id. The message never holds the name."""

    def __init__(self, kind: PresetKind, holder: int) -> None:
        super().__init__(f"{kind} preset {sb_ref(holder)} already has this name")
        self.kind, self.holder = kind, holder


def name_holder_on(
    conn: Conn, name: str, kind: PresetKind, *, but: int | None = None
) -> int | None:
    """The id of a preset of ``kind`` named ``name``, other than ``but``, or ``None``
    (#10093). Under `LOCK`, so no write names one meanwhile. Rows that shared a name before
    #10093 stay as they are: the oldest is answered. A deleted preset holds no name."""
    row = conn.execute(
        "SELECT id FROM filament_presets WHERE name = %s AND kind = %s"
        " AND id IS DISTINCT FROM %s AND deleted_at IS NULL ORDER BY id LIMIT 1",
        (name, kind, but),
    ).fetchone()
    return None if row is None else int(row["id"])


def name_free_on(conn: Conn, name: str, kind: PresetKind, *, but: int | None = None) -> None:
    """Raise `NameTakenError` when `name_holder_on` answers a preset."""
    holder = name_holder_on(conn, name, kind, but=but)
    if holder is not None:
        raise NameTakenError(kind, holder)


def kept_name_on(conn: Conn, preset_id: int, name: str) -> tuple[str, int | None]:
    """The name a refresh writes for preset ``preset_id`` (#10096): ``name`` and ``None``
    when it is the preset's own name or no other preset of its kind has it; else the
    preset's current name and the id of the preset that has ``name``. A refresh (a
    Bambuddy edit, a 3DFP re-fetch) writes the rest of its document either way, under the
    name answered (`NamedDocuments`). Under `LOCK`."""
    row = conn.execute(
        "SELECT name, kind FROM filament_presets WHERE id = %s", (preset_id,)
    ).fetchone()
    if row is None:
        raise LookupError(f"no filament preset {preset_id}")
    if row["name"] == name:
        return name, None
    holder = name_holder_on(conn, name, row["kind"], but=preset_id)
    return (name, None) if holder is None else (row["name"], holder)


def likely_name(pool: ConnectionPool[Conn], preset_id: int, name: str) -> str:
    """The name `kept_name_on` answers now, read without `LOCK`: a guess at the name a
    refresh's transaction will decide, so its document can be kept before it."""
    with pool.connection() as conn:
        return kept_name_on(conn, preset_id, name)[0]


#: The field of a filament preset's document, besides ``name``, that holds the preset's own
#: name: Bambu Studio's user preset files carry it, a list of one entry per filament.
SETTINGS_ID: Final = "filament_settings_id"


def named_document(doc: dict[str, Any], name: str) -> dict[str, Any]:
    """A copy of ``doc`` whose ``name`` is ``name``, and whose `SETTINGS_ID` entries that
    held ``doc``'s own name hold ``name`` (#10100)."""
    own = doc.get("name")
    named = {**doc, "name": name}
    ids = named.get(SETTINGS_ID)
    if isinstance(ids, str) and ids == own:
        named[SETTINGS_ID] = name
    elif isinstance(ids, list):
        named[SETTINGS_ID] = [name if entry == own else entry for entry in ids]
    return named


class NameMovedError(Exception):
    """The name a refresh's transaction decided (`kept_name_on`) has no document kept for
    it in ``named``: the caller keeps one (`NamedDocuments.keep`) and writes again."""

    def __init__(self, named: NamedDocuments, name: str) -> None:
        super().__init__("a preset's name moved since its document was kept")
        self.named, self.name = named, name


@dataclass
class NamedDocuments:
    """A refreshed document under each name its write may give it (#10100): ``wanted``,
    the name it brings, or the preset's own name when another preset has ``wanted``
    (`kept_name_on`). The name the version keeps is the one its document holds, so the
    version's row and its document agree, and a restore of it gives that name. Each
    name's document is kept as a blob before the write's transaction (`keep`), which
    takes the one of the name it decides (`blob`)."""

    doc: dict[str, Any]
    wanted: str
    kept: dict[str, tuple[str, str]] = field(default_factory=dict)

    def document(self, name: str) -> dict[str, Any]:
        """The document under ``name``: ``doc`` itself under ``wanted``."""
        return self.doc if name == self.wanted else named_document(self.doc, name)

    async def keep(self, blobs: BlobStore, *names: str) -> None:
        """The document under each of ``names`` kept as a blob (`keep_document`)."""
        for name in names:
            if name not in self.kept:
                self.kept[name] = await keep_document(blobs, document_bytes(self.document(name)))

    def blob(self, name: str) -> tuple[str, str]:
        """The key and sha256 of the document under ``name``; `NameMovedError` when
        none was kept."""
        try:
            return self.kept[name]
        except KeyError:
            raise NameMovedError(self, name) from None


#: How many times a refresh keeps a document under a name its transaction decided and
#: writes again (`NameMovedError`). After the last, it skips that preset with a warning
#: that names it and writes the rest; the next refresh tries it again.
NAME_TRIES: Final = 3


def _lock(conn: Conn) -> None:
    conn.execute("SELECT pg_advisory_xact_lock(hashtext(%s))", (LOCK,))


def create_on(
    conn: Conn,
    *,
    name: str,
    source: Source,
    key: str,
    sha256: str,
    doc: dict[str, Any],
    made_by: str,
    type_id: UUID | None = None,
    printer_model: str | None = None,
    nozzle_diameter: str | None = None,
    tdfp_id: int | None = None,
    fetch_run_id: UUID | None = None,
    bb_preset_id: int | None = None,
    bb_instance: str | None = None,
    bb_updated_at: str | None = None,
    mirrored_sha256: str | None = None,
    message: Message = None,
    fork: ForkPin | None = None,
    kind: PresetKind = "filament",
) -> int:
    """A new preset of ``kind`` at version 1, its blob ``key`` held, with ``message`` for
    its commit (`preset_history.py`) and ``fork``'s pin on the row and the version; its id.
    `NameTakenError` when another preset of ``kind`` has ``name`` (#10093). On ``conn``, in
    the caller's transaction."""
    _lock(conn)
    name_free_on(conn, name, kind)
    filament_type, colour, printers = facts(doc)
    base_id, base_version, own_keys = _pin(fork)
    row = conn.execute(
        "INSERT INTO filament_presets (name, source, type_id, printer_model, nozzle_diameter,"
        " tdfp_id, fetch_run_id, blob_key, sha256, filament_type, filament_colour,"
        " compatible_printers, bb_preset_id, bb_instance, bb_updated_at, mirrored_sha256,"
        " base_id, base_version, own_keys, kind)"
        " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)"
        " RETURNING id",
        (
            name,
            source,
            type_id,
            printer_model,
            nozzle_diameter,
            tdfp_id,
            fetch_run_id,
            key,
            sha256,
            filament_type,
            colour,
            printers,
            bb_preset_id,
            bb_instance,
            bb_updated_at,
            mirrored_sha256,
            base_id,
            base_version,
            own_keys,
            kind,
        ),
    ).fetchone()
    assert row is not None
    preset_id: int = row["id"]
    conn.execute(
        "INSERT INTO filament_preset_versions (preset_id, version, blob_key, sha256,"
        " fetch_run_id, bb_updated_at, made_by, message, base_id, base_version, own_keys)"
        " VALUES (%s, 1, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
        (
            preset_id,
            key,
            sha256,
            fetch_run_id,
            bb_updated_at,
            made_by,
            _text(message, preset_id),
            base_id,
            base_version,
            own_keys,
        ),
    )
    _hold(conn, key, preset_id, 1)
    return preset_id


def version_on(
    conn: Conn,
    preset_id: int,
    *,
    name: str,
    key: str,
    sha256: str,
    doc: dict[str, Any],
    made_by: str,
    fork: ForkPin | None,
    pulled: bool = False,
    fetch_run_id: UUID | None = None,
    bb_updated_at: str | None = None,
    message: Message = None,
) -> int | None:
    """``doc`` (kept as blob ``key``) as the preset's next version, with ``fork``'s pin
    (``None`` for no fork) on the row and the version, ``pulled`` marking a pull from the
    base, and ``message`` for its commit (`preset_history.py`); that version, or ``None``
    when the preset holds this document and this pin already (its ``bb_updated_at`` is
    still moved to the one given, so a refresh does not read it again).
    `NameTakenError` when ``name`` is a new name for the preset that another preset of its
    kind has (#10093, #10096). On ``conn``, in the caller's transaction, under the preset's
    row lock."""
    row = conn.execute(
        "SELECT name, kind, version, sha256, base_id, base_version, own_keys"
        " FROM filament_presets WHERE id = %s FOR UPDATE",
        (preset_id,),
    ).fetchone()
    if row is None:
        raise LookupError(f"no filament preset {preset_id}")
    pin = _pin(fork)
    if row["sha256"] == sha256 and (row["base_id"], row["base_version"], row["own_keys"]) == pin:
        if bb_updated_at is not None:
            conn.execute(
                "UPDATE filament_presets SET bb_updated_at = %s WHERE id = %s",
                (bb_updated_at, preset_id),
            )
        return None
    if name != row["name"]:
        name_free_on(conn, name, row["kind"], but=preset_id)
    version: int = row["version"] + 1
    filament_type, colour, printers = facts(doc)
    conn.execute(
        "UPDATE filament_presets SET name = %s, version = %s, blob_key = %s, sha256 = %s,"
        " filament_type = %s, filament_colour = %s, compatible_printers = %s,"
        " fetch_run_id = COALESCE(%s, fetch_run_id),"
        " bb_updated_at = COALESCE(%s, bb_updated_at), base_id = %s, base_version = %s,"
        " own_keys = %s, updated_at = now() WHERE id = %s",
        (
            name,
            version,
            key,
            sha256,
            filament_type,
            colour,
            printers,
            fetch_run_id,
            bb_updated_at,
            *pin,
            preset_id,
        ),
    )
    conn.execute(
        "INSERT INTO filament_preset_versions (preset_id, version, blob_key, sha256,"
        " fetch_run_id, bb_updated_at, made_by, message, base_id, base_version, own_keys,"
        " pulled)"
        " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
        (
            preset_id,
            version,
            key,
            sha256,
            fetch_run_id,
            bb_updated_at,
            made_by,
            _text(message, preset_id),
            *pin,
            pulled,
        ),
    )
    _hold(conn, key, preset_id, version)
    return version


def _pin(fork: ForkPin | None) -> tuple[int | None, int | None, list[str] | None]:
    """``fork`` as the columns ``base_id``, ``base_version`` and ``own_keys``."""
    if fork is None:
        return None, None, None
    return fork.base_id, fork.base_version, list(fork.own_keys)


def chain_on(conn: Conn, preset_id: int) -> list[int]:
    """The preset and its bases, nearest first: the preset, its base, that one's base, and
    so on."""
    rows = conn.execute(
        "WITH RECURSIVE chain (id, base_id, depth) AS ("
        " SELECT id, base_id, 0 FROM filament_presets WHERE id = %s"
        " UNION ALL"
        " SELECT p.id, p.base_id, c.depth + 1 FROM filament_presets p"
        " JOIN chain c ON p.id = c.base_id"
        ") CYCLE id SET looped USING path"
        " SELECT id FROM chain WHERE NOT looped ORDER BY depth",
        (preset_id,),
    ).fetchall()
    return [row["id"] for row in rows]


def fork_height_on(conn: Conn, preset_id: int) -> int:
    """How many fork levels hang below the preset: 0 with no fork, 1 with forks that have
    none of their own, and so on."""
    row = conn.execute(
        "WITH RECURSIVE below (id, depth) AS ("
        " SELECT id, 0 FROM filament_presets WHERE id = %s"
        " UNION ALL"
        " SELECT p.id, b.depth + 1 FROM filament_presets p JOIN below b ON p.base_id = b.id"
        ") CYCLE id SET looped USING path"
        " SELECT COALESCE(max(depth), 0) AS height FROM below WHERE NOT looped",
        (preset_id,),
    ).fetchone()
    assert row is not None
    height: int = row["height"]
    return height


def _text(message: Message, preset_id: int) -> str | None:
    return message(preset_id) if callable(message) else message


def rebind_on(conn: Conn, bb_preset_id: int, preset_id: int) -> int:
    """Every binding that names Bambuddy local preset ``bb_preset_id`` names ScadBuddy
    preset ``preset_id`` instead; how many rows changed. The name each row shows stays."""
    changed = 0
    for table in BINDINGS:
        changed += conn.execute(
            f"UPDATE {table} SET slicer_filament = %s WHERE slicer_filament = %s",
            (sb_ref(preset_id), str(bb_preset_id)),
        ).rowcount
    return changed


def by_bb_id_on(
    conn: Conn,
    bb_preset_ids: Collection[int],
    instance: str | None = None,
    *,
    deleted: bool = False,
) -> dict[int, int]:
    """The ScadBuddy preset that is each of ``bb_preset_ids`` (`FilamentPreset.bb_preset_id`),
    by Bambuddy id; one with none is left out. With ``instance``, only a preset of that
    Bambuddy (or of an unrecorded one) counts: an id of another Bambuddy names another
    preset. Only presets that are not deleted count; with ``deleted``, only deleted ones
    (#10123): a deleted preset whose Bambuddy copy was left keeps its id, so no import
    makes it again."""
    if not bb_preset_ids:
        return {}
    rows = conn.execute(
        "SELECT id, bb_preset_id FROM filament_presets WHERE bb_preset_id = ANY(%s)"
        " AND (%s::text IS NULL OR bb_instance IS NULL OR bb_instance = %s)"
        " AND (deleted_at IS NOT NULL) = %s",
        (sorted(set(bb_preset_ids)), instance, instance, deleted),
    ).fetchall()
    return {row["bb_preset_id"]: row["id"] for row in rows}


def record_instance_on(conn: Conn, instance: str | None) -> None:
    """A preset's Bambuddy id is a Bambuddy link (#7176, `bambuddy_pull.ANY_LINK`): when the
    filament sync's state row records no Bambuddy yet, ``instance``, the one the id was
    written for, becomes the links' (Decision 12). So after a URL change the mirror waits
    and a person can reset the links (`bb_sync_results.reset_links`). Run in the
    transaction that wrote the id; ``None`` records nothing."""
    if instance is not None:
        conn.execute(
            "UPDATE filament_bb_sync_state SET instance = %s WHERE instance IS NULL", (instance,)
        )


#: The instance a store's ``instance`` gives when the configured Bambuddy could not be
#: read. It is not an `instance_for` id (12 hex), so no recorded instance matches it.
UNREAD_INSTANCE = "unread"


class FilamentPresetStore:
    """``filament_presets`` and their documents. ``blobs`` is asked at each read, as the
    app's blob store is set after its components are built. Reads in a thread. Every read
    leaves a deleted preset out (#10123)."""

    def __init__(
        self,
        pool: ConnectionPool[Conn],
        blobs: Callable[[], BlobStore],
        instance: Callable[[], str | None] | None = None,
    ) -> None:
        self._pool = pool
        self._blobs = blobs
        self._instance = instance

    def get(self, preset_id: int) -> FilamentPreset | None:
        with self._pool.connection() as conn:
            row = conn.execute(
                f"SELECT {_COLUMNS} FROM filament_presets WHERE id = %s AND deleted_at IS NULL",
                (preset_id,),
            ).fetchone()
        return None if row is None else FilamentPreset.model_validate(row)

    def fetched(self, type_id: UUID, printer_model: str, nozzle: str) -> FilamentPreset | None:
        """The type's ``3dfp`` preset of one key (one per key, Decision 3)."""
        with self._pool.connection() as conn:
            row = conn.execute(
                f"SELECT {_COLUMNS} FROM filament_presets WHERE source = '3dfp'"
                " AND type_id = %s AND printer_model = %s AND nozzle_diameter = %s"
                " AND deleted_at IS NULL",
                (type_id, printer_model, nozzle),
            ).fetchone()
        return None if row is None else FilamentPreset.model_validate(row)

    def all(self) -> list[FilamentPreset]:
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {_COLUMNS} FROM filament_presets WHERE deleted_at IS NULL ORDER BY id"
            ).fetchall()
        return [FilamentPreset.model_validate(row) for row in rows]

    async def rows(self) -> list[OwnRow]:
        """The native slicer's view of every preset. With ``instance`` (the configured
        Bambuddy's instance id, read at each call), a row gives ``bb_preset_id`` only when
        the preset is of that Bambuddy or of an unrecorded one (`by_bb_id_on`'s rule): an
        id of another Bambuddy names another preset there (#7223). With no Bambuddy
        configured, every row gives its id; with `UNREAD_INSTANCE`, only a row of an
        unrecorded one does (#11080)."""
        instance = await asyncio.to_thread(self._instance) if self._instance else None
        return [
            OwnRow(
                id=p.id,
                name=p.name,
                sha256=p.sha256,
                filament_type=p.filament_type,
                filament_colour=p.filament_colour,
                compatible_printers=list(p.compatible_printers),
                bb_preset_id=(
                    p.bb_preset_id
                    if p.bb_instance is None or instance is None or p.bb_instance == instance
                    else None
                ),
                kind=p.kind,
            )
            for p in await asyncio.to_thread(self.all)
        ]

    async def documents(
        self, ids: Collection[int], kind: PresetKind = "filament"
    ) -> dict[int, dict[str, Any]]:
        if not ids:
            return {}
        wanted = sorted(set(ids))

        def keys() -> dict[int, str]:
            with self._pool.connection() as conn:
                rows = conn.execute(
                    "SELECT id, blob_key FROM filament_presets WHERE id = ANY(%s) AND kind = %s"
                    " AND deleted_at IS NULL",
                    (wanted, kind),
                ).fetchall()
            return {row["id"]: row["blob_key"] for row in rows}

        bound = asyncio.Semaphore(DOCUMENT_READS)

        async def read(key: str) -> dict[str, Any] | None:
            async with bound:
                return await self.read(key)

        found = await asyncio.to_thread(keys)
        try:
            async with asyncio.TaskGroup() as group:
                tasks = [group.create_task(read(key)) for key in found.values()]
        except ExceptionGroup as failed:
            # The group cancelled the reads still running; the caller sees the first failure.
            raise failed.exceptions[0] from None
        docs = [task.result() for task in tasks]
        return {
            preset_id: doc for preset_id, doc in zip(found, docs, strict=True) if doc is not None
        }

    async def read(self, key: str) -> dict[str, Any] | None:
        """The document kept as blob ``key``, without print-host credential keys;
        ``None`` when the store lost it (logged)."""
        data = await read_blob(self._blobs(), key)
        if data is None:
            logger.warning("a filament preset's blob is missing", extra={"key": key})
            return None
        doc = json.loads(data)
        return strip_credentials(doc) if isinstance(doc, dict) else {}


# -- adoption and the refresh (the pull's side, plan Decisions 5 to 7) -------------------


def _bound_bb_ids(conn: Conn) -> set[int]:
    """The Bambuddy local preset ids the binding tables still name."""
    ids: set[int] = set()
    for table in BINDINGS:
        for row in conn.execute(
            f"SELECT DISTINCT slicer_filament FROM {table}"
            " WHERE slicer_filament ~ '^[0-9]{1,18}$'"
        ).fetchall():
            ids.add(int(row["slicer_filament"]))
    return ids


def _fetched_key(conn: Conn, bb_preset_id: int) -> dict[str, Any] | None:
    """The type binding that a profile fetch of that type bound to ``bb_preset_id`` at
    the binding's own key, with the run, when the key has no ``3dfp`` preset yet: what
    makes an adopted preset ``3dfp`` (Decision 6). A run's ``preset_id`` names the Bambuddy
    of its time; a reset that deletes the links strips them (`bb_sync_results.reset_links`,
    #7223), so a run's id is always the current Bambuddy's."""
    return conn.execute(
        "SELECT b.type_id, b.printer_model, b.nozzle_diameter, f.id AS run_id, f.tdfp_id"
        " FROM filament_spool_type_presets b"
        " JOIN filament_profile_fetches f ON f.type_id = b.type_id,"
        " jsonb_each(f.files) AS m(model, nozzles), jsonb_each(m.nozzles) AS n(nozzle, entry)"
        " WHERE b.slicer_filament = %s AND m.model = b.printer_model"
        " AND n.nozzle = b.nozzle_diameter AND n.entry ->> 'preset_id' = b.slicer_filament"
        " AND NOT EXISTS (SELECT 1 FROM filament_presets p WHERE p.source = '3dfp'"
        " AND p.type_id = b.type_id AND p.printer_model = b.printer_model"
        " AND p.nozzle_diameter = b.nozzle_diameter AND p.deleted_at IS NULL)"
        " ORDER BY f.started_at DESC, f.id LIMIT 1",
        (str(bb_preset_id),),
    ).fetchone()


def _adopt_one(
    pool: ConnectionPool[Conn],
    detail: LocalPresetDetail,
    doc: dict[str, Any],
    key: str,
    sha256: str,
    instance: str | None = None,
) -> bool:
    """Kept preset ``detail`` (its document ``doc``, kept as blob ``key``) made a
    ScadBuddy preset, and its bindings moved to it; false when another adoption made it
    first, whose preset the bindings then name, or when a deleted preset is that Bambuddy
    preset (#10123), whose bindings keep the Bambuddy id."""
    with pool.connection() as conn, conn.transaction():
        _lock(conn)
        again = by_bb_id_on(conn, [detail.id], instance)
        if again:
            rebind_on(conn, detail.id, again[detail.id])
            # Blob ``key`` stays unheld on purpose: the blob sweep reclaims it once its
            # grace ends (`keep_document`).
            return False
        if by_bb_id_on(conn, [detail.id], instance, deleted=True):
            return False
        fetched = _fetched_key(conn, detail.id)
        preset_id = create_on(
            conn,
            name=detail.name,
            source="3dfp" if fetched is not None else "bambuddy",
            key=key,
            sha256=sha256,
            doc=doc,
            made_by="adopt",
            type_id=None if fetched is None else fetched["type_id"],
            printer_model=None if fetched is None else fetched["printer_model"],
            nozzle_diameter=None if fetched is None else fetched["nozzle_diameter"],
            tdfp_id=None if fetched is None else fetched["tdfp_id"],
            fetch_run_id=None if fetched is None else fetched["run_id"],
            bb_preset_id=detail.id,
            bb_instance=instance,
            bb_updated_at=detail.updated_at,
            # The document came from Bambuddy: its mirror holds it already.
            mirrored_sha256=sha256,
            message=import_message(FROM_BAMBUDDY),
        )
        record_instance_on(conn, instance)
        rebind_on(conn, detail.id, preset_id)
        return True


def _take_version(
    pool: ConnectionPool[Conn],
    preset_id: int,
    detail: LocalPresetDetail,
    named: NamedDocuments,
) -> bool:
    """Bambuddy's edit of ``bambuddy`` preset ``preset_id`` as its next version; whether
    the document changed. A new name another preset of its kind has is not taken: the
    preset keeps its name, takes the rest under that name (`NamedDocuments`), and a
    warning names that preset (#10096). Such a preset keeps the ``bb_updated_at`` it had,
    so each refresh reads it again and takes the new name once it is free (#10100). Its
    current version records Bambuddy's ``updated_at`` of this read, also when the document
    did not change (a rename only), so the proof of the same Bambuddy reads it
    (`bb_sync_results._preset_links`, #10109).
    `NameMovedError` when ``named`` holds no document for the name decided."""
    with pool.connection() as conn, conn.transaction():
        _lock(conn)
        name, holder = kept_name_on(conn, preset_id, detail.name)
        key, sha256 = named.blob(name)
        stamp = conn.execute(
            "SELECT bb_updated_at FROM filament_presets WHERE id = %s", (preset_id,)
        ).fetchone()
        version = version_on(
            conn,
            preset_id,
            name=name,
            key=key,
            sha256=sha256,
            doc=named.document(name),
            made_by="bambuddy",
            fork=None,
            bb_updated_at=detail.updated_at,
            message=import_message(FROM_BAMBUDDY),
        )
        if holder is not None and stamp is not None:
            conn.execute(
                "UPDATE filament_presets SET bb_updated_at = %s WHERE id = %s",
                (stamp["bb_updated_at"], preset_id),
            )
        if holder is not None and version is None and detail.updated_at is not None:
            # The current version holds Bambuddy's document as of this read.
            conn.execute(
                "UPDATE filament_preset_versions v SET bb_updated_at = %s"
                " FROM filament_presets p"
                " WHERE p.id = %s AND v.preset_id = p.id AND v.version = p.version",
                (detail.updated_at, preset_id),
            )
        if holder is not None and version is not None:
            logger.warning(
                "a Bambuddy preset kept its name: another ScadBuddy preset has its new one",
                extra={"preset": sb_ref(preset_id), "holder": sb_ref(holder)},
            )
        if version is not None:
            # The document is Bambuddy's own. Bambuddy holds it under the name it gave,
            # which is not this version's name when the preset kept its name.
            conn.execute(
                "UPDATE filament_presets SET mirrored_sha256 = %s WHERE id = %s",
                (sha256, preset_id),
            )
        return version is not None


async def _take_named(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    preset_id: int,
    detail: LocalPresetDetail,
    named: NamedDocuments,
    name: str,
) -> bool:
    """`_take_version` with ``named`` kept under ``name`` first, and under the name its
    transaction decided when that differs, at most `NAME_TRIES` times. When the name moves
    at each try, the preset is skipped with a warning (``False``): its ``bb_updated_at``
    stays, so the next refresh reads it again."""
    for _ in range(NAME_TRIES):
        await named.keep(blobs, name)
        try:
            return await asyncio.to_thread(_take_version, pool, preset_id, detail, named)
        except NameMovedError as moved:
            name = moved.name
    logger.warning(
        "a Bambuddy preset was not refreshed: its name moved at each try",
        extra={"preset": sb_ref(preset_id), "tries": NAME_TRIES},
    )
    return False


async def adopt_held(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    held: PresetSource,
    instance: str | None = None,
    *,
    history: PresetHistory | None = None,
    name_taken: set[int] | None = None,
) -> int:
    """Every binding that names a Bambuddy local preset ``held`` holds as a filament
    preset names a ScadBuddy preset instead (Decision 6); how many presets it made. One
    whose preset ``held`` lacks keeps its Bambuddy id, which the native slicer refuses
    (#7244). A preset already made for that id is reused. The presets it made are
    committed to ``history`` after their transactions (`preset_history.commit_written`).
    The ids it did not adopt because a ScadBuddy preset has their name (#10093) are added
    to ``name_taken``. An id a deleted preset holds (#10123) is neither adopted nor
    rebound: its bindings keep the Bambuddy id."""

    def bound() -> tuple[set[int], dict[int, int]]:
        with pool.connection() as conn:
            ids = _bound_bb_ids(conn)
            gone = by_bb_id_on(conn, ids, instance, deleted=True)
            return ids - gone.keys(), by_bb_id_on(conn, ids, instance)

    ids, known = await asyncio.to_thread(bound)
    if not ids:
        return 0
    if known:

        def rebind_known() -> None:
            with pool.connection() as conn, conn.transaction():
                for bb_id, preset_id in known.items():
                    rebind_on(conn, bb_id, preset_id)

        await asyncio.to_thread(rebind_known)
    wanted = ids - known.keys()
    docs = await held.documents(wanted)
    made = 0
    for bb_id in sorted(wanted):
        detail = docs.get(bb_id)
        if detail is None or detail.preset_type != "filament" or not detail.setting:
            continue
        doc = dict(detail.setting)
        key, sha256 = await keep_document(blobs, document_bytes(doc))

        try:
            made += await asyncio.to_thread(_adopt_one, pool, detail, doc, key, sha256, instance)
        except NameTakenError as error:
            # A name names one preset (#10093): the bindings keep the Bambuddy id, which
            # the print dialog names, until a person renames one of the two.
            if name_taken is not None:
                name_taken.add(bb_id)
            logger.warning(
                "a Bambuddy local preset was not adopted: a ScadBuddy preset has its name",
                extra={"bb_preset_id": bb_id, "preset": sb_ref(error.holder)},
            )
        except Exception as error:
            # One preset ScadBuddy cannot hold (a name past the column's CHECK) never stops
            # the ids after it; its bindings keep the Bambuddy id, and the next refresh
            # tries it again.
            logger.warning(
                "a Bambuddy local preset was not adopted",
                extra={"bb_preset_id": bb_id, "error": type(error).__name__},
            )
    if made:
        logger.info("adopted Bambuddy local presets as ScadBuddy presets", extra={"count": made})
        await commit_written(history, pool, blobs)
    return made


async def refresh_bambuddy(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    held: PresetSource,
    instance: str | None = None,
    *,
    history: PresetHistory | None = None,
) -> int:
    """A new version of each ``bambuddy`` preset whose Bambuddy ``updated_at`` in
    ``held`` moved since its document was taken (Decision 4); how many changed. A preset
    gone from Bambuddy stays as it was: ScadBuddy holds it now. With ``instance``, only
    a preset of that Bambuddy (or of an unrecorded one) is refreshed: ``held`` is the
    configured Bambuddy's, whose same id is another preset after a URL change. The new
    versions are committed to ``history`` after their transactions
    (`preset_history.commit_written`)."""

    def ours() -> list[dict[str, Any]]:
        with pool.connection() as conn:
            return conn.execute(
                "SELECT id, bb_preset_id, bb_updated_at, sha256 FROM filament_presets"
                " WHERE source = 'bambuddy' AND bb_preset_id IS NOT NULL AND deleted_at IS NULL"
                " AND (%(instance)s::text IS NULL OR bb_instance IS NULL"
                " OR bb_instance = %(instance)s)",
                {"instance": instance},
            ).fetchall()

    presets = await asyncio.to_thread(ours)
    if not presets:
        return 0
    stamps = await held.stamps()
    moved = [
        p
        for p in presets
        if p["bb_preset_id"] in stamps
        and (stamps[p["bb_preset_id"]] is None or stamps[p["bb_preset_id"]] != p["bb_updated_at"])
    ]
    docs = await held.documents([p["bb_preset_id"] for p in moved])
    changed = 0
    for p in moved:
        detail = docs.get(p["bb_preset_id"])
        if detail is None or not detail.setting:
            continue
        named = NamedDocuments(dict(detail.setting), detail.name)
        name = await asyncio.to_thread(likely_name, pool, p["id"], detail.name)
        body = document_bytes(named.document(name))
        if detail.updated_at is None and hashlib.sha256(body).hexdigest() == p["sha256"]:
            # With no stamp, every refresh reads it: an unchanged document writes no blob.
            continue
        changed += await _take_named(pool, blobs, p["id"], detail, named, name)
    if changed:
        await commit_written(history, pool, blobs)
    return changed


class PresetImport(BaseModel):
    """What one import of Bambuddy's presets did (`import_presets`)."""

    #: Bambuddy local presets made ScadBuddy presets (`adopt_held`).
    adopted: int
    #: ``bambuddy`` presets that took a new version (`refresh_bambuddy`).
    updated: int
    #: Bambuddy local ids that bindings still name after the import (`bound_bb_ids`), for
    #: any cause: for example an id Bambuddy no longer holds, a detail that is no filament
    #: preset, or a preset whose adopt failed (#7244 review, #7435).
    unresolved: int = 0


async def import_presets(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    held: PresetSource,
    instance: str | None = None,
    *,
    history: PresetHistory | None = None,
) -> PresetImport:
    """`refresh_bambuddy`, then `adopt_held`, from ``held`` (the module's docstring says
    who calls it), their presets marked as ``instance``'s, the Bambuddy ``held`` reads,
    and their versions committed to ``history``. Each step runs even when the other
    failed; a failure is logged by its type and raised once both ran."""
    counts: dict[str, int] = {"updated": 0, "adopted": 0}
    failed: Exception | None = None
    for name, step in (("updated", refresh_bambuddy), ("adopted", adopt_held)):
        try:
            counts[name] = await step(pool, blobs, held, instance, history=history)
        except Exception as error:
            logger.warning(
                "a step of the Bambuddy preset import failed",
                extra={"step": step.__name__, "error": type(error).__name__},
            )
            failed = failed or error
    if failed is not None:
        raise failed
    left = await asyncio.to_thread(bound_bb_ids, pool)
    return PresetImport(**counts, unresolved=len(left))


async def import_from_bambuddy(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    settings: StoredSettings,
    history: PresetHistory | None = None,
) -> PresetImport:
    """`import_presets` from the configured Bambuddy, read now (`LivePresets`), its
    versions committed to ``history``."""
    async with client_for(settings) as client:
        instance = instance_for(settings.bambuddy_url) if settings.bambuddy_url else None
        return await import_presets(pool, blobs, LivePresets(client), instance, history=history)


def bound_bb_ids(pool: ConnectionPool[Conn]) -> set[int]:
    """The Bambuddy local ids a spool or type binding still names."""
    with pool.connection() as conn:
        return _bound_bb_ids(conn)


#: How long the start's adoption waits before it tries again after a failure.
ADOPT_RETRY_S: Final = 300.0


def links_elsewhere_on(pool: ConnectionPool[Conn], configured: str) -> bool:
    """Whether the Bambuddy links' recorded instance is another than ``configured``
    (#6845 R-6845-5, Decision 12): `bambuddy_pull.links_elsewhere` on a pool."""
    with pool.connection() as conn:
        state = conn.execute("SELECT instance FROM filament_bb_sync_state").fetchone()
    return state is not None and state["instance"] not in (None, configured)


#: The session advisory lock one replica holds while it runs `adopt_at_start`'s step, so
#: the replicas of one start do not each read Bambuddy's presets (#7244 review).
ADOPT_LOCK = "scadbuddy:filament:adopt_at_start"


async def adopt_at_start(
    pool: ConnectionPool[Conn],
    blobs: Callable[[], BlobStore],
    load: Callable[[], StoredSettings],
    retry_s: float = ADOPT_RETRY_S,
    *,
    history: PresetHistory | None = None,
) -> None:
    """The API's start step (`slicing/component.py`): while a binding names a Bambuddy local
    id, `adopt_held` from the configured Bambuddy, whatever ``filament_sync.presets`` says
    (#7244: the bindings made before ScadBuddy stopped reading Bambuddy's local presets
    become ``sb-`` refs). Nothing bound, no Bambuddy call; links recorded for another
    Bambuddy than the configured one, no call either (`links_elsewhere_on`), since a local id
    means something only on the Bambuddy that issued it. A failed try is logged and tried
    again every ``retry_s`` until one ends; ids Bambuddy no longer holds are logged and left,
    each an error the print dialog shows. One replica does it: each try takes the session
    try-lock `ADOPT_LOCK`; a replica that finds it held tries again every ``retry_s`` while
    bindings still name Bambuddy ids, so it takes over from a holder that ended first.
    The presets it makes are committed to ``history`` (`adopt_held`). Never raises."""
    while True:
        held = None
        try:
            ids = await asyncio.to_thread(bound_bb_ids, pool)
            if not ids:
                # Logged, so a rollout shows the step ran (#7590).
                logger.info("no binding names a Bambuddy local preset; nothing to adopt")
                return
            conninfo = pool.conninfo if isinstance(pool.conninfo, str) else pool.conninfo()
            held = await acquire_lock(conninfo, ADOPT_LOCK)
            if held is None:
                # Another replica adopts; try again later, so a holder that ends before it
                # is done leaves the step to this one (#7244 review).
                logger.info("another replica adopts the bound Bambuddy local presets")
                await asyncio.sleep(retry_s)
                continue
            settings = await asyncio.to_thread(load)
            if not settings.bambuddy_url:
                logger.warning(
                    "bindings name Bambuddy local presets and no Bambuddy is configured;"
                    " the native slicer refuses them",
                    extra={"count": len(ids)},
                )
                return
            if await asyncio.to_thread(
                links_elsewhere_on, pool, instance_for(settings.bambuddy_url)
            ):
                # A Bambuddy local id means something only on the Bambuddy that issued it:
                # another one's preset of the same id is another filament (#7244 review).
                logger.warning(
                    "bindings name Bambuddy local presets of another Bambuddy than the"
                    " configured one; left, and the native slicer refuses them until the"
                    " links are reset and the presets imported",
                    extra={"count": len(ids)},
                )
                return
            taken: set[int] = set()
            async with client_for(settings) as client:
                made = await adopt_held(
                    pool,
                    blobs(),
                    LivePresets(client),
                    instance_for(settings.bambuddy_url),
                    history=history,
                    name_taken=taken,
                )
            left = await asyncio.to_thread(bound_bb_ids, pool)
            logger.info(
                "adopted the Bambuddy local presets bindings named",
                extra={"made": made, "left": len(left)},
            )
            if left - taken:
                logger.warning(
                    "bindings still name Bambuddy local presets Bambuddy does not hold;"
                    " the native slicer refuses them",
                    extra={"bb_preset_ids": sorted(left - taken)},
                )
            if left & taken:
                logger.warning(
                    "bindings still name Bambuddy local presets whose names ScadBuddy presets"
                    " have; the native slicer refuses them until one of each pair is renamed",
                    extra={"bb_preset_ids": sorted(left & taken)},
                )
            return
        except Exception as error:
            logger.warning(
                "could not adopt the bound Bambuddy local presets; trying again later",
                extra={"error": type(error).__name__},
            )
        finally:
            if held is not None:
                await asyncio.to_thread(held.close)
        await asyncio.sleep(retry_s)


def bambuddy_refs_on(conn: Conn, refs: Collection[str]) -> dict[str, str | None]:
    """The ref Bambuddy knows for each ``sb-`` ref among ``refs``: the preset's Bambuddy
    id as text, or ``None`` when it has none (no mirror) or its id is of another Bambuddy
    than the one the filament sync's links name (`filament_bb_sync_state`, which a reset of
    the links moves, #6773). Other refs are left out."""
    ids = {i for ref in refs if (i := sb_id(ref)) is not None}
    if not ids:
        return {}
    rows = conn.execute(
        "SELECT p.id, CASE WHEN p.bb_instance IS NULL OR s.instance IS NULL"
        " OR p.bb_instance = s.instance THEN p.bb_preset_id END AS bb_preset_id"
        " FROM filament_presets p"
        " LEFT JOIN (SELECT instance FROM filament_bb_sync_state LIMIT 1) s ON true"
        " WHERE p.id = ANY(%s)",
        (sorted(ids),),
    ).fetchall()
    found = {row["id"]: row["bb_preset_id"] for row in rows}
    return {
        ref: (None if found.get(i) is None else str(found[i]))
        for ref in refs
        if (i := sb_id(ref)) is not None
    }
