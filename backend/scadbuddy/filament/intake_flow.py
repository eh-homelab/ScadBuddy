"""The built-in `intake` flow (#9484, spec 2026-12-02-batch-scan-design.md version 2).

A person scans a box of items on one screen, then works through them from a menu. The
script's variables are the session's context: the rows and what each action learned. The
filament component registers it at start (`orders/builtin_flow.py` `ensure_builtin_flow`).
"""

from __future__ import annotations

from typing import Any

from scadbuddy.orders.builtin_flow import Builtin

NAME = "intake"
DISPLAY_NAME = "Intake"
DESCRIPTION = (
    "Scan a box of spools and other items on one screen, then act on them from a menu: make"
    " the spools, add them to an invoice, print their labels, put each one in its place,"
    " add photos, edit them or ask the assistant. The session waits with no time limit."
)
#: The flow takes no inputs: a run starts with the scan.
INPUTS_SCHEMA: dict[str, Any] = {"type": "object", "properties": {}, "additionalProperties": False}

SCRIPT = """\
import asyncio

COLLECT = {
    "type": "object",
    "properties": {
        "rows": {
            "type": "array",
            "items": {"type": "string"},
            "x-sb-widget": "scan_list",
            "title": "Items",
        },
    },
}


async def main():
    answer = await prompt("Scan the items", COLLECT)
    return {"rows": answer["rows"] or []}


asyncio.run(main())
"""

BUILTIN = Builtin(NAME, DISPLAY_NAME, DESCRIPTION, SCRIPT, INPUTS_SCHEMA)
