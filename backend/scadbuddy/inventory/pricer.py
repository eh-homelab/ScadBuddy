"""A request's door to Go's costing (#9301): `Pricer` asks ``inventory.Cost`` through
`InventoryCore` from the thread a read runs on, for use queries (`Pricer.__call__`, the
order costs and the spool values), for offers' newest price points (`Pricer.newest`, the
spool page and the Bambuddy sync), for invoice lines' unit costs (`Pricer.line_costs`, the
spool page), for order items' parts from their moves (`Pricer.moved`, job cost) and for
what parts would cost now (`Pricer.parts_unit_costs`, the unit cost history). A request
waits on Go out of reach once, and every `Pricer` of the process stops asking for
``GO_DOWN_MEMO`` after it."""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections.abc import Callable, Coroutine, Sequence
from datetime import timedelta
from decimal import Decimal
from typing import Any, Protocol
from uuid import UUID

from scadbuddy.core.problems import ApiError
from scadbuddy.inventory.core_client import (
    COST_READ_SCHEDULE_TO_CLOSE,
    CostAnswer,
    CostQuery,
    CostRefusedError,
    GoUnreachableError,
    LineCost,
    Moved,
    NewestPrice,
    PartsAnswer,
    PartsQuery,
    unavailable,
)

logger = logging.getLogger(__name__)

#: How long every `Pricer` of the process answers 503 at once, without asking Go, after a
#: call found Go out of reach; a call that Go answers ends it sooner.
GO_DOWN_MEMO = timedelta(seconds=30)


def clock() -> float:
    """The clock a read's deadline and ``GO_DOWN_MEMO`` are measured on, in seconds."""
    return time.monotonic()


class _GoDown:
    """When Go was last found out of reach, for every `Pricer` of the process."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._until: float | None = None

    def down(self) -> bool:
        with self._lock:
            if self._until is not None and clock() >= self._until:
                self._until = None
            return self._until is not None

    def mark(self) -> None:
        with self._lock:
            self._until = clock() + GO_DOWN_MEMO.total_seconds()

    def clear(self) -> None:
        with self._lock:
            self._until = None


_go_down = _GoDown()


def forget_go_down() -> None:
    """Forget that Go was found out of reach (for tests)."""
    _go_down.clear()


#: Offers' newest price points, in their order: called from the thread a read runs on.
NewestPrices = Callable[[Sequence[UUID]], Sequence[NewestPrice | None]]
#: Invoice lines' unit costs, in their order: called from the thread a read runs on.
LineCosts = Callable[[Sequence[UUID]], Sequence[LineCost | None]]
#: What each query's parts would cost now, in their order: called from the thread a read
#: runs on.
PartsUnitCosts = Callable[[Sequence[PartsQuery]], Sequence[PartsAnswer]]


class SpoolCosts(Protocol):
    """What a `Pricer` asks of Go (`InventoryCore`'s calls of ``inventory.Cost``)."""

    async def costs(
        self, queries: Sequence[CostQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[CostAnswer]: ...

    async def newest_prices(
        self, offer_ids: Sequence[UUID], *, schedule_to_close: timedelta | None = None
    ) -> list[NewestPrice | None]: ...

    async def line_costs(
        self, line_ids: Sequence[UUID], *, schedule_to_close: timedelta | None = None
    ) -> list[LineCost | None]: ...

    async def moved(
        self, order_item_ids: Sequence[str], *, schedule_to_close: timedelta | None = None
    ) -> list[Moved]: ...

    async def parts_unit_costs(
        self, queries: Sequence[PartsQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[PartsAnswer]: ...


class Pricer:
    """Go's answers to a request's use queries (``core.costs`` at
    ``COST_READ_SCHEDULE_TO_CLOSE``) and offers (`newest`), asked from the thread its read
    runs on: each call runs on the loop this is made on, and the thread waits for it. Made
    on that loop, once per request. After a call fails for any reason but Go refusing its
    queries (`CostRefusedError`), each later call raises 503 ``inventory_unavailable`` at
    once, so a request waits on Go out of reach once. After Go is unreachable
    (`GoUnreachableError`), every `Pricer` of the process does the same for ``GO_DOWN_MEMO``,
    or until a call Go answers; a call that timed out after it started (a plain 503) does not
    set that memo.
    The first failure `InventoryCore` does not log itself (it logs Go out of reach) is
    logged here, by its type, once, after ``unpriced``, what the failure leaves unpriced."""

    def __init__(
        self, core: SpoolCosts, unpriced: str = "the spools that printed are unpriced"
    ) -> None:
        self._core = core
        self._unpriced = unpriced
        self._loop = asyncio.get_running_loop()
        self._down = False
        self._logged = False
        self._newest: dict[UUID, NewestPrice | None] = {}
        self._offers_refused: CostRefusedError | None = None

    def __call__(
        self,
        queries: Sequence[CostQuery],
        schedule_to_close: timedelta = COST_READ_SCHEDULE_TO_CLOSE,
    ) -> list[CostAnswer]:
        asked = list(queries)
        return self._ask(lambda: self._core.costs(asked, schedule_to_close=schedule_to_close))

    def newest(self, offer_ids: Sequence[UUID]) -> list[NewestPrice | None]:
        """Each offer's newest price point (`InventoryCore.newest_prices`), in the order of
        ``offer_ids``, at ``COST_READ_SCHEDULE_TO_CLOSE``. An offer this `Pricer` was given
        an answer for is not asked again, so a request that reads its spools one at a time
        asks once for each offer. No ids ask nothing. After Go refuses offers
        (`CostRefusedError`, as a core that reads no ``offers`` does), each later call
        raises that refusal at once."""
        missing = [i for i in dict.fromkeys(offer_ids) if i not in self._newest]
        if missing:
            if self._offers_refused is not None:
                raise self._offers_refused
            try:
                answers = self._ask(
                    lambda: self._core.newest_prices(
                        missing, schedule_to_close=COST_READ_SCHEDULE_TO_CLOSE
                    )
                )
            except CostRefusedError as error:
                self._offers_refused = error
                raise
            self._newest.update(zip(missing, answers, strict=True))
        return [self._newest[i] for i in offer_ids]

    def line_costs(self, line_ids: Sequence[UUID]) -> list[LineCost | None]:
        """Each invoice line's unit cost (`InventoryCore.line_costs`), in the order of
        ``line_ids``, at ``COST_READ_SCHEDULE_TO_CLOSE``. No ids ask nothing."""
        if not line_ids:
            return []
        asked = list(line_ids)
        return self._ask(
            lambda: self._core.line_costs(asked, schedule_to_close=COST_READ_SCHEDULE_TO_CLOSE)
        )

    def moved(self, order_item_ids: Sequence[str]) -> list[Moved]:
        """Each order item's parts from its stock moves (`InventoryCore.moved`), in the order
        of ``order_item_ids``, at ``COST_READ_SCHEDULE_TO_CLOSE``. No ids ask nothing."""
        if not order_item_ids:
            return []
        asked = list(order_item_ids)
        return self._ask(
            lambda: self._core.moved(asked, schedule_to_close=COST_READ_SCHEDULE_TO_CLOSE)
        )

    def parts_unit_costs(self, queries: Sequence[PartsQuery]) -> list[PartsAnswer]:
        """What one unit of each query's parts would cost now
        (`InventoryCore.parts_unit_costs`), in their order, at
        ``COST_READ_SCHEDULE_TO_CLOSE``. No queries ask nothing. Go refusing a take
        (`CostBadQuantityError`) does not stop the request's later calls."""
        if not queries:
            return []
        asked = list(queries)
        return self._ask(
            lambda: self._core.parts_unit_costs(
                asked, schedule_to_close=COST_READ_SCHEDULE_TO_CLOSE
            )
        )

    def _ask[T](self, call: Callable[[], Coroutine[Any, Any, T]]) -> T:
        if self._down or _go_down.down():
            raise unavailable("ScadBuddy's costing service did not answer. Try again.")
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            pass
        else:
            # Waiting here would block the loop the call needs.
            raise RuntimeError("a spool pricer is called on the event loop")
        try:
            answer = asyncio.run_coroutine_threadsafe(call(), self._loop).result()
        except CostRefusedError as error:
            self._log(error)
            raise
        except Exception as error:
            self._down = True
            if isinstance(error, GoUnreachableError):
                _go_down.mark()
            else:
                self._log(error)
            raise
        _go_down.clear()
        return answer

    def _log(self, error: Exception) -> None:
        if not self._logged:
            self._logged = True
            logger.warning("%s: %s: %s", self._unpriced, type(error).__name__, error)


def spool_pricer(
    core: SpoolCosts, unpriced: str = "the spools that printed are unpriced"
) -> Pricer:
    """A `Pricer` over ``core``, for one request. Made on the event loop."""
    return Pricer(core, unpriced)


def newest_by_offer(
    prices: NewestPrices | None, offer_ids: Sequence[UUID]
) -> dict[UUID, NewestPrice | None] | None:
    """Each offer's newest price point by id, from one ``prices`` call; ``None`` when there is
    no ``prices`` or the call fails (an answer of another length counts as a failure). No
    ids ask nothing and answer ``{}``. Go out of reach or a refusal is logged where it
    happens (`InventoryCore`, the `Pricer`); any other exception is logged here."""
    ids = list(dict.fromkeys(offer_ids))
    if not ids:
        return {}
    if prices is None:
        return None
    try:
        answers = list(prices(ids))
    except (ApiError, CostRefusedError):
        return None
    except Exception:
        logger.exception("the newest price points could not be read")
        return None
    return dict(zip(ids, answers, strict=True)) if len(answers) == len(ids) else None


def line_unit_cost(costs: LineCosts | None, line_id: UUID) -> Decimal | None:
    """The invoice line's unit cost from one ``costs`` call; ``None`` when there is no
    ``costs``, no such line, or the call fails. Go out of reach or a refusal is logged where
    it happens (`InventoryCore`, the `Pricer`); any other exception is logged here."""
    if costs is None:
        return None
    try:
        answers = list(costs([line_id]))
    except (ApiError, CostRefusedError):
        return None
    except Exception:
        logger.exception("the invoice line's unit cost could not be read")
        return None
    return answers[0].unit_cost if len(answers) == 1 and answers[0] is not None else None
