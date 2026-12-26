"""The event library (#11613, epic #9516): every event kind ScadBuddy raises, with what it
means, the facts it carries and whether a flow can start on it.

It joins two lists. `core/event_kinds.py` gathers each feature's kinds that a flow can start
on. `BUS_KINDS` here describes the other kinds on the bus: a typed one's facts are its
model's fields (`core/events.py`), an opaque one names its own. Tests hold the list to what
is raised: `tests/core/test_event_library.py` to the typed kinds and to the kinds Postgres
functions publish, and Go's `internal/bus` library test to the kinds scadbuddy-core
publishes. `tests/core/event_coverage.py` says which kind announces each table.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, get_args

from scadbuddy.core.event_kinds import Area, event_kinds
from scadbuddy.core.events import BaseEvent, Event


@dataclass(frozen=True)
class BusKind:
    """A kind on the bus that no flow starts on."""

    area: Area
    label: str
    about: str
    #: An opaque kind's facts. A typed kind's are its model's fields.
    facts: tuple[str, ...] = ()
    #: The kinds a flow can start on that this one becomes (`flow_triggers/events.py`).
    starts: tuple[str, ...] = ()


_MODELS: Area = "Models and renders"
_PRINTS: Area = "Prints"
_PRINTERS: Area = "Printers"
_ORDERS: Area = "Orders and customers"
_STOCK: Area = "Stock and purchasing"
_FILES: Area = "Files and links"
_FLOWS: Area = "Flows"
_ACCESS: Area = "Settings and sign-in"
_ASSISTANT: Area = "Assistant"
_FLEET: Area = "Fleet"
_DEVICES: Area = "Devices"
_SYSTEM: Area = "System"

_ACTOR_HISTORY = ("old", "new", "actor")

BUS_KINDS: Mapping[str, BusKind] = {
    "job.pending": BusKind(_MODELS, "A render is waiting", "A render was asked for."),
    "job.running": BusKind(_MODELS, "A render started", "A worker took a render."),
    "job.progress": BusKind(_MODELS, "A render moved on", "A running render began a step."),
    "job.done": BusKind(
        _MODELS, "A render finished", "A render ended well.", starts=("render.finished",)
    ),
    "job.failed": BusKind(_MODELS, "A render failed", "A render ended with an error."),
    "job.superseded": BusKind(_MODELS, "A render was replaced", "A newer render took its place."),
    "job.cancelled": BusKind(
        _MODELS, "A render was cancelled", "Nobody waited for the render any more."
    ),
    "model.created": BusKind(_MODELS, "A model was added", "A model is new in the catalogue."),
    "model.updated": BusKind(
        _MODELS, "A model was edited", "A model's details, picture, README or pins changed."
    ),
    "model.deleted": BusKind(_MODELS, "A model was deleted", "A model left the catalogue."),
    "source.changed": BusKind(_MODELS, "A model's source changed", "The OpenSCAD source changed."),
    "version.committed": BusKind(
        _MODELS,
        "A model's version was saved",
        "A change to a model was recorded in its history.",
        starts=("model.changed",),
    ),
    "upstream.available": BusKind(
        _MODELS, "A copy can be updated", "The model that a copy was made from has a new version."
    ),
    "presets.changed": BusKind(
        _MODELS, "A saved preset changed", "A model's saved preset was made, changed or deleted."
    ),
    "library.changed": BusKind(
        _MODELS, "A model's library changed", "An OpenSCAD library was pinned, moved or removed."
    ),
    "library.removed": BusKind(
        _MODELS, "A library was cleared away", "Unused copies of a library were deleted."
    ),
    "font.installed": BusKind(_MODELS, "A font was installed", "A font family can be used now."),
    "analyzer.decision": BusKind(
        _MODELS,
        "A print check was answered",
        "A person accepted, ignored or hid a print analyzer's finding, or took that back.",
    ),
    "output.created": BusKind(_MODELS, "An output was saved", "A model's output was saved."),
    "output.updated": BusKind(
        _MODELS, "An output was updated", "A saved output got new files or a new picture."
    ),
    "output.deleted": BusKind(_MODELS, "An output was deleted", "A saved output was deleted."),
    "preview_slice.progress": BusKind(
        _PRINTS, "A preview slice moved on", "The print dialog's background slice moved on."
    ),
    "preview_slice.settled": BusKind(
        _PRINTS, "A preview slice ended", "The print dialog's background slice ended."
    ),
    "print.run": BusKind(_PRINTS, "A print run changed", "A print run was accepted or ended."),
    "print.progress": BusKind(_PRINTS, "A print moved on", "A print's progress changed."),
    "print.settled": BusKind(
        _PRINTS, "A print settled", "Nothing changes a print now without another print."
    ),
    "print.outcome": BusKind(
        _PRINTS,
        "A print's result was recorded",
        "A print's one result: finished, failed, cancelled or unknown.",
        starts=("print.finished", "print.failed"),
    ),
    "printer.changed": BusKind(
        _PRINTERS, "A printer was edited", "A printer was added, edited or removed."
    ),
    "printer.report": BusKind(
        _PRINTERS, "A printer reported", "A printer's own report changed in a way its card shows."
    ),
    "camera.feed": BusKind(
        _PRINTERS, "A camera feed changed", "A printer's camera feed changed its state."
    ),
    "camera.reconnect": BusKind(
        _PRINTERS, "A camera restart was asked for", "A person asked to restart a camera's feed."
    ),
    "order.bank_deposits": BusKind(
        _ORDERS,
        "An order's bank deposits changed",
        "A bank deposit was suggested for an order, or one recorded on it changed.",
    ),
    "inventory_operation.changed": BusKind(
        _STOCK, "A stock operation moved on", "A stock or invoice operation started or ended."
    ),
    "entity_property.changed": BusKind(
        _FILES,
        "A property changed",
        "A property of a spool, an item or another thing was set or removed.",
        ("entity_id", "entity_kind", "ref", "key", "op", "source", *_ACTOR_HISTORY),
    ),
    "entity_property_schema.changed": BusKind(
        _FILES,
        "A property's definition changed",
        "What properties a kind of thing may have changed.",
        ("owner", *_ACTOR_HISTORY),
    ),
    "handler_config.changed": BusKind(
        _STOCK,
        "An item step's settings changed",
        "What happens at a step of an item or its kind was set up another way.",
        ("owner", "step", "handler", *_ACTOR_HISTORY),
    ),
    "finder_definition.changed": BusKind(
        _FILES,
        "A search definition changed",
        "A person changed how the finder searches a kind of thing.",
        ("definition_id", *_ACTOR_HISTORY),
    ),
    "flow.changed": BusKind(
        _FLOWS, "A flow was edited", "A flow was registered, renamed, restored or archived."
    ),
    "flow_run.changed": BusKind(_FLOWS, "A flow run moved on", "A flow run started or ended."),
    "flow_trigger.fired": BusKind(
        _FLOWS,
        "A trigger fired",
        "A flow's trigger fired: it started a run, was skipped or failed. No flow starts on it, so"
        " none can start itself.",
        ("flow_trigger_id", "run_id", "outcome"),
    ),
    "task.changed": BusKind(
        _FLOWS, "A question changed", "A question a flow asks a person was opened or settled."
    ),
    "settings.changed": BusKind(
        _ACCESS, "Settings changed", "A section of the settings was written."
    ),
    "auth.session_revoked": BusKind(
        _ACCESS, "A sign-in ended", "A person signed out, or a sign-in of theirs was revoked."
    ),
    "session.started": BusKind(_ASSISTANT, "A chat started", "An assistant session was made."),
    "session.owner": BusKind(
        _ASSISTANT, "A chat was handed over", "An assistant session has another owner."
    ),
    "session.waiting": BusKind(
        _ASSISTANT, "A chat waits for a person", "A session waits for an answer or an approval."
    ),
    "session.done": BusKind(_ASSISTANT, "A chat's turn ended", "A session's turn, or it, ended."),
    "session.message": BusKind(
        _ASSISTANT, "A chat moved on", "A session's transcript grew. At most a few a second."
    ),
    "ai_operation.changed": BusKind(
        _ASSISTANT, "An assistant job moved on", "A job the assistant runs started or ended."
    ),
    "plugin_packages.changed": BusKind(
        _ASSISTANT, "A plugin changed", "A plugin was installed, updated, approved or removed."
    ),
    "fleet.message": BusKind(
        _FLEET,
        "A fleet message was sent",
        "A session posted to a channel or wrote to another session.",
        ("seq", "recipients"),
    ),
    "fleet.session_files": BusKind(
        _FLEET,
        "A session's files were uploaded",
        "A machine sent more of a session's transcript or files.",
        ("session_id", "path", "generation", "uploaded_bytes"),
    ),
    "fleet.shell": BusKind(
        _FLEET,
        "A shell changed",
        "A shell on a machine was opened, ended, archived or deleted.",
        ("action", "shell_id", "machine_id"),
    ),
    "fleet.snippet": BusKind(
        _FLEET,
        "A command snippet changed",
        "A saved command was made, changed, used or deleted.",
        ("action", "snippet_id", "name"),
    ),
    "fleet.desktop": BusKind(
        _FLEET,
        "A remote desktop changed",
        "A remote desktop was opened or closed, or a saved connection was saved or deleted.",
        ("action", "desktop_id", "connection_id", "name"),
    ),
    "device.call_requested": BusKind(
        _DEVICES,
        "A phone was asked to do something",
        "A paired phone was asked to scan, read a tag or take a picture.",
        ("call", "device", "method", "args", "deadline"),
    ),
    "device.call_done": BusKind(
        _DEVICES,
        "A phone's task ended",
        "A paired phone answered.",
        ("call", "device", "read_id", "reads"),
    ),
    "device.call_failed": BusKind(
        _DEVICES,
        "A phone's task failed",
        "A paired phone could not answer.",
        ("call", "device", "outcome", "error"),
    ),
    "device.tag_found": BusKind(
        _DEVICES, "A phone found a tag", "A tag came near the phone.", ("call", "device")
    ),
    "device.tag_progress": BusKind(
        _DEVICES, "A phone is reading a tag", "A tag's read moved on.", ("call", "device")
    ),
    "device.tag_read": BusKind(
        _DEVICES,
        "A phone read a tag",
        "A tag's read is whole.",
        ("call", "device", "read_id", "uid"),
    ),
    "device.tag_lost": BusKind(
        _DEVICES, "A phone lost a tag", "A tag left before its read ended.", ("call", "device")
    ),
    "device.revoked": BusKind(
        _DEVICES, "A phone was removed", "A paired phone may no longer sign in.", ("device",)
    ),
    "activity.changed": BusKind(
        _SYSTEM, "An activity row changed", "A row on the Activity page changed."
    ),
    "operation.changed": BusKind(
        _SYSTEM, "A background job moved on", "A background operation was accepted or ended."
    ),
    "needs_you.changed": BusKind(
        _SYSTEM, "A Needs you list changed", "Something may wait for a person, or no longer does."
    ),
    "bus.resync": BusKind(
        _SYSTEM, "Events may have been missed", "Sent inside a process after its connection drops."
    ),
}


#: A model's fields that every event has, or that are not facts.
_ENVELOPE = frozenset({*BaseEvent.model_fields, "kind"})


def typed_facts() -> dict[str, list[str]]:
    """Each typed kind's facts: its model's fields, less the envelope."""
    return {
        kind: [name for name in model.model_fields if name not in _ENVELOPE]
        for model in get_args(get_args(Event)[0])
        for kind in get_args(model.model_fields["kind"].annotation)
    }


def _statement(label: str) -> str:
    """A trigger's "When a print fails" as "A print fails"."""
    rest = label.removeprefix("When ")
    return rest[:1].upper() + rest[1:]


def library() -> list[dict[str, Any]]:
    """Every kind as a plain dict, by area and then label. ``flow`` says whether a flow can
    start on it; ``starts`` names the kinds a flow can start on that it becomes instead."""
    typed = typed_facts()
    found: list[dict[str, Any]] = []
    for spec in event_kinds().values():
        found.append(
            {
                "kind": spec.kind,
                "area": spec.area,
                "label": _statement(spec.label),
                "about": spec.about,
                "facts": list(spec.facts.model_fields if spec.facts else spec.built_facts),
                "flow": True,
                "starts": [],
            }
        )
    for kind, info in BUS_KINDS.items():
        found.append(
            {
                "kind": kind,
                "area": info.area,
                "label": info.label,
                "about": info.about,
                "facts": list(info.facts) or typed.get(kind, []),
                "flow": False,
                "starts": list(info.starts),
            }
        )
    areas = list(get_args(Area))
    return sorted(found, key=lambda e: (areas.index(e["area"]), e["label"], e["kind"]))
