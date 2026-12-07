"""#9991: Bambu's system process presets and the copy of one into ScadBuddy, as Temporal
activities on the ``library`` queue (plan `docs/superpowers/plans/2026-12-06-process-presets.md`).

The system list is read from the image's tree (`slicing/profiles.py` `Profiles`), which Go
core has no copy of. A copy is a ``process`` or, since #9992 (Ruling 16), a ``filament``
preset over a system one of its kind: its document is ``{name, inherits,
compatible_printers}`` and the slice flattens it over the tree (`Profiles.flatten_over`). It
shares the helpers of `preset_writes.py` (`_parsed`, `_write`, `_committed`, `_mirrored`).
Each refusal is a non-retryable `ApplicationError` whose ``type`` is one of the codes below or
of `preset_writes.py`.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any, Final, Literal

from psycopg_pool import ConnectionPool
from pydantic import BaseModel, Field
from temporalio import activity

from scadbuddy.crud.idempotency import Replay
from scadbuddy.filament.preset_history import PresetHistory, from_system_message
from scadbuddy.filament.preset_writes import (
    INVALID_INPUT,
    CommitMessage,
    PresetName,
    PresetWritten,
    _committed,
    _mirrored,
    _parsed,
    _refused,
    _replayed,
    _write,
)
from scadbuddy.filament.sb_presets import (
    Conn,
    FilamentPresetStore,
    create_on,
    document_bytes,
    keep_document,
)
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.slicing.catalogue import native_process_rows
from scadbuddy.slicing.own_presets import PresetKind
from scadbuddy.slicing.profiles import Flat, Profiles
from scadbuddy.store import BlobStore

SYSTEM_LIST_ACTIVITY: Final = "filament_preset_system_list"
FROM_SYSTEM_ACTIVITY: Final = "filament_preset_from_system"
#: The activities `process_preset_activities` defines, by name.
PROCESS_ACTIVITIES: Final = (SYSTEM_LIST_ACTIVITY, FROM_SYSTEM_ACTIVITY)
#: The route the idempotency ledger keys a copy under: the path Go core serves it on.
FROM_SYSTEM_ROUTE: Final = "POST /filament/presets/from-system"

#: The image has no profile tree (a dev run outside the image).
NO_SYSTEM_PRESETS: Final = "no_system_presets"
SYSTEM_PRESET_NOT_FOUND: Final = "system_preset_not_found"


class SystemPreset(BaseModel):
    name: str
    compatible_printers: list[str]


class SystemListInput(BaseModel):
    kind: Literal["process"]


class PresetFromSystemInput(BaseModel):
    """A copy of the system preset ``system_name`` of ``kind`` named ``name``. It names no
    preset, so its ledger key is the actor's and the key's alone (``preset_id`` is 0)."""

    kind: PresetKind
    system_name: str = Field(min_length=1, max_length=200)
    name: PresetName
    message: CommitMessage | None = None
    actor: str
    idempotency_key: str

    @property
    def preset_id(self) -> int:
        return 0


def system_presets(profiles: Profiles) -> list[SystemPreset]:
    """The ``standard`` process rows of the tree's catalogue, by name. File I/O on the
    first call per tree: an async caller runs it in a thread."""
    rows = native_process_rows(profiles)
    return sorted(
        (
            SystemPreset(name=row.name, compatible_printers=list(row.compatible_printers))
            for row in rows
            if row.ref.source == "standard"
        ),
        key=lambda preset: preset.name,
    )


def system_filaments(profiles: Profiles) -> set[str]:
    """The names of the tree's instantiable filament presets, as the catalogue offers them
    (`slicing/catalogue.py` `_kind_rows`). File I/O: an async caller runs it in a thread."""
    return {
        name
        for name, doc in profiles.documents("filament").items()
        if doc.get("instantiation") != "false"
    }


def system_copy(system_name: str, name: str, flat: Flat) -> dict[str, Any]:
    """The document of a copy of ``system_name`` named ``name``, ``flat`` the system
    preset flattened: it inherits the system preset and keeps its printers."""
    printers = flat.get("compatible_printers")
    return {
        "name": name,
        "inherits": system_name,
        "compatible_printers": list(printers) if isinstance(printers, list) else [],
    }


def _no_tree() -> Exception:
    return _refused(NO_SYSTEM_PRESETS, "this image has no Bambu Studio profiles")


async def system_list(profiles: Profiles | None) -> list[SystemPreset]:
    if profiles is None:
        raise _no_tree()
    return await asyncio.to_thread(system_presets, profiles)


async def from_system(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    settings: StoredSettings,
    profiles: Profiles | None,
    body: PresetFromSystemInput,
    history: PresetHistory | None = None,
) -> PresetWritten:
    """A new ``manual`` preset of ``body.kind`` over the system preset
    ``body.system_name`` of that kind. A key already in the ledger answers its first reply
    before anything reads the tree. Otherwise refused without a tree (`NO_SYSTEM_PRESETS`),
    for a name the tree lacks among its instantiable presets of the kind
    (`SYSTEM_PRESET_NOT_FOUND`) and for a copy named as its parent (``invalid_input``: it
    would flatten as a loop). Its message is the writer's, else `from_system_message`. A
    filament copy is mirrored as any manual filament preset (`_mirrored`); a process copy
    never is."""
    written = await asyncio.to_thread(_replayed, pool, FROM_SYSTEM_ROUTE, body)
    if written is None:
        if profiles is None:
            raise _no_tree()
        names, version = await asyncio.to_thread(_tree_read, profiles, body.kind)
        if body.system_name not in names:
            raise _refused(SYSTEM_PRESET_NOT_FOUND, f"no such Bambu Studio {body.kind} preset")
        if body.name == body.system_name:
            msg = "a copy needs a name other than its system preset's"
            raise _refused(INVALID_INPUT, msg, [{"loc": ["name"], "msg": msg}])
        written = await _copied(pool, blobs, profiles, version, body)
    commit = await _committed(pool, blobs, history, written)
    store = FilamentPresetStore(pool, lambda: blobs)
    mirror = await _mirrored(pool, store, settings, written["preset_id"])
    return PresetWritten(**written, mirror=mirror, commit=commit)


def _tree_read(profiles: Profiles, kind: PresetKind) -> tuple[set[str], str]:
    """The names of the tree's system presets of ``kind`` and the tree's version: both read
    files, so a thread runs this."""
    if kind == "filament":
        return system_filaments(profiles), profiles.version
    return {preset.name for preset in system_presets(profiles)}, profiles.version


async def _copied(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    profiles: Profiles,
    version: str,
    body: PresetFromSystemInput,
) -> dict[str, Any]:
    read = profiles.filament if body.kind == "filament" else profiles.process
    flat = await asyncio.to_thread(read, body.system_name)
    doc = system_copy(body.system_name, body.name, flat)
    key, sha256 = await keep_document(blobs, document_bytes(doc))
    message = body.message or from_system_message(body.system_name, version)

    def run(conn: Conn) -> Replay:
        made = create_on(
            conn,
            name=body.name,
            source="manual",
            key=key,
            sha256=sha256,
            doc=doc,
            made_by=body.actor,
            message=message,
            kind=body.kind,
        )
        return Replay(201, {"preset_id": made, "version": 1, "changed": True})

    return await asyncio.to_thread(_write, pool, FROM_SYSTEM_ROUTE, body, run)


def process_preset_activities(
    pool: Callable[[], ConnectionPool[Conn]],
    blobs: Callable[[], BlobStore],
    settings: Callable[[], StoredSettings],
    history: Callable[[], PresetHistory | None],
    profiles: Callable[[], Profiles | None],
) -> dict[str, Callable[..., Any]]:
    """`PROCESS_ACTIVITIES` for the ``library`` worker (`main._preset_write_activities`),
    each defined under its key. Each takes its input as a JSON object, checked in its body
    (`_parsed`), as `preset_write_activities`' do."""

    async def listed(raw: Any) -> list[SystemPreset]:
        _parsed(SystemListInput, raw)
        return await system_list(profiles())

    async def copied(raw: Any) -> PresetWritten:
        body = _parsed(PresetFromSystemInput, raw)
        loaded = await asyncio.to_thread(settings)
        return await from_system(pool(), blobs(), loaded, profiles(), body, history())

    return {
        name: activity.defn(name=name)(fn)
        for name, fn in zip(PROCESS_ACTIVITIES, (listed, copied), strict=True)
    }
