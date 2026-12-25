"""The event kinds a print recording publishes (#10489, #7331, spec 2026-11-23 §6.4a). Each
is a typed bus event (`core/events.py`); a flow reads the recording with its tools."""

from __future__ import annotations

from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict

from scadbuddy.core.event_kinds import EventKindSpec

_PRINTER = {"printer": "printer_id"}


class RecordingStartedFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    recording_id: UUID
    printer_id: UUID


class RecordingEndedFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    recording_id: UUID
    printer_id: UUID
    end_state: str
    run_id: str | None = None
    order_attempt_id: str | None = None
    archive_id: str | None = None


class VideoProducedFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    recording_id: UUID
    printer_id: UUID
    video_from: datetime
    video_to: datetime
    segments: int
    duration_ms: int
    gaps: int


class TimelapseProducedFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    recording_id: UUID
    printer_id: UUID
    attachment_id: UUID
    sha256: str
    frames: int
    parked: int


EVENT_KINDS: list[EventKindSpec] = [
    EventKindSpec(
        "print.recording.started",
        "When a print starts on a printer",
        RecordingStartedFacts,
        _PRINTER,
        area="Prints",
        about="A printer ScadBuddy reaches on the network began a job, whoever started it, and"
        " the print's recording was opened.",
    ),
    EventKindSpec(
        "print.recording.ended",
        "When a print's recording ends",
        RecordingEndedFacts,
        _PRINTER,
        area="Prints",
        about="A print's camera recording got its end, whoever started the print.",
    ),
    EventKindSpec(
        "print.video.produced",
        "When a print's video is produced",
        VideoProducedFacts,
        _PRINTER,
        area="Prints",
        about="The video of a print was cut from its recording.",
    ),
    EventKindSpec(
        "print.timelapse.produced",
        "When a print's timelapse is made",
        TimelapseProducedFacts,
        _PRINTER,
        area="Prints",
        about="The timelapse of a print was made from its recording.",
    ),
]
