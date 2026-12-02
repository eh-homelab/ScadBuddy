"""The API's client of scadbuddy-core's inventory (#6949 K1, design §6.1a). Go is the one
writer of the kind, item and stock tables, so the public routes only parse, then:

- read over Go's CRUD routes (`/api/v1/internal/crud/inventory/…`, caller `inventory`, a
  credential minted in this process), at ``SCADBUDDY_CORE_CRUD_URL`` (R-K1-4);
- write by starting Go's activity ``inventory.<Name>`` on the task queue
  ``SCADBUDDY_TEMPORAL_TASK_QUEUE_INVENTORY`` as a standalone activity (R-K1-24). Its id is
  ``inventory.<Name>:<key>`` (`activity_id`), and its input's ``key`` is the idempotency
  key, which is the operation's id and Go's ``crud_requests`` key. So a key sent again on
  another write starts another activity, and Go's ledger answers it 422
  idempotency-key-reused; it never attaches to the first write. The route waits for it up
  to ``wait`` seconds; then it answers 202 with the operation to follow
  (`api/inventory_operations.py`), and the activity runs on. A start of the same activity
  and key while it runs attaches (Use Existing); a start after it failed
  runs it again (Allow Duplicate Failed Only); a start after it succeeded reads its stored
  answer. Go's `crud_requests` row stops a second commit.

A problem Go answers passes through unchanged: its status, type, detail and ``code``, and
its other members; the API adds ``instance``. Go or Temporal out of reach is 503
``inventory_unavailable``; when a start fails, nothing was started, so the client may send
the same key again. Workflows that call Go (Task 16) run ``inventory.<Name>`` as a step
and do not use `InventoryCore.write`.

`InventoryCore.costs` (#9301, costing design §2) starts Go's read-only ``inventory.Cost``
with an id of its own per call, so it never attaches to another call's run, and waits for
its answers. The price-book import reads each group's cost per kg through it.
`InventoryCore.newest_prices` asks the same activity for offers' newest price points
(Go's ``costing.NewestPrices``): the spool page and the Bambuddy sync read them through it.
`InventoryCore.line_costs` (an invoice line's unit cost, the spool page), `moved` (an order
item's parts from its stock moves, job cost) and `parts_unit_costs` (what an order item's
parts would cost now, the unit cost history) ask it for Go's stock rule
(``costing/stock.go``)."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from typing import Any, Literal, Protocol
from urllib.parse import urlencode
from uuid import UUID, uuid4

import httpx
from fastapi import status
from pydantic import (
    BaseModel,
    Field,
    SerializerFunctionWrapHandler,
    field_serializer,
    model_serializer,
)
from temporalio.client import ActivityFailureError, Client
from temporalio.common import ActivityIDConflictPolicy, ActivityIDReusePolicy, RetryPolicy
from temporalio.exceptions import ActivityAlreadyStartedError, ApplicationError
from temporalio.exceptions import TimeoutError as ActivityTimeout
from temporalio.service import RPCError

from scadbuddy.auth.service_auth import ServiceAuth
from scadbuddy.core.problems import ApiError
from scadbuddy.crud.client import CrudClient, CrudRefusedError, CrudUnavailableError
from scadbuddy.crud.wire import PREFIX
from scadbuddy.inventory.problems import PROBLEMS
from scadbuddy.operations.store import OperationAccepted
from scadbuddy.orders.models import Actor

logger = logging.getLogger(__name__)

#: How long a public write waits for its activity before it answers 202 (R-K1-24).
WAIT = 15.0
#: How long a read retries Go out of reach before it answers 503. A person waits on it.
READ_BUDGET = 5.0
SCHEDULE_TO_CLOSE = timedelta(hours=24)
START_TO_CLOSE = timedelta(seconds=30)
RETRY_MAX_INTERVAL = timedelta(seconds=30)
#: ``inventory.Cost`` only reads, and a person or the price book waits on it.
COST_ACTIVITY = "inventory.Cost"
COST_START_TO_CLOSE = timedelta(seconds=10)
COST_SCHEDULE_TO_CLOSE = timedelta(seconds=30)
#: The deadline of an ``inventory.Cost`` call that an order read makes: the read falls back
#: without Go's answer after it, and a person waits on that read.
COST_READ_SCHEDULE_TO_CLOSE = timedelta(seconds=5)
#: The members of a problem that `ApiError` holds itself; Go's others are its extensions.
_OWN = frozenset({"type", "title", "status", "detail", "instance"})


class ActivityHandle(Protocol):
    async def result(self) -> Any: ...


class ActivityStarter(Protocol):
    """What `InventoryCore` uses of `temporalio.client.Client` (temporalio 1.36)."""

    async def start_activity(self, activity: str, arg: Any, **options: Any) -> Any: ...

    def get_activity_handle(self, activity_id: str) -> Any: ...


class CostQuery(BaseModel):
    """One group of spools to cost (Go's ``costing.Query``). With no ``method``, Go uses
    the setting ``price_book_spool_cost``. ``keep`` is the book's cost for the group: Go
    answers it unchanged when its own answer is less than ``costing.KeepTolerance`` per kg
    from it. Sent as a string, and left out when ``None``. ``grams`` makes it a use query:
    the grams one spool gave to a print, which Go prices as ``CostAnswer.cost``; it names
    one spool and no ``keep``. Both are sent as plain decimals (no exponent, no sign), the
    only form Go reads. ``type_ids`` with no ``spool_ids`` makes it a type query: the cost
    per kg of a price book row that only those spool types hold; it takes a ``keep`` and no
    ``grams``, and is left out when empty."""

    spool_ids: list[UUID] = Field(default_factory=list)
    type_ids: list[UUID] = Field(default_factory=list)
    method: Literal["average", "newest"] | None = None
    keep: Decimal | None = Field(default=None, ge=0)
    grams: Decimal | None = Field(default=None, ge=0)

    @field_serializer("keep", "grams")
    def _plain(self, value: Decimal | None) -> str | None:
        # ``ge=0`` lets ``-0`` through; ``abs`` drops its sign.
        return None if value is None else format(abs(value), "f")

    @model_serializer(mode="wrap")
    def _no_empty_types(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        out: dict[str, Any] = handler(self)
        if not self.type_ids:
            out.pop("type_ids", None)
        return out


class CostRefusedError(ApiError):
    """Go refused the call: an application error Go marked non-retryable (such as
    ``invalid_input``, ``item_not_found`` or ``wrong_counting``), not Go out of reach."""


class CostBadQuantityError(CostRefusedError):
    """Go refused a parts query: a take of a part is past what a stock move's amount holds,
    or names no quantity (``bad_quantity``, not retried)."""


class CostAnswer(BaseModel):
    """Go's ``costing.Answer``: ``cost_per_kg`` is ``None`` when no spool, type or default
    gives a cost. ``cost`` answers a use query (``CostQuery.grams``), in ``currency``;
    ``None`` for any other query and when ``cost_per_kg`` is ``None``."""

    cost_per_kg: Decimal | None
    currency: str
    method: str
    source: str
    priced: int
    cost: Decimal | None = None


class NewestPrice(BaseModel):
    """Go's ``costing.PricePoint``: an offer's newest price point (by date, then by when it
    was written, then by id, in any currency), its price per unit and, for an item with a
    spool type, per kg, both rounded once to 4 places, half to even."""

    offer_id: UUID
    id: UUID
    price: Decimal
    currency: str
    on_date: date
    source: str
    price_per_unit: Decimal
    price_per_kg: Decimal | None


class LineCost(BaseModel):
    """Go's ``costing.LineCost``: what one unit of an invoice line cost, its allocated cost
    over the units it received, in ``currency`` (the invoice's): ``unit_cost`` in major units
    to 4 places, half to even, and ``unit_cost_minor`` in minor units to 6 places."""

    line_id: UUID
    unit_cost: Decimal
    unit_cost_minor: Decimal
    currency: str


class Moved(BaseModel):
    """Go's ``costing.MovedParts``: an order item's parts from its ``use`` and ``return``
    moves, in ``currency`` (the shop's). ``cost_minor`` is exact, ``whole`` the same rounded
    to whole minor units; ``unknown`` is a use of unknown cost not given back, and ``open``
    any use not given back."""

    order_item_id: str
    cost_minor: Decimal
    whole: int
    unknown: bool
    open: bool
    currency: str


class PartUse(BaseModel):
    """``per_unit`` of the inventory item ``item_id`` in each unit an order item makes."""

    item_id: UUID
    per_unit: int


class PartsQuery(BaseModel):
    """An order item's parts (Go's ``costing.PartsQuery``), the units it makes and the
    currency it is sold in."""

    parts: list[PartUse]
    quantity: int
    currency: str


class PartsAnswer(BaseModel):
    """Go's ``costing.PartsAnswer``: one unit's parts at what a take of them would charge now,
    in minor units, and whether some of it is of unknown cost (the known share is kept).
    In a currency other than the shop's it is 0, and unknown when there are parts."""

    unit_cost_minor: Decimal
    unknown: bool


@dataclass(frozen=True)
class Done:
    """A write the activity answered: Go's public status (201 for a new row) and JSON."""

    body: Any
    status: int = status.HTTP_200_OK


def operation_key(by: Actor, idempotency_key: str | None) -> str:
    """The activity id: the request's ``Idempotency-Key`` scoped to who sent it, so two
    people's keys never meet; a request with none gets a key of its own."""
    if idempotency_key is None:
        return f"req:{uuid4()}"
    return f"{by.kind}:{by.principal or ''}:{idempotency_key}"


def activity_id(name: str, key: str) -> str:
    """The Temporal activity id of ``inventory.{name}`` for the operation ``key``."""
    return f"inventory.{name}:{key}"


class GoUnreachableError(ApiError):
    """503 ``inventory_unavailable`` where Go or Temporal could not be reached (the start or
    the wait failed to connect), not where a started run did not answer in time. The
    `Pricer` remembers only this for every request of the process."""


def unavailable(detail: str, *, unreachable: bool = False) -> ApiError:
    return (GoUnreachableError if unreachable else ApiError)(
        status.HTTP_503_SERVICE_UNAVAILABLE,
        detail,
        type_=PROBLEMS + "inventory_unavailable",
        code="inventory_unavailable",
    )


def passed_through(code: int, problem: Mapping[str, Any]) -> ApiError:
    """Go's problem as the API answers it: every member kept, ``instance`` added."""
    return ApiError(
        int(problem.get("status") or code),
        str(problem.get("detail", "")),
        title=problem.get("title"),
        type_=str(problem.get("type", "about:blank")),
        **{k: v for k, v in problem.items() if k not in _OWN},
    )


class InventoryCore:
    def __init__(
        self,
        *,
        url: str | None,
        temporal: Client | ActivityStarter,
        queue: str,
        auth: ServiceAuth,
        transport: httpx.AsyncBaseTransport | None = None,
        wait: float = WAIT,
        read_budget: float = READ_BUDGET,
    ) -> None:
        self._url = url
        self._temporal = temporal
        self._queue = queue
        self._wait = wait
        self._client = (
            None
            if url is None
            else CrudClient(
                url,
                "inventory",
                auth,
                transport=transport,
                unavailable_budget=read_budget,
            )
        )

    async def aclose(self) -> None:
        if self._client is not None:
            await self._client.aclose()

    async def read(self, path: str, *, params: Mapping[str, Any] | None = None) -> Any:
        """Go's JSON for ``GET {path}`` (a route under the inventory's CRUD prefix), with
        the query ``params`` that are not None (a bool as ``true``/``false``, a list as the
        parameter repeated once for each value)."""
        if self._client is None:
            raise unavailable("ScadBuddy's inventory service is not set up here.")
        query = {
            k: (
                [str(one) for one in v]
                if isinstance(v, list)
                else str(v).lower()
                if isinstance(v, bool)
                else str(v)
            )
            for k, v in (params or {}).items()
            if v is not None
        }
        target = f"{PREFIX}/inventory{path}" + (f"?{urlencode(query, doseq=True)}" if query else "")
        try:
            response = await self._client.request("GET", target)
        except CrudRefusedError as refused:
            raise passed_through(refused.status, refused.problem) from None
        except CrudUnavailableError as error:
            logger.warning("the inventory read %s failed: %s", path, error)
            raise unavailable("ScadBuddy's inventory service did not answer. Try again.") from None
        return response.json()

    async def write(
        self,
        name: str,
        *,
        key: str,
        by: Actor,
        subject: str,
        params: Mapping[str, str] | None = None,
        body: BaseModel | Mapping[str, Any] | None = None,
    ) -> Done | OperationAccepted:
        """Runs ``inventory.{name}`` for the operation ``key`` and answers it, or 202 when it takes
        longer than the wait. A model ``body`` goes as the fields the request set."""
        sent = (
            body.model_dump(mode="json", exclude_unset=True)
            if isinstance(body, BaseModel)
            else body
        )
        arg = {
            "key": key,
            "actor": by.model_dump(mode="json"),
            "params": dict(params or {}),
            "body": None if sent is None else dict(sent),
        }
        activity = f"inventory.{name}"
        started = activity_id(name, key)
        repeated = False
        try:
            handle = await self._temporal.start_activity(
                activity,
                arg,
                id=started,
                task_queue=self._queue,
                schedule_to_close_timeout=SCHEDULE_TO_CLOSE,
                start_to_close_timeout=START_TO_CLOSE,
                id_conflict_policy=ActivityIDConflictPolicy.USE_EXISTING,
                id_reuse_policy=ActivityIDReusePolicy.ALLOW_DUPLICATE_FAILED_ONLY,
                retry_policy=RetryPolicy(maximum_interval=RETRY_MAX_INTERVAL),
                summary=f"{name} {subject}",
            )
        except ActivityAlreadyStartedError:
            # It succeeded before: its stored answer is the answer.
            handle = self._temporal.get_activity_handle(started)
            repeated = True
        except (RPCError, RuntimeError, OSError) as error:
            logger.warning("could not start %s: %s", activity, error)
            raise unavailable(
                "ScadBuddy's background service did not answer. Nothing was changed; try again."
            ) from None
        try:
            # Not shielded: the wait's end stops only this poll of the result; the
            # activity runs on in the worker, and the 202's follow reads its record.
            answer = await asyncio.wait_for(handle.result(), self._wait)
        except (TimeoutError, RPCError):
            return OperationAccepted(
                id=key,
                kind=activity,
                subject=subject,
                status="running",
                created_at=datetime.now(UTC),
                repeated=repeated,
            )
        except ActivityFailureError as failed:
            # A bad actor, or a run Temporal ended (its 24 h passed): no answer to give.
            raise ApiError(
                status.HTTP_500_INTERNAL_SERVER_ERROR,
                f"the inventory activity failed: {failed.__cause__ or failed}",
                type_=PROBLEMS + "inventory_activity_failed",
                code="inventory_activity_failed",
            ) from None
        code = int(answer["status"])
        if code >= status.HTTP_400_BAD_REQUEST:
            raise passed_through(code, answer["body"] or {})
        return Done(answer["body"], code)

    async def costs(
        self, queries: Sequence[CostQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[CostAnswer]:
        """Go's answer for each of ``queries``, in their order. Go or Temporal out of reach,
        or no start and answer within ``schedule_to_close`` (``COST_SCHEDULE_TO_CLOSE`` by
        default), is 503 ``inventory_unavailable``; `GoUnreachableError` when it could not
        be reached, a plain `ApiError` when a started run timed out. Go's refusal of the queries is
        `CostRefusedError`."""
        arg = {"queries": [q.model_dump(mode="json", exclude_none=True) for q in queries]}
        answer = await self._cost(arg, f"cost {len(queries)} groups", schedule_to_close)
        answers = [CostAnswer.model_validate(a) for a in answer["answers"]]
        _same_length(answers, queries, "queries")
        return answers

    async def newest_prices(
        self, offer_ids: Sequence[UUID], *, schedule_to_close: timedelta | None = None
    ) -> list[NewestPrice | None]:
        """Each offer's newest price point, in the order of ``offer_ids``: ``None`` for an
        offer with none, or no such offer. No ids ask nothing. Go or Temporal out of reach
        and Go's refusal are as `costs`'s."""
        if not offer_ids:
            return []
        arg = {"queries": [], "offers": [str(i) for i in offer_ids]}
        summary = f"newest prices of {len(offer_ids)} offers"
        answer = await self._cost(arg, summary, schedule_to_close)
        prices = [
            None if p is None else NewestPrice.model_validate(p) for p in answer.get("prices") or []
        ]
        _same_length(prices, offer_ids, "offers")
        return prices

    async def line_costs(
        self, line_ids: Sequence[UUID], *, schedule_to_close: timedelta | None = None
    ) -> list[LineCost | None]:
        """Each invoice line's unit cost, in the order of ``line_ids``: ``None`` for no such
        line. No ids ask nothing. Go or Temporal out of reach and Go's refusal are as
        `costs`'s."""
        if not line_ids:
            return []
        arg = {"queries": [], "lines": [str(i) for i in line_ids]}
        answer = await self._cost(arg, f"unit cost of {len(line_ids)} lines", schedule_to_close)
        costs = [
            None if c is None else LineCost.model_validate(c)
            for c in answer.get("line_costs") or []
        ]
        _same_length(costs, line_ids, "lines")
        return costs

    async def moved(
        self, order_item_ids: Sequence[str], *, schedule_to_close: timedelta | None = None
    ) -> list[Moved]:
        """Each order item's parts from its stock moves, in the order of
        ``order_item_ids``. No ids ask nothing. Go or Temporal out of reach and Go's refusal
        are as `costs`'s."""
        if not order_item_ids:
            return []
        arg = {"queries": [], "order_items": list(order_item_ids)}
        summary = f"parts of {len(order_item_ids)} order items"
        answer = await self._cost(arg, summary, schedule_to_close)
        moved = [Moved.model_validate(m) for m in answer.get("moved") or []]
        _same_length(moved, order_item_ids, "order items")
        return moved

    async def parts_unit_costs(
        self, queries: Sequence[PartsQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[PartsAnswer]:
        """What one unit of each query's parts would cost now, in their order. No queries
        ask nothing. A take Go refuses is `CostBadQuantityError`; Go or Temporal out of reach
        and Go's other refusals are as `costs`'s."""
        if not queries:
            return []
        arg = {"queries": [], "parts": [q.model_dump(mode="json") for q in queries]}
        answer = await self._cost(arg, f"parts of {len(queries)} items", schedule_to_close)
        parts = [PartsAnswer.model_validate(p) for p in answer.get("parts") or []]
        _same_length(parts, queries, "parts queries")
        return parts

    async def _cost(self, arg: Any, summary: str, schedule_to_close: timedelta | None) -> Any:
        """``inventory.Cost``'s answer to ``arg``, from a run with an id of its own."""
        deadline = schedule_to_close or COST_SCHEDULE_TO_CLOSE

        async def run() -> Any:
            handle = await self._temporal.start_activity(
                COST_ACTIVITY,
                arg,
                id=f"{COST_ACTIVITY}:{uuid4()}",
                task_queue=self._queue,
                schedule_to_close_timeout=deadline,
                start_to_close_timeout=min(COST_START_TO_CLOSE, deadline),
                id_reuse_policy=ActivityIDReusePolicy.ALLOW_DUPLICATE,
                summary=summary,
            )
            return await handle.result()

        try:
            return await asyncio.wait_for(run(), deadline.total_seconds())
        except (RPCError, RuntimeError, OSError, TimeoutError) as error:
            logger.warning("%s did not answer: %s", COST_ACTIVITY, error)
            raise unavailable(
                "ScadBuddy's costing service did not answer. Try again.",
                unreachable=not isinstance(error, TimeoutError),
            ) from None
        except ActivityFailureError as failed:
            if isinstance(failed.__cause__, ActivityTimeout):
                logger.warning("%s timed out: %s", COST_ACTIVITY, failed.__cause__)
                raise unavailable(
                    "ScadBuddy's costing service did not answer. Try again."
                ) from None
            cause = failed.__cause__
            refused: type[ApiError] = ApiError
            if isinstance(cause, ApplicationError) and (
                cause.non_retryable or cause.type in ("invalid_input", "bad_quantity")
            ):
                # Go refused the call: no retry or later call of the request would answer it.
                refused = CostBadQuantityError if cause.type == "bad_quantity" else CostRefusedError
            raise refused(
                status.HTTP_500_INTERNAL_SERVER_ERROR,
                f"the inventory activity failed: {cause or failed}",
                type_=PROBLEMS + "inventory_activity_failed",
                code="inventory_activity_failed",
            ) from None


def _same_length(answers: Sequence[Any], asked: Sequence[Any], what: str) -> None:
    """Go answers once for each of ``asked``; any other count is a failed activity."""
    if len(answers) != len(asked):
        raise ApiError(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            f"{COST_ACTIVITY} gave {len(answers)} answers for {len(asked)} {what}",
            type_=PROBLEMS + "inventory_activity_failed",
            code="inventory_activity_failed",
        )
