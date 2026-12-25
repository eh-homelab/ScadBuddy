"""The event kinds that files and links kept on a thing, and scanned codes, publish (#11618;
`migrations/*_file_events.sql`). Payloads are ids and kinds only, never a file's name, an
address, a scanned code or where it was scanned."""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from scadbuddy.core.event_kinds import Area, EventKindSpec, RowFacts, row_event

_AREA: Area = "Files and links"


class AttachmentFacts(RowFacts):
    attachment_id: str
    #: The thing it is on (`entities`).
    entity_id: UUID
    order_id: str | None = None
    attachment_kind: Literal["image", "video", "document", "other"]
    role: str


class LinkFacts(RowFacts):
    link_id: UUID
    entity_id: UUID


class CodeScanFacts(RowFacts):
    code_scan_id: UUID
    source: Literal["shutter", "nfc", "file", "app"]


EVENT_KINDS: list[EventKindSpec] = [
    row_event(
        "attachment.changed",
        "When an attachment changes",
        AttachmentFacts,
        area=_AREA,
        about="A photo, a video or a document was put on an order, an item, a spool or another"
        " thing, edited or deleted.",
        subjects={"order": "order_id"},
        matchable={"attachment_kind": frozenset({"image", "video", "document", "other"})},
    ),
    row_event(
        "link.changed",
        "When a web link changes",
        LinkFacts,
        area=_AREA,
        about="A web link was put on a thing, edited or removed.",
    ),
    row_event(
        "code_scan.recorded",
        "When a code is scanned",
        CodeScanFacts,
        area="Devices",
        about="A person scanned a code or a tag with the scan page or the app.",
        actions=("created",),
        matchable={"source": frozenset({"shutter", "nfc", "file", "app"})},
    ),
]
