"""A kind of operation (#1053): its check, its effect and how often the effect may run."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import uuid
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Coroutine,
    Iterable,
    Iterator,
    Sequence,
)
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import timedelta
from typing import TYPE_CHECKING, Any, Literal

from fastapi import status

from scadbuddy.core.problems import ApiError

if TYPE_CHECKING:
    from scadbuddy.core.components import Components, Core

#: Which worker runs a kind (§4.3): the one that holds what its effect needs.
Queue = Literal["bambuddy", "library", "projects"]
#: What a user checks when a kind's effect may have happened unrecorded, by queue.
WHERE: dict[Queue, str] = {
    "bambuddy": "Bambuddy",
    "library": "the model and its libraries",
    "projects": "the flow run",
}

#: The route's refusals: raises ``ApiError`` to refuse, writes nothing, and returns what
#: ``run`` needs (JSON).
CheckFn = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]
#: The effect: the request and what the check returned; returns the route's answer body.
RunFn = Callable[[dict[str, Any], dict[str, Any]], Coroutine[Any, Any, dict[str, Any]]]


@dataclass(frozen=True)
class OperationKind:
    name: str
    check: CheckFn
    #: Returns the route's answer model's ``model_dump(mode="json")``: a follow of a 202
    #: (`follow_command`) sends that stored result as it is, where the route validates
    #: it into its model (review #2836, #3038). `task_answer` (#7364) stores less: its
    #: task holds the answer, which no record holds, so its route reads the task.
    run: RunFn
    #: 1 unless Bambuddy dedupes the effect (§4.2: a repeat never repeats the effect).
    #: Above 1, a failure that may pass (`bambuddy/errors.py` `tried_again`) is retried too,
    #: not only a crash (#1144).
    run_attempts: int = 1
    queue: Queue = "bambuddy"
    #: How long one run may take; the workflow's ``RUN_TIMEOUT`` when None.
    run_timeout: timedelta | None = None
    #: How long all the run's attempts together may take, retries and their backoff
    #: included (Temporal's schedule-to-close), so a kind with a fixed time budget can
    #: still try again after a lost worker. No bound of its own when None.
    run_total: timedelta | None = None
    #: What to check before repeating an effect that may have happened ("Check
    #: Bambuddy ..."); its queue's ``WHERE`` when left empty, so never empty once made.
    where: str = ""
    #: Another kind, on its own queue, whose run goes first (#1060): the part of this
    #: kind's effect that needs what its queue's worker does not hold. Only when
    #: ``needs_prelude`` says the request needs it.
    prelude: str | None = None
    needs_prelude: Callable[[dict[str, Any]], bool] = lambda request: True
    #: Answer the route once the record is written, with the operation ``running``,
    #: instead of once the effect ended (#2462): for a fire-and-forget effect the caller
    #: follows anyway, which would otherwise ride out the command deadline every time.
    answers_running: bool = False
    #: Top-level request fields left out of the operation key (#4747): a value sealed
    #: with a random IV differs on every send, so a re-send could not find its record.
    #: The request must carry a keyed stand-in for it (a MAC) in its place.
    unkeyed: frozenset[str] = frozenset()

    def __post_init__(self) -> None:
        # Temporal reads `maximum_attempts=0` as unlimited (review #1063 fourth review 2).
        if self.run_attempts < 1:
            raise ValueError(f"{self.name!r}: run_attempts must be at least 1")
        if not self.where:
            object.__setattr__(self, "where", WHERE[self.queue])


#: Set by the check activity; true while its check waits on Bambuddy, and left true when
#: that wait is cut short, so a check out of time blames the right service.
CHECK_ON_BAMBUDDY: ContextVar[list[bool] | None] = ContextVar("check_on_bambuddy", default=None)


@asynccontextmanager
async def waiting_on_bambuddy() -> AsyncIterator[None]:
    """Wraps a check's Bambuddy calls: only a timeout inside one is Bambuddy's."""
    waiting = CHECK_ON_BAMBUDDY.get()
    if waiting is not None:
        waiting[0] = True
    try:
        yield
    except TimeoutError:
        raise
    except Exception:
        # Any exit but being cut short ends the wait (review #1063 third review 2). The
        # check's budget cuts it with a cancel, which leaves the flag set too.
        if waiting is not None:
            waiting[0] = False
        raise
    if waiting is not None:
        waiting[0] = False


#: A feature's kinds, built over the core and the components (`operations/component.py`).
KindsBuild = Callable[["Core", "Components"], Iterable[OperationKind]]
#: Where a feature exports its ``KindsBuild``: ``scadbuddy/<feature>/operations.py``.
KINDS_MODULE = "operations"
KINDS_ATTR = "OPERATION_KINDS"


class DuplicateKindError(ValueError):
    pass


def build_kinds(
    core: Core, components: Components, builds: Iterable[KindsBuild]
) -> dict[str, OperationKind]:
    """Every feature's kinds by name; a name claimed twice is refused, not shadowed."""
    kinds: dict[str, OperationKind] = {}
    for build in builds:
        for kind in build(core, components):
            if kind.name in kinds:
                raise DuplicateKindError(f"two operation kinds are named {kind.name!r}")
            kinds[kind.name] = kind
    return kinds


def operation_key(
    kind: str,
    subject: str,
    request: dict[str, Any],
    request_id: str,
    unkeyed: frozenset[str] = frozenset(),
) -> str:
    """The kind, its subject, the canonical body and the client's key (§4.2 step 1);
    without the kind's ``unkeyed`` fields, or a plan's default ``ids`` (`without_bb_ids`)."""
    keyed = {k: v for k, v in request.items() if k not in unkeyed} if unkeyed else request
    canonical = json.dumps(without_bb_ids(keyed), sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(f"{kind}\n{subject}\n{canonical}\n{request_id}".encode()).hexdigest()


def without_bb_ids(body: dict[str, Any]) -> dict[str, Any]:
    """``body`` without its ``filament_plan``'s ``ids`` when that is the default,
    ``"bb"``: the key of a body from before #6262 Task 7, which had no ``ids``, so a
    retry that spans the deploy joins its run (review I1). ``"sb"`` stays in the key. A
    body that holds its print request one level down (the preview slice's ``request``)
    is stripped there too (re-review M-d)."""
    inner = body.get("request")
    if isinstance(inner, dict):
        stripped = without_bb_ids(inner)
        if stripped is not inner:
            body = {**body, "request": stripped}
    plan = body.get("filament_plan")
    if not isinstance(plan, dict) or plan.get("ids") != "bb":
        return body
    return {**body, "filament_plan": {k: v for k, v in plan.items() if k != "ids"}}


class ThreadSteps:
    """How many of a run's ``to_thread_to_end`` steps are in their threads now."""

    def __init__(self) -> None:
        self.running = 0


#: The run's steps, set by the run's activity (`workflows/operation_activities.py`);
#: None outside one.
THREAD_STEPS: ContextVar[ThreadSteps | None] = ContextVar("thread_steps", default=None)
#: The operation a run belongs to (its workflow's id, the same on every attempt), set by
#: the run's activity; None outside one. A run's claim is keyed by it, so the same
#: operation's retry can take its own claim back.
OPERATION_RUN: ContextVar[str | None] = ContextVar("operation_run", default=None)
#: The attempt of the run in progress, counted from 1, set by the run's activity (#8734).
RUN_ATTEMPT: ContextVar[int] = ContextVar("run_attempt", default=1)
#: The earlier attempts of the run in progress that ended before their effect started, as
#: the run's last heartbeat recorded them (`before_the_effect`, #10661); set by the run's
#: activity.
RUN_STOPPED_SHORT: ContextVar[frozenset[int]] = ContextVar("run_stopped_short", default=frozenset())
#: What the run's attempts kept with `record` (#8734), as the run's last heartbeat carried
#: it; set by the run's activity, None outside one. The run's heartbeats carry it on.
RUN_RECORD: ContextVar[dict[str, Any] | None] = ContextVar("run_record", default=None)
#: Sends the run's heartbeat with the attempts given as stopped short, and the run's
#: record; set by the run's activity, None outside one.
RUN_HEARTBEAT: ContextVar[Callable[[list[int]], None] | None] = ContextVar(
    "run_heartbeat", default=None
)
#: The problem type of a run's attempt that refuses because an earlier attempt may have
#: made its effect where nothing records it (#8734).
UNCONFIRMED_PROBLEM = "https://scadbuddy.dev/problems/operation-unconfirmed"


class FinalApiError(ApiError):
    """An `ApiError` that no later attempt of the run tries, whatever
    `bambuddy.errors.tried_again` says of it: the effect may have happened where nothing
    records it, so another attempt could make it twice (#8734)."""

    @classmethod
    def of(cls, error: ApiError) -> FinalApiError:
        final = cls(
            error.status,
            error.detail,
            title=error.title,
            type_=error.type,
            headers=error.headers,
            **error.extensions,
        )
        final.upstream = error.upstream
        return final


def made_by(kind: str, request: dict[str, Any], *parts: object) -> str | None:
    """The key of what a run of ``kind`` makes for ``request`` (and ``parts``, one thing of
    several), the same on every attempt of one operation, so an attempt finds what an
    earlier one made (#8734). The request is in the key because a run that another
    operation's run calls shares that operation's id. None outside an operation."""
    operation = OPERATION_RUN.get()
    if operation is None:
        return None
    canonical = json.dumps(request, sort_keys=True, separators=(",", ":"))
    named = ":".join(str(part) for part in parts)
    return uuid.uuid5(uuid.NAMESPACE_URL, f"scadbuddy:{kind}:{operation}:{canonical}:{named}").hex


def first_attempt_only(detail: str) -> None:
    """Refuses an attempt after the first with `FinalApiError` 409: for an effect that
    nothing records, so a later attempt cannot tell whether the earlier one made it. An
    attempt goes on when every earlier one is recorded as ended in `before_the_effect`
    (#10661)."""
    attempt = RUN_ATTEMPT.get()
    if attempt > 1 and not set(range(1, attempt)) <= RUN_STOPPED_SHORT.get():
        raise FinalApiError(status.HTTP_409_CONFLICT, detail, type_=UNCONFIRMED_PROBLEM)


def stopped_short(details: Sequence[Any]) -> frozenset[int]:
    """The attempts a run's heartbeat details name as ended in `before_the_effect`."""
    if not details or not isinstance(details[0], list):
        return frozenset()
    return frozenset(a for a in details[0] if isinstance(a, int) and not isinstance(a, bool))


def run_record(details: Sequence[Any]) -> dict[str, Any]:
    """What a run's heartbeat details carry as the run's record (`record`)."""
    if len(details) < 2 or not isinstance(details[1], dict):
        return {}
    return dict(details[1])


def record(name: str, value: Any) -> None:
    """Keeps ``value`` (JSON) under ``name`` in the run's heartbeat, where a later attempt
    of the run reads it with `recorded` (#8734). An attempt whose process dies before the
    heartbeat is sent keeps nothing. Does nothing outside a run."""
    kept = RUN_RECORD.get()
    if kept is None:
        return
    kept[name] = value
    beat = RUN_HEARTBEAT.get()
    if beat is not None:
        beat(sorted(RUN_STOPPED_SHORT.get()))


def recorded(name: str) -> Any:
    """What an earlier attempt of the run kept under ``name`` with `record`, else None."""
    return (RUN_RECORD.get() or {}).get(name)


@contextmanager
def before_the_effect() -> Iterator[None]:
    """The steps of an attempt before its effect starts (#10661). An exception from them, a
    cancel included, records the attempt in the run's heartbeat with the earlier ones that
    stopped short, and Temporal gives the next attempt that last heartbeat's details (on a
    dev server of temporalio 1.38.0, an attempt that heartbeated and then raised: its
    next attempt read those details, with and without a heartbeat timeout). An attempt
    whose process dies records nothing, so the next one refuses in `first_attempt_only`."""
    try:
        yield
    except BaseException:
        beat = RUN_HEARTBEAT.get()
        if beat is not None:
            beat(sorted(RUN_STOPPED_SHORT.get() | {RUN_ATTEMPT.get()}))
        raise


async def to_thread_to_end[T](fn: Callable[[], T], landed: Callable[[T], None] | None = None) -> T:
    """``asyncio.to_thread``, except that a cancel raises only once the thread has
    returned: a thread cannot be stopped, so a lock held around this stays held for as
    long as the thread runs. Its effect (a commit, say) still lands, so it is counted
    in the run's ``THREAD_STEPS`` while it runs, and ``landed`` (its events, say) is
    called with what the thread returned, cancelled or not."""
    future = asyncio.ensure_future(asyncio.to_thread(fn))
    steps = THREAD_STEPS.get()
    if steps is not None:
        steps.running += 1

        def ended(_: object) -> None:
            steps.running -= 1

        future.add_done_callback(ended)
    try:
        result = await await_to_end(future)
    except asyncio.CancelledError:
        if landed is not None and not future.cancelled() and future.exception() is None:
            landed(future.result())
        raise
    if landed is not None:
        landed(result)
    return result


async def await_to_end[T](future: asyncio.Future[T]) -> T:
    """``future`` awaited to its end: a cancel raises only once ``future`` has ended
    (#5451, shared by :func:`to_thread_to_end` and the print dialog's slice start). A
    failure of ``future`` past the cancel is never logged as an unretrieved exception
    (``asyncio.shield`` retrieves it once its outer future is cancelled); the caller
    gets the cancel."""
    try:
        return await asyncio.shield(future)
    except asyncio.CancelledError:
        while not future.done():
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait({future})
        raise
