"""#9990: the writes of a filament preset fork, as Temporal activities on the ``library``
queue (plan `docs/superpowers/plans/2026-12-06-preset-forks-and-pulls.md`).

A fork is a ``manual`` preset that pins a base preset at a version and owns some keys
(`preset_forks.py`); its version blob is the merged document, written once here. The Go
routes check the body and start these activities through core's workflow ``LibraryRun``,
as they start the copy, the edit and the restore of `preset_writes.py`, whose helpers
these share: the input checked in the body (`_parsed`), the write run once per actor, key
and preset (`_write`), then the commit (`_committed`) and the mirror (`_mirrored`).

Every failure is a non-retryable `ApplicationError` whose ``type`` is one of the problem
codes below or of `preset_writes.py`.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any, Final

from psycopg_pool import ConnectionPool
from pydantic import BaseModel
from temporalio import activity

from scadbuddy.crud.idempotency import Replay
from scadbuddy.filament.preset_forks import MAX_DEPTH, NAME, ForkPin, merge
from scadbuddy.filament.preset_history import PresetHistory, fork_message
from scadbuddy.filament.preset_writes import (
    CommitMessage,
    PresetName,
    PresetWritten,
    _committed,
    _current,
    _locked_row,
    _mirrored,
    _parsed,
    _refused,
    _replayed,
    _write,
)
from scadbuddy.filament.sb_presets import (
    Conn,
    FilamentPresetStore,
    chain_on,
    create_on,
    document_bytes,
    fork_height_on,
    keep_document,
)
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.store import BlobStore

FORK_ACTIVITY: Final = "filament_preset_fork"
PULL_ACTIVITY: Final = "filament_preset_pull"
DETACH_ACTIVITY: Final = "filament_preset_detach"
REBASE_ACTIVITY: Final = "filament_preset_rebase"
#: The activities `preset_fork_activities` defines, by name.
FORK_ACTIVITIES: Final = (FORK_ACTIVITY,)
#: The routes the idempotency ledger keys a reply under (the Go routes that start these).
FORK_ROUTE: Final = "POST /filament/presets/{preset_id}/fork"
PULL_ROUTE: Final = "POST /filament/presets/{preset_id}/pull"
DETACH_ROUTE: Final = "POST /filament/presets/{preset_id}/detach"
REBASE_ROUTE: Final = "POST /filament/presets/{preset_id}/rebase"

NOT_A_FORK: Final = "not_a_fork"
#: The base moved past the version a pull names (detail: the base's current version).
BASE_MOVED: Final = "base_moved"
CYCLE: Final = "cycle"
DEPTH_EXCEEDED: Final = "depth_exceeded"
SAME_BASE: Final = "same_base"
#: A pull's ``take_base`` key that is not a conflict (detail: the key, `_shown`).
NOT_A_CONFLICT: Final = "not_a_conflict"
BASE_NOT_FOUND: Final = "base_not_found"


class PresetForkInput(BaseModel):
    """A fork of the preset ``preset_id`` (the base) named ``name``."""

    preset_id: int
    name: PresetName
    message: CommitMessage | None = None
    actor: str
    idempotency_key: str


def check_chain_on(conn: Conn, preset_id: int, base_id: int) -> None:
    """Refuse a pin of ``preset_id`` to ``base_id`` that would close a cycle, or make a
    chain of more than `MAX_DEPTH` stored presets with the forks below ``preset_id``."""
    chain = chain_on(conn, base_id)
    if preset_id in chain:
        raise _refused(CYCLE, f"filament preset {preset_id} is a base of filament preset {base_id}")
    if len(chain) + 1 + fork_height_on(conn, preset_id) > MAX_DEPTH:
        raise _refused(
            DEPTH_EXCEEDED, f"a chain of forks holds at most {MAX_DEPTH} filament presets"
        )


async def fork_preset(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    settings: StoredSettings,
    body: PresetForkInput,
    history: PresetHistory | None = None,
) -> PresetWritten:
    """A new ``manual`` preset that pins ``body.preset_id`` (any source) at the version
    read before the transaction, owns only its name, and keeps the base's type, printer
    model and nozzle. Its message is the writer's, else `fork_message`."""
    store = FilamentPresetStore(pool, lambda: blobs)
    written = await asyncio.to_thread(_replayed, pool, FORK_ROUTE, body)
    if written is None:
        written = await _forked(pool, blobs, store, body)
    commit = await _committed(pool, blobs, history, written)
    mirror = await _mirrored(pool, store, settings, written["preset_id"])
    return PresetWritten(**written, mirror=mirror, commit=commit)


async def _forked(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    store: FilamentPresetStore,
    body: PresetForkInput,
) -> dict[str, Any]:
    base, doc = await _current(store, body.preset_id)
    forked = merge(doc, {NAME: body.name})
    key, sha256 = await keep_document(blobs, document_bytes(forked))
    pin = ForkPin.of(body.preset_id, base.version, [])
    message = body.message or fork_message(body.preset_id, base.version)

    def run(conn: Conn) -> Replay:
        row = _locked_row(conn, body.preset_id)
        if len(chain_on(conn, body.preset_id)) + 1 > MAX_DEPTH:
            raise _refused(
                DEPTH_EXCEEDED, f"a chain of forks holds at most {MAX_DEPTH} filament presets"
            )
        made = create_on(
            conn,
            name=body.name,
            source="manual",
            key=key,
            sha256=sha256,
            doc=forked,
            made_by=body.actor,
            type_id=row["type_id"],
            printer_model=row["printer_model"],
            nozzle_diameter=row["nozzle_diameter"],
            message=message,
            fork=pin,
        )
        return Replay(201, {"preset_id": made, "version": 1, "changed": True})

    return await asyncio.to_thread(_write, pool, FORK_ROUTE, body, run)


def preset_fork_activities(
    pool: Callable[[], ConnectionPool[Conn]],
    blobs: Callable[[], BlobStore],
    settings: Callable[[], StoredSettings],
    history: Callable[[], PresetHistory | None],
) -> dict[str, Callable[..., Any]]:
    """`FORK_ACTIVITIES` for the ``library`` worker (`main._preset_write_activities`),
    each defined under its key and committing to ``history()``. Each takes its input as a
    JSON object, checked in its body (`_parsed`), as `preset_write_activities`' do."""

    async def fork(raw: Any) -> PresetWritten:
        body = _parsed(PresetForkInput, raw)
        loaded = await asyncio.to_thread(settings)
        return await fork_preset(pool(), blobs(), loaded, body, history())

    return {
        name: activity.defn(name=name)(fn)
        for name, fn in zip(FORK_ACTIVITIES, (fork,), strict=True)
    }
