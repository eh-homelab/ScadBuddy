"""What a source writes into an activity row's ``detail`` for the drawer (#9490, #9488):
``stages`` (each ``{"name", "status"}``, ``status`` an ``ActivityStatus``), a one-line
``summary``, and ``refs``, the ids an operation's request names."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from scadbuddy.activity.models import ActivityStatus

#: How long a summary may be; a longer reason is cut there with an ellipsis.
SUMMARY_CHARS = 200
#: How long an id in ``refs`` may be; a longer value is not an id and is left out.
REF_CHARS = 128


def stage(name: str, status: ActivityStatus, **extra: Any) -> dict[str, Any]:
    return {"name": name, "status": status, **extra}


def summary_line(text: str | None) -> str | None:
    """The first non-blank line of ``text``, cut to ``SUMMARY_CHARS``; None for none."""
    if not text:
        return None
    line = next((part.strip() for part in text.splitlines() if part.strip()), "")
    if not line:
        return None
    return line if len(line) <= SUMMARY_CHARS else line[: SUMMARY_CHARS - 1] + "…"


def request_refs(request: Mapping[str, Any] | None) -> dict[str, str | int]:
    """The request's top-level ids: each key named ``*_id`` whose value is a string of
    at most ``REF_CHARS`` or an integer. Nothing else of the request is copied."""
    refs: dict[str, str | int] = {}
    for key, value in (request or {}).items():
        if not key.endswith("_id") or isinstance(value, bool):
            continue
        if isinstance(value, int) or (isinstance(value, str) and 0 < len(value) <= REF_CHARS):
            refs[key] = value
    return refs
