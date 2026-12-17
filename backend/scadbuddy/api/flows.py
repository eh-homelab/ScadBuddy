"""Flows (#1057, spec 2026-10-01 §7.3, plan 2026-10-09-durable-phase-6-flows.md Task
B5): register a script, start runs of it, and read them.

A run is started by update-with-start through the harness's own client, and answered at
acceptance (decision C): its row is written moments later by the run's first activity,
and until then `GET /workflow-runs/{id}` answers `starting` from the execution.
"""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

import psycopg
from fastapi import APIRouter, Body, Path, Query, Request, Response, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from temporal_agent_harness.harness.agent_client import AgentClient, MidTurnRejectedError
from temporal_agent_harness.harness.agent_protocol import AgentConfig
from temporalio.client import Client, WorkflowExecutionStatus, WorkflowUpdateFailedError
from temporalio.service import RPCError, RPCStatusCode

from scadbuddy.api.deps import AppState, SettingsStoreDep, StateDep
from scadbuddy.api.hosted_plugins import draft_digest as hosted_draft_digest
from scadbuddy.api.operations import (
    KEY_REQUIRED_DETAIL,
    KEY_REQUIRED_PROBLEM,
    OPERATION_RESPONSES,
    IdempotencyKey,
    operation_answer,
    run_operation,
    still_accepting,
)
from scadbuddy.auth.component import AuthDep, CallerDep
from scadbuddy.auth.models import Caller, Service
from scadbuddy.auth.run_tokens import RUN_TOKEN_HEADER, run_of_token
from scadbuddy.bambuddy.print_run import lan_printers
from scadbuddy.core.authorship import by_a_person, current_author, requester_record
from scadbuddy.core.gitrepo import (
    COMMIT_ID_PATTERN,
    MAX_BODY,
    MAX_SUBJECT,
    GitError,
    RevisionNotFoundError,
)
from scadbuddy.core.problems import ApiError
from scadbuddy.core.settings import check_approval_timeout
from scadbuddy.flow_triggers.component import Triggers, TriggersDep
from scadbuddy.flow_triggers.fire import pause_for_flow
from scadbuddy.flow_triggers.models import RunTrigger
from scadbuddy.flows.agent_tools import AgentToolsUnavailableError
from scadbuddy.flows.answerers import BY_SETTING, Answerer, admitted, answerer_of
from scadbuddy.flows.approval_hash import input_hash
from scadbuddy.flows.component import Flows, FlowsDep
from scadbuddy.flows.definitions import (
    FlowDeletedError,
    FlowHistoryUnavailableError,
    ScriptMissingError,
    UnknownFlowError,
    UnmigratedFlowError,
)
from scadbuddy.flows.forget import forget_run
from scadbuddy.flows.grants import (
    Grant,
    GrantSpec,
    GrantStatus,
    GrantUse,
    RuleUse,
    validate_spec,
)
from scadbuddy.flows.history import ResetPoints, ResetPreview, outward_since, reset_points
from scadbuddy.flows.images import BLOB_NAME, RunImage, open_image, run_images
from scadbuddy.flows.inputs import InputsError, resolve_inputs
from scadbuddy.flows.keys import approval_key
from scadbuddy.flows.launch import approval_timeout, execution_status, start_execution
from scadbuddy.flows.models import (
    HOST_FN,
    TERMINAL,
    Definition,
    DefinitionSummary,
    FlowDetails,
    FlowDiff,
    FlowState,
    FlowVersion,
    Run,
    RunStatus,
)
from scadbuddy.flows.operations import (
    AGENT_ANSWER,
    FLOW_ANSWER,
    FLOW_DECIDE,
    FLOW_ESCALATE,
    FLOW_RESET,
    NOT_PARENT,
    not_allowed,
    people_only,
    seal_answer,
)
from scadbuddy.flows.print_binding import DraftLookup, NativeCheck, PrinterLookup, bind_call
from scadbuddy.flows.store import GrantRefusedError, GrantStateError, author_principal
from scadbuddy.flows.tool_names import unknown_tools
from scadbuddy.flows.typecheck import (
    MAX_SCRIPT_BYTES,
    CheckerUnavailableError,
    ScriptProblem,
    check_script,
)
from scadbuddy.inventory.invoice_import_flow import INVOICE_IMPORT_FLOW
from scadbuddy.library.settings_store import SettingsStore
from scadbuddy.operations.component import OperationsDep
from scadbuddy.orders.component import OrdersDep
from scadbuddy.printers.component import Printers, PrintersDep
from scadbuddy.printers.models import PrinterRow
from scadbuddy.tasks.component import TasksComponent, TasksDep
from scadbuddy.tasks.models import TaskQuestion
from scadbuddy.workflows.commands import COMMAND_ANSWER_DEADLINE
from scadbuddy.workflows.flow_grants import FlowGrants, parked_call
from scadbuddy.workflows.flow_models import HopRecord
from scadbuddy.workflows.flow_routes import api_client
from scadbuddy.workflows.payload_codec import SubjectForgottenError
from scadbuddy.workflows.project import FlowStart

logger = logging.getLogger(__name__)

router = APIRouter(tags=["flows"])

#: A run's id is this namespace's uuid5 of its version and key (Ruling 2), so a re-sent
#: start reaches the same workflow id.
FLOW_NAMESPACE = uuid.UUID("5b6f1d0e-6a8f-4f0e-9a51-0c1f1e57f10f")
FLOWS_UNAVAILABLE = "https://scadbuddy.dev/problems/flows-unavailable"
SCRIPT_PROBLEMS = "https://scadbuddy.dev/problems/flow-script"
#: The type checker never answered (#6123): nothing is known about the script.
CHECKER_UNAVAILABLE = "https://scadbuddy.dev/problems/flow-checker-unavailable"
SCRIPT_MISSING = "https://scadbuddy.dev/problems/flow-script-missing"
FLOW_ARCHIVED = "https://scadbuddy.dev/problems/flow-archived"
FLOW_DELETED = "https://scadbuddy.dev/problems/flow-deleted"
FLOW_UNMIGRATED = "https://scadbuddy.dev/problems/flow-unmigrated"
FLOW_INPUTS = "https://scadbuddy.dev/problems/flow-inputs"
NAME_PATTERN = r"^[a-z0-9][a-z0-9-]{0,62}$"
BROWSER_ONLY = "https://scadbuddy.dev/problems/flow-browser-only"
#: The call is a prompt's: its typed answer goes to its task's route (#7364).
ANSWER_IS_A_TASK = "https://scadbuddy.dev/problems/flow-answer-is-a-task"
ENTRY_BROWSER_ONLY = "https://scadbuddy.dev/problems/flow-entry-browser-only"
GRANT_INVALID = "https://scadbuddy.dev/problems/flow-grant-invalid"
GRANT_STATE = "https://scadbuddy.dev/problems/flow-grant-state"
GRANT_STARTER_ONLY = "https://scadbuddy.dev/problems/flow-grant-starter-only"
GRANT_BROWSER_ONLY = "https://scadbuddy.dev/problems/flow-grant-browser-only"
_STATUS_SECONDS = 2.0

ApprovalTimeout = int | Literal["never"]


def _seconds(value: ApprovalTimeout | None) -> int | None:
    """An approval timeout as stored: None inherits, 0 is never."""
    if value is None:
        return None
    if value == "never":
        return 0
    return check_approval_timeout(value, "approval_timeout")


#: The longest display name and description a flow takes (#3186).
MAX_DISPLAY_NAME = 120
MAX_DESCRIPTION = 20_000


class CommitMessage(BaseModel):
    """What a save is called in the flow's history (#3186): its commit message."""

    #: The commit's subject, flattened to one line; a default saying what the save did
    #: when omitted.
    message: str | None = Field(default=None, max_length=MAX_SUBJECT)
    #: The commit message's body: longer notes, kept as written.
    body: str | None = Field(default=None, max_length=MAX_BODY)


class DefinitionCreate(CommitMessage):
    """A flow version to register."""

    #: Lower-case letters, digits and dashes; a new version of an existing name.
    name: str = Field(pattern=NAME_PATTERN)
    #: The script: Python over the host functions, checked before it is stored.
    script: str
    #: Seconds an outward call of its runs waits for a decision, or "never". Omitted,
    #: the global setting applies.
    approval_timeout: ApprovalTimeout | None = None
    #: Its typed inputs (#2483): a JSON Schema of `type: object` whose properties are
    #: strings, integers, numbers, booleans or arrays of one of them, each with an
    #: optional default and description. Committed as `inputs.json` beside the script;
    #: the script reads them with `inputs()`, type-checked against it. Omitted, its runs
    #: take no inputs.
    inputs_schema: dict[str, Any] | None = None
    #: The flow's display name and Markdown description (#3186), committed as
    #: `flow.json` beside the script in a commit of their own after the version's when
    #: they change it. Omitted, each stays as it is; an empty string clears it.
    display_name: str | None = Field(default=None, max_length=MAX_DISPLAY_NAME)
    description: str | None = Field(default=None, max_length=MAX_DESCRIPTION)

    @field_validator("approval_timeout")
    @classmethod
    def _timeout(cls, value: ApprovalTimeout | None) -> ApprovalTimeout | None:
        _seconds(value)
        return value


class DetailsUpdate(CommitMessage):
    """A flow's display name and description to change (#3186)."""

    #: Free text, shown in place of the flow's name; its name stays its id. Omitted, it
    #: stays as it is; an empty string clears it.
    display_name: str | None = Field(default=None, max_length=MAX_DISPLAY_NAME)
    #: Markdown. Omitted, it stays as it is; an empty string clears it.
    description: str | None = Field(default=None, max_length=MAX_DESCRIPTION)


class RunCreate(BaseModel):
    """Options of one run."""

    #: Overrides the flow's approval timeout for this run: seconds, or "never".
    approval_timeout: ApprovalTimeout | None = None
    #: What the run's outward calls may do without asking (#2481). From the browser it
    #: is approved as sent; from an agent it is only requested, until a person approves
    #: it on the run's page. At most 7 days.
    grant: GrantSpec | None = None
    #: The run's inputs (#2483), by name, checked against the flow's inputs schema; an
    #: input left out takes its default. A flow with no inputs schema takes none.
    inputs: dict[str, Any] | None = None
    #: The order the run is for (#4252, orders spec §7.4), shown with the run and the
    #: order. Started from a run, it is also the order the grant the run inherits is
    #: narrowed to.
    order_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")

    @field_validator("approval_timeout")
    @classmethod
    def _timeout(cls, value: ApprovalTimeout | None) -> ApprovalTimeout | None:
        _seconds(value)
        return value


class RunAnswer(BaseModel):
    """The run a start reached."""

    id: str
    status: RunStatus
    #: An earlier start with the same key reached this run: nothing new was started.
    repeated: bool = False


class PendingEntry(BaseModel):
    """A host call parked for a person. Never an approval's input (§6.6), nor a
    parent's narrowing of it (#2482): only that one was proposed.

    A prompt's entry holds its question: at most `MAX_SCHEMA_BYTES` of schema,
    `MAX_JSON_BYTES` of context and a few short texts. How many wait at once is up to the
    script. It never holds an answer."""

    call_id: str
    kind: Literal["approval", "answer"]
    fn: str
    prompt: str | None = None
    since: datetime | None = None
    #: Where an approval outside the run's grant waits (#2482): `parent` (the starting
    #: session) until `hop_until`, then `person`; the person may decide at either.
    hop: Literal["parent", "person"] | None = None
    hop_until: datetime | None = None
    #: Why the grant did not admit it.
    reason: str | None = None
    #: Whether the starting session narrowed it into a proposal the person may approve.
    proposed: bool = False
    hops: list[HopRecord] = []
    #: What the call does, in ScadBuddy's own words, when it reads it from ScadBuddy's
    #: own records: a `print_output` call's registry printer (#4445). Never the input.
    summary: str | None = None
    #: With `summary`: the input hash the approval binds (the printer the summary names),
    #: which an approval sends back as `bound_hash` (#4445).
    bound_hash: str | None = None
    #: A prompt's task (#7364), or a `wait_for_human`'s since #8062, which takes its answer
    #: at `POST /tasks/{id}/answer`; None for a `wait_for_human` from before, whose answer
    #: is a text. Its own route has the answer.
    task: TaskQuestion | None = None
    #: Whether only a person may answer the question (#7471). True for an approval and for
    #: a question parked before the flag: only a script's False opens it.
    people_only: bool = True

    @field_validator("people_only", mode="before")
    @classmethod
    def _unset_is_people_only(cls, value: object) -> object:
        return True if value is None else value


class GrantUseView(BaseModel):
    """One call the run's grant let through without asking."""

    request_id: str
    fn: str
    tool: str | None = None
    rule_index: int
    prints: int = 0
    filament_g: float = 0
    #: The child session the call ran in, for a session's flow turn.
    session_id: str | None = None
    created_at: datetime | None = None


class GrantView(BaseModel):
    """A run's grant (#2481): its spec, state and what it let through."""

    id: str
    status: GrantStatus
    spec: GrantSpec
    #: Per rule index: what it let through so far, against its maxima.
    used: dict[str, RuleUse] = {}
    #: Who started the run: the grant's proposer when it was requested by an agent.
    requested_by: dict[str, Any]
    approved_by: str | None = None
    approved_at: datetime | None = None
    revoked_by: str | None = None
    revoked_at: datetime | None = None
    expires_at: datetime | None = None
    created_at: datetime
    #: The grant of the run this run was started from, which it was seeded from (#4252),
    #: approved by inheritance or requested: its calls run without asking only while
    #: that one is in force too.
    parent_grant_id: str | None = None
    #: Approved, not revoked and not expired, and so is every grant it inherits from and
    #: the standing grant it was seeded from (`FlowStore.grant_in_force`): calls inside
    #: it run without asking.
    in_force: bool
    #: Its own expiry has passed, by the server's clock (#8220). Out of force and not
    #: expired: a grant it inherits from, or its standing grant, ended.
    expired: bool
    uses: list[GrantUseView] = []
    #: On approval: the parked calls it let through.
    released: list[str] = []


def run_grant_view(grant: Grant, uses: list[GrantUse], in_force: bool) -> GrantView:
    return GrantView(
        **grant.model_dump(exclude={"run_id"}),
        # The whole chain's (`FlowStore.grant_in_force`), as each call is checked.
        in_force=in_force,
        expired=grant.expired(datetime.now(UTC)),
        uses=[GrantUseView.model_validate(u.model_dump()) for u in uses],
    )


class AnswerBy(BaseModel):
    """Who answered a run's question: `browser` for a person, `session:<id>` or
    `token:<id>` for an agent, and what admitted the agent (`setting`, or the id of the
    run's grant)."""

    call_id: str
    answered_by: str
    admitted_by: str | None = None


class RunView(BaseModel):
    """A run, with what it waits on now."""

    id: str
    status: RunStatus
    definition_id: str
    version: int
    name: str
    #: Its flow's display name now (#3186), None when it has none.
    display_name: str | None = None
    run: Run | None = None
    #: The parked calls, from the running workflow when `live` (and the row's questions
    #: whose task is open, which it may not list yet), else from the row.
    pending: list[PendingEntry] = []
    #: Whether `pending` was read from the running workflow.
    live: bool = False
    #: The images the run's tool calls returned (#2477), as pointers; each is served by
    #: `GET /workflow-runs/{id}/images/{name}`.
    images: list[RunImage] = []
    #: The run's grant (#2481); None for a run started without one.
    grant: GrantView | None = None
    #: The trigger that started it (#2484); None for a run a request started.
    trigger: RunTrigger | None = None
    #: Who answered each answered question (#7471), by call id.
    answers: list[AnswerBy] = []


def may_inherit(
    caller: Caller, token: str | None, key: bytes | None, flow_run: str | None, parent: Run
) -> bool:
    """Whether a start from run `parent` inherits its grant approved (#4252, security
    review): only the projects worker's own call from that run, with a run token for it
    (`token`, checked under `key`) that names it as the flow run (`flow_run`), while the
    parent is open. Read here, never from the auth mode: in every other case (an agent's
    credential, a person, no credential, a closed parent) the grant is only requested."""
    if not isinstance(caller, Service) or caller.caller != "projects":
        return False
    if token is None or key is None or run_of_token(key, token) != parent.id:
        return False
    return flow_run == parent.id and parent.status not in TERMINAL


async def _parent_run(flows: Flows, caller: Caller) -> Run | None:
    """The run a start comes from (#4252, orders spec §7.2): the flow run the call names
    (``X-ScadBuddy-Flow-Run``), which must be a run whose calls are made as the call's
    author (`runs_as`). None for a start that is no run's. A name that is no such run is
    refused (409), never taken as no parent: it would start the run with no link. Whether
    its grant passes on approved is `may_inherit`'s."""
    author = current_author()
    if author is None or author.flow_run is None:
        return None
    parent = await flows.store.get_run(author.flow_run)
    if parent is None or not runs_as(caller, parent.started_by, author.principal):
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "The calling flow run is not a run started by this principal.",
        )
    return parent


def runs_as(caller: Caller, started_by: dict[str, Any], principal: str | None) -> bool:
    """Whether a run's calls are made as `principal` (review of #5668). The agent's own
    credential vouches for it: the agent sets the flow-run header only on a call from that
    run's own activity, made as the owner it reads for the run (agent
    `temporal/flowRuns.ts` `startedBy`, a starter session's owner now, handed off or
    archived), so the API reads no `ai_sessions` row for it (#5295). Any other caller
    must be the principal the run records: the browser's signed-in person (else
    `browser`), or the agent principal that started it. A session match is not enough:
    a flow run's own calls carry no session header (agent `toolActivities.ts`
    `flowCaller`), and under `enforce` only the agent and the projects worker (whose
    principal and session `auth/authorship_rule.py` checks) send author headers at all,
    so a session match would only let another principal name the run."""
    if principal is None:
        return False
    if isinstance(caller, Service) and caller.caller == "agent":
        return True
    by = started_by.get("principal")
    if started_by.get("kind") == "browser":
        return author_principal(by if isinstance(by, str) else "browser") == principal
    if started_by.get("kind") != "agent" or not isinstance(by, str):
        return False
    return principal in (by, author_principal(by))


def _started_by() -> dict[str, Any]:
    """Who started it (Ruling 6): the agent a request is authored as, else the browser,
    with the signed-in person's principal when there is one (#4975 phase 5)."""
    return requester_record()


def unavailable() -> ApiError:
    return ApiError(
        status.HTTP_503_SERVICE_UNAVAILABLE,
        "Flows need ScadBuddy's secret key file (SCADBUDDY_SECRET_KEY_FILE) and the"
        " assistant's database tables.",
        type_=FLOWS_UNAVAILABLE,
    )


def _client(flows: Flows) -> Client:
    if flows.client is None:
        raise unavailable()
    return flows.client


def checker_unavailable() -> ApiError:
    """The type checker's worker died on every attempt (#6123): a 503 to try again,
    never a 422 that says the script is wrong."""
    return ApiError(
        status.HTTP_503_SERVICE_UNAVAILABLE,
        "The flow type checker did not answer. Try again shortly.",
        type_=CHECKER_UNAVAILABLE,
        headers={"Retry-After": "5"},
    )


async def _checked(
    script: str, inputs_schema: dict[str, Any] | None, *, stored: bool = False
) -> list[ScriptProblem]:
    try:
        return await check_script(script, inputs_schema, stored=stored)
    except CheckerUnavailableError:
        raise checker_unavailable() from None


def _script_problems(problems: list[ScriptProblem], detail: str) -> ApiError:
    return ApiError(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        detail,
        type_=SCRIPT_PROBLEMS,
        problems=[p.model_dump() for p in problems],
    )


@router.post(
    "/workflows",
    status_code=status.HTTP_201_CREATED,
    response_model=Definition,
    summary="Register a flow (a new version of its name)",
)
async def register_flow(body: DefinitionCreate, flows: FlowsDep) -> Definition:
    if len(body.script.encode()) > MAX_SCRIPT_BYTES:
        raise ApiError(status.HTTP_413_CONTENT_TOO_LARGE, "The script is over 64 KiB.")
    if problems := await _checked(body.script, body.inputs_schema):
        raise _script_problems(problems, "The script does not type-check.")
    if problems := unknown_tools(body.script, await agent_tool_names(flows)):
        raise _script_problems(problems, "The script names a tool the assistant does not have.")
    with _versioned():
        return await flows.definitions.register(
            body.name,
            body.script,
            _started_by(),
            approval_timeout_s=_seconds(body.approval_timeout),
            inputs_schema=body.inputs_schema,
            message=body.message,
            body=body.body,
            display_name=body.display_name,
            description=body.description,
        )


@router.get("/workflows", response_model=list[DefinitionSummary], summary="List flows")
async def list_flows(
    flows: FlowsDep,
    archived: Annotated[
        bool, Query(description="Archived and deleted flows too, each with when and by whom.")
    ] = False,
) -> list[DefinitionSummary]:
    """Each flow at its newest version, by name. Archived and deleted flows (#2485) only
    with `archived`."""
    return await flows.definitions.flows(hidden=archived)


@router.get("/workflows/{definition_id}", response_model=Definition, summary="Get a flow")
async def get_flow(definition_id: str, flows: FlowsDep) -> Definition:
    with _versioned():
        definition = await flows.definitions.get(definition_id)
    if definition is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such flow.")
    return definition


@contextmanager
def _versioned() -> Iterator[None]:
    """A flow's versions are git (#2503): its errors as the API answers them."""
    try:
        yield
    except UnknownFlowError:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such flow.") from None
    except FlowDeletedError:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "This flow was deleted. Restore one of its versions first.",
            type_=FLOW_DELETED,
        ) from None
    except UnmigratedFlowError:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "This flow has a version from before flows were kept in git that was never"
            " moved there. Upgrade through a ScadBuddy release from #2503 to #5124 first,"
            " whose start moves it, then register again.",
            type_=FLOW_UNMIGRATED,
        ) from None
    except RevisionNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such version of this flow.") from None
    except ScriptMissingError:
        raise ApiError(
            status.HTTP_409_CONFLICT, "This version's script is missing.", type_=SCRIPT_MISSING
        ) from None
    except FlowHistoryUnavailableError:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "Flow history is unavailable: the flows directory is not a git repository.",
            type_=FLOWS_UNAVAILABLE,
        ) from None
    except GitError as error:
        raise ApiError(status.HTTP_500_INTERNAL_SERVER_ERROR, str(error)) from None


NamePath = Annotated[str, Path(pattern=NAME_PATTERN)]
CommitPath = Annotated[str, Path(pattern=COMMIT_ID_PATTERN)]


@router.get(
    "/workflows/names/{name}/versions",
    response_model=list[FlowVersion],
    summary="A flow's history: its versions, newest first",
)
async def list_flow_versions(
    name: NamePath,
    flows: FlowsDep,
    limit: Annotated[int, Query(ge=1, le=500)] = 50,
) -> list[FlowVersion]:
    """Every version of the flow, one commit each in `data/flows`, with who made it and
    when. Each carries its version id, which `GET /workflows/{id}` and a run's start
    take."""
    with _versioned():
        return await flows.definitions.versions(name, limit=limit)


@router.get(
    "/workflows/names/{name}/versions/{commit}/source",
    response_class=Response,
    responses={200: {"content": {"text/plain": {}}}},
    summary="A flow's script at one of its versions",
)
async def get_flow_version_source(name: NamePath, commit: CommitPath, flows: FlowsDep) -> Response:
    with _versioned():
        script = await flows.definitions.source(name, commit)
    return Response(content=script, media_type="text/plain; charset=utf-8")


@router.get(
    "/workflows/names/{name}/versions/{commit}/diff",
    response_model=FlowDiff,
    summary="Diff a flow's script between two versions (the one before by default)",
)
async def get_flow_version_diff(
    name: NamePath,
    commit: CommitPath,
    flows: FlowsDep,
    base: Annotated[str | None, Query(pattern=COMMIT_ID_PATTERN)] = None,
) -> FlowDiff:
    with _versioned():
        return await flows.definitions.diff(name, commit, base)


@router.post(
    "/workflows/names/{name}/versions/{commit}/restore",
    status_code=status.HTTP_201_CREATED,
    response_model=Definition,
    summary="Restore a flow's script at one of its versions, as a new version",
)
async def restore_flow_version(
    name: NamePath,
    commit: CommitPath,
    flows: FlowsDep,
    body: Annotated[CommitMessage | None, Body()] = None,
) -> Definition:
    """A new commit with the script as it was at `commit`, and a new version row with
    that version's approval timeout: never a rewrite. Type-checked first, as a
    registration is. The flow's display name and description stay as they are, except
    for a deleted flow, which comes back with the ones it had at `commit`, in the
    version's own commit; the optional body names the commit (#3186)."""
    with _versioned():
        script = await flows.definitions.source(name, commit)
        inputs_schema = await flows.definitions.inputs_schema(name, commit)
    if problems := await _checked(script, inputs_schema):
        raise _script_problems(problems, "That version no longer type-checks.")
    with _versioned():
        return await flows.definitions.restore(
            name,
            commit,
            _started_by(),
            message=body.message if body else None,
            body=body.body if body else None,
        )


@router.patch(
    "/workflows/names/{name}",
    response_model=FlowDetails,
    summary="Change a flow's display name or description",
)
async def update_flow_details(name: NamePath, body: DetailsUpdate, flows: FlowsDep) -> FlowDetails:
    """One commit of `<name>/flow.json` in `data/flows` (#3186), named by `message` (a
    default saying what changed when omitted): a change of the flow, not a new version.
    A field omitted stays as it is, an empty string clears it; nothing changed commits
    nothing (`commit` null). A deleted flow is refused: 409 `flow-deleted`."""
    with _versioned():
        return await flows.definitions.update_details(
            name,
            display_name=body.display_name,
            description=body.description,
            message=body.message,
            body=body.body,
        )


@router.post(
    "/workflows/names/{name}/archive",
    response_model=FlowState,
    summary="Archive a flow (every version): hidden from the list, and never started",
)
async def archive_flow(name: NamePath, flows: FlowsDep, triggers: TriggersDep) -> FlowState:
    """Reversible (`unarchive`). Runs already started keep running; finished runs keep
    their script. One archived already keeps who archived it and when. A deleted flow
    is refused: 409 `flow-deleted`. Its triggers are paused (#2484), and stay paused when
    it is unarchived."""
    with _versioned():
        state = await flows.definitions.archive(name, _started_by())
    await _pause_triggers(triggers, name, "flow archived")
    return state


@router.post(
    "/workflows/names/{name}/unarchive",
    response_model=FlowState,
    summary="Unarchive a flow: listed again, and its versions start again",
)
async def unarchive_flow(name: NamePath, flows: FlowsDep) -> FlowState:
    with _versioned():
        return await flows.definitions.unarchive(name)


@router.delete(
    "/workflows/names/{name}",
    response_model=FlowState,
    summary="Delete a flow: a commit removing its script; its history keeps every version",
)
async def delete_flow(
    name: NamePath,
    flows: FlowsDep,
    triggers: TriggersDep,
    body: Annotated[CommitMessage | None, Body()] = None,
) -> FlowState:
    """One commit in `data/flows` removing `<name>/` (#2485). Its versions stay in the
    history and their records stay: runs in progress keep running the version they
    started with, finished runs still show the script they ran, and nothing new starts.
    Restoring one of its versions, or registering the name again, brings it back as its
    next version. A flow deleted already is answered as it is. Its triggers are paused
    (#2484). The optional body names the commit (#3186)."""
    with _versioned():
        state = await flows.definitions.delete(
            name,
            _started_by(),
            message=body.message if body else None,
            body=body.body if body else None,
        )
    await _pause_triggers(triggers, name, "flow deleted")
    return state


async def _pause_triggers(triggers: Triggers, name: str, reason: str) -> None:
    await pause_for_flow(
        triggers.store, triggers.client, triggers.task_queue, name, reason, _started_by()
    )


def _refuse_hidden(definition: Definition) -> None:
    """An archived or deleted flow never starts (#2485)."""
    if definition.deleted_at is not None:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "This flow was deleted. Restore one of its versions to run it.",
            type_=FLOW_DELETED,
        )
    if definition.archived_at is not None:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "This flow is archived. Unarchive it to run it.",
            type_=FLOW_ARCHIVED,
        )


@router.post(
    "/workflows/{definition_id}/runs",
    status_code=status.HTTP_202_ACCEPTED,
    response_model=RunAnswer,
    summary="Start a run of a flow",
    responses={200: {"model": RunAnswer, "description": "A repeat: the run this key started."}},
)
async def start_flow_run(
    definition_id: str,
    request: Request,
    response: Response,
    flows: FlowsDep,
    caller: CallerDep,
    auth: AuthDep,
    orders: OrdersDep,
    key: IdempotencyKey = None,
    body: Annotated[RunCreate | None, Body()] = None,
) -> RunAnswer:
    if key is None:
        raise ApiError(
            status.HTTP_428_PRECONDITION_REQUIRED, KEY_REQUIRED_DETAIL, type_=KEY_REQUIRED_PROBLEM
        )
    with _versioned():
        definition = await flows.definitions.get(definition_id)
    if definition is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such flow.")
    run_id = str(uuid.uuid5(FLOW_NAMESPACE, f"{definition.id}:{definition.version}:{key}"))
    # A row answers every repeat, however its run ended (Ruling 3).
    if (existing := await flows.store.get_run(run_id)) is not None:
        response.status_code = status.HTTP_200_OK
        return RunAnswer(id=existing.id, status=existing.status, repeated=True)
    _refuse_hidden(definition)
    client = _client(flows)
    if problems := await _checked(definition.script, definition.inputs_schema, stored=True):
        raise _script_problems(problems, "The flow no longer type-checks.")
    options = body or RunCreate()
    if (
        options.order_id is not None
        and not await flows.store.is_linked(run_id)
        and (await asyncio.to_thread(orders.store.order, options.order_id)) is None
    ):
        # A typo would link the run to an order no page shows (review of #5668). A repeat
        # of a start that already linked its run is not asked again: the order may have
        # gone since, and the repeat answers the run the first start made.
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, f"No order {options.order_id!r}.")
    parent = await _parent_run(flows, caller)
    try:
        # Off the event loop: its patterns may take PATTERNS_BUDGET_S, and every other
        # request would wait that long behind them (#3417).
        inputs = await asyncio.to_thread(resolve_inputs, definition.inputs_schema, options.inputs)
    except InputsError as err:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "The run's inputs do not fit the flow's inputs schema: " + "; ".join(err.problems),
            type_=FLOW_INPUTS,
            problems=err.problems,
        ) from None
    timeout = approval_timeout(flows, definition, _seconds(options.approval_timeout))
    try:
        async with asyncio.timeout(COMMAND_ANSWER_DEADLINE.total_seconds()):
            # Started already, its row not yet written: the same run, nothing new.
            if (execution := await execution_status(client, run_id)) is not None:
                response.status_code = status.HTTP_200_OK
                closed = execution != WorkflowExecutionStatus.RUNNING
                return RunAnswer(
                    id=run_id, status="terminated" if closed else "starting", repeated=True
                )
            # As the agent will enforce them now (#2704): the run starts with them, and
            # each call's own answer from the agent replaces them, raised or lowered (#2171).
            tool_tiers = await agent_tool_tiers(flows)
            # Checked only once no repeat answered: a repeat answers its run, whatever
            # has become of the grant it was sent with since.
            if options.grant is not None:
                _check_grant(options.grant, tool_tiers, definition.created_by)
            # No execution, so a grant held for this run is a start's that never started
            # it (it raised after the insert): never this request's, so it goes.
            await flows.store.delete_grant(run_id)
            if options.grant is not None:
                # Before the run starts, so its first outward call finds it. A person's
                # (the browser's) is approved; an agent's only proposes one (§3.2).
                await flows.store.insert_grant(
                    run_id,
                    options.grant,
                    status="approved" if by_a_person() else "requested",
                    requested_by=_started_by(),
                )
            elif parent is not None:
                # Started from a run with no grant of its own: the run's (#4252, orders
                # spec §7.2), narrowed to the order when it names one. Approved only for
                # the projects worker's own call from the open parent; else requested.
                author = current_author()
                approved = may_inherit(
                    caller,
                    request.headers.get(RUN_TOKEN_HEADER),
                    auth.run_token_key(),
                    author.flow_run if author is not None else None,
                    parent,
                )
                # #9866: a rule kept for a built-in flow is no grant of another
                # author's version, inherited or not.
                created_by = definition.created_by
                try:
                    await flows.store.inherit_grant(
                        run_id,
                        parent.id,
                        options.order_id,
                        requested_by=_started_by(),
                        approved=approved,
                        refuse=lambda spec: builtin_tool_problems(spec, created_by),
                    )
                except GrantRefusedError as err:
                    raise _grant_invalid(err.problems) from None
            # Before the run starts, so its row reads them from the first (#4252).
            await flows.store.link_run(
                run_id,
                parent_run_id=parent.id if parent is not None else None,
                order_id=options.order_id,
            )
            await start_execution(
                flows,
                client,
                definition=definition,
                run_id=run_id,
                update_id=key,
                started_by=_started_by(),
                inputs=inputs,
                approval_timeout_s=timeout,
                tool_tiers=tool_tiers,
            )
    except TimeoutError:
        raise still_accepting() from None
    except (MidTurnRejectedError, WorkflowUpdateFailedError) as err:
        # The run's workflow refused this script: one started under another update id.
        raise ApiError(status.HTTP_409_CONFLICT, "This run could not be started.") from err
    except (psycopg.errors.UndefinedTable, SubjectForgottenError) as err:
        logger.warning("flows are unavailable: %s", type(err).__name__)
        raise unavailable() from None
    except RPCError as err:
        logger.warning("could not reach Temporal to start a flow run", exc_info=True)
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "ScadBuddy's background service did not answer. Try again shortly.",
            headers={"Retry-After": "5"},
        ) from err
    return RunAnswer(id=run_id, status="starting")


@router.get("/workflow-runs", response_model=list[Run], summary="List flow runs")
async def list_flow_runs(
    flows: FlowsDep,
    definition_id: str | None = None,
    session: Annotated[str | None, Query(description="The agent session that started it.")] = None,
    order_id: Annotated[str | None, Query(description="The order it is for (#4252).")] = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
) -> list[Run]:
    runs = await flows.store.list_runs(
        definition_id=definition_id, session=session, order_id=order_id, limit=limit
    )
    names = await flows.definitions.display_names({run.name for run in runs})
    return [run.model_copy(update={"display_name": names.get(run.name)}) for run in runs]


async def _starting(client: Client, run_id: str) -> RunView | None:
    """A run whose row is not written yet, from its open execution's input. None
    without one: a closed execution with no row did nothing, or was deleted."""
    if await execution_status(client, run_id) != WorkflowExecutionStatus.RUNNING:
        return None
    handle = client.get_workflow_handle(f"flow-{run_id}")
    try:
        async for event in handle.fetch_history_events():
            attrs = event.workflow_execution_started_event_attributes
            _, start = await client.data_converter.decode(
                attrs.input.payloads, [AgentConfig, FlowStart]
            )
            return RunView(
                id=run_id,
                status="starting",
                definition_id=start.definition_id,
                version=start.version,
                name=start.name,
                live=True,
            )
    except (RPCError, SubjectForgottenError) as err:
        if isinstance(err, RPCError) and err.status != RPCStatusCode.NOT_FOUND:
            raise
    return None


async def _pending(
    client: Client,
    run: Run,
    lookup: PrinterLookup,
    hash_key: bytes | None,
    native: NativeCheck | None = None,
    drafts: DraftLookup | None = None,
) -> tuple[list[PendingEntry], bool]:
    """The run's parked calls: from the workflow's `agent_status`, joined with the row's
    `waiting_on` for the prompt and the time; from the row alone if it does not answer.
    A `print_output` call names the registry printer it prints on (#4445), and a
    `hosted_plugin_publish` call the draft it publishes (`drafts`, #7199)."""
    waiting = {w.call_id: w for w in run.waiting_on}
    try:
        async with asyncio.timeout(_STATUS_SECONDS):
            status_ = await AgentClient(client, run.workflow_id).get_status()
    except (TimeoutError, RPCError):
        return [PendingEntry.model_validate(w.model_dump()) for w in run.waiting_on], False
    entries: list[PendingEntry] = []
    for approval in status_.pending_approvals:
        seen = waiting.get(approval.tool_id)
        entries.append(
            PendingEntry.model_validate(seen.model_dump())
            if seen is not None
            else PendingEntry(
                call_id=approval.tool_id,
                kind="approval",
                fn=HOST_FN.get(approval.tool_name, approval.tool_name),
            )
        )
        if (call := parked_call(approval.tool_name, approval.tool_input)) is not None:
            _, tool, args = call
            try:
                bound = await bind_call(tool, args, lookup, native, drafts)
            except Exception:
                # Whatever failed, the page still shows the call; with no binding, an
                # approval is refused until a read names what it binds
                # (`flow-printer-unbound`, `flow-draft-unbound`).
                logger.warning("could not read what a parked call names", exc_info=True)
                continue
            entries[-1].summary = bound.summary
            if bound.summary is not None and hash_key is not None and tool is not None:
                entries[-1].bound_hash = input_hash(hash_key, tool, bound.args)
    for callback in status_.pending_callbacks:
        seen = waiting.get(callback.tool_id)
        entries.append(
            PendingEntry(
                call_id=callback.tool_id,
                kind="answer",
                fn=seen.fn if seen else HOST_FN.get(callback.tool_name, callback.tool_name),
                prompt=seen.prompt if seen else None,
                since=seen.since if seen else None,
                people_only=seen is None or seen.people_only is not False,
            )
        )
    return entries, True


@router.get("/workflow-runs/{run_id}", response_model=RunView, summary="Get a flow run")
async def get_flow_run(
    run_id: str,
    flows: FlowsDep,
    triggers: TriggersDep,
    printers: PrintersDep,
    settings: SettingsStoreDep,
    state: StateDep,
    tasks: TasksDep,
) -> RunView:
    view = await _run_view(run_id, flows, printers, settings, tasks, _drafts(state))
    if (fired := await triggers.store.fire_of_run(run_id)) is not None:
        fire, trigger = fired
        view.trigger = RunTrigger(
            trigger_id=fire.trigger_id,
            kind=trigger.kind if trigger is not None else ("event" if fire.event else "schedule"),
            fire_key=fire.fire_key,
            fired_at=fire.fired_at,
            event=fire.event,
        )
    return view


async def _run_view(
    run_id: str,
    flows: Flows,
    printers: Printers,
    settings: SettingsStore,
    tasks: TasksComponent,
    drafts: DraftLookup | None = None,
) -> RunView:
    run = await flows.store.get_run(run_id)
    if run is None:
        if flows.client is None or (view := await _starting(flows.client, run_id)) is None:
            raise ApiError(status.HTTP_404_NOT_FOUND, "No such flow run.")
        view.display_name = (await flows.definitions.display_names({view.name})).get(view.name)
        if (grant := await flows.store.get_grant(run_id)) is not None:
            view.grant = run_grant_view(grant, [], await flows.store.grant_in_force(grant))
        return view
    display_name = (await flows.definitions.display_names({run.name})).get(run.name)
    run = run.model_copy(update={"display_name": display_name})
    view = RunView(
        id=run.id,
        status=run.status,
        definition_id=run.definition_id,
        version=run.version,
        name=run.name,
        display_name=display_name,
        run=run,
        images=await run_images(flows.connect, run.id) if flows.connect is not None else [],
    )
    if (grant := await flows.store.get_grant(run.id)) is not None:
        view.grant = run_grant_view(
            grant, await flows.store.grant_uses(run.id), await flows.store.grant_in_force(grant)
        )
    decisions = await flows.store.answers_of(run.id)
    view.answers = [
        AnswerBy(call_id=d.call_id, answered_by=d.responder, admitted_by=d.admitted_by)
        for d in decisions
    ]
    if run.status in TERMINAL:
        return view
    if flows.client is None:
        view.pending = [PendingEntry.model_validate(w.model_dump()) for w in run.waiting_on]
    else:
        view.pending, view.live = await _pending(
            flows.client,
            run,
            _registry(printers),
            approval_key(flows.settings),
            _native(printers, settings),
            drafts,
        )
    # A question's step is on the row (and its event sent) before its callback is parked,
    # so a read made on that event may find no callback yet, and no later event comes.
    # The row's question whose task is open is listed meanwhile (#8525). An answer is on
    # record before its Update lands, and the task and the row's step change only after it:
    # a question this execution has an answer for is not listed again from the row (#9820).
    listed = {entry.call_id for entry in view.pending}
    decided = {d.call_id for d in decisions if d.workflow_run_id == run.workflow_run_id}
    early = [
        PendingEntry.model_validate(w.model_dump())
        for w in run.waiting_on
        if w.kind == "answer" and w.call_id not in listed and w.call_id not in decided
    ]
    if asked := [entry for entry in view.pending if entry.kind == "answer"] + early:
        found = await asyncio.to_thread(tasks.store.of_run, run.id, [e.call_id for e in asked])
        for entry in asked:
            entry.task = found.get(entry.call_id)
        view.pending += [e for e in early if e.task is not None and e.task.state == "open"]
    return view


def _registry(printers: Printers) -> PrinterLookup:
    """A lookup of the printer registry, which this process holds."""

    async def lookup(printer: str) -> PrinterRow | None:
        return await asyncio.to_thread(printers.store.get, printer)

    return lookup


def _drafts(state: AppState) -> DraftLookup:
    """A lookup of a hosted plugin's draft digest, which this process reads itself (#7199)."""

    async def lookup(plugin: str) -> str | None:
        return await hosted_draft_digest(state, plugin)

    return lookup


def _native(printers: Printers, settings: SettingsStore) -> NativeCheck:
    """Whether a run on a registry row goes over the LAN (`print_run.lan_printers`, as
    the print dialog's choices name them), read once per page and only when a parked
    print names a linked row. A read that fails is kept too, logged once: each later
    linked entry on the page names no path, and reads nothing again (#5472).

    The cache is a plain closure with no lock: "once per page" holds because
    `_pending` binds its entries one at a time. Checks run at once (`asyncio.gather`)
    could each find nothing read yet and each read (#5477)."""
    native: frozenset[str] | None = None
    failed = False

    async def check(printer: str) -> bool | None:
        nonlocal native, failed
        if failed:
            return None
        if native is None:
            try:
                stored = await asyncio.to_thread(settings.load)
                native = frozenset(await lan_printers(stored, printers.store, printers.reports))
            except Exception:
                failed = True
                logger.warning(
                    "could not read which printers a run reaches over the LAN", exc_info=True
                )
                return None
        return printer in native

    return check


#: An image's bytes never change under its name (the name is their sha256).
_IMAGE_HEADERS = {
    "Cache-Control": "private, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'",
}


@router.get(
    "/workflow-runs/{run_id}/images/{name}",
    response_class=Response,
    responses={
        200: {"content": {"image/png": {}, "image/jpeg": {}, "image/gif": {}, "image/webp": {}}}
    },
    summary="Get one of a flow run's images",
)
async def get_flow_run_image(run_id: str, name: str, flows: FlowsDep) -> Response:
    """An image one of the run's tool calls returned (#2477), by the name its pointer
    carries. Gone with the run once it is forgotten."""
    try:
        uuid.UUID(run_id)
    except ValueError:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such image.") from None
    if not BLOB_NAME.match(name) or flows.connect is None or flows.keys is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such image.")
    try:
        found = await open_image(flows.connect, flows.keys, str(uuid.UUID(run_id)), name)
    except SubjectForgottenError:
        found = None
    if found is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such image.")
    media_type, data = found
    return Response(content=data, media_type=media_type, headers=_IMAGE_HEADERS)


@router.delete(
    "/workflow-runs/{run_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete a flow run and forget its payloads",
)
async def delete_flow_run(run_id: str, flows: FlowsDep) -> Response:
    """Its key is deleted first, so every copy of its history is unreadable from then on;
    then its workflow (terminated if open) and its row. A person's decision only."""
    if not by_a_person():
        raise ApiError(
            status.HTTP_403_FORBIDDEN, "Only a person can delete a flow run.", type_=BROWSER_ONLY
        )
    try:
        uuid.UUID(run_id)
    except ValueError:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such flow run.") from None
    if flows.client is None or flows.connect is None:
        raise unavailable()
    if (
        await flows.store.get_run(run_id) is None
        and await execution_status(flows.client, run_id) is None
    ):
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such flow run.")
    await forget_run(run_id, connect=flows.connect, client=flows.client, store=flows.store)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


class AnswerBody(BaseModel):
    """A person's answer to a run's `wait_for_human` question."""

    #: The parked call, from the run's `pending`.
    call_id: str = Field(min_length=1, max_length=64)
    answer: str = Field(max_length=16_384)

    @field_validator("answer")
    @classmethod
    def _not_blank(cls, answer: str) -> str:
        """A blank answer is a click on an empty box, not an answer the script can use
        (#2379)."""
        if not answer.strip():
            raise ValueError("an answer is required")
        return answer


class DecideBody(BaseModel):
    """A person's decision on a run's outward call."""

    call_id: str = Field(min_length=1, max_length=64)
    approved: bool
    #: Why, for a denial: the script sees it.
    reason: str | None = Field(default=None, max_length=1024)
    #: Approve the starting session's narrowing of the call as it proposed it (#2482),
    #: rather than the call as it was parked.
    proposal: bool = False
    #: With `proposal`: the `proposal_hash` of the proposal the person was shown
    #: (`GET .../proposals/{call_id}`). Any other, or none, is refused: the person
    #: approves what they saw, never a proposal replaced since.
    proposal_hash: str | None = Field(default=None, max_length=128)
    #: The pending entry's `bound_hash` the person was shown (#4445): an approval of a
    #: print on a registry printer is refused (409) unless the row still links that pair.
    bound_hash: str | None = Field(default=None, max_length=128)


class ProposalView(BaseModel):
    """A parent's proposal beside the call it narrows, for the person to compare
    (#2482). Only the person reads it; approving it names `proposal_hash`."""

    call_id: str
    fn: str
    tool: str | None = None
    #: The call's arguments as it is parked, and as the starting session narrowed them.
    original: dict[str, Any]
    proposed: dict[str, Any]
    proposal_hash: str
    proposed_by: str


class EscalateBody(BaseModel):
    """The starting session's action on a call of its run outside the run's grant
    (#2482, spec 2026-10-11 §4.2). Never an approval: only a person or the grant
    approves."""

    model_config = ConfigDict(extra="forbid")

    action: Literal["deny", "narrow", "pass_up"]
    #: For `narrow`: the call's input for the same tool (a print's or arrange's
    #: `request`, an agent tool's arguments). It runs only if the grant admits it;
    #: otherwise it goes to the person as a proposal.
    input: dict[str, Any] | None = None
    #: Why, for a denial: the script sees it.
    reason: str | None = Field(default=None, max_length=1024)


#: A narrowed input's largest size, as any pending-input response (10-01 §6.6).
NARROWED_MAX_BYTES = 16 * 1024


class Escalated(BaseModel):
    """What the starting session's action did."""

    run_id: str
    call_id: str
    outcome: Literal["denied", "approved", "passed_up", "with_person"]


class Decided(BaseModel):
    """What a decision did."""

    run_id: str
    call_id: str
    outcome: Literal["approved", "denied", "answered"]


def browser_only(
    detail: str = "Only a person decides a flow's approvals.",
    type_: str = ENTRY_BROWSER_ONLY,
) -> None:
    # Spec §6.6, plan 6 Ruling 6: a flow's approvals and grants are decided on the
    # Workflows page, never by an agent, whatever grant it holds; nor by a service
    # credential or the agent's headless browser (#4975 phase 5, spec 2026-11-01 §7.3).
    # Its questions go by the setting `flow_answerers` or the run's grant (#7471, `answerer`,
    # `admit`).
    if not by_a_person():
        raise ApiError(status.HTTP_403_FORBIDDEN, detail, type_=type_)


def answerer(caller: Caller) -> Answerer:
    """Who an answer is from (#7471, spec §4.1), from the request alone: a person, or an
    agent's session or MCP token on the agent's credential. 403 for anyone else."""
    found = answerer_of(caller, current_author(), person=by_a_person())
    if found is None:
        raise not_allowed()
    return found


def agent_answer(found: Answerer, admitted_by: str) -> dict[str, Any]:
    """The request fields of an agent's answer, which its operation kind records."""
    return {"responder": found.responder, "admitted_by": admitted_by, "principal": found.principal}


async def admission(
    found: Answerer, settings: SettingsStore, flows: Flows, run_id: str, call_id: str
) -> tuple[str, Exception | None]:
    """`admit`, read once before the operation: what admits the agent, and the refusal a
    new request gets (`before_start` raises it). A repeat gets its first answer, also when
    the reads failed (a database error is the new request's refusal too)."""
    try:
        return await admit(found, settings, flows, run_id, call_id), None
    except Exception as error:
        return BY_SETTING, error


async def admit(
    found: Answerer, settings: SettingsStore, flows: Flows, run_id: str, call_id: str
) -> str:
    """What lets the agent `found` answer the question `call_id` of run `run_id` now:
    `setting` when `flow_answerers` names it, else the id of the run's grant when its
    `answers` does and it is in force with its chain (spec §4.2, §4.3). 403 when neither
    does, or the question is for people only (§4.4)."""
    rules = (await asyncio.to_thread(settings.load)).flow_answerers or []
    if found.kind == "session" and found.id is not None and found.principal is not None:
        found.owner = await flows.store.answer_session(found.id, found.principal)
        if found.owner is None:
            raise not_allowed()
    elif found.kind != "token" or found.id is None or not await flows.store.answer_token(found.id):
        raise not_allowed()
    run = await flows.store.get_run(run_id)
    if run is None:
        # The operation's check answers it.
        return BY_SETTING
    by = (
        BY_SETTING if admitted(found, rules, run.started_by) else await _by_grant(found, flows, run)
    )
    if by is None:
        raise not_allowed()
    entry = next((w for w in run.waiting_on if w.call_id == call_id and w.kind == "answer"), None)
    # No parked entry: the operation's check refuses it (it is not waiting, or answered).
    if entry is not None and entry.people_only is not False:
        raise people_only()
    return by


async def _by_grant(found: Answerer, flows: Flows, run: Run) -> str | None:
    """The id of `run`'s grant when it lets `found` answer: approved, holding `answers`
    that admit it, and in force with its chain. The decision's transaction checks the
    chain again (`FlowStore.record_decision`)."""
    grant = await flows.store.get_grant(run.id)
    if grant is None or grant.spec.answers is None:
        return None
    if not admitted(found, grant.spec.answers.who, run.started_by):
        return None
    return grant.id if await flows.store.grant_in_force(grant) else None


def _grant_browser_only() -> None:
    # Spec 2026-10-11 §3.2: an agent proposes a grant; only a person approves or declines it.
    browser_only("Only a person approves or declines a run's grant.", GRANT_BROWSER_ONLY)


async def _asks_a_task(tasks: TasksComponent, call_id: str) -> bool:
    """Whether the call is a prompt's: its task, opened before it parks, has its id."""
    try:
        uuid.UUID(call_id)
    except ValueError:
        return False
    return await asyncio.to_thread(tasks.store.get, call_id) is not None


@router.post(
    "/workflow-runs/{run_id}/answer",
    response_model=Decided,
    responses=OPERATION_RESPONSES,
    summary="Answer a run's question",
)
async def answer_flow_run(
    run_id: str,
    body: AnswerBody,
    response: Response,
    ops: OperationsDep,
    flows: FlowsDep,
    tasks: TasksDep,
    settings: SettingsStoreDep,
    caller: CallerDep,
    idempotency_key: IdempotencyKey = None,
) -> Decided | JSONResponse:
    """A person answers; an assistant session or MCP token only when the setting
    `flow_answerers` or the run's approved grant names it and the question is not for
    people only (#7471)."""
    found = answerer(caller)
    if await _asks_a_task(tasks, body.call_id):
        # Its answer is checked against the task's schema there, and never reaches the run
        # from here.
        raise ApiError(
            status.HTTP_409_CONFLICT,
            "That question takes a typed answer. Answer its task instead.",
            type_=ANSWER_IS_A_TASK,
            task_id=body.call_id,
        )
    if flows.keys is None:
        raise unavailable()
    try:
        # Sealed under the run's key: the text never reaches the operation's history or
        # its record in the clear (#2221).
        sealed = await seal_answer(flows.keys, run_id, body.answer)
    except SubjectForgottenError:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such flow run.") from None
    except psycopg.errors.UndefinedTable:
        raise unavailable() from None
    request: dict[str, Any] = {"run_id": run_id, "call_id": body.call_id, "answer_sealed": sealed}
    person = found.kind == "person"
    admitted_by, refusal = (
        (BY_SETTING, None)
        if person
        else await admission(found, settings, flows, run_id, body.call_id)
    )

    async def refuse() -> None:
        if refusal is not None:
            raise refusal

    result = await run_operation(
        ops,
        response,
        kind=ops.kinds[FLOW_ANSWER if person else AGENT_ANSWER],
        subject=f"flow:{run_id}",
        request=request if person else {**request, **agent_answer(found, admitted_by)},
        idempotency_key=idempotency_key,
        before_start=None if person else refuse,
    )
    return operation_answer(result, Decided)


@router.post(
    "/workflow-runs/{run_id}/decide",
    response_model=Decided,
    responses=OPERATION_RESPONSES,
    summary="Approve or deny a run's outward call",
)
async def decide_flow_run(
    run_id: str,
    body: DecideBody,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> Decided | JSONResponse:
    browser_only()
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds[FLOW_DECIDE],
        subject=f"flow:{run_id}",
        request={"run_id": run_id, **body.model_dump()},
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, Decided)


@router.get(
    "/workflow-runs/{run_id}/proposals/{call_id}",
    response_model=ProposalView,
    summary="Compare a parent's proposal with the call it narrows",
)
async def get_flow_run_proposal(
    run_id: str, call_id: Annotated[str, Path(min_length=1, max_length=64)], flows: FlowsDep
) -> ProposalView:
    """Browser only: the proposal is the person's to judge, so no agent reads it. The
    original is read from the run's parked call, never from anything stored with the
    proposal."""
    browser_only("Only a person reads a proposal it may approve.")
    if flows.client is None:
        raise unavailable()
    run = await flows.store.get_run(run_id)
    if run is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such proposal.")
    held = await flows.store.get_proposal(f"flow:{run.id}:{run.workflow_run_id}:{call_id}")
    if held is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such proposal.")
    for parked in await AgentClient(flows.client, run.workflow_id).get_pending_approvals():
        if parked.tool_id == call_id and (call := parked_call(parked.tool_name, parked.tool_input)):
            fn, tool, original = call
            return ProposalView(
                call_id=call_id,
                fn=fn,
                tool=tool,
                original=original,
                proposed=held.args,
                proposal_hash=held.input_hash,
                proposed_by=held.proposed_by,
            )
    raise ApiError(status.HTTP_404_NOT_FOUND, "That call is no longer waiting.")


@router.post(
    "/workflow-runs/{run_id}/escalations/{call_id}",
    response_model=Escalated,
    responses=OPERATION_RESPONSES,
    summary="Deny, narrow or pass up a run's call as its starting session",
)
async def escalate_flow_run(
    run_id: str,
    call_id: Annotated[str, Path(min_length=1, max_length=64)],
    body: EscalateBody,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> Escalated | JSONResponse:
    """The run's starting session, while the call waits at hop `parent` (spec 2026-10-11
    §4.4). The session is the request's author, which the agent sets from the session
    the call runs in; the run's own record (`started_by`) must name it, and the call is
    read from the run's parked entry. A forged author can at most deny, narrow into the
    grant or pass up (§4.2). The browser decides through `/decide`."""
    author = current_author()
    if author is None or not author.session or not author.principal:
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            "Only the session that started the run acts on its calls before the person does.",
            type_=NOT_PARENT,
        )
    if body.action == "narrow":
        if body.input is None:
            raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "A narrowing names its input.")
        if len(json.dumps(body.input, separators=(",", ":")).encode()) > NARROWED_MAX_BYTES:
            raise ApiError(status.HTTP_413_CONTENT_TOO_LARGE, "A narrowed input is at most 16 KiB.")
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds[FLOW_ESCALATE],
        subject=f"flow:{run_id}",
        request={
            "run_id": run_id,
            "call_id": call_id,
            **body.model_dump(),
            "session": author.session,
            "principal": author.principal,
        },
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, Escalated)


async def agent_tool_tiers(flows: Flows) -> dict[str, str]:
    """The tools a flow may call at their tiers as the agent resolves them now (#2704,
    `flows/agent_tools.py`): what a grant's tools are checked against. Refused when the
    agent does not answer; nothing else says what its tools are."""
    try:
        return await flows.agent_tools.tool_tiers()
    except AgentToolsUnavailableError as err:
        logger.warning("the agent did not list its tools: %s", err)
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "ScadBuddy's assistant service did not say what its tools are. Try again shortly.",
            headers={"Retry-After": "5"},
        ) from None


async def agent_tool_names(flows: Flows) -> set[str]:
    """Every tool the agent has for flows, disabled ones too (#6365): what a script's
    literal tool names are checked against. Refused as `agent_tool_tiers` is when the
    agent does not answer."""
    try:
        return await flows.agent_tools.tool_names()
    except AgentToolsUnavailableError as err:
        logger.warning("the agent did not list its tools: %s", err)
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "ScadBuddy's assistant service did not say what its tools are. Try again shortly.",
            headers={"Retry-After": "5"},
        ) from None


#: The tools a grant may name only for a built-in flow's own versions, with the author the
#: build registers those versions with (#8774). A person still approves such a call by hand
#: in any other flow; only the grant is refused: a run's at a start, an approval or an
#: inherit from its parent run, and a trigger's standing grant (#9866). It lists
#: `invoice_confirm` and the old name the agent keeps for it
#: (`agent/src/tools/filamentPurchasing.ts` `ALIASES`), and `invoice_receive_owed`
#: (#8778); a new name for one of them is added here too. A rule names its tool exactly
#: (`flows/grants.py` `admits`).
BUILTIN_GRANT_TOOLS: dict[str, dict[str, Any]] = {
    "invoice_confirm": INVOICE_IMPORT_FLOW.author,
    "filament_invoice_confirm": INVOICE_IMPORT_FLOW.author,
    "invoice_receive_owed": INVOICE_IMPORT_FLOW.author,
}


def builtin_tool_problems(spec: GrantSpec, created_by: dict[str, Any]) -> list[str]:
    """Why ``spec`` may not be granted to a version written by ``created_by``: each rule
    that names a tool kept for a built-in flow another author wrote this version of."""
    return [
        f"rules[{i}]: {rule.tool} is granted only to the built-in flow"
        f" {BUILTIN_GRANT_TOOLS[rule.tool]['name']!r} as the build wrote it"
        for i, rule in enumerate(spec.rules)
        if rule.tool in BUILTIN_GRANT_TOOLS and created_by != BUILTIN_GRANT_TOOLS[rule.tool]
    ]


def _check_grant(
    spec: GrantSpec, tool_tiers: dict[str, str], created_by: dict[str, Any] | None = None
) -> None:
    problems = validate_spec(spec, tool_tiers=tool_tiers, now=datetime.now(UTC))
    if created_by is not None:
        problems += builtin_tool_problems(spec, created_by)
    if problems:
        raise _grant_invalid(problems)


def _grant_invalid(problems: list[str]) -> ApiError:
    return ApiError(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        "The grant is not valid.",
        type_=GRANT_INVALID,
        problems=[{"message": p} for p in problems],
    )


def _no_grant() -> ApiError:
    return ApiError(status.HTTP_404_NOT_FOUND, "This run has no grant.")


def _grant_state(err: GrantStateError) -> ApiError:
    grant = err.grant
    state = "revoked" if grant.revoked_at is not None else grant.status
    return ApiError(
        status.HTTP_409_CONFLICT,
        f"The run's grant is {state}: a grant is decided once, and revoking it is final.",
        type_=GRANT_STATE,
    )


async def _grant_answer(flows: Flows, grant: Grant | None) -> GrantView:
    if grant is None:
        raise _no_grant()
    return run_grant_view(
        grant,
        await flows.store.grant_uses(grant.run_id),
        await flows.store.grant_in_force(grant),
    )


class ApproveGrant(BaseModel):
    """A person's approval of a run's requested grant."""

    #: The grant as approved, when the person edited the request (any bound, either
    #: way: the request was only a proposal). Omitted: as requested.
    spec: GrantSpec | None = None
    #: Whether calls outside it go to the starter session first (#2482): overrides the
    #: spec's `ask_starter_session`.
    ask_starter_session: bool | None = None


@router.post(
    "/workflow-runs/{run_id}/grant/approve",
    response_model=GrantView,
    summary="Approve a run's requested grant",
)
async def approve_flow_grant(
    run_id: str, flows: FlowsDep, body: Annotated[ApproveGrant | None, Body()] = None
) -> GrantView:
    """Browser only (spec 2026-10-11 §3.2): no agent approves a grant, its own or
    another's. From now until it expires or is revoked, the run's outward calls inside it
    run without asking."""
    _grant_browser_only()
    grant = await flows.store.get_grant(run_id)
    if grant is None:
        raise _no_grant()
    options = body or ApproveGrant()
    spec = options.spec or grant.spec
    if options.ask_starter_session is not None:
        spec = spec.model_copy(update={"ask_starter_session": options.ask_starter_session})
    # Only a grant still requested is checked: any other answers 409 from the store, which
    # says what is wrong with it better than its spec's problems would.
    if grant.status == "requested" and grant.revoked_at is None:
        _check_grant(spec, await agent_tool_tiers(flows), await _run_author(flows, run_id))
    try:
        approved = await flows.store.approve_grant(run_id, spec, approved_by="browser")
    except GrantStateError as err:
        raise _grant_state(err) from None
    view = await _grant_answer(flows, approved)
    view.released = await _release(flows, run_id)
    return view


async def _run_author(flows: Flows, run_id: str) -> dict[str, Any]:
    """Who wrote the version a run runs; an empty author, which no built-in has, when the
    run or its version is gone."""
    run = await flows.store.get_run(run_id)
    if run is None:
        return {}
    with _versioned():
        definition = await flows.definitions.get(run.definition_id)
    return {} if definition is None else definition.created_by


async def _release(flows: Flows, run_id: str) -> list[str]:
    """The run's parked calls the newly approved grant admits, let through (the user's
    ruling: an agent-started run's outward calls wait until its grant, or each call, is
    approved). One that cannot be let through stays for a person to decide."""
    run = await flows.store.get_run(run_id)
    if flows.client is None or run is None or run.status in TERMINAL:
        return []
    api = api_client(flows.settings.api_internal_url, flows.api_auth)
    try:
        grants = FlowGrants(flows.store, api, approval_key(flows.settings))
        return await grants.release(flows.client, run)
    except (RPCError, psycopg.Error):
        logger.warning("could not release a run's parked calls into its grant", exc_info=True)
        return []
    finally:
        if api is not None:
            await api.aclose()


@router.post(
    "/workflow-runs/{run_id}/grant/decline",
    response_model=GrantView,
    summary="Decline a run's requested grant",
)
async def decline_flow_grant(run_id: str, flows: FlowsDep) -> GrantView:
    """Browser only. Final: the run's outward calls ask for the rest of its life."""
    _grant_browser_only()
    try:
        declined = await flows.store.decline_grant(run_id)
    except GrantStateError as err:
        raise _grant_state(err) from None
    return await _grant_answer(flows, declined)


@router.post(
    "/workflow-runs/{run_id}/grant/revoke",
    response_model=GrantView,
    summary="Revoke a run's grant",
)
async def revoke_flow_grant(run_id: str, flows: FlowsDep) -> GrantView:
    """The browser, or the agent principal that started the run: revoking only takes
    authority away (spec 2026-10-11 §3.5). Final, and the run goes on: its next outward
    call waits for a decision."""
    grant = await flows.store.get_grant(run_id)
    if grant is None:
        raise _no_grant()
    author = current_author()
    if author is None:
        revoked_by = "browser"
    else:
        starter = grant.requested_by
        principal = starter.get("principal")
        # Named on both sides: no principal never matches another missing one.
        if (
            starter.get("kind") != "agent"
            or not isinstance(principal, str)
            or not principal
            or not author.principal
            or principal != author.principal
        ):
            raise ApiError(
                status.HTTP_403_FORBIDDEN,
                "Only a person or the run's starter revokes its grant.",
                type_=GRANT_STARTER_ONLY,
            )
        revoked_by = f"agent {author.principal}"
    try:
        revoked = await flows.store.revoke_grant(run_id, revoked_by=revoked_by)
    except GrantStateError as err:
        raise _grant_state(err) from None
    return await _grant_answer(flows, revoked)


class ResetBody(BaseModel):
    """Where to reset a run to, and the preview the caller saw."""

    #: A completed workflow task of the run's history, after its script started.
    event_id: int = Field(ge=1)
    #: The preview's `as_of_event_id`: a Reset is refused (409, with the new preview)
    #: when outward calls were added after it.
    as_of_event_id: int = Field(ge=0)
    #: The preview's `workflow_run_id`: a Reset is refused (409, with the new preview)
    #: when another Reset replaced that execution since.
    workflow_run_id: str = Field(min_length=1, max_length=64)


class Reset(BaseModel):
    """A Reset done: the run continues on a new execution."""

    run_id: str
    workflow_run_id: str
    event_id: int


@router.get(
    "/workflow-runs/{run_id}/reset-preview",
    response_model=ResetPreview,
    summary="What a Reset of a run would run again",
)
async def preview_flow_reset(
    run_id: str,
    flows: FlowsDep,
    event_id: Annotated[int, Query(ge=1, description="A completed workflow task's event id.")],
) -> ResetPreview:
    """The outward calls (a print, an arrange) a Reset to `event_id` would send again,
    as new effects (spec 2026-10-01 §7.4). Every host call after the point runs again;
    the others are local. Pinned to the history's last event, `as_of_event_id`, which
    the Reset sends back."""
    run = await flows.store.get_run(run_id)
    if run is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such flow run.")
    if flows.client is None:
        raise unavailable()
    return await outward_since(flows.client, run, event_id)


@router.get(
    "/workflow-runs/{run_id}/reset-points",
    response_model=ResetPoints,
    summary="The points a Reset of a run takes",
)
async def flow_reset_points(run_id: str, flows: FlowsDep) -> ResetPoints:
    """Every completed workflow task of the run's current execution a Reset takes, each
    with the first step it runs again (#2350): what the run page offers, so nobody
    probes `reset-preview` id by id. The preview of the chosen point says what it sends."""
    run = await flows.store.get_run(run_id)
    if run is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such flow run.")
    if flows.client is None:
        raise unavailable()
    return await reset_points(flows.client, run, floor=await flows.store.reset_floor(run.id))


@router.post(
    "/workflow-runs/{run_id}/reset",
    response_model=Reset,
    responses=OPERATION_RESPONSES,
    summary="Reset a run to an earlier point",
)
async def reset_flow_run(
    run_id: str,
    body: ResetBody,
    response: Response,
    ops: OperationsDep,
    idempotency_key: IdempotencyKey = None,
) -> Reset | JSONResponse:
    """Temporal's Reset (spec 2026-10-01 §7.4): the run continues from `event_id` on
    the current code with the same script, and every host call after it runs again.
    The answers and approvals after it are undone, so those calls park again. 409
    `flow-reset-changed` with the new `preview` when outward calls landed after
    `as_of_event_id`, or (with no preview) when another Reset moved the run first; 422
    `flow-reset-point` for an event that is not a completed workflow task after the
    script started, and 422 `flow-reset-unrecorded` for a run with a call parked
    before ScadBuddy recorded where in the history."""
    author = current_author()
    result = await run_operation(
        ops,
        response,
        kind=ops.kinds[FLOW_RESET],
        subject=f"flow:{run_id}",
        request={
            "run_id": run_id,
            **body.model_dump(),
            "responder": "browser" if author is None else f"agent {author.principal}",
        },
        idempotency_key=idempotency_key,
    )
    return operation_answer(result, Reset)
