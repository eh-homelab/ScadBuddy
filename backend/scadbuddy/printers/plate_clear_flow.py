"""The built-in `plate-clear` flow (#9889): a person is asked to clear a printer's plate.

The printers component registers it at start through `flows/builtin.py` `ensure_builtin`,
and a new version moves the shop's triggers of an older one to it
(`flows/builtin.py` `move_builtin_triggers`). It ships with no trigger. A person adds an
event trigger on `print.blocked` with `match: {reason: [plate_clear]}`, and its standing
grant lists `confirm_plate_clear`.
Its script asks one question about the block's printer (a still of its camera when the
block names a printer, the block's detail and the prints waiting), with the block's id and
a push. An answer with `cleared: true` calls `confirm_plate_clear`, and the call carries
the block's id; any other answer confirms nothing. A block that ended before or
while the person answered ends the run quietly with outcome `ended`: the script sees
`workflows/flow_tools.py` `BLOCK_ENDED_PREFIX` in the message of an `Exception` from
`prompt`, or `(HTTP 409, block_ended)` in one from the confirm (the agent's
`confirm_plate_clear` writes it for the route's 409 `block_ended`). Any other failure
ends the run as a failure.
"""

from __future__ import annotations

import logging
from typing import Any

from scadbuddy.flows.builtin import BuiltinFlow, stored_script

logger = logging.getLogger(__name__)

NAME = "plate-clear"
DISPLAY_NAME = "Plate clear"
DESCRIPTION = (
    "Asks a person to clear a printer's plate and confirms it once they say it is clear. "
    "It has no trigger. Add an event trigger on print.blocked with match "
    "{reason: [plate_clear]}, optionally narrowed to one printer, and list "
    "confirm_plate_clear in its standing grant. The question shows the printer's camera "
    "and ends by itself when the block ends."
)
INPUTS_SCHEMA: dict[str, Any] = {"type": "object", "properties": {}, "additionalProperties": False}

SOURCE = """\
import asyncio


async def main():
    event = await trigger()
    if event is None or event["kind"] != "print.blocked":
        return {"outcome": "no_block"}
    block_id = event["block_id"]
    context = []
    if event["printer"]:
        context.append({"camera": {"printer": event["printer"], "start": "still"}})
    context.append(
        {"text": event["detail"] + " Prints waiting to start: " + str(event["waiting"]) + "."}
    )
    try:
        answer = await prompt(
            "Clear the plate of " + (event["printer_name"] or "the printer"),
            {
                "type": "object",
                "properties": {
                    "cleared": {
                        "type": "boolean",
                        "title": "Plate is clear",
                        "x-sb-widget": "confirm",
                    },
                },
            },
            context=context,
            block=block_id,
            notify=True,
        )
    except Exception as err:
        if str(err).startswith("BlockEnded:"):
            return {"outcome": "ended"}
        raise
    if not answer.get("cleared"):
        return {"outcome": "not_cleared"}
    try:
        await tool("confirm_plate_clear", {"run_id": event["run_id"], "block_id": block_id})
    except Exception as err:
        # The wait ended as the person answered: nothing was sent, so nothing failed.
        if "(HTTP 409, block_ended)" in str(err):
            return {"outcome": "ended"}
        raise
    return {"outcome": "confirmed"}


asyncio.run(main())
"""

SCRIPT = stored_script(SOURCE)


def plate_clear_flow() -> BuiltinFlow:
    return BuiltinFlow(
        name=NAME,
        display_name=DISPLAY_NAME,
        description=DESCRIPTION,
        script=SCRIPT,
        inputs_schema=INPUTS_SCHEMA,
        author={"kind": "builtin", "name": NAME},
        log=logger,
    )
