"""A tool's answer as a flow's `tool(name, args)` gets it (#11558): the agent's untrusted-data
envelope (`agent/src/safety/untrusted.ts` `wrapUntrustedText`). A test that fakes `tool`
answers with this, never with an envelope of its own, so a script that reads another shape
fails. `test_tool_answers.py` checks it against `test-fixtures/flows/tool-answer-envelopes.json`,
which the agent's own test checks too."""

from __future__ import annotations

import json
from typing import Any


def _content(text: str) -> Any:
    """`text` parsed when it is a JSON object or array, else as it is."""
    if not text.lstrip().startswith(("{", "[")):
        return text
    try:
        return json.loads(text)
    except ValueError:
        return text


def wrapped(tool: str, text: str) -> str:
    """The envelope around ``tool``'s own ``text``."""
    return json.dumps(
        {"untrusted_data": {"tool": tool, "source": "ScadBuddy data", "content": _content(text)}}
    )


def tool_answer(tool: str, value: Any) -> str:
    """The envelope around a tool that answers ``value`` as JSON."""
    return wrapped(tool, json.dumps(value))
