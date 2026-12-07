"""#9990: the writes of a filament preset fork, as Temporal activities on the ``library``
queue (plan `docs/superpowers/plans/2026-12-06-preset-forks-and-pulls.md`).

A fork is a ``manual`` preset that pins a base preset at a version and owns some keys
(`preset_forks.py`); its version blob is the merged document, written once here by the
fork, the pull, the detach (no pin, the same blob) or the re-base. Each is an activity
that takes one JSON object, as the copy, the edit and the restore of `preset_writes.py`
are, and shares their helpers: the input checked in the body (`_parsed`), the write run
once per actor, key and preset (`_write`), then the commit (`_committed`) and the mirror
(`_mirrored`).

Each refusal is a non-retryable `ApplicationError` whose ``type`` is one of the problem
codes below or of `preset_writes.py`.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Annotated, Any, Final
from uuid import UUID

from psycopg_pool import ConnectionPool
from pydantic import AfterValidator, BaseModel, Field
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.crud.idempotency import Replay
from scadbuddy.filament.preset_forks import (
    MAX_DEPTH,
    NAME,
    ForkPin,
    conflicts,
    fork_changes,
    merge,
    own_of,
    pulled,
    rebased_own,
)
from scadbuddy.filament.preset_history import (
    PresetHistory,
    detach_message,
    fork_message,
    pull_message,
    rebase_message,
)
from scadbuddy.filament.preset_writes import (
    DOCUMENT_MISSING,
    INVALID_INPUT,
    KEY,
    MAX_EDIT_KEYS,
    CommitMessage,
    PresetName,
    PresetWritten,
    _committed,
    _current,
    _document_at,
    _editable,
    _kind_of,
    _locked_row,
    _mirrored,
    _or_replayed,
    _parsed,
    _refused,
    _replayed,
    _reply,
    _shown,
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
    version_on,
)
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.store import BlobStore

FORK_ACTIVITY: Final = "filament_preset_fork"
PULL_ACTIVITY: Final = "filament_preset_pull"
DETACH_ACTIVITY: Final = "filament_preset_detach"
REBASE_ACTIVITY: Final = "filament_preset_rebase"
#: The activities `preset_fork_activities` defines, by name.
FORK_ACTIVITIES: Final = (FORK_ACTIVITY, PULL_ACTIVITY, DETACH_ACTIVITY, REBASE_ACTIVITY)
#: The routes the idempotency ledger keys a reply under: the paths Go core serves these
#: writes on.
FORK_ROUTE: Final = "POST /filament/presets/{preset_id}/fork"
PULL_ROUTE: Final = "POST /filament/presets/{preset_id}/pull"
DETACH_ROUTE: Final = "POST /filament/presets/{preset_id}/detach"
REBASE_ROUTE: Final = "POST /filament/presets/{preset_id}/rebase"

NOT_A_FORK: Final = "not_a_fork"
#: The base is not at the version a pull names (detail: the base's current version).
BASE_MOVED: Final = "base_moved"
CYCLE: Final = "cycle"
DEPTH_EXCEEDED: Final = "depth_exceeded"
SAME_BASE: Final = "same_base"
#: A pull's ``take_base`` key that is not a conflict (detail: the key, `_shown`).
NOT_A_CONFLICT: Final = "not_a_conflict"
BASE_NOT_FOUND: Final = "base_not_found"
#: A fork's ``type_id`` that names no spool type.
TYPE_NOT_FOUND: Final = "type_not_found"
#: A re-base across the two kinds of preset: a filament preset and a process one.
KIND_MISMATCH: Final = "kind_mismatch"


class PresetForkInput(BaseModel):
    """A fork of the preset ``preset_id`` (the base) named ``name``, of the spool type
    ``type_id`` when given, else of the base's."""

    preset_id: int
    name: PresetName
    type_id: UUID | None = None
    message: CommitMessage | None = None
    actor: str
    idempotency_key: str


def _take_base_keys(keys: list[str]) -> list[str]:
    """Refuse more than `MAX_EDIT_KEYS` keys, a key that is not `KEY`'s shape, or a
    repeat. The failure names no key."""
    if len(keys) > MAX_EDIT_KEYS:
        raise ValueError(f"a pull takes the base's value for at most {MAX_EDIT_KEYS} keys")
    if any(not KEY.match(key) for key in keys):
        raise ValueError("a key is not a preset key")
    if len(set(keys)) != len(keys):
        raise ValueError("a key is named twice")
    return keys


class PresetPullInput(BaseModel):
    """A pull of the base's version ``base_version`` into the fork ``preset_id`` (Ruling
    5): each key in ``take_base``, a conflict, takes the base's value. ``take_base`` left
    out or empty stays out of the ledger's body (`_ledger_key`)."""

    preset_id: int
    expected_version: int = Field(gt=0)
    base_version: int = Field(gt=0)
    take_base: Annotated[list[str], AfterValidator(_take_base_keys)] = Field(
        default_factory=list, exclude_if=lambda keys: not keys
    )
    message: CommitMessage | None = None
    actor: str
    idempotency_key: str


class PresetDetachInput(BaseModel):
    """A detach of the fork ``preset_id``: the same document as a whole preset."""

    preset_id: int
    expected_version: int = Field(gt=0)
    message: CommitMessage | None = None
    actor: str
    idempotency_key: str


class PresetRebaseInput(BaseModel):
    """A re-base of the ``manual`` preset ``preset_id`` onto ``base_id`` (Ruling 7)."""

    preset_id: int
    base_id: int = Field(gt=0)
    expected_version: int = Field(gt=0)
    message: CommitMessage | None = None
    actor: str
    idempotency_key: str


def _too_deep() -> ApplicationError:
    return _refused(DEPTH_EXCEEDED, f"a chain of forks holds at most {MAX_DEPTH} filament presets")


def check_chain_on(conn: Conn, preset_id: int, base_id: int) -> None:
    """Refuse a pin of ``preset_id`` to ``base_id`` that would close a cycle, or make a
    chain of more than `MAX_DEPTH` stored presets with the forks below ``preset_id``."""
    chain = chain_on(conn, base_id)
    if preset_id in chain:
        raise _refused(CYCLE, f"filament preset {preset_id} is a base of filament preset {base_id}")
    if len(chain) + 1 + fork_height_on(conn, preset_id) > MAX_DEPTH:
        raise _too_deep()


async def fork_preset(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    settings: StoredSettings,
    body: PresetForkInput,
    history: PresetHistory | None = None,
) -> PresetWritten:
    """A new ``manual`` preset that pins ``body.preset_id`` (any source) at the version
    read before the transaction, owns only its name, and keeps the base's printer model
    and nozzle and, with no ``type_id``, its type. Its message is the writer's, else
    `fork_message`."""
    store = FilamentPresetStore(pool, lambda: blobs)
    written = await asyncio.to_thread(_replayed, pool, FORK_ROUTE, body)
    if written is None:
        written = await _forked(pool, blobs, store, body)
    commit = await _committed(pool, blobs, history, written)
    mirror = await _mirrored(
        pool, store, settings, written["preset_id"], await _kind_of(pool, written["preset_id"])
    )
    return PresetWritten(**written, mirror=mirror, commit=commit)


async def _forked(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    store: FilamentPresetStore,
    body: PresetForkInput,
) -> dict[str, Any]:
    base, doc = await _current(store, body.preset_id)
    if body.type_id is not None and base.kind == "process":
        raise _refused(
            INVALID_INPUT,
            f"filament preset {body.preset_id} is a process preset: a fork of it has no type",
            [{"loc": ["type_id"], "msg": "a process preset has no type"}],
        )
    forked = merge(doc, {NAME: body.name})
    key, sha256 = await keep_document(blobs, document_bytes(forked))
    pin = ForkPin.of(body.preset_id, base.version, [])
    message = body.message or fork_message(body.preset_id, base.version)

    def run(conn: Conn) -> Replay:
        row = _locked_row(conn, body.preset_id)
        if len(chain_on(conn, body.preset_id)) + 1 > MAX_DEPTH:
            raise _too_deep()
        type_id = row["type_id"]
        if body.type_id is not None:
            if (
                conn.execute(
                    "SELECT 1 FROM filament_spool_types WHERE id = %s", (body.type_id,)
                ).fetchone()
                is None
            ):
                raise _refused(TYPE_NOT_FOUND, f"no spool type {body.type_id}")
            type_id = body.type_id
        made = create_on(
            conn,
            name=body.name,
            source="manual",
            key=key,
            sha256=sha256,
            doc=forked,
            made_by=body.actor,
            type_id=type_id,
            printer_model=row["printer_model"],
            nozzle_diameter=row["nozzle_diameter"],
            message=message,
            fork=pin,
            kind=row["kind"],
        )
        return Replay(201, {"preset_id": made, "version": 1, "changed": True})

    return await asyncio.to_thread(_write, pool, FORK_ROUTE, body, run)


def _not_a_fork(preset_id: int) -> ApplicationError:
    return _refused(NOT_A_FORK, f"filament preset {preset_id} is not a fork")


def _base_moved(base_id: int, version: int) -> ApplicationError:
    return _refused(
        BASE_MOVED, f"filament preset {base_id}, the base, is at version {version} now", version
    )


def _base_not_found(base_id: int) -> ApplicationError:
    return _refused(BASE_NOT_FOUND, f"no filament preset {base_id}")


def _base_version_on(conn: Conn, base_id: int) -> int:
    row = conn.execute("SELECT version FROM filament_presets WHERE id = %s", (base_id,)).fetchone()
    if row is None:
        raise _base_not_found(base_id)
    version: int = row["version"]
    return version


def _chain_checked(pool: ConnectionPool[Conn], preset_id: int, base_id: int) -> None:
    """`check_chain_on` on a connection of its own, so a refusal comes before the
    document is kept."""
    with pool.connection() as conn:
        check_chain_on(conn, preset_id, base_id)


async def pull_preset(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    settings: StoredSettings,
    body: PresetPullInput,
    history: PresetHistory | None = None,
) -> PresetWritten:
    """The base's version ``body.base_version`` pulled into a fork as its next version
    (Ruling 5): the fork's own keys, less ``take_base``, over that document, pinned to it.
    Refused when the fork is no longer at ``expected_version`` or the base is no longer at
    ``base_version`` (`BASE_MOVED`, with the base's version), and for a ``take_base`` key
    that is not a conflict (`NOT_A_CONFLICT`). A pull of the version at the pin writes no
    version (``changed`` false). Its message is the writer's, else `pull_message`."""
    store = FilamentPresetStore(pool, lambda: blobs)
    written = await asyncio.to_thread(_replayed, pool, PULL_ROUTE, body)
    if written is None:
        written = await _or_replayed(pool, PULL_ROUTE, body, _pull_once(pool, blobs, store, body))
    commit = await _committed(pool, blobs, history, written)
    mirror = await _mirrored(
        pool, store, settings, body.preset_id, await _kind_of(pool, body.preset_id)
    )
    return PresetWritten(**written, mirror=mirror, commit=commit)


async def _pull_once(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    store: FilamentPresetStore,
    body: PresetPullInput,
) -> dict[str, Any]:
    current, doc = await _current(store, body.preset_id)
    base_id, pin = current.base_id, current.base_version
    if base_id is None or pin is None:
        raise _not_a_fork(body.preset_id)
    _editable(body.preset_id, current.source, current.version, body.expected_version)
    base = await asyncio.to_thread(store.get, base_id)
    if base is None:
        raise _base_not_found(base_id)
    if base.version != body.base_version:
        raise _base_moved(base_id, base.version)
    at_pin = await _document_at(pool, store, base_id, pin)
    now = await _document_at(pool, store, base_id, body.base_version)
    conflicting = conflicts(fork_changes(at_pin, now), current.own_keys or [])
    for key in body.take_base:
        if key not in conflicting:
            raise _refused(
                NOT_A_CONFLICT,
                f"{_shown(key)} is not a conflict of filament preset {body.preset_id}",
                _shown(key),
            )
    write: tuple[str, str, dict[str, Any], ForkPin, str] | None = None
    if body.base_version != pin:
        merged, own_keys = pulled(now, own_of(doc, current.own_keys or []), body.take_base)
        key, sha256 = await keep_document(blobs, document_bytes(merged))
        message = body.message or pull_message(
            body.preset_id,
            base_id,
            body.base_version,
            len(conflicting) - len(body.take_base),
            len(conflicting),
        )
        write = (key, sha256, merged, ForkPin(base_id, body.base_version, own_keys), message)

    def run(conn: Conn) -> Replay:
        row = _locked_row(conn, body.preset_id)
        _editable(body.preset_id, row["source"], row["version"], body.expected_version)
        moved = _base_version_on(conn, base_id)
        if moved != body.base_version:
            raise _base_moved(base_id, moved)
        if write is None:
            return _reply(body.preset_id, row["version"], None)
        key, sha256, merged, fork, message = write
        version = version_on(
            conn,
            body.preset_id,
            name=current.name,
            key=key,
            sha256=sha256,
            doc=merged,
            made_by=body.actor,
            fork=fork,
            pulled=True,
            message=message,
        )
        return _reply(body.preset_id, row["version"], version)

    return await asyncio.to_thread(_write, pool, PULL_ROUTE, body, run)


async def detach_preset(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    settings: StoredSettings,
    body: PresetDetachInput,
    history: PresetHistory | None = None,
) -> PresetWritten:
    """A fork's document as its next version with no pin: a whole preset that holds the
    same blob. Its own forks keep their pins. Its message is the writer's, else
    `detach_message`."""
    store = FilamentPresetStore(pool, lambda: blobs)
    written = await asyncio.to_thread(_replayed, pool, DETACH_ROUTE, body)
    if written is None:
        written = await _or_replayed(pool, DETACH_ROUTE, body, _detach_once(pool, store, body))
    commit = await _committed(pool, blobs, history, written)
    mirror = await _mirrored(
        pool, store, settings, body.preset_id, await _kind_of(pool, body.preset_id)
    )
    return PresetWritten(**written, mirror=mirror, commit=commit)


async def _detach_once(
    pool: ConnectionPool[Conn], store: FilamentPresetStore, body: PresetDetachInput
) -> dict[str, Any]:
    current, doc = await _current(store, body.preset_id)
    _editable(body.preset_id, current.source, current.version, body.expected_version)
    base_id = current.base_id
    if base_id is None:
        raise _not_a_fork(body.preset_id)
    message = body.message or detach_message(body.preset_id, base_id)

    def run(conn: Conn) -> Replay:
        row = _locked_row(conn, body.preset_id)
        _editable(body.preset_id, row["source"], row["version"], body.expected_version)
        # `version_on` holds the blob again under the new version's holder id.
        version = version_on(
            conn,
            body.preset_id,
            name=current.name,
            key=current.blob_key,
            sha256=current.sha256,
            doc=doc,
            made_by=body.actor,
            fork=None,
            message=message,
        )
        return _reply(body.preset_id, row["version"], version)

    return await asyncio.to_thread(_write, pool, DETACH_ROUTE, body, run)


async def rebase_preset(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    settings: StoredSettings,
    body: PresetRebaseInput,
    history: PresetHistory | None = None,
) -> PresetWritten:
    """A ``manual`` preset made a fork of ``body.base_id`` at the base's version read
    before the transaction (Rulings 6 and 7): it owns its name and each key the base lacks
    or holds with another value, and takes the keys only the base has. Refused onto
    itself or a preset below it (`CYCLE`), onto the other kind (`KIND_MISMATCH`), past
    `MAX_DEPTH` (`DEPTH_EXCEEDED`), onto the base it has (`SAME_BASE`) or a missing one
    (`BASE_NOT_FOUND`). Its message is the writer's, else `rebase_message`."""
    store = FilamentPresetStore(pool, lambda: blobs)
    written = await asyncio.to_thread(_replayed, pool, REBASE_ROUTE, body)
    if written is None:
        written = await _or_replayed(
            pool, REBASE_ROUTE, body, _rebase_once(pool, blobs, store, body)
        )
    commit = await _committed(pool, blobs, history, written)
    mirror = await _mirrored(
        pool, store, settings, body.preset_id, await _kind_of(pool, body.preset_id)
    )
    return PresetWritten(**written, mirror=mirror, commit=commit)


async def _rebase_once(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    store: FilamentPresetStore,
    body: PresetRebaseInput,
) -> dict[str, Any]:
    current, doc = await _current(store, body.preset_id)
    _editable(body.preset_id, current.source, current.version, body.expected_version)
    if body.base_id == body.preset_id:
        raise _refused(CYCLE, f"filament preset {body.preset_id} cannot be its own base")
    base = await asyncio.to_thread(store.get, body.base_id)
    if base is None:
        raise _base_not_found(body.base_id)
    if base.kind != current.kind:
        raise _refused(
            KIND_MISMATCH,
            f"filament preset {body.preset_id} is a {current.kind} preset"
            f" and sb-{body.base_id} a {base.kind} one",
        )
    if current.base_id == body.base_id:
        raise _refused(
            SAME_BASE,
            f"filament preset {body.preset_id} is a fork of filament preset {body.base_id}:"
            " pull it instead",
        )
    # Before the document is kept; the transaction checks the chain again under the lock.
    await asyncio.to_thread(_chain_checked, pool, body.preset_id, body.base_id)
    base_doc = await store.read(base.blob_key)
    if base_doc is None:
        raise _refused(DOCUMENT_MISSING, f"the document of filament preset {body.base_id} is lost")
    own = rebased_own(doc, base_doc) | {NAME: current.name}
    rebased = merge(base_doc, own)
    fork = ForkPin.of(body.base_id, base.version, own)
    key, sha256 = await keep_document(blobs, document_bytes(rebased))
    message = body.message or rebase_message(body.preset_id, body.base_id, base.version)

    def run(conn: Conn) -> Replay:
        row = _locked_row(conn, body.preset_id)
        _editable(body.preset_id, row["source"], row["version"], body.expected_version)
        check_chain_on(conn, body.preset_id, body.base_id)
        version = version_on(
            conn,
            body.preset_id,
            name=current.name,
            key=key,
            sha256=sha256,
            doc=rebased,
            made_by=body.actor,
            fork=fork,
            message=message,
        )
        return _reply(body.preset_id, row["version"], version)

    return await asyncio.to_thread(_write, pool, REBASE_ROUTE, body, run)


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

    async def pull(raw: Any) -> PresetWritten:
        body = _parsed(PresetPullInput, raw)
        loaded = await asyncio.to_thread(settings)
        return await pull_preset(pool(), blobs(), loaded, body, history())

    async def detach(raw: Any) -> PresetWritten:
        body = _parsed(PresetDetachInput, raw)
        loaded = await asyncio.to_thread(settings)
        return await detach_preset(pool(), blobs(), loaded, body, history())

    async def rebase(raw: Any) -> PresetWritten:
        body = _parsed(PresetRebaseInput, raw)
        loaded = await asyncio.to_thread(settings)
        return await rebase_preset(pool(), blobs(), loaded, body, history())

    return {
        name: activity.defn(name=name)(fn)
        for name, fn in zip(FORK_ACTIVITIES, (fork, pull, detach, rebase), strict=True)
    }
