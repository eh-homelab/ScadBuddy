"""A print's timelapse kept as attachments (#7331, spec 2026-11-23 §6.4a, §6.5): the
`library` activity `print_timelapse_attach`, which core's workflow `PrintTimelapse`
(`tools/go/core/internal/printrecordings/timelapse.go`) runs once the file is in the blob
store as ``attachment-<sha256>``. It runs here because the attachment rows and their holds
are written only by Python's stores (`entities/attachments.py`, `orders/lifecycle.py`).

The recording gets the file as its one attachment of role ``timelapse``: an older one is
deleted. Each order attempt the recording is linked to gets it too, unless the attempt has
those bytes as a timelapse already. Every step may run again: the ids are the recording's
and the bytes', so a second run finds the rows the first wrote."""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import Callable
from typing import Any, Final

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.entities.attachments import EntityAttachmentStore
from scadbuddy.entities.refs import EntityRef
from scadbuddy.orders import attachments
from scadbuddy.orders.lifecycle import Lifecycle
from scadbuddy.orders.models import Actor
from scadbuddy.orders.store import fulfilment_subject
from scadbuddy.store import BlobStore

ACTIVITY: Final = "print_timelapse_attach"
#: Who writes the rows.
TIMELAPSE_ACTOR: Final = Actor(kind="provider", principal="camera_timelapse")
ROLE: Final = "timelapse"
#: The namespace of the rows' ids.
_IDS: Final = uuid.UUID("5b0e7f0c-7331-4c1e-9a54-74696d656c61")


class AttachInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    recording_id: uuid.UUID
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    size: int = Field(ge=1)
    filename: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.mp4$")
    frames: int = Field(ge=0)
    parked: int = Field(ge=0)


class AttachResult(BaseModel):
    attachment_id: str
    attempts: list[str]


def attachment_id(owner: str, sha256: str) -> str:
    """The row's id: one per owner and bytes."""
    return str(uuid.uuid5(_IDS, f"{owner}\n{sha256}"))


def _caption(ask: AttachInput) -> str:
    return f"Timelapse: {ask.frames} frames, {ask.parked} at the toolhead's park"


def attach_on(
    entities: EntityAttachmentStore, lifecycle: Lifecycle | None, key: str, ask: AttachInput
) -> AttachResult:
    """The rows, as the module says."""
    ref = EntityRef("print_recording", str(ask.recording_id))
    own = attachment_id(str(ref), ask.sha256)
    with entities.pool.connection() as conn:
        entities.add(
            conn,
            ref,
            attachment_id=own,
            kind="video",
            role=ROLE,
            filename=ask.filename,
            media_type="video/mp4",
            size_bytes=ask.size,
            sha256=ask.sha256,
            blob_key=key,
            caption=_caption(ask),
            by=TIMELAPSE_ACTOR,
        )
        for older in entities.list(ref):
            if older.role == ROLE and older.id != own:
                entities.delete(conn, older.id)
        attempts = [
            str(row["ref"])
            for row in conn.execute(
                "SELECT ref FROM print_recording_links WHERE recording_id = %s"
                " AND kind = 'order_attempt' ORDER BY ref",
                (ask.recording_id,),
            ).fetchall()
        ]
    copied: list[str] = []
    if lifecycle is None:
        return AttachResult(attachment_id=own, attempts=copied)
    for fulfilment_id in attempts:
        attempt = lifecycle.store.fulfilment(fulfilment_id)
        item = None if attempt is None else lifecycle.store.item(attempt.order_item_id)
        if attempt is None or item is None:
            continue
        have = lifecycle.store.subject_attachments(fulfilment_subject(fulfilment_id))
        if not any(a.sha256 == ask.sha256 and a.role == ROLE for a in have):
            lifecycle.add_attachment(
                item.order_id,
                item.id,
                TIMELAPSE_ACTOR,
                attachment_id=attachment_id(fulfilment_subject(fulfilment_id), ask.sha256),
                kind="video",
                role=ROLE,
                filename=ask.filename,
                media_type="video/mp4",
                size_bytes=ask.size,
                sha256=ask.sha256,
                blob_key=key,
                caption=f"Attempt {attempt.attempt}, {_caption(ask).lower()}",
                fulfilment_id=fulfilment_id,
                source="recording",
            )
        copied.append(fulfilment_id)
    return AttachResult(attachment_id=own, attempts=copied)


def timelapse_attach_activity(
    blobs: Callable[[], BlobStore],
    entities: Callable[[], EntityAttachmentStore],
    lifecycle: Callable[[], Lifecycle | None],
) -> Callable[..., Any]:
    @activity.defn(name=ACTIVITY)
    async def attach(raw: dict[str, Any]) -> dict[str, Any]:
        try:
            ask = AttachInput.model_validate(raw)
        except ValidationError as error:
            raise ApplicationError(
                f"not a timelapse to attach: {error.error_count()} problems",
                type="invalid_input",
                non_retryable=True,
            ) from None
        key = attachments.blob_key(ask.sha256)
        if not await blobs().claim(key):
            # Core published it before this step; a store briefly away is tried again.
            raise ApplicationError(f"the blob {key} is not in the store", type="blob_missing")
        done = await asyncio.to_thread(attach_on, entities(), lifecycle(), key, ask)
        return done.model_dump(mode="json")

    return attach
