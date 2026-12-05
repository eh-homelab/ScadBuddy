"""The projects worker's task routes (#7364): thin calls to the tasks component's
`TaskStore`, for `crud/tasks.py` `RemoteTasks`. The projects worker has no SQL (#5295).

Every write is natural (plan D5): sent again, it answers as it did the first time. A
refusal carries a ``reason`` the client turns back into its typed error. The routes are
plain ``def``, so the store's blocking pool runs in a thread. A task id is the harness's
call id and a run id a run's: both a lowercase UUID, refused with 422 otherwise.

Nothing here logs a task's schema, context or answer. A refusal never quotes an answer or
a context; a refused schema's problems name its parts.
"""

from __future__ import annotations

import re
from typing import Any, Literal

from fastapi import status
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ValidationError, field_validator

from scadbuddy.api.crud_agent_events import UUID_PATTERN
from scadbuddy.core.json_values import unstorable
from scadbuddy.core.problems import ApiError
from scadbuddy.crud.guard import crud_router
from scadbuddy.tasks.component import TasksDep
from scadbuddy.tasks.models import (
    MAX_BY_CHARS,
    MAX_JSON_BYTES,
    Task,
    TaskFields,
    TaskOpen,
    json_fits,
)
from scadbuddy.tasks.store import (
    BlockEndedError,
    RunBehindError,
    RunEndedError,
    RunNotFoundError,
    TaskNotOpenError,
    UnknownPrinterError,
)

#: `crud/tasks.py` repeats these.
RUN_NOT_FOUND = "run-not-found"
RUN_ENDED = "run-ended"
RUN_BEHIND = "run-behind"
BLOCK_ENDED = "block-ended"
TASK_NOT_FOUND = "task-not-found"
NOT_OPEN = "task-not-open"
#: Matched whole (`fullmatch`: a trailing newline fails).
_UUID = re.compile(UUID_PATTERN)

router = crud_router("projects")


class OpenWrite(TaskFields):
    """A `TaskOpen`, which the route checks by the rules ``widgets`` names."""

    run_id: str

    #: The rules of #8062: a schema's widget keys and the context's blocks. A worker from
    #: before #8062 sends no such key, and a prompt from before it (`PROMPT_WIDGETS_PATCH`)
    #: sends false: both are checked by the rules they were asked under.
    widgets: bool = False
    #: The run's execution that opens it.
    workflow_run_id: str | None = None


class CloseWrite(BaseModel):
    state: Literal["expired", "cancelled"]
    #: The run's execution whose own close it is; none closes only an open task.
    workflow_run_id: str | None = None


class AnswerWrite(BaseModel):
    answer: dict[str, Any]
    by: str | None
    #: The run's execution that took the answer.
    workflow_run_id: str
    #: The run's own mark, of the answer its script gets.
    final: bool = False

    @field_validator("answer", "by")
    @classmethod
    def _can_be_stored(cls, value: Any) -> Any:
        for bad in unstorable(value):
            raise ValueError(bad.message)
        return value

    @field_validator("answer")
    @classmethod
    def _answer_is_small(cls, value: dict[str, Any]) -> dict[str, Any]:
        if not json_fits(value):
            raise ValueError(f"the answer is more than {MAX_JSON_BYTES} bytes of JSON")
        return value

    @field_validator("by")
    @classmethod
    def _by_is_short(cls, value: str | None) -> str | None:
        if value is not None and len(value) > MAX_BY_CHARS:
            raise ValueError(f"the name is more than {MAX_BY_CHARS} characters")
        return value


def _uuid(what: str, value: str) -> str:
    if not _UUID.fullmatch(value):
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"A {what} is a lowercase UUID.",
            reason="not-a-uuid",
        )
    return value


def _not_open(state: str) -> ApiError:
    return ApiError(status.HTTP_409_CONFLICT, f"The task is {state}.", reason=NOT_OPEN, state=state)


def _behind() -> ApiError:
    """The row of an open run lags Temporal: the client sends the write again (#7364)."""
    return ApiError(
        status.HTTP_503_SERVICE_UNAVAILABLE,
        "The run's row does not know that execution yet.",
        reason=RUN_BEHIND,
    )


def _missing() -> ApiError:
    return ApiError(status.HTTP_404_NOT_FOUND, "No such task.", reason=TASK_NOT_FOUND)


@router.post("/tasks", name="crud_projects_open_task")
def open_task(body: OpenWrite, tasks: TasksDep) -> Task:
    """`TaskStore.open`: the same id again returns the stored row, whatever its run's
    state."""
    _uuid("task id", body.id)
    _uuid("run id", body.run_id)
    fields = body.model_dump(by_alias=True, exclude={"widgets", "workflow_run_id"})
    try:
        task = TaskOpen.model_validate(fields, context={"widgets": body.widgets})
    except ValidationError as error:
        # The shape a refused body has (`crud/guard.py`).
        raise RequestValidationError(
            [{**one, "loc": ("body", *one["loc"])} for one in error.errors(include_input=False)]
        ) from None
    try:
        return tasks.store.open(task, workflow_run_id=body.workflow_run_id)
    except RunNotFoundError:
        raise ApiError(status.HTTP_404_NOT_FOUND, "No such run.", reason=RUN_NOT_FOUND) from None
    except RunEndedError:
        raise ApiError(status.HTTP_409_CONFLICT, "The run has ended.", reason=RUN_ENDED) from None
    except BlockEndedError:
        raise ApiError(
            status.HTTP_409_CONFLICT, "The print block has ended.", reason=BLOCK_ENDED
        ) from None
    except UnknownPrinterError as error:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT, str(error), reason="unknown-printer"
        ) from None


@router.post("/tasks/{task_id}/close", name="crud_projects_close_task")
def close_task(task_id: str, body: CloseWrite, tasks: TasksDep) -> Task:
    """`TaskStore.close_or_current`. A task already in the asked state returns its row, so
    a retry after a lost answer is the same request; another state is 409
    ``task-not-open``."""
    _uuid("task id", task_id)
    try:
        held = tasks.store.close_or_current(
            task_id, body.state, workflow_run_id=body.workflow_run_id
        )
    except RunBehindError:
        raise _behind() from None
    if held is None:
        raise _missing()
    if held.state == body.state:
        return held
    raise _not_open(held.state)


@router.post("/tasks/{task_id}/answered", name="crud_projects_answer_task")
def answer_task(task_id: str, body: AnswerWrite, tasks: TasksDep) -> Task:
    """`TaskStore.mark_answered`, with its rules: the same answer again returns the row,
    and so does one of another execution. With ``final`` so do another answer, which it
    replaces, and an expired task; the row of an open run that lags Temporal is 503
    ``run-behind``."""
    _uuid("task id", task_id)
    try:
        return tasks.store.mark_answered(
            task_id, body.answer, body.by, body.workflow_run_id, final=body.final
        )
    except KeyError:
        raise _missing() from None
    except RunBehindError:
        raise _behind() from None
    except TaskNotOpenError as error:
        raise _not_open(error.state) from None
