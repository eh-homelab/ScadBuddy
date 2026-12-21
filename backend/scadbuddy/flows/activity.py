"""Flow runs as activity (#11115): one row per ``workflow_runs`` row, written with each of
the run's own writes (``flows/store.py`` ``FlowStore._announce``)."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from scadbuddy.activity.detail import summary_line
from scadbuddy.activity.index import FLOW_RUN_PREFIX, Attribution
from scadbuddy.activity.models import ActivityKind, ActivityRow, ActivityStatus, Facet

if TYPE_CHECKING:
    from scadbuddy.flows.models import Run

#: `flows/models.py` `RunStatus`. The sweep's `terminated` (`FlowStore.mark_terminated`) is
#: a run whose execution closed with no end of its own.
_STATUS: dict[str, ActivityStatus] = {
    "starting": "queued",
    "running": "running",
    "waiting": "waiting",
    "succeeded": "succeeded",
    "failed": "failed",
    "terminated": "cancelled",
}


def row_of(run: Run) -> ActivityRow:
    detail: dict[str, Any] = {}
    summary = summary_line(run.result) if run.status == "failed" else None
    if summary:
        detail["summary"] = summary
    return ActivityRow(
        id=f"{FLOW_RUN_PREFIX}{run.id}",
        kind="flow_run",
        # The subject the run's decisions are recorded under (`operations.subject`).
        subject=f"flow:{run.id}",
        status=_STATUS[run.status],
        title=f"Flow {run.name}",
        source="workflow_runs",
        source_id=run.id,
        facets={"flow": run.name},
        detail=detail,
        workflow_id=run.workflow_id,
        run_id=run.workflow_run_id,
    )


def attribution_of(started_by: dict[str, Any]) -> Attribution:
    """The run's starter (`core/authorship.py` `requester_record`, a trigger's
    `flow_triggers/fire.py` `runs_as`): its principal, else ``browser``, and an agent's
    session. No flow run: the row is the run's own, not one of its steps."""
    principal = started_by.get("principal")
    session = started_by.get("session") if started_by.get("kind") == "agent" else None
    return Attribution(
        principal if isinstance(principal, str) and principal else "browser",
        session if isinstance(session, str) and session else None,
        None,
    )


FLOW_RUN = ActivityKind(
    key="flow_run",
    label="Flow run",
    facets=(Facet("flow", "keyword", "Flow"),),
)
ACTIVITY_KINDS = (FLOW_RUN,)
