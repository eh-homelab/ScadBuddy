"""What crosses a flow run's history (plan 2026-10-09-durable-phase-6-flows.md Ruling 7).

A step never holds a host call's arguments or result, only what the Workflows page
shows. No ``from __future__ import annotations``: the harness reads these types.
"""

import ast
import json
from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict

from scadbuddy.flows.grants import Narrowing

#: The largest `result_value` a run's row keeps, as the bytes of its JSON text; a larger
#: value is not kept (#8774 ruling T8-1).
RESULT_VALUE_MAX = 65_536
#: The line the pinned harness ends a script's output with (`code_mode/driver.py`
#: `run_script`: `result: {_render(value)!r}`, after an optional `output:` block).
_RESULT_LINE = "result: "


def capped_value(value: Any) -> Any | None:
    """``value`` when it encodes as JSON within `RESULT_VALUE_MAX` and holds no NUL
    character, else None. Postgres `jsonb` refuses U+0000, which `json.dumps` writes as
    `\\u0000` even with `ensure_ascii=False`; a text that spells that escape is dropped
    too, which only loses the value."""
    if value is None:
        return None
    try:
        encoded = json.dumps(value, allow_nan=False, ensure_ascii=False)
    except (TypeError, ValueError, RecursionError):
        return None
    if "\\u0000" in encoded:
        return None
    return value if len(encoded.encode()) <= RESULT_VALUE_MAX else None


def result_value(output: str) -> Any | None:
    """The value a script's output ends with, read from its last `result: ` line, or None
    when there is no such line or its value is not JSON within the cap (#8774 ruling
    T8-1). The harness renders the value through JSON before its repr, and a repr is one
    line, so the last such line is the result even when the script printed one.
    `ast.literal_eval` evaluates literals only, with no I/O, clock or randomness, so the
    run's workflow calls it and replays it alike."""
    at = output.rfind("\n" + _RESULT_LINE)
    if at >= 0:
        text = output[at + 1 + len(_RESULT_LINE) :]
    elif output.startswith(_RESULT_LINE):
        text = output[len(_RESULT_LINE) :]
    else:
        return None
    # A repr is about as long as its JSON, so a text far past the cap is not parsed.
    if len(text) > 2 * RESULT_VALUE_MAX:
        return None
    try:
        value = ast.literal_eval(text)
    except (ValueError, TypeError, SyntaxError, MemoryError, RecursionError):
        return None
    return capped_value(value)


#: A run grant at the gate (#2481): `workflows/flow_grants.py`'s activities.
FLOW_GRANT_CHECK = "flow_grant_check"
FLOW_GRANT_APPROVE = "flow_grant_approve"
FLOW_GRANT_WITHDRAW = "flow_grant_withdraw"
#: The harness refused the grant's Update for good (not "not parked yet").
GRANT_REFUSED = "GrantApprovalRefused"
#: Escalation (#2482): a parked call's parent hop is over; a gated body reads its decision.
FLOW_HOP_DUE = "flow_hop_due"
FLOW_DECISION = "flow_decision"
#: A narrowed decision whose input is not the one it approved: the body runs nothing.
NARROWED_MISMATCH = "NarrowedInputMismatch"

Hop = Literal["parent", "person"]
HopAction = Literal["parked", "deny", "narrow", "pass_up", "timeout", "approve", "delivered"]


class HopRecord(BaseModel):
    """One thing that happened to a parked call on its way up (spec 2026-10-11 §4.6):
    who did what at which hop. A narrowing's input is never here, only that there was
    one (`workflow_run_proposals` holds it)."""

    hop: Hop
    action: HopAction
    #: `flow` (the run parked it), `system` (a timer), `session:<id>` (the starter
    #: session) or `browser`.
    actor: str
    at: datetime
    reason: str | None = None


class StepPolicy(BaseModel):
    """What a script said about the outward calls of a session an `agent` or
    `ask_session` step talks to (#2481, spec 2026-10-11 §4.3): its narrowing of the run
    grant (None: the run grant as it is) and what a call outside it does (Part B)."""

    model_config = ConfigDict(extra="forbid")

    grant: Narrowing | None = None
    on_outside: Literal["escalate", "deny"] = "escalate"


class FlowStep(BaseModel):
    """One host call of a run."""

    seq: int
    fn: str
    call_id: str
    status: Literal["running", "succeeded", "failed"]
    outward: bool
    started_at: datetime
    ended_at: datetime | None = None
    #: The history length when the call started: a Reset drops the steps past it.
    history_length: int
    #: The history length when the call ended: a Reset to before it reopens the step.
    ended_history_length: int | None = None
    #: The execution whose write recorded it, set by the store (never by the script): a
    #: Reset leaves the new execution's own records alone.
    workflow_run_id: str | None = None
    #: The exception's type name, never its message.
    error: str | None = None
    #: The agent session an `agent` or `ask_session` call talks to, for the page's link.
    session_id: str | None = None
    #: The run grant that let this outward call through without asking (#2481).
    grant_id: str | None = None
    #: An `agent`/`ask_session` step's narrowing and `on_outside` (#2481), which
    #: `flow_grant_check` reads for its session's calls.
    policy: StepPolicy | None = None


class FlowWaiting(BaseModel):
    """A host call parked for a person: an approval, or an answer to `prompt`."""

    call_id: str
    kind: Literal["approval", "answer"]
    fn: str
    prompt: str | None = None
    since: datetime
    #: The history length when it parked, and (once resolved) when it was resolved: a
    #: Reset to between the two parks it again.
    history_length: int | None = None
    resolved_at: int | None = None
    #: The execution whose write parked it, set by the store, as on `FlowStep`.
    workflow_run_id: str | None = None
    #: The execution whose write resolved it, set by the store (#7413): a Reset whose
    #: commit was lost keeps what its new execution resolved since.
    resolved_by: str | None = None
    #: An approval outside the run's grant (#2482): where it waits now, `parent` (the
    #: starter session) until `hop_until`, then `person`; None for one parked before.
    hop: Hop | None = None
    hop_until: datetime | None = None
    #: Why the grant did not admit it (`flow_grant_check`'s reason).
    reason: str | None = None
    #: Whether a parent's narrowing waits as a proposal for the person.
    proposed: bool = False
    hops: list[HopRecord] = []
    #: A question's: whether only a person may answer it (#7471). None for an approval
    #: and for a question parked before, which reads as True: only False lets another
    #: answerer in.
    people_only: bool | None = None


class ProjectionWrite(BaseModel):
    """One change to a run's row, written by the run's own workflow."""

    run_id: str
    workflow_run_id: str
    status: Literal["running", "waiting", "succeeded", "failed"] | None = None
    step: FlowStep | None = None
    waiting_add: FlowWaiting | None = None
    waiting_remove: str | None = None
    result: str | None = None
    #: The value a succeeded script ended with (`result_value`); written with `result`.
    result_value: Any | None = None
    #: A Reset's write (6e), the one that may reopen a finished run.
    reset: bool = False
    #: The history length when written (`project` sets it).
    history_length: int | None = None


class FlowRecord(BaseModel):
    """The run's row as its first activity inserts it."""

    run_id: str
    definition_id: str
    version: int
    name: str
    workflow_id: str
    workflow_run_id: str
    started_by: dict[str, Any]
    #: Seconds an outward call waits for a decision; 0 is never.
    approval_timeout_s: int = 0
    #: The commit of the version it runs (#2503); "" from a run started before.
    commit: str = ""
    #: Its inputs (#2483), as the run's message carries them; None without a schema.
    inputs: dict[str, Any] | None = None


class GrantCheck(BaseModel):
    """One call to check against the run's grant (#2481). It carries the call's
    arguments, so it is sealed under the run's key like the rest of its history."""

    run_id: str
    #: `flow:<run>:<workflow run>:<call>` for a flow-own call; a child's
    #: `durable:<session>:<workflow run>:<tool use>`.
    request_id: str
    fn: str
    tool: str | None = None
    args: dict[str, Any] = {}
    #: A child session's call: the session, and the run's step that sent its turn. The
    #: step's narrowing is read from the run's record of it, never sent.
    session_id: str | None = None
    flow_call_id: str | None = None


class GrantVerdict(BaseModel):
    """`flows.grants.Inside` or `Outside`, flattened for the history."""

    verdict: Literal["inside", "outside"]
    grant_id: str | None = None
    rule_index: int | None = None
    input_hash: str | None = None
    #: The call's arguments with the defaults the check resolved pinned in: what runs.
    args: dict[str, Any] | None = None
    reason: str | None = None
    timeout_s: int = 0
    parent_hop: bool = False
    #: With `parent_hop`, how long the call waits at the starter session (#2482): the
    #: run's approval timeout, or `approval_expiry_seconds` when that is 0 (never).
    hop_s: int = 0
    #: A child's call: what the script said a call outside does (its step's policy).
    on_outside: Literal["escalate", "deny"] = "escalate"
    #: With `parent_hop`, the starter session and its principal, from the run's own
    #: `started_by`: what the agent writes on a child's entry and authorises the
    #: parent's answer against (#2482), never anything a caller said.
    parent_session: str | None = None
    parent_principal: str | None = None


class DecisionAsk(BaseModel):
    """Which of the calling run's approved calls a gated body reads the decision of, and
    what it runs: the host function, and for `tool` the agent tool, which the narrowed
    input is hashed with. The run is the calling workflow's own."""

    model_config = ConfigDict(extra="forbid")

    call_id: str
    fn: str
    tool: str | None = None


class DecisionRead(BaseModel):
    """What a gated body runs (#2482, plan Task B4): a narrowed decision's input, given
    only when it hashes to the decision's own hash. `narrowed` with no `args` is a
    decision that lets nothing run, and the body refuses: a narrowed one that does not
    hold, or (`refused` says so) none that approves the call (#7588)."""

    narrowed: bool = False
    args: dict[str, Any] | None = None
    narrowed_by: str | None = None
    refused: str | None = None


class GrantApprove(BaseModel):
    """Let one parked flow-own call through on its grant's say. Only the call is named:
    the run is the calling workflow's, and the verdict is derived again from the store
    and the call as it is parked, never taken from here."""

    model_config = ConfigDict(extra="forbid")

    call_id: str


#: `flow_grant_approve`'s answer: let through; decided first by something else; or not
#: (the grant lapsed, or its use is not for this call as parked), so a person is asked.
GrantApproval = Literal["approved", "resolved", "ask"]
