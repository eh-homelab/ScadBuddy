"""Tasks (#7364): the typed questions flows ask, and their answers.

An answer is checked here against the task's schema, then given to the run by an
operation (`flows/operations.py`): `task_answer` for a person's, `flow_agent_answer` for
an assistant session's or MCP token's that `flow_answerers` or the run's grant admits
(#7471). It reaches the operation sealed under the run's key, so it is in no history,
record or log in the clear.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import threading
import time
from collections.abc import Callable
from typing import Annotated, Any, Final, Literal

import psycopg
from fastapi import APIRouter, Header, Path, Query, Request, Response, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from starlette.requests import HTTPConnection

from scadbuddy.api.crud_agent_events import UUID_PATTERN
from scadbuddy.api.deps import SettingsStoreDep
from scadbuddy.api.flows import admission, agent_answer, answerer, unavailable
from scadbuddy.api.limits import RouteLimit
from scadbuddy.api.operations import (
    OPERATION_RESPONSES,
    IdempotencyKey,
    operation_answer,
    run_operation,
)
from scadbuddy.auth.component import AuthComponent, AuthDep, CallerDep
from scadbuddy.auth.device_assertion import (
    DEVICE_ASSERTION_HEADER,
    DEVICE_SCOPE_KEY,
    ROUTE_ANSWER,
    DeviceAnswerer,
    check_with_keys,
)
from scadbuddy.auth.models import Anonymous, Caller
from scadbuddy.codes.parse import parse_code
from scadbuddy.core.authorship import browser_principal, by_a_person, current_author
from scadbuddy.core.events import TASK_PLACE_CHAR, TASK_PLACE_MAX
from scadbuddy.core.problems import PROBLEM_MEDIA_TYPE, ApiError
from scadbuddy.flows.answerers import BY_SETTING, answerer_of
from scadbuddy.flows.component import Flows, FlowsDep
from scadbuddy.flows.operations import (
    AGENT_ANSWER,
    TASK_ANSWER,
    TASK_NOT_OPEN,
    seal_answer,
    task_not_open,
)
from scadbuddy.operations.component import OperationsDep
from scadbuddy.tasks.component import TasksComponent, TasksDep
from scadbuddy.tasks.models import (
    MAX_BY_CHARS,
    MAX_JSON_BYTES,
    Task,
    TaskQuestion,
    TaskState,
    folded_place,
    json_fits,
)
from scadbuddy.tasks.store import TaskNotOpenError
from scadbuddy.tasks.validate import validate_answer
from scadbuddy.workflows.payload_codec import SubjectForgottenError

INVALID_ANSWER = "https://scadbuddy.dev/problems/tasks/invalid-answer"
MAX_TASKS: Final = 200
MAX_CODE_CHARS: Final = 40
#: An answer of `MAX_JSON_BYTES` with its characters escaped, and the body around it.
MAX_BODY_BYTES: Final = 128 * 1024

#: For ``main.py``'s `BodySizeGate`: refused before the body is parsed.
ANSWER_ROUTE_LIMIT: Final = RouteLimit(
    "POST",
    re.compile(r"^/api/v1/tasks/[^/]+/answer$"),
    MAX_BODY_BYTES,
    "a task's answer",
    "fixed, not a setting",
)

router = APIRouter(prefix="/tasks", tags=["tasks"])

#: A task's id is its prompt's call id, a lowercase UUID.
TaskIdPath = Annotated[str, Path(pattern=UUID_PATTERN)]


class TaskList(BaseModel):
    tasks: list[TaskQuestion]


class TaskView(Task):
    """A task, and for an agent's answer what admitted it (#7471): `setting`, or the id of
    the run's grant."""

    admitted_by: str | None = None


class TaskAnswerBody(BaseModel):
    """An answer to a task: a person's, or an admitted assistant's (#7471)."""

    #: The answer, by the schema's property names. At most 16 KiB of JSON.
    answer: dict[str, Any]


class TaskAnswered(BaseModel):
    """What the operation stores, and a follow of its 202 answers: never the answer."""

    run_id: str
    task_id: str
    outcome: Literal["answered"]


async def _found(tasks: TasksComponent, task_id: str) -> Task:
    task = await asyncio.to_thread(tasks.store.get, task_id)
    if task is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such task.")
    return task


@router.get("", summary="List tasks")
def list_tasks(
    tasks: TasksDep,
    caller: CallerDep,
    state: TaskState = "open",
    place: Annotated[
        str | None,
        Query(min_length=1, max_length=TASK_PLACE_MAX, pattern=rf"^{TASK_PLACE_CHAR}+$"),
    ] = None,
    code: Annotated[
        str | None,
        Query(max_length=MAX_CODE_CHARS, description="A scanned code, in any case, such as `l-7`."),
    ] = None,
    assignee: Annotated[Literal["me"] | None, Query()] = None,
    notify: Annotated[
        bool | None,
        Query(description="Only the notices (`true`) or only the other tasks (`false`)."),
    ] = None,
    limit: Annotated[int, Query(ge=1, le=MAX_TASKS)] = 100,
) -> TaskList:
    """The tasks in ``state``, at ``place`` when it is given, oldest first. Without their
    answers: ``GET /tasks/{id}`` has one task's own. With ``code``, the open tasks that
    expect that code or its kind (422 for text that is no code). With ``assignee=me``,
    the tasks for the signed-in person. With ``notify=true``, the notices only: the tasks a
    flow opened with `notify` (#9889). The assistant's entries (#9275) are a person's
    only: an agent or a token gets the flows' tasks alone."""
    parsed = None
    if code is not None:
        parsed = parse_code(code)
        if parsed is None:
            raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, "That is not a code.")
    return TaskList(
        tasks=tasks.store.list(
            state=state,
            # A task opened before #8062 kept its place as it was given (`l7`).
            places=None if place is None else (place, folded_place(place)),
            code=parsed,
            assignee=browser_principal()[:MAX_BY_CHARS] if assignee == "me" else None,
            limit=limit,
            flows_only=not _a_person(caller),
            notify=notify,
        )
    )


@router.get(
    "/{task_id}",
    responses={status.HTTP_404_NOT_FOUND: {"description": "No such task"}},
    summary="Get a task",
)
async def get_task(
    task_id: TaskIdPath, tasks: TasksDep, flows: FlowsDep, caller: CallerDep
) -> TaskView:
    # The answer and who gave it too, for every caller of an `api` route
    # (`auth/routes.py`). A flow's task is not a person's alone: an agent answers only when
    # the setting `flow_answerers` or the run's grant admits it (`api/flows.py` `answerer`
    # and `admit`, #7471). An assistant's entry (#9275) is a person's: any other caller
    # gets a 404, as the agent shows an agent only its own sessions' entries.
    view = await _view(tasks, flows, task_id)
    if view.source == "pending_input" and not _a_person(caller):
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such task.")
    return view


def _a_person(caller: Caller) -> bool:
    """Whether the request is a person's (`api/flows.py` `answerer`'s rule), never raising."""
    found = answerer_of(caller, current_author(), person=by_a_person())
    return found is not None and found.kind == "person"


async def _view(tasks: TasksComponent, flows: Flows, task_id: str) -> TaskView:
    """The task, with what admitted an agent's answer from its decision's row."""
    task = await _found(tasks, task_id)
    view = TaskView.model_validate(task.model_dump(by_alias=True))
    if (
        task.run_id is not None
        and task.answered_by is not None
        and task.answered_by.startswith(("session:", "token:"))
    ):
        answers = [
            d
            for d in await flows.store.answers_of_call(task.run_id, task.id)
            if d.responder == task.answered_by
        ]
        view.admitted_by = answers[-1].admitted_by if answers else None
    return view


#: Core's assertion that a paired phone answers as its owner (#8574). Not a client's to
#: send: only a process holding the KEK can make one.
DeviceAssertion = Annotated[
    str | None, Header(alias=DEVICE_ASSERTION_HEADER, include_in_schema=False)
]


def device_answerer(
    auth: AuthComponent,
    connection: HTTPConnection,
    caller: Caller,
    header: str | None,
    route: str,
    task_id: str,
) -> DeviceAnswerer | None:
    """The paired device a request answers through: only for a request with no credential
    of its own (core forwards none), and a valid assertion for this task and ``route`` (the
    serving route's label, `auth/device_assertion.py`), under the current KEK or the previous
    one (#8626). An assertion the auth check admitted (`DEVICE_SCOPE_KEY`) is taken as it
    admitted it. Anything else answers as it would without the header."""
    admitted = connection.scope.get(DEVICE_SCOPE_KEY)
    if admitted is not None and admitted[0] == route and admitted[1] == task_id:
        answerer: DeviceAnswerer = admitted[2]
        return answerer
    if header is None:
        return None
    if not isinstance(caller, Anonymous):
        _refused(route, "not_anonymous")
        return None
    keys = auth.device_assertion_keys()
    if not keys:
        _refused(route, "no_key")
        return None
    checked = check_with_keys(keys, header, route, task_id, time.time())
    if isinstance(checked, str):
        _refused(route, checked)
        return None
    return checked


logger = logging.getLogger(__name__)

#: One refusal line per route and reason this often (#8850): any caller can send the header.
REFUSAL_LOG_INTERVAL: Final = 60.0


class RefusalLog:
    """The refusal lines, at most one per route and reason each `REFUSAL_LOG_INTERVAL`. A
    line counts the refusals it held back. A key whose interval ended with refusals held back
    and no refusal since is written at the next refusal of any key, so a burst followed by
    quiet on that key still logs its count. The keys are route labels and fixed reasons, so
    the map stays small."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._logged: dict[tuple[str, str], float] = {}
        self._held: dict[tuple[str, str], int] = {}

    def note(self, route: str, reason: str) -> None:
        key = (route, reason)
        now = self._clock()
        with self._lock:
            ended = [
                (other, count)
                for other, count in self._held.items()
                if other != key and now - self._logged[other] >= REFUSAL_LOG_INTERVAL
            ]
            for other, _ in ended:
                del self._held[other]
                self._logged[other] = now
            last = self._logged.get(key)
            if last is not None and now - last < REFUSAL_LOG_INTERVAL:
                self._held[key] = self._held.get(key, 0) + 1
                held = None
            else:
                self._logged[key] = now
                held = self._held.pop(key, 0)
        for (other_route, other_reason), count in ended:
            logger.warning(
                "%d more device assertions were refused on %s: %s since the last line",
                count,
                other_route,
                other_reason,
            )
        if held is None:
            return
        if held:
            logger.warning(
                "a device assertion was refused on %s: %s (%d more since the last line)",
                route,
                reason,
                held,
            )
        else:
            logger.warning("a device assertion was refused on %s: %s", route, reason)


REFUSALS = RefusalLog()


def _refused(route: str, reason: str) -> None:
    """A device assertion that answers as no device (#8792): the route and why, never the
    header, a task id or an owner."""
    REFUSALS.note(route, reason)


def _fits(answer: dict[str, Any]) -> bool:
    try:
        return json_fits(answer)
    except RecursionError:
        return False


async def _answer_pending(
    tasks: TasksComponent,
    flows: Flows,
    task: Task,
    answer: dict[str, Any],
    person: bool,
    device: DeviceAnswerer | None,
) -> TaskView:
    """A task of an entry the assistant parked on a person (#9275): only a person answers it,
    as the assistant panel's respond does. The answer is checked against the task's schema and
    kept on the task; the agent takes it from there (core's area `pending-tasks`) and gives it
    to the entry through its one respond path, which checks it again. The task stays
    `answered` once the entry takes it, and is cancelled when the entry refuses it."""
    if not person:
        raise ApiError(
            status.HTTP_403_FORBIDDEN,
            "Only a person answers the assistant's approvals and questions.",
        )
    if task.state != "open" and task.state != "answered":
        raise task_not_open(task.state)
    problems = await asyncio.to_thread(validate_answer, task.schema_, answer)
    if problems:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "The answer does not fit the question.",
            type_=INVALID_ANSWER,
            problems=[problem.model_dump() for problem in problems],
        )
    owner = browser_principal() if device is None else device.owner
    # A device paired with auth off is the anonymous browser user's (core's devices answerer).
    responder = "browser" if owner == "anonymous" else owner
    by = browser_principal() if device is None else device.by
    try:
        await asyncio.to_thread(
            tasks.store.answer_pending,
            task.id,
            answer,
            by[:MAX_BY_CHARS],
            responder[:MAX_BY_CHARS],
        )
    except KeyError:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such task.") from None
    except TaskNotOpenError as error:
        raise task_not_open(error.state) from None
    return await _view(tasks, flows, task.id)


@router.post(
    "/{task_id}/answer",
    response_model=TaskView,
    responses={
        **OPERATION_RESPONSES,
        status.HTTP_404_NOT_FOUND: {"description": "No such task"},
        status.HTTP_409_CONFLICT: {
            "content": {PROBLEM_MEDIA_TYPE: {}},
            "description": f"`{TASK_NOT_OPEN}`, with the task's `state`, which may still be"
            " `open` for a moment; or the run ended or no longer waits for this answer. Read"
            " the task again",
        },
        status.HTTP_413_CONTENT_TOO_LARGE: {
            "description": f"The answer is more than {MAX_JSON_BYTES} bytes of JSON"
        },
        status.HTTP_422_UNPROCESSABLE_CONTENT: {
            "content": {PROBLEM_MEDIA_TYPE: {}},
            "description": f"`{INVALID_ANSWER}`, with `problems` (`field` and `message`): the"
            " answer does not fit the task's schema, and the task is still open",
        },
    },
    summary="Answer a task",
)
async def answer_task(
    task_id: TaskIdPath,
    body: TaskAnswerBody,
    response: Response,
    ops: OperationsDep,
    flows: FlowsDep,
    tasks: TasksDep,
    settings: SettingsStoreDep,
    caller: CallerDep,
    auth: AuthDep,
    request: Request,
    idempotency_key: IdempotencyKey = None,
    device_assertion: DeviceAssertion = None,
) -> TaskView | JSONResponse:
    """Check the answer against the task's schema and give it to the run. The same request
    again returns the task as it stands. A 202's operation says only that it was answered:
    read the task itself at ``GET /tasks/{id}``. Read it again after a 409 too. A 409
    ``not-open`` has the task's own ``state``, which is ``open`` for a moment when the run
    has another answer that is not marked yet. A person answers; an assistant session or
    MCP token only when the setting ``flow_answerers`` or the run's approved grant names it and the
    question is not for people only (#7471). The task read says which (``admitted_by``). A
    paired phone answers through core as its owner (#8574), recorded as ``<owner> via device
    <id>``."""
    found = answerer(caller)
    device = device_answerer(auth, request, caller, device_assertion, ROUTE_ANSWER, task_id)
    answer = body.answer
    # First: nothing below walks an answer that is too large.
    if not _fits(answer):
        raise ApiError(
            status.HTTP_413_CONTENT_TOO_LARGE,
            f"An answer is at most {MAX_JSON_BYTES} bytes of JSON.",
        )
    task = await _found(tasks, task_id)
    if task.source == "pending_input":
        return await _answer_pending(tasks, flows, task, answer, found.kind == "person", device)
    # A flow's task: the constraint `tasks_source_run` gives it a run.
    assert task.run_id is not None
    if flows.keys is None:
        raise unavailable()
    # The same text for the same answer, so a resend seals to the same bytes. ASCII, so
    # that any text can be sealed: what cannot be stored is refused below.
    text = json.dumps(answer, sort_keys=True, separators=(",", ":"))
    try:
        sealed = await seal_answer(flows.keys, task.run_id, text)
    except SubjectForgottenError:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such task.") from None
    except psycopg.errors.UndefinedTable:
        raise unavailable() from None

    person = found.kind == "person"
    # A task's id is its prompt's call id (`workflows/flow_tools.py` `_prompt_task`): the
    # parked entry's key.
    admitted_by, refusal = (
        (BY_SETTING, None)
        if person
        else await admission(found, settings, flows, task.run_id, task.id)
    )

    async def refuse() -> None:
        # Not for a repeat, which is its first answer however the task stands now.
        if refusal is not None:
            raise refusal
        if task.state != "open":
            raise task_not_open(task.state)
        problems = await asyncio.to_thread(validate_answer, task.schema_, answer)
        if not problems:
            problems = await asyncio.to_thread(
                tasks.store.answer_problems, task.id, task.schema_, answer
            )
        if problems:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "The answer does not fit the question.",
                type_=INVALID_ANSWER,
                problems=[problem.model_dump() for problem in problems],
            )

    try:
        result = await run_operation(
            ops,
            response,
            kind=ops.kinds[TASK_ANSWER if person else AGENT_ANSWER],
            subject=f"flow:{task.run_id}",
            request=(
                {
                    "run_id": task.run_id,
                    "task_id": task.id,
                    "answer_sealed": sealed,
                    "by": (browser_principal() if device is None else device.by)[:MAX_BY_CHARS],
                }
                if person
                else {
                    "run_id": task.run_id,
                    "task_id": task.id,
                    "answer_sealed": sealed,
                    **agent_answer(found, admitted_by),
                }
            ),
            idempotency_key=idempotency_key,
            before_start=refuse,
        )
    except ApiError as error:
        if error.type != TASK_NOT_OPEN:
            raise
        error.extensions["state"] = (await _found(tasks, task_id)).state
        raise
    answered = operation_answer(result, TaskAnswered)
    if isinstance(answered, JSONResponse):
        return answered
    return await _view(tasks, flows, task_id)
