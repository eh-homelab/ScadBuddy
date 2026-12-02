"""A request's door to Go's costing (#9301): `Pricer` asks ``inventory.Cost`` through
`InventoryCore` from the thread a read runs on, for use queries (`Pricer.__call__`, the
order costs and the spool values) and for offers' newest price points (`Pricer.newest`, the
spool page and the Bambuddy sync). A request waits on Go out of reach once, and every
`Pricer` of the process stops asking for ``GO_DOWN_MEMO`` after it."""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from collections.abc import Callable, Coroutine, Sequence
from datetime import timedelta
from typing import Any, Protocol
from uuid import UUID

from scadbuddy.core.problems import ApiError
from scadbuddy.inventory.core_client import (
    COST_READ_SCHEDULE_TO_CLOSE,
    CostAnswer,
    CostQuery,
    CostRefusedError,
    GoUnreachableError,
    NewestPrice,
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


class SpoolCosts(Protocol):
    """What a `Pricer` asks of Go (`InventoryCore.costs` and `InventoryCore.newest_prices`)."""

    async def costs(
        self, queries: Sequence[CostQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[CostAnswer]: ...

    async def newest_prices(
        self, offer_ids: Sequence[UUID], *, schedule_to_close: timedelta | None = None
    ) -> list[NewestPrice | None]: ...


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
