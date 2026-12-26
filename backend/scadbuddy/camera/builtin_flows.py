"""The built-in camera flows (#10489, #7331, spec 2026-11-23 §6.4a): `print-video` on
``print.recording.ended`` waits for the recording's tail, then produces its video
(`print_video_produce`, core's `POST /prints/recordings/{id}/video`), which publishes
``print.video.produced``. `print-timelapse` on ``print.video.produced`` makes the
recording's timelapse (`print_timelapse_make`, core's `POST /prints/recordings/{id}/timelapse`,
which runs core's workflow `PrintTimelapse`) and reads the recording until the timelapse
is done or failed; the workflow publishes ``print.timelapse.produced``.

The printers component registers each at start, while the setting `camera_builtin_flows`
is on, through `flows/builtin.py` `ensure_builtin`, then makes the flow's event trigger
once, created by the build (``{"kind": "builtin", "name"}``), which runs as the browser
(`flow_triggers/fire.py` `runs_as`). The table `builtin_flow_triggers` records that it was
made (`TriggerStore.make_builtin`), so a trigger the shop deleted stays deleted, and a start
that failed after the flow's version is made good by the next one. A later build whose
script is newer moves the build's own triggers to its newest version while that version is
still the build's own, keeping an approved grant in force when it admits the new script's
calls (`flows/builtin.py` `move_keeping_grant`). A trigger that a person pinned to a version
of their own never moves; it stays on that version with `NEWER_NOTICE`, whatever its grant.
A trigger whose approved grant does not admit the new calls also stays on its version with
`NEWER_NOTICE`; an approval of a grant that admits them moves it then
(`move_camera_after_approval`). A trigger a person made is left alone. No step is outward,
so no trigger needs a standing grant.
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from datetime import UTC, datetime
from typing import Any

from scadbuddy.flow_triggers.models import EventTiming, Trigger
from scadbuddy.flow_triggers.store import TriggerStore
from scadbuddy.flows.builtin import (
    DATA_SOURCE,
    NEWER_NOTICE,
    REFUSAL_SOURCE,
    BuiltinFlow,
    ensure_builtin,
    move_keeping_grant,
    script_calls,
    stored_script,
)
from scadbuddy.flows.definitions import FlowDefinitions

logger = logging.getLogger(__name__)

PRINT_VIDEO = "print-video"
PRINT_TIMELAPSE = "print-timelapse"
#: Seconds between `print-timelapse`'s reads of the recording.
TIMELAPSE_POLL_S = 60
#: The most reads: a timelapse that takes longer is left to its workflow.
TIMELAPSE_POLLS = 6 * 60
#: The waits, in seconds, before a camera flow asks again for a call that failed (#11657).
ASK_AGAIN_S = (30, 120, 600)
#: Put after `DATA_SOURCE` and `REFUSAL_SOURCE` in both scripts: a call's data, asked for again
#: when it failed with no refusal (`send_refusal`), such as an agent replica that stopped at a
#: deploy. The tools these flows call are safe to repeat.
ASK_SOURCE = f"""\
async def ask(name, args):
    for wait in {ASK_AGAIN_S}:
        try:
            return data(await tool(name, args))
        except Exception as err:
            if send_refusal(err) is not None:
                raise
        await sleep(wait)
    return data(await tool(name, args))
"""
#: Seconds the flow waits past the tail, so the last segment is uploaded and indexed.
INDEX_MARGIN_S = 30
NO_INPUTS: dict[str, Any] = {"type": "object", "properties": {}, "additionalProperties": False}

PRINT_VIDEO_SOURCE = f'''\
"""print-video: produce a print recording's video once its tail is recorded."""
import asyncio
import json

INDEX_MARGIN_S = {INDEX_MARGIN_S}
DEFAULT_TAIL_S = 60


{DATA_SOURCE}

{REFUSAL_SOURCE}

{ASK_SOURCE}

async def main():
    event = await bus_event()
    if event is None or event["kind"] != "print.recording.ended":
        return {{"outcome": "no_recording"}}
    recording_id = event["facts"]["recording_id"]
    # The segments after the end come in over the tail (camera_print_tail_seconds).
    tail = (await ask("get_settings", {{}})).get("camera_print_tail_seconds")
    if not isinstance(tail, int) or tail < 0:
        tail = DEFAULT_TAIL_S
    await sleep(tail + INDEX_MARGIN_S)
    # Idempotent: a recording produced with these bounds is answered as it is.
    video = await ask("print_video_produce", {{"recording_id": recording_id}})
    return {{"outcome": "produced", "recording_id": recording_id, "video_to": video["video_to"]}}


asyncio.run(main())
'''


def print_video_flow() -> BuiltinFlow:
    return BuiltinFlow(
        name=PRINT_VIDEO,
        display_name="Print video",
        description=(
            "Produces a print's video when its recording ends: it waits for the tail"
            " (camera_print_tail_seconds), then freezes the video's bounds, which publishes"
            " print.video.produced."
        ),
        script=stored_script(PRINT_VIDEO_SOURCE),
        inputs_schema=NO_INPUTS,
        author={"kind": "builtin", "name": PRINT_VIDEO},
        log=logger,
    )


PRINT_TIMELAPSE_SOURCE = f'''\
"""print-timelapse: make a print recording's timelapse once its video is produced."""
import asyncio
import json

POLL_S = {TIMELAPSE_POLL_S}
POLLS = {TIMELAPSE_POLLS}


{DATA_SOURCE}

{REFUSAL_SOURCE}

{ASK_SOURCE}

async def main():
    event = await bus_event()
    if event is None or event["kind"] != "print.video.produced":
        return {{"outcome": "no_video"}}
    recording_id = event["facts"]["recording_id"]
    # Idempotent: a timelapse being made is joined, a made one is answered as it is.
    await ask("print_timelapse_make", {{"recording_id": recording_id}})
    status = "pending"
    for _ in range(POLLS):
        await sleep(POLL_S)
        recording = await ask("get_print_recording", {{"recording_id": recording_id}})
        status = recording["timelapse_status"]
        if status in ("done", "failed"):
            break
    return {{"outcome": status, "recording_id": recording_id}}


asyncio.run(main())
'''


def print_timelapse_flow() -> BuiltinFlow:
    return BuiltinFlow(
        name=PRINT_TIMELAPSE,
        display_name="Print timelapse",
        description=(
            "Makes a print's timelapse when its video is produced: one frame per layer, at"
            " the toolhead's park, at camera_timelapse_fps. The file is the recording's"
            " attachment and each linked order attempt's; print.timelapse.produced follows."
        ),
        script=stored_script(PRINT_TIMELAPSE_SOURCE),
        inputs_schema=NO_INPUTS,
        author={"kind": "builtin", "name": PRINT_TIMELAPSE},
        log=logger,
    )


#: Each camera flow's name to the event kind its trigger listens for.
TRIGGER_KINDS: dict[str, str] = {
    PRINT_VIDEO: "print.recording.ended",
    PRINT_TIMELAPSE: "print.video.produced",
}


def camera_flows() -> list[BuiltinFlow]:
    return [print_video_flow(), print_timelapse_flow()]


async def ensure_camera_flows(definitions: FlowDefinitions, triggers: TriggerStore) -> None:
    """Register each camera flow, and make its trigger once. A failure of one is logged and
    leaves the others; the next start tries again."""
    for flow in camera_flows():
        try:
            await _ensure(definitions, triggers, flow)
        except Exception:
            flow.log.exception("could not register the built-in %s flow's trigger", flow.name)


async def _ensure(definitions: FlowDefinitions, triggers: TriggerStore, flow: BuiltinFlow) -> None:
    async def move() -> None:
        await _move_own(definitions, triggers, flow)

    await ensure_builtin(definitions, flow, move)
    versions = await asyncio.to_thread(definitions.history.versions, flow.name)
    # The build's trigger runs as the browser, so it pins only a version the build wrote,
    # never a version another author wrote under the name.
    own = [v for v in versions if v.builtin == flow.name]
    if not own:
        return
    made = await triggers.make_builtin(
        Trigger(
            id=str(uuid.uuid4()),
            name=flow.name,
            definition_id=own[0].version_id,
            kind="event",
            event=EventTiming(kind=TRIGGER_KINDS[flow.name]),
            overlap="allow_all",
            paused=False,
            created_by=flow.author,
            created_at=datetime.now(UTC),
        )
    )
    if made is not None:
        flow.log.info("made the built-in %s flow's trigger", flow.name)


async def _move_own(
    definitions: FlowDefinitions, triggers: TriggerStore, flow: BuiltinFlow
) -> None:
    """Move each trigger the build made to the flow's newest version, while that version is
    the build's own. A trigger a person pinned to a version of their own stays on it with
    :data:`NEWER_NOTICE`, whatever its grant (#10678). A trigger with an approved standing
    grant in force keeps it (`flows/builtin.py` `move_keeping_grant`), and stays behind with
    :data:`NEWER_NOTICE` when the grant does not admit the new script's calls (#10619). A
    trigger whose grant is not approved, or no longer in force, has none to keep, and moves
    by an edit, which returns that grant to requested."""
    versions = await asyncio.to_thread(definitions.history.versions, flow.name)
    if not versions or versions[0].builtin != flow.name:
        return
    newest = versions[0]
    builtin = {v.version_id: v for v in versions if v.builtin == flow.name}
    calls: set[tuple[str, str | None]] | None = None
    for trigger in await triggers.list_triggers(name=flow.name, limit=None):
        if trigger.created_by != flow.author or trigger.definition_id == newest.version_id:
            continue
        if trigger.definition_id not in builtin:
            # A person pinned it to a version of their own (#10678).
            await triggers.set_notice(trigger.id, NEWER_NOTICE, trigger.definition_id)
            continue
        grant = await triggers.current_grant(trigger.id)
        if grant is None or grant.approval_id is None or not grant.in_force(datetime.now(UTC)):
            await triggers.update(
                trigger.id, {"definition_id": newest.version_id}, flow.author, "system"
            )
            continue
        if calls is None:
            script = await asyncio.to_thread(
                definitions.history.script_at, flow.name, newest.commit
            )
            calls = script_calls(script)
        if not await move_keeping_grant(
            definitions, triggers, flow, trigger, builtin, newest, calls, grant=grant
        ):
            await triggers.set_notice(trigger.id, NEWER_NOTICE, trigger.definition_id)


async def move_camera_after_approval(
    definitions: FlowDefinitions, triggers: TriggerStore, trigger: Trigger
) -> None:
    """After a person approves ``trigger``'s grant: when it is a camera flow's trigger, move
    the build's own triggers of that flow now (:func:`_move_own`), not only at the API's
    next start. The caller runs it only while the setting `camera_builtin_flows` is on. A
    failure is logged; the approval stands either way."""
    if not definitions.history.available:
        return
    for flow in camera_flows():
        if trigger.name != flow.name:
            continue
        try:
            await _move_own(definitions, triggers, flow)
        except Exception:
            flow.log.exception("could not move the built-in %s flow's triggers", flow.name)
