"""#7204 Phase B: copy, edit, restore and send again a ScadBuddy filament preset, as Temporal
activities on the ``library`` queue (plan
`docs/superpowers/plans/2026-11-26-filament-presets-view.md`, rulings R2 to R7, R11 and
R12).

The Go routes ``POST /api/v1/filament/presets/{preset_id}/copy``, ``PATCH
/api/v1/filament/presets/{preset_id}``, ``POST
/api/v1/filament/presets/{preset_id}/mirror`` and ``POST
/api/v1/filament/presets/{preset_id}/restore`` (#9989) check the body and start these activities
(``tools/go/core/internal/filamentpresets``, each through core's workflow
``LibraryRun``). The API process serves
them, because it is the only process with a database secret (#5295). The send again is
`preset_mirror.mirror_again`; it writes no row of its own and needs no key (R12).

Each activity takes its input as a JSON object and checks it in its body, so a bad
input is a typed refusal, never a decode failure that Temporal retries. A key sent
again gets its stored reply before anything is read (`stored`). Otherwise the activity
reads the current document (`FilamentPresetStore.read`), applies the
change and writes the row's name into the document's ``name`` key (R6), and keeps the
document as a blob (`keep_document`). Then, in one transaction, `idempotent_write` runs
the write once per actor, key and preset (R12): it takes `lock_presets_on`, reads the
row ``FOR UPDATE``, and makes a new ``manual`` preset (copy, R4) or a new version (edit,
R3, R5). A blob kept for a refused write stays unheld, and the blob sweep reclaims it. A
restore (#9989) keeps no blob: its new version holds the old version's. A copy, an edit
and a restore take the writer's commit message (`CommitMessage`).
After the commit the version goes to the presets' git repository
(`preset_history.commit_written`, #9989), and the reply's ``commit`` is read back from its
row within `COMMIT_READ_TIMEOUT`, after the git step's own `WRITE_COMMIT_TIMEOUT`: None
while git has not taken it, and a git failure, a bound running out or a failed read never
fails the write. Then the
preset goes to Bambuddy (`mirror_pending`), bounded by `WRITE_MIRROR_TIMEOUT` (R11). A
mirror failure never fails the write (Decision 11).

Every failure is a non-retryable `ApplicationError` whose ``type`` is one of the problem
codes below.
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Callable, Coroutine
from typing import Annotated, Any, Final, Literal, Protocol, Self

from fastapi import status
from psycopg.errors import LockNotAvailable
from psycopg_pool import ConnectionPool
from pydantic import (
    AfterValidator,
    BaseModel,
    Field,
    StringConstraints,
    ValidationError,
    field_validator,
    model_validator,
)
from pydantic_core import PydanticCustomError
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.bambuddy.client import client_for
from scadbuddy.bambuddy.process_overrides import is_host_side
from scadbuddy.core.credentials import is_credential
from scadbuddy.core.gitrepo import MAX_SUBJECT
from scadbuddy.core.problems import ApiError
from scadbuddy.crud.idempotency import Replay, idempotent_write, stored
from scadbuddy.filament.preset_forks import (
    HEADER_KEY,
    NAME,
    PROCESS_PREFIX,
    ForkPin,
    flat,
    merge,
    nested,
    own_of,
)
from scadbuddy.filament.preset_history import (
    PresetHistory,
    commit_written,
    restore_message,
    split_message,
)
from scadbuddy.filament.preset_mirror import (
    INSTANCE_CHANGED,
    PRESET_NOT_FOUND,
    MirrorAgain,
    db_now,
    failed_since,
    instance_of,
    mirror_again,
    mirror_pending,
    wants_mirror,
)
from scadbuddy.filament.preset_mirror import LOCK as MIRROR_LOCK
from scadbuddy.filament.rfid_push import acquire_lock
from scadbuddy.filament.sb_presets import (
    Conn,
    FilamentPreset,
    FilamentPresetStore,
    NameTakenError,
    create_on,
    document_bytes,
    keep_document,
    links_elsewhere_on,
    lock_presets_on,
    name_free_on,
    version_on,
)
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.slicing.own_presets import PROCESS_OVERRIDES, PresetKind, sb_ref
from scadbuddy.store import BlobStore

logger = logging.getLogger(__name__)

COPY_ACTIVITY: Final = "filament_preset_copy"
EDIT_ACTIVITY: Final = "filament_preset_edit"
MIRROR_AGAIN_ACTIVITY: Final = "filament_preset_mirror_again"
RESTORE_ACTIVITY: Final = "filament_preset_restore"
DELETE_ACTIVITY: Final = "filament_preset_delete"
#: The activities `preset_write_activities` defines, by name.
PRESET_WRITE_ACTIVITIES: Final = (
    COPY_ACTIVITY,
    EDIT_ACTIVITY,
    MIRROR_AGAIN_ACTIVITY,
    RESTORE_ACTIVITY,
    DELETE_ACTIVITY,
)
#: The routes the idempotency ledger keys a reply under (the Go routes that start these).
COPY_ROUTE: Final = "POST /filament/presets/{preset_id}/copy"
EDIT_ROUTE: Final = "PATCH /filament/presets/{preset_id}"
RESTORE_ROUTE: Final = "POST /filament/presets/{preset_id}/restore"
DELETE_ROUTE: Final = "DELETE /filament/presets/{preset_id}"

#: The longest commit message a write takes (#9989); its first line, the subject, is at
#: most `MAX_SUBJECT` characters.
MAX_MESSAGE: Final = 2000

#: The bound on the mirror after a write (R11); past it the outcome is ``pending``.
WRITE_MIRROR_TIMEOUT: Final = 30.0
#: The bound on reading a written version's commit back from its row, after the git step.
COMMIT_READ_TIMEOUT: Final = 2.0
#: The most keys one edit sets plus unsets (R7).
MAX_EDIT_KEYS: Final = 500
#: The shape of a key an edit may set or unset (R7).
KEY: Final = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
#: The shape of a process value's own key, the part of its key after `PROCESS_PREFIX`
#: (#9992 Ruling 11), so the whole key fits `KEY`: 110 is `KEY`'s 128 less
#: ``len("process_overrides.")``.
PROCESS_SUB_KEY: Final = re.compile(r"^[A-Za-z0-9_]{1,110}$")

NOT_MANUAL: Final = "not_manual"
VERSION_MOVED: Final = "version_moved"
VERSION_NOT_FOUND: Final = "version_not_found"
DOCUMENT_MISSING: Final = "document_missing"
KEY_REFUSED: Final = "key_refused"
#: An edit's unset of a key a fork does not own (detail: the key).
KEY_INHERITED: Final = "key_inherited"
#: An idempotency key sent again with another body (`crud/idempotency.py` `KEY_PROBLEM`).
KEY_REUSED: Final = "idempotency_key_reused"
#: An input that is not a copy, an edit or a restore, for a reason other than a key.
INVALID_INPUT: Final = "invalid_input"
#: A new name that another preset of the same kind has (#10093; detail: its ``sb-`` ref).
NAME_TAKEN: Final = "name_taken"
#: A delete of a preset that something names (#10123; detail: what names it, `UsedBy`).
PRESET_IN_USE: Final = "preset_in_use"
#: A delete whose Bambuddy copy Bambuddy did not delete, for a reason other than a 404.
BAMBUDDY_FAILED: Final = "bambuddy_failed"
#: A delete that did not get the mirror's lock within `MIRROR_LOCK_WAIT`.
MIRROR_BUSY: Final = "mirror_busy"
#: A delete whose table lock on `REF_TABLES` was not got within `REF_LOCK_WAIT_MS`.
PRESET_BUSY: Final = "preset_busy"
#: How long a delete's transaction waits for its lock on `REF_TABLES`, in milliseconds.
REF_LOCK_WAIT_MS: Final = 3000
#: How long a delete tries the mirror's lock, and how often.
MIRROR_LOCK_WAIT: Final = 15.0
MIRROR_LOCK_POLL: Final = 0.5
#: The bound on Bambuddy's delete of a preset's copy.
BAMBUDDY_DELETE_TIMEOUT: Final = 15.0
#: The key of a preset's document that names the preset it is flattened over.
INHERITS: Final = "inherits"

SHOWN_KEY: Final = 64


def _shown(key: str) -> str:
    """``key`` as a failure shows it: the first ``SHOWN_KEY`` characters, then an ellipsis."""
    return key if len(key) <= SHOWN_KEY else key[:SHOWN_KEY] + "\u2026"


def _key_allowed(key: str) -> bool:
    """Whether an edit may set or unset ``key`` (R7). A process value is set by its
    dotted key, `PROCESS_PREFIX` and its own key (#9992 Ruling 11): never the bare
    `PROCESS_OVERRIDES` map, nor an own key outside `PROCESS_SUB_KEY`, a credential or a
    host-side key (`process_overrides.is_host_side`), which no slice takes."""
    if not KEY.match(key) or key in (NAME, HEADER_KEY, PROCESS_OVERRIDES) or is_credential(key):
        return False
    sub = key.removeprefix(PROCESS_PREFIX)
    return sub == key or (PROCESS_SUB_KEY.match(sub) is not None and not is_host_side(sub))


def _message_fits(message: str) -> str:
    """Refuse a message that holds a NUL, which Postgres cannot store, or whose first
    line, the commit subject, is blank or longer than `MAX_SUBJECT`. The message is never
    in the failure."""
    if "\x00" in message:
        raise ValueError("the message holds a NUL character")
    subject, _ = split_message(message)
    if not subject.strip():
        raise ValueError("the message's first line, its subject, is blank")
    if len(subject) > MAX_SUBJECT:
        raise ValueError(f"the message's first line, its subject, is over {MAX_SUBJECT} characters")
    return message


def _name_fits(name: str) -> str:
    """Refuse a name that holds a NUL, which Postgres cannot store (#9997). The name is
    never in the failure."""
    if "\x00" in name:
        raise ValueError("the name holds a NUL character")
    return name


PresetName = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=200),
    AfterValidator(_name_fits),
]
#: A writer's commit message (#9989): the version row keeps it, and its first line is the
#: commit's subject (`preset_history.split_message`).
CommitMessage = Annotated[
    str, StringConstraints(min_length=1, max_length=MAX_MESSAGE), AfterValidator(_message_fits)
]
Mirror = Literal["sent", "failed", "pending", "off"]


class PresetCopyInput(BaseModel):
    preset_id: int
    name: PresetName
    message: CommitMessage | None = None
    actor: str
    idempotency_key: str


class PresetRestoreInput(BaseModel):
    """A restore of a ``manual`` preset's old version as its next one (#9989)."""

    preset_id: int
    version: int = Field(gt=0)
    expected_version: int = Field(gt=0)
    message: CommitMessage | None = None
    actor: str
    idempotency_key: str


class PresetMirrorInput(BaseModel):
    """A send again of one preset (`mirror_again`). It needs no idempotency key (R12)."""

    preset_id: int


class PresetEditInput(BaseModel):
    """A patch of a ``manual`` preset (R5). The validators apply R7."""

    preset_id: int
    expected_version: int = Field(gt=0)
    name: PresetName | None = None
    set: dict[str, str | list[str]] = {}
    unset: list[str] = []
    message: CommitMessage | None = None
    actor: str
    idempotency_key: str

    @field_validator("set", "unset", mode="before")
    @classmethod
    def _keys_allowed(cls, value: Any) -> Any:
        """Before the type check, so a credential key is refused whatever its value's type
        and its value is never in a failure. A key that is not a string is left to it."""
        if not isinstance(value, dict | list):
            return value
        for key in value:
            if not isinstance(key, str):
                continue
            if not _key_allowed(key):
                raise PydanticCustomError(
                    KEY_REFUSED, "the key {key} cannot be set or unset", {"key": _shown(key)}
                )
        return value

    @field_validator("set")
    @classmethod
    def _values_fit(cls, value: dict[str, str | list[str]]) -> dict[str, str | list[str]]:
        """Refuse a value that holds a NUL, which Postgres cannot store (#9997). The value
        is never in the failure."""
        for key, item in value.items():
            if any("\x00" in text for text in ([item] if isinstance(item, str) else item)):
                raise ValueError(f"the value of {_shown(key)} holds a NUL character")
        return value

    @model_validator(mode="after")
    def _edit_shape(self) -> Self:
        if len(self.set) + len(self.unset) > MAX_EDIT_KEYS:
            raise ValueError(f"an edit sets and unsets at most {MAX_EDIT_KEYS} keys")
        both = sorted(self.set.keys() & set(self.unset))
        if both:
            raise PydanticCustomError(
                KEY_REFUSED, "the key {key} is both set and unset", {"key": _shown(both[0])}
            )
        if self.name is None and not self.set and not self.unset:
            raise ValueError("an edit needs a name, a key to set or a key to unset")
        return self


class PresetWritten(BaseModel):
    preset_id: int
    version: int
    changed: bool
    mirror: Mirror
    #: The version's commit in the presets' repository (#9989), read from its row; None
    #: while git has not taken it (the sweep commits it).
    commit: str | None = None


def _refused(type_: str, message: str, *details: Any) -> ApplicationError:
    return ApplicationError(message, *details, type=type_, non_retryable=True)


class Keyed(Protocol):
    """A write run once per actor, key and preset (R12)."""

    @property
    def preset_id(self) -> int: ...
    @property
    def message(self) -> str | None: ...
    @property
    def actor(self) -> str: ...
    @property
    def idempotency_key(self) -> str: ...
    def model_dump(self, *, mode: str, exclude: set[str]) -> dict[str, Any]: ...


def _parsed[Input: BaseModel](model: type[Input], raw: Any) -> Input:
    """``raw`` as ``model``: a value that is not a JSON object is ``invalid_input``, a
    refused key is ``key_refused`` (its key the detail), any other fault ``invalid_input``
    (each fault's ``loc`` and ``msg`` the detail). The failure holds no input value: it
    goes to Temporal's history, the logs and the Go problem."""
    if not isinstance(raw, dict):
        msg = "the input is not a JSON object"
        raise _refused(INVALID_INPUT, msg, [{"loc": [], "msg": msg}])
    try:
        return model.model_validate(raw)
    except ValidationError as error:
        faults = error.errors(include_url=False, include_input=False)
        for fault in faults:
            if fault["type"] == KEY_REFUSED:
                raise _refused(KEY_REFUSED, fault["msg"], fault["ctx"]["key"]) from None
        listed = [{"loc": list(f["loc"]), "msg": f["msg"]} for f in faults]
        message = "; ".join(f"{'.'.join(map(str, f['loc']))}: {f['msg']}" for f in listed)
        raise _refused(INVALID_INPUT, message, listed) from None


def _ledger_key(body: Keyed) -> tuple[str, dict[str, Any]]:
    """The ledger key of ``body`` (actor, key and preset, R12) and the body it keys. A
    body with no message keys as it did before writes took one, so a key stored then
    still matches its retry."""
    key = f"{body.actor}\x1f{body.idempotency_key}\x1f{body.preset_id}"
    left_out = {"actor", "idempotency_key"} | ({"message"} if body.message is None else set())
    return key, body.model_dump(mode="json", exclude=left_out)


def _replayed(pool: ConnectionPool[Conn], route: str, body: Keyed) -> dict[str, Any] | None:
    """The stored reply's body of ``body``'s key, read with no lock before any other work,
    so a retry gets the first answer whatever changed since; None for a new key."""
    key, asked = _ledger_key(body)
    with pool.connection() as conn:
        try:
            replay = stored(conn, "filament", key, route, asked)
        except ApiError as error:
            raise _refused(KEY_REUSED, error.detail) from None
    return None if replay is None else dict(replay.body)


def _editable(preset_id: int, source: str, version: int, expected: int) -> None:
    """Refuse an edit of a preset that is not ``manual``, or not at ``expected`` (R5)."""
    if source != "manual":
        raise _refused(NOT_MANUAL, f"filament preset {preset_id} is {source}: copy it first")
    if version != expected:
        raise _refused(
            VERSION_MOVED, f"filament preset {preset_id} is at version {version} now", version
        )


def _no_process_values(kind: str, body: PresetEditInput) -> None:
    """Refuse an edit of a process preset that sets or unsets a process value: those are a
    filament preset's (#9992 Ruling 11)."""
    if kind != "process":
        return
    for field, keys in (("set", list(body.set)), ("unset", body.unset)):
        named = [key for key in keys if key.startswith(PROCESS_PREFIX)]
        if named:
            msg = f"a process preset holds no filament process value such as {_shown(named[0])}"
            raise _refused(INVALID_INPUT, msg, [{"loc": [field], "msg": msg}])


def _not_its_own_parent(kind: str, doc: dict[str, Any]) -> None:
    """Refuse a process preset's document whose ``name`` is the preset its ``inherits``
    names: the slice reads it as a loop (`Profiles.flatten_over`), so the print dialog
    would not offer it (#9991). A filament preset's document is not checked."""
    if kind == "process" and doc.get(INHERITS) is not None and doc.get(INHERITS) == doc.get(NAME):
        msg = (
            "a process preset's name must differ from the preset it inherits:"
            " the slice would read it as a loop"
        )
        raise _refused(INVALID_INPUT, msg, [{"loc": ["name"], "msg": msg}])


async def _current(
    store: FilamentPresetStore, preset_id: int
) -> tuple[FilamentPreset, dict[str, Any]]:
    """The preset and its current document, or the refusal."""
    row = await asyncio.to_thread(store.get, preset_id)
    if row is None:
        raise _refused(PRESET_NOT_FOUND, f"no filament preset {preset_id}")
    doc = await store.read(row.blob_key)
    if doc is None:
        raise _refused(DOCUMENT_MISSING, f"the document of filament preset {preset_id} is lost")
    return row, doc


def _locked_row(conn: Conn, preset_id: int) -> dict[str, Any]:
    lock_presets_on(conn)
    row = conn.execute(
        "SELECT name, source, version, type_id, printer_model, nozzle_diameter, kind"
        " FROM filament_presets WHERE id = %s AND deleted_at IS NULL FOR UPDATE",
        (preset_id,),
    ).fetchone()
    if row is None:
        raise _refused(PRESET_NOT_FOUND, f"no filament preset {preset_id}")
    return row


def _renamed_free(conn: Conn, preset_id: int, row: dict[str, Any], name: str) -> None:
    """`NameTakenError` when ``name`` is a new name for preset ``preset_id`` (its locked
    ``row``) that another preset of its kind has (#10093). A preset that already shares
    its name keeps it."""
    if name != row["name"]:
        name_free_on(conn, name, row["kind"], but=preset_id)


def _reply(preset_id: int, current: int, version: int | None) -> Replay:
    """A version write's reply: the new version, or the current one when none was written."""
    return Replay(
        200,
        {
            "preset_id": preset_id,
            "version": current if version is None else version,
            "changed": version is not None,
        },
    )


def _write(
    pool: ConnectionPool[Conn],
    route: str,
    body: Keyed,
    run: Callable[[Conn], Replay],
) -> dict[str, Any]:
    """``run`` once per actor, key and preset (R12): its reply's body, or the stored one.
    A name another preset of the kind has is `NAME_TAKEN` (#10093)."""
    key, asked = _ledger_key(body)
    with pool.connection() as conn:
        try:
            reply = idempotent_write(conn, "filament", key, route, asked, lambda: run(conn))
        except ApiError as error:
            raise _refused(KEY_REUSED, error.detail) from None
        except NameTakenError as error:
            raise _refused(
                NAME_TAKEN,
                f"Another {error.kind} preset, {sb_ref(error.holder)}, has this name:"
                " choose another name.",
                sb_ref(error.holder),
            ) from None
    written: dict[str, Any] = reply.body
    return written


def _commit_of(pool: ConnectionPool[Conn], preset_id: int, version: int) -> str | None:
    """The version's commit, as its row holds it."""
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT commit FROM filament_preset_versions WHERE preset_id = %s AND version = %s",
            (preset_id, version),
        ).fetchone()
    return None if row is None else row["commit"]


async def _committed(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    history: PresetHistory | None,
    written: dict[str, Any],
) -> str | None:
    """The written version committed to ``history`` after the transaction (within
    `WRITE_COMMIT_TIMEOUT`), then its commit read back from its row within its own
    `COMMIT_READ_TIMEOUT`, so a git step that takes most of its bound still answers its
    sha. A failed read or the bound running out is logged and answers None: the write
    stands."""
    await commit_written(history, pool, blobs)
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(_commit_of, pool, written["preset_id"], written["version"]),
            COMMIT_READ_TIMEOUT,
        )
    except TimeoutError:
        logger.warning(
            "reading a filament preset version's commit ran past its bound; the write stands"
        )
        return None
    except Exception as error:
        logger.warning(
            "could not read a filament preset version's commit; the write stands",
            extra={"error": type(error).__name__, "detail": str(error)},
        )
        return None


async def _kind_of(pool: ConnectionPool[Conn], preset_id: int) -> PresetKind:
    """The kind of the preset a write has made or changed."""

    def read() -> PresetKind:
        with pool.connection() as conn:
            row = conn.execute(
                "SELECT kind FROM filament_presets WHERE id = %s", (preset_id,)
            ).fetchone()
        return "filament" if row is None else row["kind"]

    return await asyncio.to_thread(read)


async def _mirrored(
    pool: ConnectionPool[Conn],
    store: FilamentPresetStore,
    settings: StoredSettings,
    preset_id: int,
) -> Mirror:
    """What came of sending the preset to Bambuddy after the commit (R9, R11). ``off``
    with no mirror, or for a process preset (never sent); a mirror that is off reads
    nothing of the preset. Otherwise ``failed`` only for an error set at or after
    the send's start (`failed_since`, as `mirror_again` reads it), else ``pending``:
    another mirror held `LOCK`, or the links wait for a reset, and the send never ran."""
    if not wants_mirror(settings) or await _kind_of(pool, preset_id) == "process":
        return "off"
    start = await asyncio.to_thread(db_now, pool)
    try:
        await asyncio.wait_for(
            mirror_pending(pool, store, settings, [preset_id]), WRITE_MIRROR_TIMEOUT
        )
    except TimeoutError:
        return "pending"

    def state() -> Mirror:
        with pool.connection() as conn:
            row = conn.execute(
                "SELECT sha256, mirrored_sha256 FROM filament_presets WHERE id = %s",
                (preset_id,),
            ).fetchone()
        if row is None:
            return "pending"
        if row["mirrored_sha256"] == row["sha256"]:
            return "sent"
        return "failed" if failed_since(pool, preset_id, start) else "pending"

    return await asyncio.to_thread(state)


async def copy_preset(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    settings: StoredSettings,
    body: PresetCopyInput,
    history: PresetHistory | None = None,
) -> PresetWritten:
    """A new ``manual`` preset from ``body.preset_id``'s current document, any source
    (R4). It keeps the type, printer model and nozzle, and no 3DFP, Bambuddy or mirror
    column."""
    store = FilamentPresetStore(pool, lambda: blobs)
    written = await asyncio.to_thread(_replayed, pool, COPY_ROUTE, body)
    if written is None:
        written = await _copied(pool, blobs, store, body)
    commit = await _committed(pool, blobs, history, written)
    mirror = await _mirrored(pool, store, settings, written["preset_id"])
    return PresetWritten(**written, mirror=mirror, commit=commit)


async def _copied(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    store: FilamentPresetStore,
    body: PresetCopyInput,
) -> dict[str, Any]:
    source, doc = await _current(store, body.preset_id)
    copied = {**doc, "name": body.name}
    _not_its_own_parent(source.kind, copied)
    key, sha256 = await keep_document(blobs, document_bytes(copied))

    def run(conn: Conn) -> Replay:
        row = _locked_row(conn, body.preset_id)
        made = create_on(
            conn,
            name=body.name,
            source="manual",
            key=key,
            sha256=sha256,
            doc=copied,
            made_by=body.actor,
            type_id=row["type_id"],
            printer_model=row["printer_model"],
            nozzle_diameter=row["nozzle_diameter"],
            message=body.message,
            kind=row["kind"],
        )
        return Replay(201, {"preset_id": made, "version": 1, "changed": True})

    return await asyncio.to_thread(_write, pool, COPY_ROUTE, body, run)


async def edit_preset(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    settings: StoredSettings,
    body: PresetEditInput,
    history: PresetHistory | None = None,
) -> PresetWritten:
    """``body``'s patch of a ``manual`` preset as its next version (R3, R5), refused when
    the preset is no longer at ``expected_version``. A patch that changes nothing writes
    no version (``changed`` false). On a fork (#9990) the patch changes its own keys over
    the base's document at the pin, which it keeps; an unset of a key it does not own is
    `KEY_INHERITED`."""
    store = FilamentPresetStore(pool, lambda: blobs)
    written = await asyncio.to_thread(_replayed, pool, EDIT_ROUTE, body)
    if written is None:
        written = await _edited(pool, blobs, store, body)
    commit = await _committed(pool, blobs, history, written)
    mirror = await _mirrored(pool, store, settings, body.preset_id)
    return PresetWritten(**written, mirror=mirror, commit=commit)


async def _edited(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    store: FilamentPresetStore,
    body: PresetEditInput,
) -> dict[str, Any]:
    """The edit's reply (`_or_replayed`)."""
    return await _or_replayed(pool, EDIT_ROUTE, body, _edit_once(pool, blobs, store, body))


async def _or_replayed(
    pool: ConnectionPool[Conn],
    route: str,
    body: Keyed,
    once: Coroutine[Any, Any, dict[str, Any]],
) -> dict[str, Any]:
    """``once``'s reply. A ``version_moved`` refusal reads the stored reply once more: a
    retry after a lost reply may find the version its own first run wrote, and then
    answers that run's reply."""
    try:
        return await once
    except ApplicationError as error:
        if error.type != VERSION_MOVED:
            raise
        replay = await asyncio.to_thread(_replayed, pool, route, body)
        if replay is None:
            raise
        return replay


async def _edit_once(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    store: FilamentPresetStore,
    body: PresetEditInput,
) -> dict[str, Any]:
    current, doc = await _current(store, body.preset_id)
    # Before the document is kept: an edit at a version it never read writes nothing.
    _editable(body.preset_id, current.source, current.version, body.expected_version)
    _no_process_values(current.kind, body)
    name = body.name if body.name is not None else current.name
    fork: ForkPin | None = None
    if current.base_id is None or current.base_version is None:
        # Each process value by its dotted key (`flat`), back in its map after (`nested`).
        kept = {k: v for k, v in flat(doc).items() if k not in body.unset}
        edited = nested(kept | body.set | {NAME: name})
    else:
        # A fork's document is the base's at the pin under its own keys (Rulings 1 and 2).
        own_keys = current.own_keys or []
        for unset in body.unset:
            if unset not in own_keys:
                raise _refused(
                    KEY_INHERITED,
                    f"filament preset {body.preset_id} does not own {_shown(unset)}:"
                    " detach it to drop the key",
                    _shown(unset),
                )
        at_pin = await _document_at(pool, store, current.base_id, current.base_version)
        # Flat, so the pin owns each process value by its dotted key.
        own = {k: v for k, v in flat(own_of(doc, own_keys)).items() if k not in body.unset}
        own |= body.set | {NAME: name}
        edited = merge(at_pin, own)
        fork = ForkPin.of(current.base_id, current.base_version, own)
    _not_its_own_parent(current.kind, edited)
    key, sha256 = await keep_document(blobs, document_bytes(edited))

    def run(conn: Conn) -> Replay:
        row = _locked_row(conn, body.preset_id)
        _editable(body.preset_id, row["source"], row["version"], body.expected_version)
        _renamed_free(conn, body.preset_id, row, name)
        version = version_on(
            conn,
            body.preset_id,
            name=name,
            key=key,
            sha256=sha256,
            doc=edited,
            made_by=body.actor,
            fork=fork,
            message=body.message,
        )
        return _reply(body.preset_id, row["version"], version)

    return await asyncio.to_thread(_write, pool, EDIT_ROUTE, body, run)


async def restore_preset(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    settings: StoredSettings,
    body: PresetRestoreInput,
    history: PresetHistory | None = None,
) -> PresetWritten:
    """``body.version``'s document of a ``manual`` preset as its next version (#9989),
    refused when the preset is no longer at ``expected_version``. The new version holds
    the old version's blob; its message is the writer's, else `restore_message`. A
    restore of the document and the pin the preset holds writes no version (``changed``
    false). The new version takes the old version's fork pin too (#9990), after
    `preset_fork_writes.check_chain_on`; an old version with no pin detaches a fork."""
    store = FilamentPresetStore(pool, lambda: blobs)
    written = await asyncio.to_thread(_replayed, pool, RESTORE_ROUTE, body)
    if written is None:
        written = await _or_replayed(pool, RESTORE_ROUTE, body, _restore_once(pool, store, body))
    commit = await _committed(pool, blobs, history, written)
    mirror = await _mirrored(pool, store, settings, body.preset_id)
    return PresetWritten(**written, mirror=mirror, commit=commit)


def _version_of(pool: ConnectionPool[Conn], preset_id: int, version: int) -> dict[str, Any]:
    """The blob key, sha256 and pin (``base_id``, ``base_version``, ``own_keys``) of one
    version of a preset, or ``version_not_found``."""
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT blob_key, sha256, base_id, base_version, own_keys"
            " FROM filament_preset_versions"
            " WHERE preset_id = %s AND version = %s",
            (preset_id, version),
        ).fetchone()
    if row is None:
        raise _refused(VERSION_NOT_FOUND, f"filament preset {preset_id} has no version {version}")
    return dict(row)


async def _document_at(
    pool: ConnectionPool[Conn], store: FilamentPresetStore, preset_id: int, version: int
) -> dict[str, Any]:
    """One version's document of a preset, or the refusal."""
    old = await asyncio.to_thread(_version_of, pool, preset_id, version)
    return await _version_document(store, preset_id, version, old)


async def _version_document(
    store: FilamentPresetStore, preset_id: int, version: int, old: dict[str, Any]
) -> dict[str, Any]:
    """The document of the version row ``old`` (`_version_of`), or ``document_missing``."""
    doc = await store.read(old["blob_key"])
    if doc is None:
        raise _refused(
            DOCUMENT_MISSING,
            f"the document of filament preset {preset_id} version {version} is lost",
        )
    return doc


async def _restore_once(
    pool: ConnectionPool[Conn], store: FilamentPresetStore, body: PresetRestoreInput
) -> dict[str, Any]:
    current = await asyncio.to_thread(store.get, body.preset_id)
    if current is None:
        raise _refused(PRESET_NOT_FOUND, f"no filament preset {body.preset_id}")
    _editable(body.preset_id, current.source, current.version, body.expected_version)
    old = await asyncio.to_thread(_version_of, pool, body.preset_id, body.version)
    doc = await _version_document(store, body.preset_id, body.version, old)
    named = doc.get("name")
    # The row takes the old document's name (R6); one with none keeps the current name.
    name = named if isinstance(named, str) and named.strip() else current.name
    message = body.message or restore_message(body.preset_id, body.version)
    # A fork's version brings its pin back; a whole version on a fork detaches it.
    fork = (
        None
        if old["base_id"] is None
        else ForkPin.of(old["base_id"], old["base_version"], old["own_keys"])
    )

    def run(conn: Conn) -> Replay:
        # preset_fork_writes imports this module.
        from scadbuddy.filament.preset_fork_writes import check_chain_on

        row = _locked_row(conn, body.preset_id)
        _editable(body.preset_id, row["source"], row["version"], body.expected_version)
        _renamed_free(conn, body.preset_id, row, name)
        if fork is not None:
            check_chain_on(conn, body.preset_id, fork.base_id)
        # `version_on` holds the old blob again under the new version's holder id.
        version = version_on(
            conn,
            body.preset_id,
            name=name,
            key=old["blob_key"],
            sha256=old["sha256"],
            doc=doc,
            made_by=body.actor,
            fork=fork,
            message=message,
        )
        return _reply(body.preset_id, row["version"], version)

    return await asyncio.to_thread(_write, pool, RESTORE_ROUTE, body, run)


# -- the delete (#10123) -------------------------------------------------------------


class PresetDeleteInput(BaseModel):
    """A delete of a preset of any source and kind, refused when it is not at
    ``expected_version`` or something uses it."""

    preset_id: int
    expected_version: int = Field(gt=0)
    actor: str
    idempotency_key: str

    @property
    def message(self) -> None:
        """A delete takes no commit message: its commit's is `delete_message`."""
        return None


#: What came of the preset's Bambuddy copy: Bambuddy deleted it, Bambuddy no longer held
#: it, the preset had none, or no Bambuddy is configured, so the copy is left there.
BambuddyCopy = Literal["deleted", "gone", "none", "left"]


class PresetDeleted(BaseModel):
    preset_id: int
    #: The version the preset was at when it was deleted.
    version: int
    bambuddy: BambuddyCopy
    #: The commit that removed the preset's file from the presets' repository; None while
    #: git has not taken it (the sweep commits it).
    commit: str | None = None


class UsedBy(BaseModel):
    """What names a preset: the spool types and spools whose bindings name it, the AMS
    slots whose saved preset is its ``sb-<id>``, the presets that fork it, the remembered
    print choices of a template or a library file (``model_print_choices``) whose
    ``process_name`` is its ``sb-<id>``, and the slice quotes an order item may still print
    whose recorded setup names it (`process_name`, or a slot's `filament_overrides`)."""

    types: list[dict[str, Any]]
    spools: list[dict[str, Any]]
    slots: list[dict[str, Any]]
    forks: list[dict[str, Any]]
    choices: list[dict[str, Any]]
    quotes: list[dict[str, Any]]

    def any(self) -> bool:
        return any(rows for _, rows in self)


#: The tables a use of a preset by its ``sb-<id>`` is saved in with no foreign key to it.
#: The delete's transaction locks them before it checks them, so no use is saved between
#: the check and the commit; a binding's foreign key and the migration
#: ``filament_preset_deletes``' trigger guard the binding tables instead.
REF_TABLES: Final = ("printer_slot_presets", "model_print_choices", "order_item_quotes")
#: The order item and order statuses under which no print takes a quote's setup again.
ITEM_DONE: Final = ("fulfilled", "cancelled")
ORDER_DONE: Final = ("closed", "cancelled")


def _choices_on(conn: Conn, ref: str) -> list[dict[str, Any]]:
    """The remembered print choices whose ``process_name`` is ``ref``, by subject: a
    template's slug or a library file's ``library:<file id>`` (`options.options_scope`)."""
    rows = conn.execute(
        "SELECT model_id FROM model_print_choices WHERE jsonb_typeof(choices) = 'object'"
        " AND choices ->> 'process_name' = %s ORDER BY model_id",
        (ref,),
    ).fetchall()
    found: list[dict[str, Any]] = []
    for row in rows:
        subject = str(row["model_id"])
        library = subject.removeprefix("library:")
        is_file = library != subject and library.isdigit()
        found.append(
            {
                "subject": subject,
                "template": None if is_file else subject,
                "library_file_id": int(library) if is_file else None,
                "field": "process_name",
            }
        )
    return found


def _quotes_on(conn: Conn, ref: str) -> list[dict[str, Any]]:
    """The slice quotes whose recorded setup (`orders/quote.py` `print_setup`) names
    ``ref`` as its ``process_name`` or as a slot's ``filament_overrides``, of an item and an
    order not done: the item's accepted quote, or any of its quotes while it has accepted
    none, since a print takes the accepted one's setup (`orders/printing.py`
    `quoted_setup`)."""
    rows = conn.execute(
        "SELECT q.id AS quote_id, i.order_id, q.order_item_id,"
        " (q.choices #>> '{choices,process_name}') = %(ref)s AS process,"
        " EXISTS (SELECT 1 FROM jsonb_each(CASE"
        " WHEN jsonb_typeof(q.choices #> '{choices,filament_overrides}') = 'object'"
        " THEN q.choices #> '{choices,filament_overrides}' ELSE '{}'::jsonb END) AS o(slot, value)"
        " WHERE jsonb_typeof(o.value) = 'object' AND o.value ->> 'id' = %(ref)s) AS filament"
        " FROM order_item_quotes q"
        " JOIN order_items i ON i.id = q.order_item_id"
        " JOIN orders o ON o.id = i.order_id"
        " WHERE jsonb_typeof(q.choices) = 'object'"
        " AND i.status <> ALL(%(item_done)s) AND o.status <> ALL(%(order_done)s)"
        " AND (q.accepted OR NOT EXISTS (SELECT 1 FROM order_item_quotes a"
        " WHERE a.order_item_id = q.order_item_id AND a.accepted))"
        " ORDER BY i.order_id, q.order_item_id, q.created_at, q.id",
        {"ref": ref, "item_done": list(ITEM_DONE), "order_done": list(ORDER_DONE)},
    ).fetchall()
    found: list[dict[str, Any]] = []
    for row in rows:
        named = {
            "quote_id": row["quote_id"],
            "order_id": row["order_id"],
            "order_item_id": row["order_item_id"],
        }
        if row["process"]:
            found.append(named | {"field": "process_name"})
        if row["filament"]:
            found.append(named | {"field": "filament_overrides"})
    return found


def used_by_on(conn: Conn, preset_id: int) -> UsedBy:
    """What names preset ``preset_id`` now (`UsedBy`); a deleted fork does not count."""
    types = conn.execute(
        "SELECT DISTINCT t.id::text AS id, t.code FROM filament_spool_type_presets b"
        " JOIN filament_spool_types t ON t.id = b.type_id WHERE b.preset_id = %s ORDER BY t.code",
        (preset_id,),
    ).fetchall()
    spools = conn.execute(
        "SELECT DISTINCT s.id::text AS id, s.number FROM filament_spool_presets b"
        " JOIN filament_spools s ON s.id = b.spool_id WHERE b.preset_id = %s ORDER BY s.number",
        (preset_id,),
    ).fetchall()
    slots = conn.execute(
        "SELECT printer_id::text AS printer_id, ams_id, tray_id FROM printer_slot_presets"
        " WHERE preset_id = %s ORDER BY printer_id, ams_id, tray_id",
        (sb_ref(preset_id),),
    ).fetchall()
    forks = conn.execute(
        "SELECT id, name FROM filament_presets WHERE base_id = %s AND deleted_at IS NULL"
        " ORDER BY id",
        (preset_id,),
    ).fetchall()
    return UsedBy(
        types=[dict(row) for row in types],
        spools=[dict(row) for row in spools],
        slots=[dict(row) for row in slots],
        forks=[{"id": f["id"], "ref": sb_ref(f["id"]), "name": f["name"]} for f in forks],
        choices=_choices_on(conn, sb_ref(preset_id)),
        quotes=_quotes_on(conn, sb_ref(preset_id)),
    )


def _unused(preset_id: int, used: UsedBy) -> None:
    """Refuse a delete of a preset something names (`PRESET_IN_USE`, detail: ``used``)."""
    if used.any():
        counts = ", ".join(
            f"{field} {len(rows)}" for field, rows in used.model_dump().items() if rows
        )
        raise _refused(
            PRESET_IN_USE, f"filament preset {preset_id} is in use: {counts}", used.model_dump()
        )


def _deletable(pool: ConnectionPool[Conn], body: PresetDeleteInput) -> FilamentPreset:
    """The preset, read with no lock, or the refusal the delete's transaction would make:
    a Bambuddy copy is deleted only for a delete that can go ahead."""
    store = FilamentPresetStore(pool, _no_blobs)
    row = store.get(body.preset_id)
    if row is None:
        raise _refused(PRESET_NOT_FOUND, f"no filament preset {body.preset_id}")
    _at_version(body.preset_id, row.version, body.expected_version)
    with pool.connection() as conn:
        _unused(body.preset_id, used_by_on(conn, body.preset_id))
    return row


def _no_blobs() -> BlobStore:
    raise AssertionError("a delete reads no document")


def _at_version(preset_id: int, version: int, expected: int) -> None:
    if version != expected:
        raise _refused(
            VERSION_MOVED, f"filament preset {preset_id} is at version {version} now", version
        )


async def _mirror_lock(pool: ConnectionPool[Conn]) -> Any:
    """The mirror's session try-lock (`preset_mirror.LOCK`), tried for `MIRROR_LOCK_WAIT`:
    a mirror run that sent the preset while its copy is deleted would make the copy again.
    `MIRROR_BUSY` when a run holds it all that time."""
    conninfo = pool.conninfo if isinstance(pool.conninfo, str) else pool.conninfo()
    loop = asyncio.get_running_loop()
    deadline = loop.time() + MIRROR_LOCK_WAIT
    while True:
        held = await acquire_lock(conninfo, MIRROR_LOCK)
        if held is not None:
            return held
        if loop.time() >= deadline:
            raise _refused(
                MIRROR_BUSY, "the Bambuddy mirror is sending presets: try the delete again"
            )
        await asyncio.sleep(MIRROR_LOCK_POLL)


async def _remove_copy(settings: StoredSettings, bb_preset_id: int) -> BambuddyCopy:
    """Bambuddy's copy deleted: ``deleted``, or ``gone`` for a 404. Any other failure, or
    no answer within `BAMBUDDY_DELETE_TIMEOUT`, is `BAMBUDDY_FAILED`."""
    try:
        async with client_for(settings) as client:
            await asyncio.wait_for(
                client.delete_local_preset(bb_preset_id), BAMBUDDY_DELETE_TIMEOUT
            )
    except ApiError as error:
        if error.status == status.HTTP_404_NOT_FOUND:
            return "gone"
        raise _refused(
            BAMBUDDY_FAILED, f"Bambuddy did not delete local preset {bb_preset_id}: {error.detail}"
        ) from None
    except TimeoutError:
        raise _refused(
            BAMBUDDY_FAILED, f"Bambuddy did not answer the delete of local preset {bb_preset_id}"
        ) from None
    return "deleted"


def _copy_dropped(pool: ConnectionPool[Conn], preset_id: int, bb_preset_id: int) -> None:
    """After a delete that failed once its Bambuddy copy was gone: the preset holds no
    Bambuddy id and is due for the mirror, which makes the copy again for a preset it
    sends."""
    with pool.connection() as conn:
        conn.execute(
            "UPDATE filament_presets SET bb_preset_id = NULL, bb_instance = NULL,"
            " mirrored_sha256 = NULL WHERE id = %s AND bb_preset_id = %s",
            (preset_id, bb_preset_id),
        )


def _delete_commit_of(pool: ConnectionPool[Conn], preset_id: int) -> str | None:
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT delete_commit FROM filament_presets WHERE id = %s", (preset_id,)
        ).fetchone()
    return None if row is None else row["delete_commit"]


async def delete_preset(
    pool: ConnectionPool[Conn],
    blobs: BlobStore,
    settings: StoredSettings,
    body: PresetDeleteInput,
    history: PresetHistory | None = None,
) -> PresetDeleted:
    """``body.preset_id`` deleted, of any source and kind (#10123). Refused when it is no
    longer at ``expected_version`` (`VERSION_MOVED`) or something names it (`UsedBy`,
    `PRESET_IN_USE`). The delete is soft: the row keeps its versions and
    gets ``deleted_at``, and every read leaves it out.

    A preset with a Bambuddy copy loses it first, while Bambuddy is configured, under the
    mirror's lock: a 404 counts as gone, any other failure refuses the delete
    (`BAMBUDDY_FAILED`) and leaves the preset as it was, and a copy of another Bambuddy than
    the configured one is `INSTANCE_CHANGED`. With no Bambuddy the copy is left, and the
    deleted preset keeps its Bambuddy id, so no import of Bambuddy's presets makes it
    again. After the transaction the presets' repository gets a commit that removes the
    preset's file (`preset_history.commit_deletes`, within `commit_written`'s bounds)."""
    replay = await asyncio.to_thread(_replayed, pool, DELETE_ROUTE, body)
    if replay is None:
        replay = await _delete_once(pool, settings, body)
    await commit_written(history, pool, blobs)
    try:
        commit = await asyncio.wait_for(
            asyncio.to_thread(_delete_commit_of, pool, body.preset_id), COMMIT_READ_TIMEOUT
        )
    except Exception as error:
        logger.warning(
            "could not read a deleted filament preset's commit; the delete stands",
            extra={"error": type(error).__name__},
        )
        commit = None
    return PresetDeleted(**replay, commit=commit)


async def _delete_once(
    pool: ConnectionPool[Conn], settings: StoredSettings, body: PresetDeleteInput
) -> dict[str, Any]:
    row = await asyncio.to_thread(_deletable, pool, body)
    if row.bb_preset_id is None:
        return await asyncio.to_thread(_delete_row, pool, body, "none", None)
    instance = instance_of(settings)
    if instance is None:
        return await asyncio.to_thread(_delete_row, pool, body, "left", None)
    if row.bb_instance not in (None, instance) or await asyncio.to_thread(
        links_elsewhere_on, pool, instance
    ):
        raise _refused(
            INSTANCE_CHANGED,
            "the Bambuddy URL changed: reset the links before the preset's copy can be deleted",
        )
    held = await _mirror_lock(pool)
    try:
        copy = await _remove_copy(settings, row.bb_preset_id)
        try:
            return await asyncio.to_thread(_delete_row, pool, body, copy, row.bb_preset_id)
        except ApplicationError as error:
            await asyncio.to_thread(_copy_dropped, pool, body.preset_id, row.bb_preset_id)
            if copy != "deleted" or row.source != "bambuddy":
                raise
            raise ApplicationError(
                f"{error.message}. Bambuddy's copy (local preset {row.bb_preset_id}) was"
                " deleted before the refusal, and the mirror never sends a preset taken from"
                " Bambuddy, so the copy is not made again",
                *error.details,
                type=error.type,
                non_retryable=True,
            ) from error
        except BaseException:
            await asyncio.to_thread(_copy_dropped, pool, body.preset_id, row.bb_preset_id)
            raise
    finally:
        await asyncio.to_thread(held.close)


def _delete_row(
    pool: ConnectionPool[Conn],
    body: PresetDeleteInput,
    copy: BambuddyCopy,
    removed: int | None,
) -> dict[str, Any]:
    """The delete's transaction, once per actor, key and preset (R12): the row locked and
    checked again, then marked deleted; a removed Bambuddy copy's id (``removed``) dropped
    from it. `REF_TABLES` are locked before the check."""

    def run(conn: Conn) -> Replay:
        row = _locked_row(conn, body.preset_id)
        _at_version(body.preset_id, row["version"], body.expected_version)
        found = conn.execute("SELECT current_setting('lock_timeout') AS t").fetchone()
        assert found is not None  # current_setting answers one row
        before = found["t"]
        conn.execute("SELECT set_config('lock_timeout', %s, true)", (f"{REF_LOCK_WAIT_MS}ms",))
        try:
            conn.execute(f"LOCK TABLE {', '.join(REF_TABLES)} IN SHARE MODE")
        except LockNotAvailable:
            raise _refused(
                PRESET_BUSY,
                f"a write to a table that names presets holds up the delete of filament preset"
                f" {body.preset_id}: try the delete again",
            ) from None
        conn.execute("SELECT set_config('lock_timeout', %s, true)", (before,))
        _unused(body.preset_id, used_by_on(conn, body.preset_id))
        conn.execute(
            "UPDATE filament_presets SET deleted_at = now(), deleted_by = %(actor)s,"
            " updated_at = now(),"
            " bb_preset_id = CASE WHEN bb_preset_id = %(removed)s THEN NULL"
            " ELSE bb_preset_id END,"
            " bb_instance = CASE WHEN bb_preset_id = %(removed)s THEN NULL"
            " ELSE bb_instance END"
            " WHERE id = %(id)s",
            {"actor": body.actor, "removed": removed, "id": body.preset_id},
        )
        return Replay(
            200, {"preset_id": body.preset_id, "version": row["version"], "bambuddy": copy}
        )

    return _write(pool, DELETE_ROUTE, body, run)


def preset_write_activities(
    pool: Callable[[], ConnectionPool[Conn]],
    blobs: Callable[[], BlobStore],
    settings: Callable[[], StoredSettings],
    history: Callable[[], PresetHistory | None],
) -> dict[str, Callable[..., Any]]:
    """`PRESET_WRITE_ACTIVITIES` for the ``library`` worker (`main._library_activities`),
    each defined under its key; a copy, an edit and a restore commit to ``history()``. Each
    takes its input as a JSON object, checked in its body (`_parsed`): its parameter is ``Any``, so
    Temporal's converter hands any value to the body, and a value that is not an object is
    ``invalid_input``, never a decode failure that Temporal retries."""

    async def copy(raw: Any) -> PresetWritten:
        body = _parsed(PresetCopyInput, raw)
        loaded = await asyncio.to_thread(settings)
        return await copy_preset(pool(), blobs(), loaded, body, history())

    async def edit(raw: Any) -> PresetWritten:
        body = _parsed(PresetEditInput, raw)
        loaded = await asyncio.to_thread(settings)
        return await edit_preset(pool(), blobs(), loaded, body, history())

    async def mirror(raw: Any) -> MirrorAgain:
        body = _parsed(PresetMirrorInput, raw)
        loaded = await asyncio.to_thread(settings)
        rows = pool()
        store = FilamentPresetStore(rows, blobs)
        return await mirror_again(rows, store, loaded, body.preset_id)

    async def restore(raw: Any) -> PresetWritten:
        body = _parsed(PresetRestoreInput, raw)
        loaded = await asyncio.to_thread(settings)
        return await restore_preset(pool(), blobs(), loaded, body, history())

    async def delete(raw: Any) -> PresetDeleted:
        body = _parsed(PresetDeleteInput, raw)
        loaded = await asyncio.to_thread(settings)
        return await delete_preset(pool(), blobs(), loaded, body, history())

    return {
        name: activity.defn(name=name)(fn)
        for name, fn in zip(
            PRESET_WRITE_ACTIVITIES, (copy, edit, mirror, restore, delete), strict=True
        )
    }
