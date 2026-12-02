"""Operations as activity: one kind per ``OperationKind`` (``activity/kinds.py``)."""

from __future__ import annotations

from collections.abc import Mapping
from typing import TYPE_CHECKING, Any

from scadbuddy.activity.detail import request_refs, summary_line
from scadbuddy.activity.kinds import operation_kind_key
from scadbuddy.activity.models import ActivityRow, ActivityStatus

if TYPE_CHECKING:
    from scadbuddy.operations.store import Operation

_STATUS: dict[str, ActivityStatus] = {
    "running": "running",
    "succeeded": "succeeded",
    "failed": "failed",
}


#: How much of a project's name a title shows; `/activity/facets` hands the query box's
#: completion labels the same (`subject_name_chars`, #4003).
TITLE_NAME_CHARS = 40
#: A Bambuddy subject's prefix; the kind before it in a title already names the thing.
_ID_PREFIXES = ("library:", "library-folder:", "project:")


def _subject_text(subject: str) -> str:
    """How a subject reads in a title (#3856): ``Create project “Shelf”`` rather than
    ``Create project project-name:Shelf``; the query box's completion label shows the reference."""
    if subject.startswith("project-name:"):
        name = subject.removeprefix("project-name:")
        clipped = len(name) > TITLE_NAME_CHARS
        return f"“{name[:TITLE_NAME_CHARS]}…”" if clipped else f"“{name}”"
    if subject == "library-files":
        return "(several files)"
    if subject.startswith("scad-library:"):  # an OpenSCAD library's checkouts, by name
        return subject.removeprefix("scad-library:")
    for prefix in _ID_PREFIXES:
        if subject.startswith(prefix):
            rest = subject.removeprefix(prefix)
            # Before #4001 an OpenSCAD library's removal was `library:<name>` too.
            return f"#{rest}" if rest.isdigit() else rest
    return subject


def _detail(op: Operation, request: Mapping[str, Any] | None) -> dict[str, Any]:
    """The request's ids (``refs``, #9488) and, for a failure, why in one line (#9490)."""
    detail: dict[str, Any] = {}
    refs = request_refs(request)
    if refs:
        detail["refs"] = refs
    summary = summary_line(op.error.detail) if op.error is not None else None
    if summary:
        detail["summary"] = summary
    return detail


def row_of(
    op: Operation,
    workflow_id: str | None = None,
    run_id: str | None = None,
    request: Mapping[str, Any] | None = None,
) -> ActivityRow:
    """``request`` is the operation's stored request; only its ids reach the row."""
    return ActivityRow(
        id=f"operation:{op.id}",
        kind=operation_kind_key(op.kind),
        subject=op.subject,
        status=_STATUS[op.status],
        title=f"{op.kind.replace('_', ' ').capitalize()} {_subject_text(op.subject)}",
        source="operations",
        source_id=op.id,
        detail=_detail(op, request),
        workflow_id=workflow_id,
        run_id=run_id,
    )


ACTIVITY_KINDS: tuple[()] = ()
