"""ScadBuddy's flow host functions (spec 2026-10-01 §7.1), as harness tools.

Every function records its step on the run's row (plan 2026-10-09 Ruling 7). No
``from __future__ import annotations``: the harness reads these signatures to type-check
scripts and to coerce their arguments.
"""

import asyncio
import functools
import json
import re
from collections.abc import Callable
from datetime import timedelta
from typing import Any, Literal, NamedTuple
from urllib.parse import quote

from pydantic import BaseModel, Field, ValidationError
from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError, TimeoutType
from temporalio.exceptions import TimeoutError as ActivityTimeoutError

with workflow.unsafe.imports_passed_through():
    import jsonschema
    import referencing.exceptions
    from temporal_agent_harness.harness import agent
    from temporal_agent_harness.harness.agent_workflow import AgentWorkflowRunner

    from scadbuddy.flows.inputs import InputsError, filled, inputs_model
    from scadbuddy.tasks.models import (
        BEFORE_ATTACH,
        BEFORE_LABELS,
        BEFORE_TAGS,
        BEFORE_WIDGETS,
        BLOCK_ENDED_ERROR,
        HUMAN_ANSWER_SCHEMA,
        TASK_TITLE_MAX,
        UNCHECKED_DEFAULTS,
        TaskOpen,
        open_problems,
    )
    from scadbuddy.workflows.flow_activities import (
        FLOW_TASK_ANSWERED,
        FLOW_TASK_CLOSE,
        FLOW_TASK_OPEN,
        TASK_BLOCK_ENDED,
        TASK_REFUSED,
        TASK_RUN_OVER,
    )
    from scadbuddy.workflows.flow_entries import (
        await_escalated,
        await_gated,
        run_callback,
        run_gated,
    )
    from scadbuddy.workflows.flow_models import (
        FLOW_DECISION,
        FLOW_GRANT_APPROVE,
        FLOW_GRANT_CHECK,
        FLOW_GRANT_WITHDRAW,
        GRANT_REFUSED,
        DecisionAsk,
        DecisionRead,
        GrantApproval,
        GrantApprove,
        GrantCheck,
        GrantVerdict,
        ProjectionWrite,
        StepPolicy,
    )
    from scadbuddy.workflows.flow_routes import (
        API_URL_MISSING,
        FLOW_ROUTE_FOLLOW,
        FLOW_ROUTE_SEND,
        ROUTE_REFUSED,
        RouteAnswer,
        RouteFollow,
        RouteSend,
        route_key,
    )
    from scadbuddy.workflows.flow_steps import StepOwner, project, step

MIN_WAIT_S = 10
#: What `wait_for_human` took before `WAIT_OPEN_PATCH`.
MAX_WAIT_S = 86_400
DEFAULT_WAIT_S = 3_600
#: The declared timeout of the callbacks with no limit of their own: the harness takes one,
#: and nobody meets this one.
OPEN_WAIT = timedelta(days=3650)
#: `wait_for_human` has no limit but its `timeout_s` (#7364). One id per call, as
#: `FLOW_PINNED_CALL_PATCH`, so that a run from before asks its next question openly.
WAIT_OPEN_PATCH = "flow-open-wait-7364"
#: `wait_for_human` opens a task with one text field, as `prompt()` does (#8062). One id
#: per call, as `WAIT_OPEN_PATCH`: a run from before asks its next question as a task.
HUMAN_PROMPT_PATCH = "flow-human-prompt-8062"
#: `prompt()` takes the widget keys of a property (`x-sb-widget`, `expects`, `kind`) and
#: checks its context's blocks (#8062). One id per call, as `HUMAN_PROMPT_PATCH`: a call
#: from before replays with the rules it was checked by (`tasks/models.BEFORE_WIDGETS`).
PROMPT_WIDGETS_PATCH = "flow-prompt-widgets-8062"
#: `prompt()` takes a photo or file field's `attach_to` and `role` (#9003). One id per call,
#: as `PROMPT_WIDGETS_PATCH`: a call from before replays with the rules it was checked by
#: (`tasks/models.BEFORE_ATTACH`).
PROMPT_ATTACH_PATCH = "flow-prompt-attach-9003"
#: `prompt()` and `wait_for_human` take `block` and `notify` (#9889). One id per call, as
#: `PROMPT_ATTACH_PATCH`: a call from before opens its task with the input it had.
PROMPT_BLOCK_PATCH = "flow-prompt-block-9889"
#: `prompt()` checks a `print_labels` context block (#10360). One id per call, as
#: `PROMPT_ATTACH_PATCH`: a call from before replays with the rules it was checked by
#: (`tasks/models.BEFORE_LABELS`).
PROMPT_LABELS_PATCH = "flow-prompt-labels-10360"
#: `prompt()` checks a `write_tag` context block (#10365). One id per call, as
#: `PROMPT_ATTACH_PATCH`: a call from before replays with the rules it was checked by
#: (`tasks/models.BEFORE_TAGS`).
PROMPT_TAGS_PATCH = "flow-prompt-tags-10365"
#: `agent()` refuses a `result_schema` that holds a pattern (#9049). One id per run: a run
#: from before replays every call by the old rule.
RESULT_PATTERNS_PATCH = "flow-result-patterns-9049"
#: One try of a prompt's task write, past the CRUD client's own budget
#: (`crud/client.UNAVAILABLE_BUDGET`). Tried again without limit: the task and the run
#: must agree.
_TASK_WRITE = timedelta(seconds=60)


#: How a script tells `BlockEnded` (#9889): the harness hands a script a host function's
#: exception as `Exception("<class name>: <message>")`, so the message starts with this.
#: A script catches it with `except Exception as e:` and `str(e).startswith("BlockEnded")`.
#: `tests/flows/test_prompt.py` holds it equal to the class's name.
BLOCK_ENDED_PREFIX = "BlockEnded:"


class BlockEnded(Exception):  # noqa: N818 - the name a script sees
    """The print block a `prompt` or `wait_for_human` was tied to (`block`) has ended, so
    the question is no longer asked (#9889). A script sees it as an `Exception` whose
    message starts with `BLOCK_ENDED_PREFIX`. Never rename it: scripts match that text."""


class HumanAnswer(BaseModel):
    """The answer to a `wait_for_human`: a person's, or an assistant's that the setting
    `flow_answerers` or the run's grant admitted (#7471)."""

    answer: str


@agent.callback_tool_defn(inherently_safe=True, timeout=timedelta(seconds=MAX_WAIT_S))
async def human_answer(question: str) -> HumanAnswer:  # type: ignore[empty-body]
    """Wait for an answer to `question`: a person's on the Workflows page, or an admitted
    assistant's (#7471)."""
    ...


@agent.callback_tool_defn(inherently_safe=True, timeout=OPEN_WAIT)
async def human_answer_open(question: str) -> HumanAnswer:  # type: ignore[empty-body]
    """Wait for an answer to `question`, with no limit: a person's on the Workflows page,
    or an admitted assistant's (#7471)."""
    ...


def _wait_s(timeout_s: int | None) -> int | None:
    """The script's `timeout_s`. One past `OPEN_WAIT` is that: Temporal and a datetime take
    no time that is too far."""
    if timeout_s is None:
        return None
    if timeout_s < MIN_WAIT_S:
        raise ValueError(f"timeout_s must be at least {MIN_WAIT_S} seconds")
    return min(timeout_s, int(OPEN_WAIT.total_seconds()))


def _people_only(people_only: bool) -> bool:
    """The script's `people_only`. Checked before the call draws its id: a stored history
    has no call that passed it (#7471)."""
    if not isinstance(people_only, bool):
        raise ValueError("people_only must be True or False")
    return people_only


def _human_question(question: str) -> tuple[str, list[dict[str, Any]]]:
    """The title and context of a `wait_for_human`'s task. A question longer than a title
    is cut to fit, and the whole question is a text block of the context."""
    if len(question) <= TASK_TITLE_MAX:
        return question, []
    return question[: TASK_TITLE_MAX - 1] + "…", [{"text": question}]


@agent.tool_defn(inherently_safe=True)
async def wait_for_human(
    question: str,
    timeout_s: int | None = None,
    people_only: bool = False,
    block: str | None = None,
    notify: bool = False,
) -> HumanAnswer:
    """Ask a person `question` and wait for the answer, with no limit unless `timeout_s`
    (at least 10 seconds) sets one. The question is a task with one text field, as a
    `prompt` is. A question longer than a task title (500 characters) is cut in the title
    and shown whole in the task's context, up to 4000 characters. Raises ValueError for a
    question or timeout_s it does not take, and TimeoutError if nobody answers in that
    time. With `people_only`, only a person may answer; otherwise the setting
    `flow_answerers` or the run's grant may also let an assistant answer. `block` and
    `notify` are as `prompt`'s."""
    people_only = _people_only(people_only)
    timeout_s = _wait_s(timeout_s)
    owner: StepOwner = workflow.instance()
    drawn = workflow.random().getstate() if timeout_s and timeout_s > MAX_WAIT_S else None
    call_id = str(workflow.uuid4())
    if workflow.patched(f"{HUMAN_PROMPT_PATCH}:{call_id}"):
        title, context = _human_question(question)
        tied = _tied(call_id, block, notify)
        asked = await _task_wait(
            owner,
            call_id,
            "wait_for_human",
            title,
            HUMAN_ANSWER_SCHEMA,
            timeout_s,
            people_only,
            # The task path is new with #8062: it has the rules of #8062 from its first call.
            widgets=True,
            context=context,
            **tied,
        )
        return HumanAnswer(answer=asked["answer"])
    # Replaying a call from before #8062: the callback path, as it was.
    callback = human_answer_open
    if not workflow.patched(f"{WAIT_OPEN_PATCH}:{call_id}"):
        # Replaying a call from before it.
        callback = human_answer
        timeout_s = DEFAULT_WAIT_S if timeout_s is None else timeout_s
        if drawn is not None:
            # Such a call was refused before it drew an id: the next call draws this one.
            workflow.random().setstate(drawn)
            raise ValueError(f"timeout_s must be {MIN_WAIT_S} to {MAX_WAIT_S} seconds")
    async with step(
        "wait_for_human",
        call_id,
        outward=False,
        waiting="answer",
        prompt=question,
        people_only=people_only,
    ):
        answer: HumanAnswer = await run_callback(
            owner.runner.run_tool, callback, timeout_s, call_id=call_id, question=question
        )
        return answer


class TaskAnswer(BaseModel):
    """An answer to a prompt, as its answerer sent it."""

    answer: dict[str, Any]


@agent.callback_tool_defn(inherently_safe=True, timeout=OPEN_WAIT)
async def task_answer(  # type: ignore[empty-body]
    title: str, schema: dict[str, Any]
) -> TaskAnswer:
    """Wait for a person to answer the task `title`, with no limit."""
    ...


def _tied(call_id: str, block: str | None, notify: bool) -> dict[str, Any]:
    """The task fields of `block` and `notify` (#9889), for a call under `PROMPT_BLOCK_PATCH`;
    none for a call from before it, whose script passed neither."""
    if not workflow.patched(f"{PROMPT_BLOCK_PATCH}:{call_id}"):
        return {}
    return {"block_id": block, "notify": notify}


#: The fields a call from before `PROMPT_BLOCK_PATCH` leaves out of its task's input.
_BLOCK_FIELDS = {"block_id", "notify"}


def _prompt_task(
    call_id: str,
    run_id: str,
    *,
    widgets: bool,
    attach: bool = True,
    labels: bool = True,
    tags: bool = True,
    **fields: Any,
) -> dict[str, Any]:
    """The prompt's task as the open activity takes it. ValueError names what is wrong.
    Without ``widgets``, it checks by the rules from before #8062 (`PROMPT_WIDGETS_PATCH`);
    without ``attach``, by those from before #9003 (`PROMPT_ATTACH_PATCH`); without
    ``labels``, by those from before #10360 (`PROMPT_LABELS_PATCH`); without ``tags``, by
    those from before #10365 (`PROMPT_TAGS_PATCH`).

    A refusal here schedules nothing, so a run replays only if its calls are refused and
    taken as they were. A change of what this takes needs a patch, in either direction: a
    rule added, a rule loosened, or a dependency bump that moves one."""
    rules = BEFORE_WIDGETS if not widgets else UNCHECKED_DEFAULTS if attach else BEFORE_ATTACH
    try:
        task = TaskOpen.model_validate(
            {"id": call_id, "run_id": run_id, **fields},
            context=rules | ({} if labels else BEFORE_LABELS) | ({} if tags else BEFORE_TAGS),
        )
        # A call from before #9889 names no block: its activity's input is as it was.
        dumped = task.model_dump(
            mode="json", by_alias=True, exclude=None if "block_id" in fields else _BLOCK_FIELDS
        )
        # The open activity and the route check it by the same rules. A call from before
        # #8062 adds no key, so its activity's input is as it was.
        return dumped | {"widgets": True} if widgets else dumped
    except ValidationError as err:
        raise ValueError(open_problems(err)) from None
    except TypeError:
        raise ValueError("the schema and the context must be JSON") from None


async def _task_write(name: str, *args: Any) -> None:
    await workflow.execute_activity(name, args=args, start_to_close_timeout=_TASK_WRITE)


async def _open_task(task: dict[str, Any]) -> None:
    """Open the prompt's task. A Reset to between this and the call's park does not open
    it again: its timer starts anew, and the task keeps its first `expires_at`."""
    try:
        await _task_write(FLOW_TASK_OPEN, task)
    except ActivityError as err:
        cause = err.cause
        if isinstance(cause, ApplicationError) and cause.type == TASK_REFUSED:
            raise ValueError(cause.message) from None
        if isinstance(cause, ApplicationError) and cause.type == TASK_RUN_OVER:
            raise RouteRefusedError(cause.message) from None
        if isinstance(cause, ApplicationError) and cause.type == TASK_BLOCK_ENDED:
            raise BlockEnded(f"the print block {task.get('block_id')} has ended") from None
        raise


@agent.tool_defn(inherently_safe=True)
async def prompt(
    title: str,
    schema: dict[str, Any],
    context: list[dict[str, Any]] | None = None,
    place: str | None = None,
    ui: str | None = None,
    timeout_s: int | None = None,
    people_only: bool = False,
    assignee: str | None = None,
    block: str | None = None,
    notify: bool = False,
) -> dict[str, Any]:
    """Ask a person the question `title` and wait for a typed answer, with no limit unless
    `timeout_s` (at least 10 seconds) sets one. `schema` declares the answer's fields as a
    flow's inputs.json does, and a string may also have a `format` of `email`, `date` or
    `date-time`. Returns the answer as a dict by field name. A field left out is its
    default; with no default, a boolean is False and any other field is None, so `required`
    must not name a boolean. `context` is
    a list of JSON objects kept with the question, `place` the code of the station that
    shows it (a location's code, such as `L-7`; `l7` is stored as `L-7`), and `ui` the name
    of its screen. `title`, `context` and `ui` are limited in size,
    and a refusal names the limit. Raises ValueError for a schema, title, context, place,
    ui, assignee or timeout_s it does not take, and for an answer that fits the schema and not the
    field's type (a huge number). Raises TimeoutError if nobody answers in time. With
    `people_only`, only a person may answer; otherwise the setting `flow_answerers` or
    the run's grant may also let an assistant answer. `assignee` names who the task is for:
    the task card shows it and `GET /tasks?assignee=me` lists it. It does not limit who
    may answer. `block` ties the question to a print block (a `print.blocked` trigger's
    `block_id`): when the block ends, the task ends and the call raises `BlockEnded`, and a
    block that has ended already raises it at once, with no task. With `notify`, the open
    task is a notice: "Needs you", the bell and pushes list it. A script does not import
    `BlockEnded`: it sees an `Exception` whose message starts with "BlockEnded:", and
    catches it with `except Exception as e:` and `if str(e).startswith("BlockEnded"):`.

    A property may add `x-sb-widget` to draw a control for its type: `scan` (a string, a
    code; `expects` `{"kinds": ["spool"], "codes": ["S-3"]}` limits it), `photo` or `file`
    (a string, an attachment's id), `entity` (a string, with `kind` of `library_file`,
    `location` or `spool`), `weight` (a number, in grams) and `confirm` (a boolean). A
    scan, entity or photo field sends the answer by itself after a read that matches, once
    every required field is filled; `"x-sb-autosubmit": false` on the property waits for
    Send (#8787). A `photo` or `file` field's upload is the task's attachment unless it has
    `attach_to` (#9003): a fixed entity (`"spool:<id>"`), or `{"field": "<name>"}`, a scan
    field (or an entity field of kind spool or location) of the same schema, whose code names
    the entity. The upload then attaches to that entity, with the optional `role` (such as
    `label`), and the field also offers the entity's photos to pick. The answer is still the
    attachment's id; show it later with an `image` block of that entity. A `context` item
    with one key may be a block: `entity` (`"<kind>:<ref>"`), `text`, `image`
    (`{entity, attachment_id}`), `table` (`{columns, rows}`), `checklist` (a list of texts),
    `expect` (`{weight_g, tolerance_g}`), `camera` (`{printer, start}`) or `print_labels`
    (#10360: a list of `"spool:<id or S-code>"` and `"location:<id or L-code>"`, which draws
    a Print label button that prints their labels on the saved label queue) or `write_tag`
    (#10365: `"location:<id or L-code>"`, which draws a Write tag button that writes that
    place's NFC tag from the person's phone). A widget on a type it does not fit, or a
    malformed block, raises ValueError."""
    people_only = _people_only(people_only)
    timeout_s = _wait_s(timeout_s)
    owner: StepOwner = workflow.instance()
    call_id = str(workflow.uuid4())
    # Before the task is checked: a call refused by the rules of #8062 has the marker too,
    # so its replay is refused by the same rules. A call from before has none.
    widgets = workflow.patched(f"{PROMPT_WIDGETS_PATCH}:{call_id}")
    attach = workflow.patched(f"{PROMPT_ATTACH_PATCH}:{call_id}")
    labels = workflow.patched(f"{PROMPT_LABELS_PATCH}:{call_id}")
    tags = workflow.patched(f"{PROMPT_TAGS_PATCH}:{call_id}")
    tied = _tied(call_id, block, notify)
    answer = await _task_wait(
        owner,
        call_id,
        "prompt",
        title,
        schema,
        timeout_s,
        people_only,
        widgets=widgets,
        attach=attach,
        labels=labels,
        tags=tags,
        context=[] if context is None else context,
        place=place,
        ui=ui,
        assignee=assignee,
        **tied,
    )
    try:
        return filled(schema, answer)
    except InputsError as err:
        # A number that fits the schema and not the model's type.
        raise ValueError(f"the answer does not fit: {err}") from None


async def _task_wait(
    owner: StepOwner,
    call_id: str,
    fn: str,
    title: str,
    schema: dict[str, Any],
    timeout_s: int | None,
    people_only: bool,
    *,
    widgets: bool,
    attach: bool = True,
    labels: bool = True,
    tags: bool = True,
    **fields: Any,
) -> dict[str, Any]:
    """Open the task `call_id` and wait for its answer, in the step `fn`. Returns the
    answer as its answerer sent it. `widgets`, `attach`, `labels` and `tags` as `_prompt_task`;
    `fields` are the task's other fields."""
    expires = None if timeout_s is None else workflow.now() + timedelta(seconds=timeout_s)
    task = _prompt_task(
        call_id,
        owner.run_id,
        widgets=widgets,
        attach=attach,
        labels=labels,
        tags=tags,
        title=title,
        schema=schema,
        expires_at=expires,
        **fields,
    )
    await _open_task(task)
    try:
        async with step(
            fn,
            call_id,
            outward=False,
            waiting="answer",
            prompt=title,
            people_only=people_only,
        ):
            answered: TaskAnswer = await run_callback(
                owner.runner.run_tool,
                task_answer,
                timeout_s,
                call_id=call_id,
                title=title,
                schema=schema,
            )
    # The task is written once the step's end is on the run's row. In the other order a
    # Reset to between the two has the run wait again on the row, which opens the task
    # again, while the write is in the history and is not done again.
    except TimeoutError:
        await _task_write(FLOW_TASK_CLOSE, call_id, "expired")
        raise
    except agent.CallbackToolError as err:
        if fields.get("block_id") is not None and err.reason == BLOCK_ENDED_ERROR:
            # Its block ended (`tasks/block_end.py`), which ended the task.
            raise BlockEnded(f"the print block {fields['block_id']} has ended") from None
        # Ended with no answer, through the harness's own `error` or `close`.
        await _task_write(FLOW_TASK_CLOSE, call_id, "cancelled")
        raise
    await _task_write(FLOW_TASK_ANSWERED, call_id, answered.answer)
    return answered.answer


@agent.tool_defn(inherently_safe=True)
async def sleep(seconds: float) -> None:
    """Wait `seconds` seconds, durably (a Temporal timer)."""
    async with step("sleep", str(workflow.uuid4()), outward=False):
        await workflow.sleep(timedelta(seconds=seconds))


class RenderResult(BaseModel):
    """A render job once it settled: `done`, `failed` or `cancelled`."""

    job_id: str
    status: str
    error: str | None = None


class PrintOutcome(BaseModel):
    """A print run once it settled: `succeeded` or `failed`. A failed run with
    `may_have_queued` may be on Bambuddy's queue anyway. A line item's print that
    ScadBuddy refused before it started is `refused`, with no run and the refusal's
    `problem` (`requote_needed` when its accepted quote no longer stands)."""

    run_id: str
    status: str
    may_have_queued: bool = False
    error: str | None = None
    #: Who narrowed the print before it was approved (`session:<id>`, `browser`).
    narrowed_by: str | None = None
    #: Why a line item's print was refused: the last segment of the problem's `type` (#4252).
    problem: str | None = None


class ArrangeResult(BaseModel):
    """An arrange job once it settled, and the output it was saved as when `done`."""

    job_id: str
    status: str
    output_id: str | None = None
    error: str | None = None
    #: Who narrowed the arrange before it was approved.
    narrowed_by: str | None = None


class Image(BaseModel):
    """An image a flow holds: a pointer to bytes kept with the run, never the bytes
    (#2477). `bytes` is its size. Pass it to `agent` or `ask_session` as
    `images`, or return it; the run page shows the run's images."""

    name: str = Field(pattern=r"^[0-9a-f]{64}\.(png|jpg|gif|webp)$")
    mediaType: Literal["image/png", "image/jpeg", "image/gif", "image/webp"]  # noqa: N815
    bytes: int = Field(gt=0)


class ToolResult(BaseModel):
    """An agent tool's answer: its text (each image named in it as `[image <name>]`) and
    the images it returned."""

    text: str
    images: list[Image]


class RouteRefusedError(Exception):
    """ScadBuddy refused the call; the message is the problem's `detail`, and `problem`
    its `type` when the route named one (#4252)."""

    def __init__(self, detail: str, problem: str | None = None) -> None:
        super().__init__(detail)
        self.problem = problem


class ToolFailedError(Exception):
    """An agent tool failed; the message is the tool's own text."""


#: The agent's activity refusals (`agent/src/temporal/toolActivities.ts`) and a tool's
#: own error: final, the call is never sent again.
_TOOL_REFUSALS = [
    "ToolError",
    "NotApproved",
    "GrantRevoked",
    "UnknownFlow",
    "NotForFlows",
    "UnknownTool",
]
_TOOL_TIMEOUT = timedelta(seconds=120)

#: A name the agent replica that answered does not register (#2726 Phase 11): the tier's
#: `UnknownTool` (agent/src/temporal/flowTools.ts) and a call's `NotFoundError` (the
#: agent worker's catch-all `default`, agent/src/temporal/turnTools.ts). Neither ran
#: anything. Right after a new agent build is made current, an unversioned or another
#: deployment's caller can still be handed to the old build for a few seconds (the
#: activity queue's routing lags the switch, measured in
#: agent/test/temporal.versioning.temporal.test.ts), so such an answer is asked again
#: after each of these waits before it is final. A tool that does not exist fails after
#: their sum, 14 s.
UNKNOWN_TOOL = "UnknownTool"
UNREGISTERED = "NotFoundError"
#: The agent's two "no such activity" texts, the only `NotFoundError`s taken as "nothing
#: ran": its catch-all `default` (turnTools.ts) and the TypeScript SDK's own, on a worker
#: without one. A tool's own failure is never that type (the agent's tool errors are
#: `ToolError`, agent/src/temporal/toolActivities.ts).
_UNREGISTERED_TEXTS = ("is served on this queue", "is not registered on this Worker")
UNREGISTERED_WAITS = (timedelta(seconds=2), timedelta(seconds=4), timedelta(seconds=8))
FLOW_UNREGISTERED_PATCH = "flow-unregistered-2726"


def _agent_heartbeat() -> timedelta:
    """The heartbeat timeout of a call to the agent: the run's `agent_heartbeat_s`, 30 s.
    The agent's activities beat every 10 s from their start (`agent/src/temporal/worker.ts`
    `heartbeatingActivities`), as `flow_route_send` does here: an attempt Temporal recorded
    as started but never delivered (a poll that gave up mid-handoff on a slow Temporal
    database, or a replica a deploy took) is retried after this, not after the call's
    whole start-to-close. Two such `turn_tool_tier` attempts held a run 4 min (#4199)."""
    owner: StepOwner = workflow.instance()
    return timedelta(seconds=owner.agent_heartbeat_s)


#: A `turn_tool_tier` whose last attempt missed its beats is asked once more with no
#: heartbeat timeout, as before #4199 (#4262). An agent replica from before #4200 never
#: beats, and a tier call takes ~35 s there (it connects the turn's servers): during an
#: agent rollout, or after a rollback past #4200, all three attempts could land on such
#: replicas (`agent-tools` was unversioned until #2726 Phase 11, so any poller took any
#: attempt) and fail the run's tier check. The fallback needs only the last attempt to
#: have missed its beats: that is the failure the call ends with. Runs recorded before
#: raised that heartbeat timeout to the script.
#: The cost: a tier whose attempts are all lost (recorded as started but never
#: delivered, or taken by a replica that died) now reaches the script after
#: 3 x `agent_heartbeat_s` of missed beats plus up to 3 x `_TOOL_TIMEOUT` (120 s) of
#: start-to-close: at the default 30 s heartbeat, 450 s (about 7.5 min, plus the
#: retries' backoff), where #4199 alone gave up after the first 90 s. A tier whose last
#: attempt ends on its start-to-close instead takes no fallback.
FLOW_BEATLESS_TIER_PATCH = "flow-beatless-tier-4262"

#: The same for a call's own activity (#4281). A read whose last attempt missed its
#: beats is asked once more with no heartbeat timeout, as the tier is. A write is not
#: sent again (unless its tool is keyed, FLOW_KEYED_RETRY_PATCH below): one that missed
#: its beats may still have run on a replica that does not beat, so it fails saying so,
#: and the script checks before calling it again. Runs
#: recorded before raised that heartbeat timeout to the script.
#: The cost, as for the tier: a read whose attempts are all lost (recorded as started but
#: never delivered, or taken by a replica that died) is asked again with its three
#: attempts, so it reaches the script after 3 x `agent_heartbeat_s` of missed beats plus
#: up to 3 x `_TOOL_TIMEOUT` (120 s) of start-to-close: about 6 min more than before.
FLOW_BEATLESS_CALL_PATCH = "flow-beatless-call-4281"

#: An agent tool whose every write is one command keyed by the call (`keyed` in
#: `flow_tool_tier`'s answer, agent/src/tools/registry.ts `ToolSpec.keyed`), whose only
#: attempt missed its beats, is asked once more under the same activity id (#6345): the same
#: approval, and the same Idempotency-Key (the agent keys a flow call's commands on its gate
#: request id, the same on every attempt), so the backend answers it from the first
#: attempt's operation (`op-<kind>-<key>`, api/operations.py), or a printer command from its
#: first run under that key (printers/native.py `command_response`, #7276 P53), and nothing
#: runs twice. Before,
#: it failed as "may have run" even where a second send was provably the same operation.
#: An agent that does not say `keyed` (any build before #6350) gets no second try.
FLOW_KEYED_RETRY_PATCH = "flow-keyed-retry-6345"


#: Sends re-send with their key while ScadBuddy has not answered, past a print's worst
#: accept (three 60 s checks, `agent/src/tools/command.ts` `ACCEPTING_MS`).
_SEND = timedelta(seconds=300)
_SEND_RETRY = RetryPolicy(maximum_attempts=3, non_retryable_error_types=[ROUTE_REFUSED])
_FOLLOW_RETRY = RetryPolicy(non_retryable_error_types=[ROUTE_REFUSED])
_HEARTBEAT = timedelta(seconds=30)
_JOB_SETTLED = ["done", "failed", "cancelled"]
_RUN_SETTLED = ["succeeded", "failed"]
OUTWARD_PREFIX = "outward-"
#: An agent tool's activity id prefix, which the agent strips to find the call id.
TOOL_PREFIX = "tool-"
#: A turn tool (agent/src/temporal/turnTools.ts): its tier activity, its call's activity
#: type prefix, and the separator in its `<server>__<tool>` name.
TURN_TOOL_TIER = "turn_tool_tier"
TURN_TOOL_PREFIX = "turn:"
TURN_TOOL_SEPARATOR = "__"
#: tool(...) reaches the turn tools (#2320); runs recorded before refuse such a name.
FLOW_TURN_TOOLS_PATCH = "flow-turn-tools-2320"
#: A turn tool's call on one agent replica's own queue (#2937): an approved call asks
#: the agent for that queue again once approved, not before it parked, and a call there
#: waits `host_queue_start_s` for a worker, then fails as that replica gone. Runs
#: recorded before kept the queue from before the park and waited without limit.
FLOW_HOST_QUEUE_PATCH = "flow-host-queue-2937"
#: The same, per call (#4152), plus one more try on the replica live when a call's wait
#: for a worker runs out. The SDK keeps a patch id's first answer for the whole run, so a
#: run that made a turn tool call before #2937 answered False to the run-wide id while
#: replaying it, and every later call, even one made after a reset onto newer code, kept
#: the gone replica's queue and waited for ever. An id per call is first asked where its
#: call is made: True for a call made on this code, False for one replayed from before.
FLOW_PINNED_CALL_PATCH = "flow-pinned-call-4152"


def _pinned_call_patched(call_id: str) -> bool:
    return workflow.patched(f"{FLOW_PINNED_CALL_PATCH}:{call_id}")


#: The agent's own tools' tiers as the agent resolves them when the call is made
#: (agent/src/temporal/flowTools.ts, #2704): runs recorded before take the run's start's.
FLOW_TOOL_TIER = "flow_tool_tier"
FLOW_LIVE_TIERS_PATCH = "flow-live-tiers-2704"
#: #2171: the agent's tier is taken as given, lowered or raised; runs before it only raised.
FLOW_ACCESS_PATCH = "flow-access-2171"
#: Lowest first (agent/src/harness/permissions.ts RISK_TIERS).
RISK_TIERS = ("read", "write", "outward")
_TIER_TIMEOUT = timedelta(seconds=30)


def _refusal(err: ActivityError) -> BaseException:
    cause = err.cause
    if isinstance(cause, ApplicationError) and cause.type in {ROUTE_REFUSED, API_URL_MISSING}:
        kind = cause.details[0] if cause.details else None
        return RouteRefusedError(cause.message, kind if isinstance(kind, str) else None)
    return err


def _segment(value: Any, what: str) -> str:
    """`value` as one path segment of an internal route. A script names slugs and ids, so
    one must never reach another route: `/` and `\\` are refused rather than quoted
    (the server decodes `%2F` before routing), as are `.`, `..` and the empty string,
    and everything else (`?`, `#`, `%`) is percent-quoted."""
    text = str(value)
    if text in ("", ".", "..") or "/" in text or "\\" in text:
        raise ValueError(f"{what} {text!r} is not a valid {what}")
    return quote(text, safe="")


def outward_activity_id(fn: str, call_id: str) -> str:
    """An outward send's activity id, the one thing a Reset preview reads of it: its
    input is sealed (plan Ruling 14)."""
    return f"{OUTWARD_PREFIX}{fn}-{call_id}"


async def _send(
    call_id: str,
    path: str,
    body: dict[str, Any],
    *,
    suffix: str = "",
    outward: str | None = None,
) -> Any:
    """Send one command; `outward` names the gated host function whose effect it is.
    Returns the route's body."""
    return (await _post(call_id, path, body, suffix=suffix, outward=outward)).body


async def _post(
    call_id: str,
    path: str,
    body: dict[str, Any],
    *,
    suffix: str = "",
    outward: str | None = None,
) -> RouteAnswer:
    """`_send`, with the route's status as well as its body."""
    owner: StepOwner = workflow.instance()
    key = route_key(owner.run_id, workflow.info().run_id, call_id + suffix)
    try:
        answer: RouteAnswer = await workflow.execute_activity(
            FLOW_ROUTE_SEND,
            RouteSend(path=path, body=body, key=key, author=owner.route_author),
            activity_id=None if outward is None else outward_activity_id(outward, call_id),
            result_type=RouteAnswer,
            start_to_close_timeout=_SEND,
            heartbeat_timeout=_HEARTBEAT,
            retry_policy=_SEND_RETRY,
        )
    except ActivityError as err:
        raise _refusal(err) from None
    return answer


async def _follow(path: str, settled: list[str], timeout: timedelta) -> dict[str, Any]:
    try:
        body: dict[str, Any] = await workflow.execute_activity(
            FLOW_ROUTE_FOLLOW,
            RouteFollow(path=path, settled=settled),
            result_type=dict,
            start_to_close_timeout=timeout,
            heartbeat_timeout=_HEARTBEAT,
            retry_policy=_FOLLOW_RETRY,
        )
    except ActivityError as err:
        raise _refusal(err) from None
    return body


async def _render(call_id: str, slug: str, params: dict[str, Any]) -> RenderResult:
    path = f"/api/v1/models/{_segment(slug, 'slug')}/render"
    accepted = await _send(call_id, path, {"params": params})
    job_path = f"/api/v1/jobs/{_segment(accepted['job_id'], 'job id')}"
    job = await _follow(job_path, _JOB_SETTLED, timedelta(hours=2))
    return RenderResult(job_id=job["id"], status=job["status"], error=job.get("error"))


async def _save(call_id: str, slug: str, job_id: str, name: str | None, *, suffix: str = "") -> str:
    """`POST /models/{slug}/outputs`: its 201 output, or its 202 operation followed."""
    body = {"job_id": job_id, **({"name": name} if name is not None else {})}
    path = f"/api/v1/models/{_segment(slug, 'slug')}/outputs"
    sent = await _post(call_id, path, body, suffix=suffix)
    answer = sent.body
    if sent.status == 202:
        operation = await _follow(
            f"/api/v1/operations/{_segment(answer['id'], 'operation id')}",
            _RUN_SETTLED,
            timedelta(minutes=30),
        )
        if operation["status"] == "failed":
            raise RouteRefusedError((operation.get("error") or {}).get("detail") or "not saved")
        answer = operation["result"] or {}
    return str(answer["id"])


@agent.tool_defn(inherently_safe=True)
async def render(slug: str, params: dict[str, Any]) -> RenderResult:
    """Render template `slug` with `params` (an identical render in progress is
    joined) and wait until it settles: `done`, `failed` or `cancelled`."""
    call_id = str(workflow.uuid4())
    async with step("render", call_id, outward=False):
        return await _render(call_id, slug, params)


@agent.tool_defn(inherently_safe=True)
async def save_output(slug: str, job_id: str, name: str) -> str:
    """Save render job `job_id` of template `slug` as an output named `name`; returns
    the output id that `queue_print` takes."""
    call_id = str(workflow.uuid4())
    async with step("save_output", call_id, outward=False):
        return await _save(call_id, slug, job_id, name)


async def _approved(call_id: str) -> None:
    """The gated body runs: the call is approved, so it waits on nothing now."""
    owner: StepOwner = workflow.instance()
    owner.mark_started(call_id)
    await project(
        ProjectionWrite(
            run_id=owner.run_id, workflow_run_id=workflow.info().run_id, waiting_remove=call_id
        )
    )


#: An approved body reads its decision, and runs a narrowed one's input (#2482): a run
#: recorded before it replays without. Such a run reads it from its next call on, by the
#: call's own marker (`FLOW_NARROWED_PATCH:<call id>`, #7588): a call that a take-over
#: denied must not run there either.
FLOW_NARROWED_PATCH = "flow-narrowed-decision"


class NarrowedInputError(Exception):
    """The call was approved narrowed, but the narrowed input is not the one approved:
    nothing runs."""


class NoApprovalError(NarrowedInputError):
    """No approval of the call is on record (#7588): the harness let it through on one
    that was replaced or undone, or on a denial. Nothing runs. A subclass, so a script that
    caught the narrowed refusal still catches this one."""


async def _decided(call_id: str, fn: str, tool: str | None = None) -> DecisionRead:
    """The call's decision as the body runs it (spec 2026-10-11 §4.2): a narrowed one's
    input, bound to the decision's hash. A narrowed decision that does not hold runs
    nothing, never the input the call was parked with. Nor does one that is no approval."""
    if not (
        workflow.patched(FLOW_NARROWED_PATCH)
        or workflow.patched(f"{FLOW_NARROWED_PATCH}:{call_id}")
    ):
        return DecisionRead()
    read: DecisionRead = await workflow.execute_activity(
        FLOW_DECISION,
        DecisionAsk(call_id=call_id, fn=fn, tool=tool),
        result_type=DecisionRead,
        start_to_close_timeout=timedelta(seconds=10),
        retry_policy=RetryPolicy(maximum_attempts=5),
    )
    if read.refused is not None:
        raise NoApprovalError(read.refused)
    if read.narrowed and read.args is None:
        raise NarrowedInputError("the narrowed input is not the one that was approved")
    return read


#: A line item's print path (`_print_path`), which `approved_print` hands to `_item_print`.
_ITEM_PRINT_PATH = re.compile(r"^/api/v1/orders/[^/]+/items/[^/]+/print$")


def problem_name(type_: str | None) -> str | None:
    """The name a problem's `type` ends in (`requote_needed`, `order_on_hold`,
    `needs_spool_choice`, ...), which a script compares; none for `about:blank`."""
    if not type_ or "://" not in type_:
        return None
    return type_.rstrip("/").rpartition("/")[2] or None


def _print_path(source: dict[str, Any]) -> str:
    output_id, file_id = source.get("output_id"), source.get("file_id")
    item_id = source.get("order_item_id")
    if sum(v is not None for v in (output_id, file_id, item_id)) != 1:
        raise ValueError("source names one of output_id, file_id or order_item_id")
    if (item_id is None) != (source.get("order_id") is None):
        raise ValueError("a line item's source names its order_id with its order_item_id")
    if item_id is not None:
        order = _segment(source["order_id"], "order id")
        return f"/api/v1/orders/{order}/items/{_segment(item_id, 'item id')}/print"
    if file_id is not None:
        return f"/api/v1/print/library/{int(file_id)}/run"
    return f"/api/v1/print/outputs/{_segment(output_id, 'output id')}/run"


@agent.tool_defn()
async def approved_print(call: str, path: str, request: dict[str, Any]) -> PrintOutcome:
    """The print itself, run once a person approved it."""
    call_id = call
    await _approved(call_id)
    read = await _decided(call_id, "queue_print")
    if read.args is not None:
        # Narrowed: what the decision approved, source and request alike.
        path, request = _print_path(read.args["source"]), read.args["request"]
    owner: StepOwner = workflow.instance()
    if _ITEM_PRINT_PATH.match(path):
        return await _item_print(call_id, path, request, read.narrowed_by)
    body = {**request, "request_id": route_key(owner.run_id, workflow.info().run_id, call_id)}
    accepted = await _send(call_id, path, body, outward="queue_print")
    run = accepted
    if run["status"] not in _RUN_SETTLED:
        run_path = f"/api/v1/print/runs/{_segment(run['id'], 'run id')}"
        run = await _follow(run_path, _RUN_SETTLED, timedelta(hours=24))
    return PrintOutcome(
        run_id=run["id"],
        status=run["status"],
        may_have_queued=bool(run.get("may_have_queued")),
        error=(run.get("error") or {}).get("detail"),
        narrowed_by=read.narrowed_by,
    )


async def _item_print(
    call_id: str, path: str, request: dict[str, Any], narrowed_by: str | None
) -> PrintOutcome:
    """A line item's print (#4252, orders spec §5.4, §7.2): `order_item_print`, which
    fills the run from the accepted quote (its key, from the call, is the run's), then
    the run followed. A named refusal (`requote_needed`, `order_on_hold`, ...), which
    comes before anything printed, is `refused`; any other failure of the route or of the
    operation's follow, answered at once or after a 202, is `failed` with
    `may_have_queued`, since the run may have started. Both are outcomes the script
    reads, not errors."""
    try:
        sent = await _post(call_id, path, request, outward="queue_print")
        attempt = sent.body
        if sent.status == 202:
            operation = await _follow(
                f"/api/v1/operations/{_segment(attempt['id'], 'operation id')}",
                _RUN_SETTLED,
                timedelta(minutes=30),
            )
            if operation["status"] == "failed":
                error = operation.get("error") or {}
                raise RouteRefusedError(
                    error.get("detail") or "the print did not start", error.get("type")
                )
            attempt = operation["result"] or {}
    except RouteRefusedError as refused:
        if problem_name(refused.problem) is None:
            # No named refusal: it may have failed after the run started, so the script
            # must not take it as nothing printed.
            return PrintOutcome(
                run_id="",
                status="failed",
                may_have_queued=True,
                error=str(refused),
                narrowed_by=narrowed_by,
            )
        return PrintOutcome(
            run_id="",
            status="refused",
            error=str(refused),
            narrowed_by=narrowed_by,
            problem=problem_name(refused.problem),
        )
    run_id = attempt.get("print_run_id")
    if not run_id:
        return PrintOutcome(
            run_id="", status="failed", error="the print did not start", narrowed_by=narrowed_by
        )
    try:
        run = await _follow(
            f"/api/v1/print/runs/{_segment(run_id, 'run id')}", _RUN_SETTLED, timedelta(hours=24)
        )
    except RouteRefusedError as refused:
        # The run started and then could not be read: the same shape as an operation
        # follow that failed (review of #5645).
        return PrintOutcome(
            run_id=run_id,
            status="failed",
            may_have_queued=True,
            error=str(refused),
            narrowed_by=narrowed_by,
        )
    return PrintOutcome(
        run_id=run["id"],
        status=run["status"],
        may_have_queued=bool(run.get("may_have_queued")),
        error=(run.get("error") or {}).get("detail"),
        narrowed_by=narrowed_by,
    )


@agent.tool_defn()
async def approved_arrange(call: str, request: dict[str, Any]) -> ArrangeResult:
    """The arrange itself, run once a person approved it, then saved as an output."""
    call_id = call
    await _approved(call_id)
    read = await _decided(call_id, "arrange")
    if read.args is not None:
        request = read.args["request"]
    accepted = await _send(call_id, "/api/v1/outputs/arrange", request, outward="arrange")
    job_path = f"/api/v1/jobs/{_segment(accepted['id'], 'job id')}"
    job = await _follow(job_path, _JOB_SETTLED, timedelta(hours=2))
    result = ArrangeResult(
        job_id=job["id"],
        status=job["status"],
        error=job.get("error"),
        narrowed_by=read.narrowed_by,
    )
    if job["status"] == "done":
        name = request.get("name")
        result.output_id = await _save(
            call_id, job["slug"], job["id"], None if name is None else str(name), suffix=":save"
        )
    return result


#: The run grant's check at the gate (#2481): a run recorded before it replays without.
FLOW_GRANT_PATCH = "flow-grant-check"
#: A call outside the grant waits at the starter session first, its timer covering both
#: hops (#2482, spec §4.6).
FLOW_ESCALATION_PATCH = "flow-escalation-timer"
_GRANT_CHECK = timedelta(seconds=10)
_GRANT_CHECK_RETRY = RetryPolicy(maximum_attempts=5)
#: Retried while the call is not parked yet; past that, or on a refusal, a person is asked.
_GRANT_APPROVE_RETRY = RetryPolicy(maximum_attempts=10, non_retryable_error_types=[GRANT_REFUSED])


class GrantCall(NamedTuple):
    """A gated call as a run grant sees it: the host function (`queue_print`, `arrange`
    or `tool`), the agent tool for `tool`, its arguments, and how the arguments the
    check pinned become the gated body's."""

    fn: str
    tool: str | None
    args: dict[str, Any]
    pinned: Callable[[dict[str, Any]], dict[str, Any]]


async def _grant_verdict(call_id: str, grant: GrantCall) -> GrantVerdict | None:
    """The run grant's verdict on the call; None when the check could not be made, which
    asks the person (fail toward asking)."""
    owner: StepOwner = workflow.instance()
    try:
        verdict: GrantVerdict = await workflow.execute_activity(
            FLOW_GRANT_CHECK,
            GrantCheck(
                run_id=owner.run_id,
                request_id=f"flow:{owner.run_id}:{workflow.info().run_id}:{call_id}",
                fn=grant.fn,
                tool=grant.tool,
                args=grant.args,
            ),
            result_type=GrantVerdict,
            start_to_close_timeout=_GRANT_CHECK,
            retry_policy=_GRANT_CHECK_RETRY,
        )
    except ActivityError:
        return None
    return verdict


async def _gated(
    fn: str,
    runner: AgentWorkflowRunner,
    tool: Any,
    call_id: str,
    *,
    grant: GrantCall | None = None,
    **kwargs: Any,
) -> Any:
    owner: StepOwner = workflow.instance()
    verdict = None
    if grant is not None and workflow.patched(FLOW_GRANT_PATCH):
        verdict = await _grant_verdict(call_id, grant)
    if grant is not None and verdict is not None and verdict.verdict == "inside":
        pinned = grant.pinned(verdict.args or {})
        # Inside the grant (spec 2026-10-11 §3.3): nothing is listed and nobody asked.
        # The call parks in the harness as any gated call does, and the grant's approval
        # lets it through, bound to the call as it is parked, with its defaults pinned.
        # The approval re-derives the verdict from the store and the parked call; when it
        # will not let it through (the grant lapsed meanwhile), a person is asked.
        async with step(fn, call_id, outward=True, grant_id=verdict.grant_id) as handle:
            call = asyncio.ensure_future(runner.run_tool(call_id, tool, **{**kwargs, **pinned}))
            answer: GrantApproval
            try:
                answer = await workflow.execute_activity(  # a GrantApproval
                    FLOW_GRANT_APPROVE,
                    GrantApprove(call_id=call_id),
                    result_type=str,
                    start_to_close_timeout=_GRANT_CHECK,
                    retry_policy=_GRANT_APPROVE_RETRY,
                )
            except ActivityError:
                # The approval may have left its row behind (retries spent, a worker
                # lost): removed, so the person it is listed for can decide it.
                await workflow.execute_activity(
                    FLOW_GRANT_WITHDRAW,
                    GrantApprove(call_id=call_id),
                    start_to_close_timeout=_GRANT_CHECK,
                )
                answer = "ask"
            if answer == "approved":
                return await call
            if answer == "resolved":
                handle.step = handle.step.model_copy(update={"grant_id": None})
                return await call
            await handle.ask("approval")
            return await await_gated(
                call,
                owner.approval_timeout_s,
                lambda: owner.started(call_id),
                call_id=call_id,
            )
    # Outside the grant (#2482, spec 2026-10-11 §4.1): to the starter session first when
    # the run has one and its grant asks it, for `hop_s`, then to the person.
    hop_s = 0
    if (
        verdict is not None
        and verdict.verdict == "outside"
        and verdict.parent_hop
        and verdict.hop_s > 0
        and workflow.patched(FLOW_ESCALATION_PATCH)
    ):
        hop_s = verdict.hop_s
    async with step(
        fn,
        call_id,
        outward=True,
        waiting="approval",
        hop="parent" if hop_s else "person",
        hop_until=workflow.now() + timedelta(seconds=hop_s) if hop_s else None,
        reason=verdict.reason if verdict is not None else None,
    ):
        if hop_s:
            call = asyncio.ensure_future(runner.run_tool(call_id, tool, **kwargs))
            return await await_escalated(
                call,
                hop_s,
                owner.approval_timeout_s,
                lambda: owner.started(call_id),
                call_id=call_id,
            )
        return await run_gated(
            runner.run_tool,
            tool,
            owner.approval_timeout_s,
            lambda: owner.started(call_id),
            call_id=call_id,
            **kwargs,
        )


@agent.tool_defn(inherently_safe=True)
async def queue_print(source: dict[str, Any], request: dict[str, Any]) -> PrintOutcome:
    """Once a person approves it, slice and queue `source` ({"output_id": ...} or
    {"file_id": ...}) with `request`, the print dialog's body (`filament_plan`,
    `choices`, ...; send `filament_plan.ids: "sb"` with the ScadBuddy spool numbers
    the reads return, as a plan without `ids` names Bambuddy's), and wait until the
    run settles. A line item's source,
    {"order_id": ..., "order_item_id": ...}, prints the item's accepted quote, every
    plate, the copies still to make: the request's spools are filled from the item's
    filaments and must be of them. Refused before it starts, the outcome is `refused`
    with the refusal's `problem` (`requote_needed`: quote it again)."""
    path = _print_path(source)
    owner: StepOwner = workflow.instance()
    call_id = str(workflow.uuid4())
    outcome: PrintOutcome = await _gated(
        "queue_print",
        owner.runner,
        approved_print,
        call_id,
        grant=GrantCall(
            "queue_print",
            None,
            {"source": source, "request": request},
            lambda args: {"request": args["request"]},
        ),
        call=call_id,
        path=path,
        request=request,
    )
    return outcome


@agent.tool_defn(inherently_safe=True)
async def arrange(request: dict[str, Any]) -> ArrangeResult:
    """Once a person approves it, lay out `request`'s objects onto plates (the body of
    POST /outputs/arrange: `objects`, `goal`, ...) and save the result as an output."""
    owner: StepOwner = workflow.instance()
    call_id = str(workflow.uuid4())
    result: ArrangeResult = await _gated(
        "arrange",
        owner.runner,
        approved_arrange,
        call_id,
        grant=GrantCall(
            "arrange", None, {"request": request}, lambda args: {"request": args["request"]}
        ),
        call=call_id,
        request=request,
    )
    return result


def _tool_result(answer: Any) -> ToolResult:
    """The agent's answer: its text, or, when the call returned images, `{text, images}`
    with each image a pointer to the bytes it kept under the run
    (`agent/src/temporal/toolActivities.ts` `flowResult`)."""
    if isinstance(answer, str):
        return ToolResult(text=answer, images=[])
    return ToolResult.model_validate(answer)


async def _call_tool(
    call_id: str,
    name: str,
    args: dict[str, Any],
    *,
    attempts: int,
    activity: str | None = None,
    queue: str | None = None,
    approved: bool = False,
) -> ToolResult:
    """The agent tool `name` as an activity on the agent's `agent-tools` queue, under the
    activity id `tool-<call id>` the agent reads the call (and its approval) from. A turn
    tool's call is the activity `turn:<name>`, on the queue `turn_tool_tier` named."""
    owner: StepOwner = workflow.instance()
    task_queue = queue or owner.tools_queue
    pinned = task_queue != owner.tools_queue
    per_call = pinned and _pinned_call_patched(call_id)
    # A replica's own queue has no worker once that replica is gone (a deploy replaces
    # it), and an activity, its retries included, never moves queue (#2937).
    # An approved call waits longer: a live replica with every slot busy frees one, and
    # failing it would ask the person to approve it a second time (#3420).
    start_s = owner.approved_queue_start_s if approved else owner.host_queue_start_s
    to_start = (
        timedelta(seconds=start_s)
        if pinned and (per_call or workflow.patched(FLOW_HOST_QUEUE_PATCH))
        else None
    )
    # A pinned call nothing picked up is asked for once more on the replica the agent
    # names then (#4152): one tiered just before a deploy took its replica.
    tries = 2 if per_call else 1
    heartbeat: timedelta | None = _agent_heartbeat()
    # Only on the shared queue: a replica's own queue is that one build's.
    unregistered_waits = [] if pinned else list(UNREGISTERED_WAITS)
    # An agent tool's own call (not a turn tool's) may be asked once more when keyed (#6345).
    keyed_retry = activity is None
    #: Set once a keyed call is asked again after its first attempt lost its beats: that
    #: attempt may have run, so no later failure may say the call was not run.
    beatless_first = ""
    while True:
        tries -= 1
        try:
            # Untyped: a string, or `{text, images}` (#2477); a history from before either
            # replays.
            answer: Any = await workflow.execute_activity(
                activity or name,
                args,
                activity_id=f"{TOOL_PREFIX}{call_id}",
                task_queue=task_queue,
                schedule_to_start_timeout=to_start,
                start_to_close_timeout=_TOOL_TIMEOUT,
                heartbeat_timeout=heartbeat,
                retry_policy=RetryPolicy(
                    maximum_attempts=attempts, non_retryable_error_types=_TOOL_REFUSALS
                ),
            )
            return _tool_result(answer)
        except ActivityError as err:
            if isinstance(err.cause, ApplicationError):
                if (
                    err.cause.type == UNREGISTERED
                    and any(t in err.cause.message for t in _UNREGISTERED_TEXTS)
                    and unregistered_waits
                    and workflow.patched(FLOW_UNREGISTERED_PATCH)
                ):
                    # Nothing ran: the replica that took it has no such activity.
                    await workflow.sleep(unregistered_waits.pop(0))
                    tries += 1
                    continue
                raise ToolFailedError(beatless_first + err.cause.message) from None
            # Only the last attempt's failure is known, as for the tier.
            if (
                heartbeat is not None
                and isinstance(err.cause, ActivityTimeoutError)
                and err.cause.type == TimeoutType.HEARTBEAT
                and workflow.patched(FLOW_BEATLESS_CALL_PATCH)
            ):
                # Every single-attempt call counts as a write here: the outward and
                # write tiers, sessions_start and sessions_send. A read made with one
                # attempt would lose the fallback below.
                if attempts == 1:
                    if (
                        keyed_retry
                        and workflow.patched(FLOW_KEYED_RETRY_PATCH)
                        and await _keyed(name)
                    ):
                        keyed_retry = False
                        beatless_first = (
                            f"{name} may have run: its first attempt sent no heartbeat for "
                            f"{heartbeat.seconds}s, and it was asked again under the same "
                            "key. Check whether it did before calling it again. The second "
                            "attempt: "
                        )
                        tries += 1
                        continue
                    raise ToolFailedError(
                        f"{name} may have run: the agent replica that took it sent no "
                        f"heartbeat for {heartbeat.seconds}s (one from before the agent "
                        "beat its calls, or one that stopped). Check whether it did before "
                        "calling it again."
                    ) from None
                # A read: safe to ask again. Not a move to another replica, so the
                # re-homing try below is kept.
                heartbeat = None
                tries += 1
                continue
            if not (
                isinstance(err.cause, ActivityTimeoutError)
                and err.cause.type == TimeoutType.SCHEDULE_TO_START
            ):
                raise
        # Gone in a deploy, or alive with every slot busy: either way nothing ran, so
        # sending it to another replica keeps it at most once.
        if tries > 0:
            try:
                live = await _turn_queue(name, args)
            except (ValueError, ToolFailedError):
                live = task_queue
            if live != task_queue:
                task_queue = live
                continue
        again = (
            "Call it again; the new call needs approving again." if approved else "Call it again."
        )
        not_picked = (
            f"no worker on the agent replica that holds its state picked it up in {start_s}s"
            " (the replica may be gone or busy)."
        )
        if beatless_first:
            raise ToolFailedError(beatless_first + not_picked) from None
        raise ToolFailedError(f"{name} was not run: {not_picked} {again}") from None


@agent.tool_defn()
async def approved_tool(call: str, name: str, args: dict[str, Any]) -> ToolResult:
    """An outward agent tool, run once a person approved it, and at most once."""
    await _approved(call)
    read = await _decided(call, "tool", name)
    result = await _call_tool(call, name, read.args if read.args is not None else args, attempts=1)
    if read.narrowed_by is not None:
        # As a narrowed child call's result says it (spec 2026-10-11 §4.2).
        result.text = f"Ran narrowed by {read.narrowed_by}.\n{result.text}"
    return result


@agent.tool_defn()
async def approved_turn_tool(call: str, name: str, args: dict[str, Any], queue: str) -> ToolResult:
    """An outward plugin or http_request call, run once a person approved it, at most once."""
    await _approved(call)
    # Per call first (#4152): the run-wide id alone stays False in a run that made a
    # pinned call before #2937, whatever code this call is made on.
    if _pinned_call_patched(call) or workflow.patched(FLOW_HOST_QUEUE_PATCH):
        # The replica that tiered it may have gone while it waited (#2937): ask again. Only
        # the queue is taken: a tier raised since is the `turn:` activity's to refuse,
        # which checks the call again when it runs. A tool no longer offered at all (its
        # plugin or setting turned off while it waited) is refused here (#3420).
        try:
            queue = await _turn_queue(name, args)
        except ValueError as err:
            raise ToolFailedError(
                f"{name} was not run: it is no longer offered since it was approved ({err})."
            ) from None
        except ToolFailedError as err:
            # The approval is spent either way: say the next call is asked again (#3003).
            raise ToolFailedError(
                f"{name} was not run: {err} The new call needs approving again."
            ) from None
    return await _call_tool(
        call,
        name,
        args,
        attempts=1,
        activity=f"{TURN_TOOL_PREFIX}{name}",
        queue=queue,
        approved=True,
    )


async def _turn_tier(name: str, args: dict[str, Any]) -> dict[str, Any]:
    """The agent's `turn_tool_tier` answer for a call: its tier, and the queue of the
    replica a pinned server's call runs on. One no enabled plugin or setting offers is
    refused."""
    owner: StepOwner = workflow.instance()
    heartbeat: timedelta | None = _agent_heartbeat()
    try:
        while True:
            try:
                tiered: dict[str, Any] = await workflow.execute_activity(
                    TURN_TOOL_TIER,
                    {"tool": name, "input": args},
                    task_queue=owner.tools_queue,
                    result_type=dict,
                    start_to_close_timeout=_TOOL_TIMEOUT,
                    heartbeat_timeout=heartbeat,
                    retry_policy=RetryPolicy(
                        maximum_attempts=3, non_retryable_error_types=_TOOL_REFUSALS
                    ),
                )
                return tiered
            except ActivityError as err:
                # Read-only, so asking again is safe (FLOW_BEATLESS_TIER_PATCH). Only the
                # last attempt's failure is known: earlier ones may have failed otherwise.
                if (
                    heartbeat is not None
                    and isinstance(err.cause, ActivityTimeoutError)
                    and err.cause.type == TimeoutType.HEARTBEAT
                    and workflow.patched(FLOW_BEATLESS_TIER_PATCH)
                ):
                    heartbeat = None
                    continue
                raise
    except ActivityError as err:
        if isinstance(err.cause, ApplicationError) and err.cause.type == "ToolError":
            raise ValueError(f"there is no tool {name!r}: {err.cause.message}") from None
        if isinstance(err.cause, ApplicationError):
            raise ToolFailedError(err.cause.message) from None
        raise


async def _turn_queue(name: str, args: dict[str, Any]) -> str:
    """The queue a turn tool's call runs on: a server whose state lives on one agent
    replica (http_request's saved bodies) names that replica's."""
    owner: StepOwner = workflow.instance()
    return str((await _turn_tier(name, args)).get("task_queue") or owner.tools_queue)


async def _turn_tool(name: str, args: dict[str, Any], runner: AgentWorkflowRunner) -> ToolResult:
    """A tool a durable turn has beside ScadBuddy's own (a remote plugin's,
    `scadbuddy_http__http_request`), named `<server>__<tool>` (agent/src/temporal/turnTools.ts).
    The agent tiers it from its input as the run's starter, and refuses one no enabled
    plugin or setting offers before anything is called."""
    owner: StepOwner = workflow.instance()
    tiered = await _turn_tier(name, args)
    tier = str(tiered.get("tier"))
    # A server whose state lives on one agent replica (http_request's saved bodies) names it.
    queue = str(tiered.get("task_queue") or owner.tools_queue)
    call_id = str(workflow.uuid4())
    if tier == "outward":
        result: ToolResult = await _gated(
            f"tool:{name}",
            runner,
            approved_turn_tool,
            call_id,
            call=call_id,
            name=name,
            args=args,
            queue=queue,
        )
        return result
    # Only a read is retried. Under `flow-access-2171` its tier in code (`declared`, e.g.
    # http_request's method) must be read too: a POST set to read is still a POST (#2171).
    # An agent that does not say `declared` counts as outward.
    retry_safe = tier == "read"
    if workflow.patched(FLOW_ACCESS_PATCH):
        retry_safe = retry_safe and tiered.get("declared") == "read"
    async with step(f"tool:{name}", call_id, outward=False):
        return await _call_tool(
            call_id,
            name,
            args,
            attempts=3 if retry_safe else 1,
            activity=f"{TURN_TOOL_PREFIX}{name}",
            queue=queue,
        )


async def _keyed(name: str) -> bool:
    """Whether the agent says every write `name` makes is keyed to the call (#6345). Any
    failure to say so is a no: the call then fails as it did before."""
    owner: StepOwner = workflow.instance()
    try:
        tiered: dict[str, Any] = await workflow.execute_activity(
            FLOW_TOOL_TIER,
            {"tool": name},
            task_queue=owner.tools_queue,
            result_type=dict,
            start_to_close_timeout=_TIER_TIMEOUT,
            retry_policy=RetryPolicy(maximum_attempts=3, non_retryable_error_types=_TOOL_REFUSALS),
        )
    except ActivityError:
        return False
    return tiered.get("keyed") is True


async def _live_tier(name: str, own: str | None) -> tuple[str, bool]:
    """The tool's tier as the agent resolves it now (`effectiveTool`: its definition,
    Settings' tiers, disabled tools), as its own turns do, and as its activity will check
    the call again when it runs, and whether a lost answer may be asked again. Under
    `flow-access-2171` the tier is taken as given, lowered or raised (#2171), and a retry
    is safe only when the code's tier (`declared`) is read too: a tool lowered to read is
    still the code it was. An agent that does not say `declared` counts as outward. Before
    the patch the answer only raised (a tool the run started with at a higher tier kept
    it), so the tier alone said. One the agent does not have, or will not say, is refused;
    nothing falls back to the tiers the run started with."""
    owner: StepOwner = workflow.instance()
    waits = list(UNREGISTERED_WAITS)
    while True:
        try:
            tiered: dict[str, Any] = await workflow.execute_activity(
                FLOW_TOOL_TIER,
                {"tool": name},
                task_queue=owner.tools_queue,
                result_type=dict,
                start_to_close_timeout=_TIER_TIMEOUT,
                retry_policy=RetryPolicy(
                    maximum_attempts=3, non_retryable_error_types=_TOOL_REFUSALS
                ),
            )
            break
        except ActivityError as err:
            cause = err.cause
            if isinstance(cause, ApplicationError) and cause.type == UNKNOWN_TOOL:
                if waits and workflow.patched(FLOW_UNREGISTERED_PATCH):
                    await workflow.sleep(waits.pop(0))
                    continue
                # The waits actually spent: none in a run recorded before the patch.
                spent = UNREGISTERED_WAITS[: len(UNREGISTERED_WAITS) - len(waits)]
                total = int(sum(w.total_seconds() for w in spent))
                over = f" (asked {len(spent) + 1} times over {total}s)" if spent else ""
                raise ValueError(f"there is no tool {name!r}: {cause.message}{over}") from None
            if isinstance(cause, ApplicationError) and cause.type in ("ToolError", "NotForFlows"):
                raise ValueError(f"there is no tool {name!r}: {cause.message}") from None
            if isinstance(cause, ApplicationError):
                raise ToolFailedError(cause.message) from None
            raise
    tier = tiered.get("tier")
    if tier not in RISK_TIERS:
        raise ToolFailedError(f"the agent gave no tier for {name}")
    if tiered.get("disabled") is True:
        raise ValueError(f"{name} is disabled in Settings > Tools & plugins")
    if workflow.patched(FLOW_ACCESS_PATCH):
        return str(tier), tier == "read" and tiered.get("declared") == "read"
    if own in RISK_TIERS and RISK_TIERS.index(own) > RISK_TIERS.index(tier):
        return own, own == "read"
    return str(tier), tier == "read"


async def _run_tool(name: str, args: dict[str, Any], runner: AgentWorkflowRunner) -> ToolResult:
    owner: StepOwner = workflow.instance()
    tier = owner.tool_tier(name)
    # Before #2320 an unknown name was refused here with no command: a run recorded then
    # replays without the patch marker and is refused again.
    if tier is None and TURN_TOOL_SEPARATOR in name and workflow.patched(FLOW_TURN_TOOLS_PATCH):
        return await _turn_tool(name, args, runner)
    retry_safe = tier == "read"
    if workflow.patched(FLOW_LIVE_TIERS_PATCH):
        tier, retry_safe = await _live_tier(name, tier)
    elif tier is None:
        raise ValueError(f"there is no tool {name!r}")
    call_id = str(workflow.uuid4())
    if tier == "outward":
        result: ToolResult = await _gated(
            f"tool:{name}",
            runner,
            approved_tool,
            call_id,
            grant=GrantCall("tool", name, args, lambda pinned: {"args": pinned}),
            call=call_id,
            name=name,
            args=args,
        )
        return result
    async with step(f"tool:{name}", call_id, outward=False):
        # Only a read is retried: a write that landed and then lost its answer would
        # land again, and so would an outward or write tool lowered to read (#2171).
        return await _call_tool(call_id, name, args, attempts=3 if retry_safe else 1)


@agent.tool_defn(inherently_safe=True)
async def tool(name: str, args: dict[str, Any]) -> str:
    """Call ScadBuddy's agent tool `name` with `args`, as the person or session that
    started this run; returns its text, each image it returned named as `[image <name>]`
    (`tool_result` gives the images themselves). `name` may also be a plugin's tool or
    `scadbuddy_http__http_request`, named `<server>__<tool>` as the assistant sees them.
    An outward tool (one that changes something outside ScadBuddy) waits for a person
    to approve it first."""
    owner: StepOwner = workflow.instance()
    return (await _run_tool(name, args, owner.runner)).text


@agent.tool_defn(inherently_safe=True)
async def tool_result(name: str, args: dict[str, Any]) -> ToolResult:
    """`tool`, answering `{"text": ..., "images": [...]}`: the images the tool returned,
    each an `Image` pointer kept with this run. An outward tool waits for approval."""
    owner: StepOwner = workflow.instance()
    return await _run_tool(name, args, owner.runner)


#: The agent's refusals of a session (`agent/src/temporal/flowSessions.ts`) and a turn
#: that ended in an error: final.
_TURN_REFUSALS = ["SessionRefused", "TurnFailed", "NotForFlows", "UnknownFlow"]
#: A turn may wait on its own approvals and questions; the wait heartbeats throughout.
_TURN_TIMEOUT = timedelta(days=7)
#: A turn's wait's activity id prefix: `turn-<fn>-<call id>`, which a Reset preview reads.
TURN_PREFIX = "turn-"
_FENCED = re.compile(r"^```(?:json)?\s*(.*?)\s*```$", re.DOTALL)


def turn_activity_id(fn: str, call_id: str) -> str:
    return f"{TURN_PREFIX}{fn}-{call_id}"


def _untrusted(text: str) -> dict[str, Any]:
    """A session tool's answer, out of the untrusted-data envelope the agent wraps it in
    (`agent/src/safety/untrusted.ts`)."""
    try:
        value: Any = json.loads(text)
        if isinstance(value, dict) and "untrusted_data" in value:
            value = value["untrusted_data"].get("content")
            if isinstance(value, str):
                value = json.loads(value)
    except ValueError:
        value = None
    if not isinstance(value, dict):
        raise ToolFailedError("the agent's answer names no session")
    return value


async def _check_session(session_id: str) -> None:
    """That this run may talk to `session_id`: a session its starter owns."""
    owner: StepOwner = workflow.instance()
    try:
        await workflow.execute_activity(
            "flow_session_check",
            {"session_id": session_id},
            task_queue=owner.tools_queue,
            result_type=dict,
            start_to_close_timeout=_TOOL_TIMEOUT,
            heartbeat_timeout=_agent_heartbeat(),
            retry_policy=RetryPolicy(non_retryable_error_types=_TURN_REFUSALS),
        )
    except ActivityError as err:
        if isinstance(err.cause, ApplicationError):
            raise ToolFailedError(err.cause.message) from None
        raise


async def _wait_turn(fn: str, call_id: str, session_id: str, turn_id: str) -> str:
    """The turn's last message, once it ended."""
    owner: StepOwner = workflow.instance()
    try:
        answer: dict[str, Any] = await workflow.execute_activity(
            "flow_session_turn",
            {"session_id": session_id, "turn_id": turn_id},
            activity_id=turn_activity_id(fn, call_id),
            task_queue=owner.tools_queue,
            result_type=dict,
            start_to_close_timeout=_TURN_TIMEOUT,
            heartbeat_timeout=_HEARTBEAT,
            retry_policy=RetryPolicy(non_retryable_error_types=_TURN_REFUSALS),
        )
    except ActivityError as err:
        if isinstance(err.cause, ApplicationError):
            raise ToolFailedError(err.cause.message) from None
        raise
    return str(answer["text"])


#: Keywords that hold a pattern: jsonschema compiles and runs each with `re`, with no length
#: rule and no deadline. No flow needs one in `result_schema`, so it is refused (#9049).
_PATTERN_KEYWORDS = ("pattern", "patternProperties", "propertyNames")
#: Keywords whose value maps names to schemas (or, for `dependentRequired` and
#: `dependencies`, to lists of names): the names are not keywords. Data values
#: (`const`, `enum`, `default`, `examples`) are walked too: a `$ref` can point into one, and
#: jsonschema then reads it as a schema.
_SCHEMA_MAPS = frozenset(
    {"properties", "$defs", "definitions", "dependentSchemas", "dependencies", "dependentRequired"}
)
#: The only `$ref` a result_schema may use: the root, or one entry of `$defs` or
#: `definitions`. A ref to any other place (a name map, a data value, another document) makes
#: jsonschema read what it finds there as a schema, which the walk did not check as one. No
#: `%`: `referencing` decodes it before it splits the pointer, so `%2F` would add a step.
_LOCAL_REF = re.compile(r"#(/(\$defs|definitions)/[^/%]+)?")
#: Keywords that resolve a reference at validation time, and cannot be bound to a local place.
_DYNAMIC_REFS = ("$dynamicRef", "$recursiveRef")


def _pattern_keyword(schema: Any) -> str | None:
    """The first keyword in ``schema`` that holds a pattern, or that can make jsonschema read
    an unchecked place as a schema; None when there is none. It walks with a stack, not with
    recursion, so a deeply nested schema cannot reach the recursion limit."""
    stack = [schema]
    while stack:
        node = stack.pop()
        if isinstance(node, list):
            stack.extend(node)
            continue
        if not isinstance(node, dict):
            continue
        for key, value in node.items():
            if key in _PATTERN_KEYWORDS:
                return str(key)
            if key == "format" and value == "regex":
                return "format: regex"
            if key in _DYNAMIC_REFS:
                return str(key)
            if key == "$ref" and not (isinstance(value, str) and _LOCAL_REF.fullmatch(value)):
                return "a $ref other than #, #/$defs/<name> or #/definitions/<name>"
            if key in _SCHEMA_MAPS and isinstance(value, dict):
                stack.extend(value.values())
            else:
                stack.append(value)
    return None


def _check_schema(schema: dict[str, Any]) -> None:
    # Behind a patch: a run from before replays its calls by the old rule.
    if workflow.patched(RESULT_PATTERNS_PATCH):
        # Before the metaschema check, whose `regex` format compiles each pattern with `re`.
        if (keyword := _pattern_keyword(schema)) is not None:
            raise ValueError(
                f"result_schema cannot use {keyword}: a session's answer is never checked "
                "against a pattern"
            )
        try:
            jsonschema.validators.validator_for(schema).check_schema(schema)
        except jsonschema.SchemaError as err:
            raise ValueError(f"result_schema is not a JSON Schema: {err.message}") from None
        except RecursionError:
            raise ValueError("result_schema is nested too deeply") from None
        return
    try:
        jsonschema.validators.validator_for(schema).check_schema(schema)
    except jsonschema.SchemaError as err:
        raise ValueError(f"result_schema is not a JSON Schema: {err.message}") from None


def _answer(text: str, schema: dict[str, Any] | None) -> Any:
    """The text, or with `schema` the JSON value it holds (a fenced block's included)."""
    if schema is None:
        return text
    fenced = _FENCED.match(text.strip())
    try:
        value = json.loads(fenced.group(1) if fenced else text)
    except ValueError:
        raise ValueError("the session's answer is not JSON") from None
    try:
        jsonschema.validators.validator_for(schema)(schema).validate(value)
    except jsonschema.ValidationError as err:
        raise ValueError(
            f"the session's answer does not match result_schema: {err.message}"
        ) from None
    except referencing.exceptions.Unresolvable as err:
        # A `$ref` it cannot resolve (remote refs are never fetched): `check_schema`
        # passes it, and only validating reaches the ref (#2278).
        raise ValueError(f"result_schema has a $ref that cannot be resolved: {err}") from None
    return value


def _prompt(prompt: str, skills: list[str], schema: dict[str, Any] | None) -> str:
    text = prompt
    if skills:
        text += "\n\nUse these ScadBuddy skills: " + ", ".join(skills) + "."
    if schema is not None:
        text += (
            "\n\nWhen you are done, answer with only a JSON value that matches this JSON "
            "Schema, and nothing else:\n" + json.dumps(schema)
        )
    return text


def _refs(images: list[Image]) -> dict[str, Any]:
    """Images as the `flow_image` references `sessions_start`/`sessions_send` take: the
    agent resolves each from this run's own images (`agent/src/tools/imageRefs.ts`)."""
    if not images:
        return {}
    return {"images": [{"kind": "flow_image", "name": image.name} for image in images]}


def _policy(grant: dict[str, Any] | None, on_outside: str) -> StepPolicy:
    """The step's record of the script's narrowing and `on_outside` (spec §4.3); a bad
    one is the script's error, before anything is sent."""
    try:
        return StepPolicy.model_validate({"grant": grant, "on_outside": on_outside})
    except ValidationError as err:
        raise ValueError(f"grant or on_outside: {err.errors()[0]['msg']}") from None


async def _start_session(
    prompt: str,
    skills: list[str],
    result_schema: dict[str, Any] | None,
    images: list[Image],
    policy: StepPolicy | None = None,
    browser: dict[str, Any] | None = None,
) -> Any:
    if result_schema is not None:
        _check_schema(result_schema)
    call_id = str(workflow.uuid4())
    async with step("agent", call_id, outward=False, policy=policy) as at:
        # Never retried: a lost answer would start a second session (Ruling 4's key is
        # not one a session start takes).
        body: dict[str, Any] = {"prompt": _prompt(prompt, skills, result_schema)}
        if browser is not None:
            body["browser"] = browser
        started = _untrusted(
            (await _call_tool(call_id, "sessions_start", body | _refs(images), attempts=1)).text
        )
        try:
            session_id, turn_id = str(started["session"]["id"]), str(started["turn_id"])
        except (KeyError, TypeError):
            raise ToolFailedError("the agent started no turn") from None
        await at.note_session(session_id)
        return _answer(await _wait_turn("agent", call_id, session_id, turn_id), result_schema)


async def _agent_session(
    prompt: str,
    skills: list[str],
    result_schema: dict[str, Any] | None,
    images: list[Image] | None = None,
    grant: dict[str, Any] | None = None,
    on_outside: str = "escalate",
    browser: dict[str, Any] | None = None,
) -> Any:
    """Start a durable agent session with `prompt`, as the person who started this run,
    and wait for its answer. `skills` names ScadBuddy skills for it to use (may be
    empty). With `result_schema` (a JSON Schema, or None) the answer is the JSON value
    it answered with, checked against the schema; without, its text. The schema cannot
    use `pattern`, `patternProperties`, `propertyNames`, `format: regex`, `$dynamicRef`,
    `$recursiveRef`, or a `$ref` other than `#`, `#/$defs/<name>` or `#/definitions/<name>`
    (ValueError).
    `images` (this run's, from `tool_result`) are sent with the prompt: the session sees
    them as images its user sent, never as text. The session's own outward calls wait for
    approval in its chat, unless the run's grant extends to its sessions and admits them. `grant`
    ({"rules": [...]}, the run grant's rule shape) narrows that for this session: a
    call must be admitted by both, so it can never widen it; None is the run grant as
    it is. `on_outside` ("escalate" or "deny") says what a call outside it does.
    `browser` ({"user_agent": str, "viewport": {"width": int, "height": int}, "locale":
    str}, every key optional) sets the browser the session's
    Playwright tools drive; the session keeps it for its life. The API refuses a value out
    of bounds, and the call then fails naming the field. None leaves the browser as it is."""
    policy = _policy(grant, on_outside)
    return await _start_session(prompt, skills, result_schema, images or [], policy, browser)


# `agent` is the harness's module here; the host function takes the name the script calls.
_agent_session.__name__ = _agent_session.__qualname__ = "agent"
agent_session = agent.tool_defn(inherently_safe=True)(_agent_session)


@agent.tool_defn(inherently_safe=True)
async def agent_with_images(
    prompt: str, skills: list[str], result_schema: dict[str, Any] | None, images: list[Image]
) -> Any:
    """Deprecated: call `agent(prompt, skills, result_schema, images)`, which takes
    `images` now (#2636). Kept so scripts registered before keep running."""
    return await _start_session(prompt, skills, result_schema, images)


async def _ask(
    session_id: str, message: str, images: list[Image], policy: StepPolicy | None = None
) -> str:
    call_id = str(workflow.uuid4())
    async with step("ask_session", call_id, outward=False, policy=policy) as at:
        await _check_session(session_id)
        await at.note_session(session_id)
        # Never retried: a lost answer would send the message twice.
        body: dict[str, Any] = {"session_id": session_id, "text": message} | _refs(images)
        sent = _untrusted((await _call_tool(call_id, "sessions_send", body, attempts=1)).text)
        if "turn_id" not in sent:
            raise ToolFailedError("the agent started no turn")
        return await _wait_turn("ask_session", call_id, session_id, str(sent["turn_id"]))


@agent.tool_defn(inherently_safe=True)
async def ask_session(
    session_id: str,
    message: str,
    images: list[Image] | None = None,
    grant: dict[str, Any] | None = None,
    on_outside: str = "escalate",
) -> str:
    """Send `message` to the durable agent session `session_id` (one the person who
    started this run owns) and wait for its answer's text. `images` (this run's, from
    `tool_result`) are sent with the message: the session sees them as images its user
    sent, never as text. `grant` and `on_outside` are as `agent`'s, for this turn."""
    policy = _policy(grant, on_outside)
    return await _ask(session_id, message, images or [], policy)


@agent.tool_defn(inherently_safe=True)
async def ask_session_with_images(session_id: str, message: str, images: list[Image]) -> str:
    """Deprecated: call `ask_session(session_id, message, images)`, which takes `images`
    now (#2636). Kept so scripts registered before keep running."""
    return await _ask(session_id, message, images)


#: Registered with the harness plugin. The callbacks behind `wait_for_human` and `prompt`
#: and the `approved_*` gated bodies are never offered to a script.
FLOW_TOOLS: list[Any] = [
    sleep,
    wait_for_human,
    human_answer,
    human_answer_open,
    prompt,
    task_answer,
    render,
    save_output,
    queue_print,
    arrange,
    approved_print,
    approved_arrange,
    tool,
    tool_result,
    approved_tool,
    approved_turn_tool,
    agent_session,
    agent_with_images,
    ask_session,
    ask_session_with_images,
]
_INNER = (
    human_answer,
    human_answer_open,
    task_answer,
    approved_print,
    approved_arrange,
    approved_tool,
    approved_turn_tool,
)
SCRIPT_TOOLS: list[Any] = [t for t in FLOW_TOOLS if t not in _INNER]


def inputs_tool(schema: dict[str, Any]) -> Any:
    """`inputs()` for a flow with an inputs schema (#2483): the run's values, typed as
    the schema's `FlowInputs`. It reads the run's own message, so it records no step."""
    model = inputs_model(schema)

    async def _inputs() -> Any:
        """This run's inputs, as the flow's inputs.json declares them, defaults filled
        in. An input that is neither required nor has a default is None when the run
        was not given it."""
        owner: StepOwner = workflow.instance()
        return model.model_validate(owner.inputs or {})

    _inputs.__name__ = _inputs.__qualname__ = "inputs"
    _inputs.__annotations__ = {"return": model}
    return agent.tool_defn(inherently_safe=True)(_inputs)


class ModelChanged(BaseModel):
    """A template's new revision was committed."""

    kind: Literal["model.changed"]
    slug: str
    commit: str


class RenderFinished(BaseModel):
    """A render finished."""

    kind: Literal["render.finished"]
    slug: str
    job_id: str


class PrintFinished(BaseModel):
    """A print finished (#2665)."""

    kind: Literal["print.finished"]
    slug: str
    #: The print run that queued or started it.
    run_id: str
    #: What was printed: an output's id, or `library:<file id>`.
    output_id: str
    #: The registry printer it printed on, when its run named one.
    printer: str | None = None


class PrintFailed(BaseModel):
    """A print failed (#2665); a cancelled one fires nothing."""

    kind: Literal["print.failed"]
    slug: str
    run_id: str
    output_id: str
    printer: str | None = None


class BlockedSpool(BaseModel):
    """A spool a `spools` block waits for (#9889)."""

    slot_id: int
    #: The SB spool chosen for the slot, or None for a planned tray's colour.
    sb_number: int | None = None
    #: What to load: "S-12 Bambu Lab PLA Basic Red", or the planned tray's "PLA red".
    label: str
    #: Where the spool is stored, when it is on a shelf.
    storage_location: str | None = None
    #: The other printer whose tray holds it, when one does.
    loaded_in: str | None = None
    #: The nozzle side (`L` or `R`) whose AMS it must go into, when only one can feed it.
    side: str | None = None
    #: When the run first waited for it (ISO 8601).
    since: str | None = None
    #: The trays could not be read, so whether they hold it is not known.
    unread: bool = False


class PrintBlocked(BaseModel):
    """A native print run began to wait (#9889), with the facts of the moment it began."""

    kind: Literal["print.blocked"]
    #: The wait: `<run_id>:<n>`. A confirm of a plate clear names it.
    block_id: str
    run_id: str
    #: The template, as a print's events name it; None when the run's output is gone.
    slug: str | None = None
    #: The registry printer, when the run named one, and its name when the trigger fired.
    printer: str | None = None
    printer_name: str | None = None
    #: `plate_clear`, `spools`, `trays`, `printer_busy`, `supports` or `other`.
    reason: str
    #: The run's own text for the wait.
    detail: str
    #: Prints still to start.
    waiting: int
    #: For `spools`: the spools it waits for.
    spools: list[BlockedSpool] = Field(default_factory=list)
    #: When the wait began (ISO 8601).
    since: str


class PrintUnblocked(BaseModel):
    """A native print run's wait ended (#9889)."""

    kind: Literal["print.unblocked"]
    block_id: str
    run_id: str
    slug: str | None = None
    printer: str | None = None
    reason: str
    #: `answered`, `printer`, `stopped` or `other`.
    how: str | None = None


class OrderChanged(BaseModel):
    """An order's status changed (#4252, orders spec §7.1); re-read it with
    `tool("order_get", {"order_id": ...})`."""

    kind: Literal["order.changed"]
    order_id: str
    #: The status it changed to.
    status: str
    #: Its customer, read from the order when the trigger fired.
    customer_id: str


class OrderItemChanged(BaseModel):
    """A line item's status changed (#4252)."""

    kind: Literal["order_item.changed"]
    order_id: str
    item_id: str
    status: str
    #: The attempt recorded or accepted with this change, else None.
    attempt: int | None = None


class BusEvent(BaseModel):
    """The event of a kind `trigger()` has no typed class for: its `kind`, and every other
    fact the fire recorded, by name."""

    kind: str
    facts: dict[str, Any]


#: Every class `trigger()` returns.
TypedTriggerEvent = (
    ModelChanged
    | RenderFinished
    | PrintFinished
    | PrintFailed
    | OrderChanged
    | OrderItemChanged
    | PrintBlocked
    | PrintUnblocked
)

#: The class `trigger()` returns for each kind it types; `bus_event()` gives the event of
#: any other kind.
_TRIGGER_CLASSES: dict[str, type[TypedTriggerEvent]] = {
    "model.changed": ModelChanged,
    "print.finished": PrintFinished,
    "print.failed": PrintFailed,
    "order.changed": OrderChanged,
    "order_item.changed": OrderItemChanged,
    "render.finished": RenderFinished,
    "print.blocked": PrintBlocked,
    "print.unblocked": PrintUnblocked,
}


def typed_trigger_event(event: dict[str, Any] | None) -> TypedTriggerEvent | None:
    """The event as its typed class, or None when it has none (or there is no event)."""
    if event is None:
        return None
    cls = _TRIGGER_CLASSES.get(event.get("kind", ""))
    return None if cls is None else cls.model_validate(event)


def untyped_trigger_event(event: dict[str, Any] | None) -> BusEvent | None:
    """The event as a `BusEvent` when `trigger()` has no class for its kind, else None."""
    if event is None:
        return None
    kind = event.get("kind")
    if not isinstance(kind, str) or kind in _TRIGGER_CLASSES:
        return None
    return BusEvent(kind=kind, facts={k: v for k, v in event.items() if k != "kind"})


# `trigger()` (#2666): the event a trigger fired this run on, as the fire recorded it, or
# None. It reads the run's own message, so it records no step. Data only: who the run
# acts as, and its grant, are the trigger's record (spec 2026-10-11 §12.4).
@agent.tool_defn(inherently_safe=True)
async def trigger() -> (
    ModelChanged
    | RenderFinished
    | PrintFinished
    | PrintFailed
    | OrderChanged
    | OrderItemChanged
    | PrintBlocked
    | PrintUnblocked
    | None
):
    """The event that started this run, told apart by `kind`: a template changed
    (`commit`), a render finished (`job_id`), or a print finished or failed
    (`run_id`, `output_id`, `printer`), each with its template's `slug`; or an
    order's status changed (`order_id`, `status`, `customer_id`), or a line item's
    (`order_id`, `item_id`, `status`, `attempt`); or a print run began to wait
    (`print.blocked`: `block_id`, `run_id`, `slug`, `printer`, `printer_name`, `reason`,
    `detail`, `waiting`, `spools`, `since`) or stopped waiting (`print.unblocked`:
    `block_id`, `run_id`, `slug`, `printer`, `reason`, `how`). None for a run started by
    hand or on a schedule, and for an event of a kind with no class here (`bus_event()`
    returns that one)."""
    owner: StepOwner = workflow.instance()
    return typed_trigger_event(owner.trigger_event)


# `bus_event()`: the event a trigger fired this run on when `trigger()` has no typed class
# for its kind (`spool.changed`, for one), or None. It reads the run's own message and no
# registry, so it records no step.
@agent.tool_defn(inherently_safe=True)
async def bus_event() -> BusEvent | None:
    """The event that started this run, when its kind is not one `trigger()` types:
    `kind`, and `facts`, a dict of every other fact the event carries (`spool.changed`:
    `spool_id`, `event_id`, `event_kind`). None for a run started by hand or on a
    schedule, and for an event `trigger()` returns."""
    owner: StepOwner = workflow.instance()
    return untyped_trigger_event(owner.trigger_event)


#: Every host function a script of a flow without inputs may call, as the type check and
#: the editor see them.
HOST_FUNCTIONS: list[Any] = [*SCRIPT_TOOLS, trigger, bus_event]
#: The name of every host function a script may call on this build, `inputs()` included
#: (#4146): what the API stamps on a run it starts (`FlowStart.host_functions`), and what
#: the ``projects`` worker says it serves (`registered.RegisteredActivities`).
HOST_FUNCTION_NAMES: frozenset[str] = frozenset([*(fn.__name__ for fn in HOST_FUNCTIONS), "inputs"])


def run_flow_tool(inputs_schema: dict[str, Any] | None = None) -> Any:
    """The Code Mode tool over the host functions a script may call (`trigger()` and
    `bus_event()` among them), and `inputs()` when the flow declares inputs.

    One tool per inputs schema, made once per process and shared by every run (#7066).
    The harness renders the stubs and builds a pydantic adapter per parameter when it
    makes the tool; in the workflow sandbox that took 20 ms per run, and 0.3 s on a
    loaded host, of the 2 s the deadlock detector gives an activation. The tool holds
    nothing of a run: each host function reads the run's runner, inputs and event from
    the running workflow (`StepOwner`). `warm_sandbox` makes the one without inputs
    before the worker polls."""
    key = None if inputs_schema is None else json.dumps(inputs_schema, sort_keys=True)
    return _flow_tool(key)


@functools.lru_cache(maxsize=64)
def _flow_tool(inputs_schema: str | None) -> Any:
    tools = list(HOST_FUNCTIONS)
    if inputs_schema is not None:
        tools.append(inputs_tool(json.loads(inputs_schema)))
    return agent.code_mode_tool(tools, name="run_flow")
