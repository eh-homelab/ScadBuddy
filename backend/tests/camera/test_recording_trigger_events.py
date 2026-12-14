"""A print recording's events start flow triggers (#10489, spec 2026-11-23 §6.4a): the
typed bus events `print.recording.ended` and `print.video.produced` build trigger events
from their registry entries (`camera/event_kinds.py`), narrowed to their printer."""

from __future__ import annotations

from scadbuddy.core.events import PrintRecordingEnded, PrintTimelapseProduced, PrintVideoProduced
from scadbuddy.flow_triggers.events import trigger_event

PRINTER = "6F1C2A4E-0B7D-4C1E-9A55-0D3C2B1A9E87"
RECORDING = "0b5e2f4a-3c1d-4e6f-8a9b-1c2d3e4f5a6b"


def test_a_recording_end_builds_a_trigger_event_for_its_printer() -> None:
    event = PrintRecordingEnded(
        id="ev-end",
        recording_id=RECORDING,
        printer_id=PRINTER,
        end_state="FINISH",
        archive_id="383",
    )
    found = trigger_event(event)
    assert found is not None
    assert found.kind == "print.recording.ended"
    assert found.key == "event:ev-end"
    assert found.subjects == {"printer": PRINTER.lower()}
    assert found.facts == {
        "kind": "print.recording.ended",
        "recording_id": RECORDING,
        "printer_id": PRINTER.lower(),
        "end_state": "FINISH",
        "run_id": None,
        "order_attempt_id": None,
        "archive_id": "383",
    }


def test_a_produced_video_builds_a_trigger_event_for_its_printer() -> None:
    event = PrintVideoProduced(
        id="ev-video",
        recording_id=RECORDING,
        printer_id=PRINTER,
        video_from="2026-12-14T10:00:00Z",
        video_to="2026-12-14T11:00:00Z",
        segments=721,
        duration_ms=3_598_511,
        gaps=0,
    )
    found = trigger_event(event)
    assert found is not None
    assert found.kind == "print.video.produced"
    assert found.key == "event:ev-video"
    assert found.subjects == {"printer": PRINTER.lower()}
    assert found.facts["recording_id"] == RECORDING
    assert found.facts["segments"] == 721


def test_a_produced_timelapse_builds_a_trigger_event_for_its_printer() -> None:
    event = PrintTimelapseProduced(
        id="ev-timelapse",
        recording_id=RECORDING,
        printer_id=PRINTER,
        attachment_id="5d0c1f2e-7a3b-4c6d-8e9f-0a1b2c3d4e5f",
        sha256="ab" * 32,
        frames=212,
        parked=210,
    )
    found = trigger_event(event)
    assert found is not None
    assert found.kind == "print.timelapse.produced"
    assert found.subjects == {"printer": PRINTER.lower()}
    assert (found.facts["frames"], found.facts["parked"]) == (212, 210)
