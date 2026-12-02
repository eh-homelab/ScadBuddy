"""Print runs as activity (spec 2026-10-09 §3): ``print_runs`` states mapped onto the six."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from scadbuddy.activity.detail import stage, summary_line
from scadbuddy.activity.models import ActivityKind, ActivityRow, ActivityStatus, Facet

if TYPE_CHECKING:
    from scadbuddy.bambuddy.runs import PrintRun

#: `bambuddy/runs.py` `RunStatus`.
_STATUS: dict[str, ActivityStatus] = {
    "running": "running",
    "succeeded": "succeeded",
    "failed": "failed",
}


#: The run's phases (#9490): it prepares and slices the print, then queues or starts it.
PREPARE = "Prepare and slice"
QUEUE = "Queue in Bambuddy"
SEND = "Send to the printer"
#: The second phase while the run has no result, which alone records its path.
QUEUE_OR_SEND = "Queue or start the print"


def _last_phase(run: PrintRun) -> str:
    if run.result is None:
        return QUEUE_OR_SEND
    return SEND if run.result.path == "native" else QUEUE


def _stages(run: PrintRun) -> list[dict[str, Any]]:
    """A failed run that had tried to queue (``may_have_queued``) failed at its second
    phase; any other failed run failed before it."""
    last = _last_phase(run)
    if run.status == "succeeded":
        # A LAN run queued on a busy printer, or waiting for a spool, started nothing yet.
        result = run.result
        held = result is not None and (result.lan_queued is not None or result.lan_awaiting_spools)
        return [stage(PREPARE, "succeeded"), stage(last, "waiting" if held else "succeeded")]
    if run.status == "running":
        return [stage(PREPARE, "running"), stage(last, "queued")]
    if run.may_have_queued:
        return [stage(PREPARE, "succeeded"), stage(last, "failed")]
    return [stage(PREPARE, "failed"), stage(last, "cancelled")]


def _detail(run: PrintRun) -> dict[str, Any]:
    detail: dict[str, Any] = {"stages": _stages(run)}
    summary = summary_line(run.error.detail) if run.error is not None else None
    if summary:
        detail["summary"] = summary
    return detail


def row_of(
    run: PrintRun,
    slug: str = "",
    workflow_id: str | None = None,
    workflow_run_id: str | None = None,
) -> ActivityRow:
    return ActivityRow(
        id=f"print_run:{run.id}",
        kind="print_run",
        subject=run.subject,
        status=_STATUS[run.status],
        title=f"Print {slug or run.subject}",
        source="print_runs",
        source_id=run.id,
        facets={
            "subject": run.subject,
            "may_have_queued": run.may_have_queued,
            # The registry printer, by identity (#3823): never its path or Bambuddy id.
            **({"printer": run.printer} if run.printer else {}),
        },
        detail=_detail(run),
        workflow_id=workflow_id,
        run_id=workflow_run_id,
    )


PRINT_RUN = ActivityKind(
    key="print_run",
    label="Print",
    facets=(
        Facet("subject", "keyword", "Subject"),
        Facet("may_have_queued", "bool", "May have queued", filterable=False),
        # A registry uuid, so the filter offers the registry's printers by name (#4442 review).
        Facet("printer", "keyword", "Printer", options="printers"),
    ),
)
ACTIVITY_KINDS = (PRINT_RUN,)
