"""The event kinds that sending, importing and slicing a print publish (#11617;
`migrations/*_print_events.sql`). Payloads are ids, subjects, kinds and statuses, never a
file's name: a flow reads the rest with its tools."""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from scadbuddy.core.event_kinds import Area, EventKindSpec, RowFacts, row_event

_AREA: Area = "Prints"

ImportState = Literal["linked", "inbox", "dismissed"]
#: `print_auto_imports` and `print_lan_imports` states, as their CHECKs list them.
IMPORT_STATES = frozenset({"linked", "inbox", "dismissed"})
BATCH_STATUSES = frozenset({"open", "queued"})
SLICE_STATUSES = frozenset({"running", "completed", "failed", "cancelled"})


class PrintSendFacts(RowFacts):
    #: The item's id in Bambuddy's queue.
    print_send_id: int
    #: What was sent: `output:<id>` or `library:<file id>`.
    subject: str
    run_id: str | None = None


class PrintBatchFacts(RowFacts):
    print_batch_id: str
    status: Literal["open", "queued"] | None = None


class AutoImportFacts(RowFacts):
    #: The print's archive in Bambuddy.
    auto_import_id: int
    state: ImportState
    slug: str | None = None


class LanImportFacts(RowFacts):
    lan_import_id: int
    printer_id: UUID | None = None
    state: ImportState
    slug: str | None = None


class PrintImportFacts(RowFacts):
    #: The print's archive in Bambuddy.
    print_import_id: int
    #: What it was imported onto: `model:<slug>` or `library:<file id>`.
    subject: str
    slug: str | None = None


class PrintAttachmentFacts(RowFacts):
    print_attachment_id: int
    archive_id: int
    attachment_kind: Literal["photo", "video"]


class SliceFacts(RowFacts):
    slice_id: int
    library_file_id: int
    plate_id: int
    status: Literal["running", "completed", "failed", "cancelled"] | None = None


EVENT_KINDS: list[EventKindSpec] = [
    row_event(
        "print_send.queued",
        "When a print is put in the queue",
        PrintSendFacts,
        area=_AREA,
        about="ScadBuddy put a print in Bambuddy's queue.",
        actions=("created",),
    ),
    row_event(
        "print_batch.changed",
        "When a batch of prints changes",
        PrintBatchFacts,
        area=_AREA,
        about="A batch of files to print was started, set up, queued or deleted.",
        matchable={"status": BATCH_STATUSES},
    ),
    row_event(
        "auto_import.changed",
        "When a print from Bambuddy is found",
        AutoImportFacts,
        area=_AREA,
        about="A print that ScadBuddy did not start was found in Bambuddy: it was linked to its"
        " model, waits in the inbox for one, or was dismissed.",
        subjects={"template": "slug"},
        matchable={"state": IMPORT_STATES},
    ),
    row_event(
        "lan_import.changed",
        "When a print on a printer is found",
        LanImportFacts,
        area=_AREA,
        about="A print that ScadBuddy did not start was found on a printer: it was linked to its"
        " model, waits in the inbox for one, or was dismissed.",
        subjects={"template": "slug", "printer": "printer_id"},
        matchable={"state": IMPORT_STATES},
    ),
    row_event(
        "print_import.recorded",
        "When a print is imported",
        PrintImportFacts,
        area=_AREA,
        about="A print from Bambuddy was imported onto a model or a library file.",
        subjects={"template": "slug"},
        actions=("created", "updated"),
    ),
    row_event(
        "print_attachment.changed",
        "When a print's photo or video changes",
        PrintAttachmentFacts,
        area=_AREA,
        about="A photo or a video was added to a print, edited, copied to a model's gallery or"
        " deleted.",
        matchable={"attachment_kind": frozenset({"photo", "video"})},
    ),
    row_event(
        "slice.changed",
        "When a slice starts or ends",
        SliceFacts,
        area=_AREA,
        about="ScadBuddy's own slicer began to slice a plate, or finished, failed or was"
        " cancelled. A storefront price's slice raises none.",
        actions=("created", "updated"),
        matchable={"status": SLICE_STATUSES},
    ),
]
