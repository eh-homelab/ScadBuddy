"""A flow and its runs, as the routes answer them (spec 2026-10-01 §7.3)."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel

from scadbuddy.workflows.flow_models import FlowStep, FlowWaiting, HopRecord

RunStatus = Literal["starting", "running", "waiting", "succeeded", "failed", "terminated"]
TERMINAL: frozenset[str] = frozenset({"succeeded", "failed", "terminated"})
#: The longest result a run's row keeps; a longer one is cut and flagged.
RESULT_MAX = 4096
#: The host function behind a harness callback or gated tool, by the tool's name.
HOST_FN = {
    "human_answer": "wait_for_human",
    "human_answer_open": "wait_for_human",
    "task_answer": "prompt",
    "approved_print": "queue_print",
    "approved_arrange": "arrange",
    "approved_tool": "tool",
    "approved_turn_tool": "tool",
}


class DefinitionSummary(BaseModel):
    """A flow version, without its script. Each version is one commit in `data/flows`
    (#2503), and `version` is that commit's position in the flow's history."""

    id: str
    name: str
    version: int
    #: The flow's display name and Markdown description (#3186), from `<name>/flow.json`
    #: in `data/flows`: the flow's, not the version's, so every version shows the
    #: current ones. None when unset; a flow without one is called by its `name`.
    display_name: str | None = None
    description: str | None = None
    #: The version's commit in `data/flows`; None only on a row written before flows
    #: were in git that no backfill reached (its script is unread since #5139).
    commit: str | None = None
    #: Seconds an outward call of its runs waits for a decision: None takes the global
    #: setting, 0 is never. A run may override it.
    approval_timeout_s: int | None = None
    created_by: dict[str, Any]
    created_at: datetime
    #: When the flow (every version) was archived and by whom (#2485): hidden from the
    #: list by default and never started, until unarchived. None when it is not.
    archived_at: datetime | None = None
    archived_by: dict[str, Any] | None = None
    #: When the flow was deleted and by whom (#2485): its folder removed from
    #: `data/flows` by a commit, its versions kept in the history. None when it is not.
    deleted_at: datetime | None = None
    deleted_by: dict[str, Any] | None = None


class FlowState(BaseModel):
    """Whether a flow is archived or deleted, and who did it (#2485)."""

    name: str
    archived_at: datetime | None = None
    archived_by: dict[str, Any] | None = None
    deleted_at: datetime | None = None
    deleted_by: dict[str, Any] | None = None
    #: The commit that removed `<name>/` from `data/flows`.
    deleted_commit: str | None = None


class Definition(DefinitionSummary):
    """A flow version: immutable."""

    script: str
    #: Its typed inputs (#2483): a JSON Schema, `<name>/inputs.json` in its commit.
    #: None for a flow that declares none: its runs take no inputs.
    inputs_schema: dict[str, Any] | None = None
    #: Only on a registration's answer (#3186): why the display name or description it
    #: gave was not saved. The version was; set the details again, never register again.
    details_error: str | None = None


class StoredDefinition(DefinitionSummary):
    """A version's row; its script is in git at its commit."""


class FlowVersion(BaseModel):
    """One commit of a flow's history (#2503)."""

    #: The version's id (its `ScadBuddy-Flow-Version` trailer): what `GET /workflows/{id}`
    #: and a run's start take.
    id: str
    commit: str
    short: str
    version: int
    #: The commit's subject: the message the save gave, or what it did.
    message: str
    #: The commit message's body (#3186), without its trailers; None for none.
    body: str | None = None
    #: Who made it, from the commit's author: `{"kind": "agent", "principal",
    #: "session"}`, `{"kind": "browser"}`, or `{"kind": "builtin", "name"}` for a version
    #: the build registered (#4252).
    created_by: dict[str, Any]
    created_at: datetime
    #: The flow's newest version.
    current: bool = False


class FlowDetails(BaseModel):
    """A flow's display name and description (#3186), as `<name>/flow.json` has them."""

    name: str
    display_name: str | None = None
    description: str | None = None
    #: The commit that changed them; None when nothing changed (or for a read).
    commit: str | None = None


class FlowDiff(BaseModel):
    """A flow's script between two commits, as a unified patch naming `flow.py`."""

    name: str
    base: str
    head: str
    patch: str


class Run(BaseModel):
    """A run of a flow version, as its workflow last recorded it."""

    id: str
    definition_id: str
    version: int
    name: str
    #: Its flow's display name now (#3186), None when it has none.
    display_name: str | None = None
    status: RunStatus
    #: The host calls parked for a person.
    waiting_on: list[FlowWaiting] = []
    #: One entry per host call, in order.
    steps: list[FlowStep] = []
    #: The script's outcome: ``result: <repr>`` or ``Script error (…)``.
    result: str | None = None
    #: The value a succeeded script ended with, when it encodes as JSON within
    #: `flow_models.RESULT_VALUE_MAX` (#8774 ruling T8-1); None otherwise. A page reads
    #: this, never `result`'s text. A list of runs (`GET /workflow-runs`) answers it as
    #: None; a run's own read (`GET /workflow-runs/{id}`) holds it.
    result_value: Any | None = None
    result_truncated: bool = False
    #: Seconds an outward call of this run waits for a decision; 0 is never.
    approval_timeout_s: int = 0
    #: The commit of the version it ran (#2503); None for a run whose version was not
    #: imported into `data/flows` yet.
    commit: str | None = None
    #: The inputs it started with (#2483), its flow's defaults filled in; None for a run
    #: of a flow with no inputs schema. A Reset replays the ones in its history.
    inputs: dict[str, Any] | None = None
    workflow_id: str
    workflow_run_id: str
    started_by: dict[str, Any]
    created_at: datetime
    updated_at: datetime
    #: The run whose `tool("start_flow_run", …)` started it (#4252, orders spec §7.2): a
    #: linked run, not a child workflow, so it outlives its parent and is not reset with it.
    parent_run_id: str | None = None
    #: The order it is for (§7.4): its trigger's order event, or the start's `order_id`.
    order_id: str | None = None


class Proposal(BaseModel):
    """A parent's narrowing of a parked call that the grant did not admit (#2482): the
    call's arguments as narrowed, their input hash (what a person's approval must name),
    and who proposed it. Never shown but to the person (`workflow_run_proposals`)."""

    args: dict[str, Any]
    input_hash: str
    proposed_by: str


class Decision(BaseModel):
    """An answer to one parked call of a run (`workflow_run_decisions`): a person's, a run
    grant's (`responder` `grant:<id>`) or an admitted agent's (#7471)."""

    request_id: str
    run_id: str
    workflow_run_id: str
    call_id: str
    kind: Literal["approval", "answer"]
    outcome: Literal["approved", "denied", "answered"]
    response: dict[str, Any] = {}
    responder: str
    #: An approval's binding to the parked call's tool and input (#2318), which the
    #: agent checks before it runs the call; None for anything else.
    input_hash: str | None = None
    #: The entry's way up before it was decided (#2482), and the decision's own step.
    hops: list[HopRecord] = []
    created_at: datetime | None = None
    #: What let an agent answer (#7471): `setting` (`flow_answerers`), or a run grant's id
    #: once grants may. None for a person's answer and for an approval.
    admitted_by: str | None = None


class CallOperation(BaseModel):
    """An operation on one parked call, as its record has it (`operations`, #7575)."""

    id: str
    #: Its request while it runs, an answer sealed in it; None once it has ended.
    request: dict[str, Any] | None = None
    #: Its workflow's id, by which an operation knows its own record (#7588); None from an
    #: API from before it.
    workflow_id: str | None = None
    #: Its operation kind, which says who answers (#7471); None from an API from before it.
    kind: str | None = None
