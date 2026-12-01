"""The `price_book_import` activity (#9301, costing design §4 and §5): core's `price_book`
subscriber starts it on the `library` queue through `LibraryRun`. It runs the one import
the route runs (`run_price_book_import`), as ``system:price-book``."""

from __future__ import annotations

from typing import Any

import pytest
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.core.authorship import current_author
from scadbuddy.orders.models import SpoolImport, SpoolImportRow
from scadbuddy.orders.price_book_activity import (
    PRICE_BOOK_ACTOR,
    PRICE_BOOK_IMPORT,
    price_book_activities,
)

ORDERS = object()
INVENTORY = object()
DONE = SpoolImport(
    rows=[SpoolImportRow(action="unchanged", material="PLA", spool_ids=[41])], method="average"
)


def _activity(seen: list[tuple[Any, Any, str | None]]) -> Any:
    async def run(orders: Any, inventory: Any) -> SpoolImport:
        author = current_author()
        seen.append((orders, inventory, None if author is None else author.principal))
        return DONE

    [activity] = price_book_activities(lambda: ORDERS, lambda: INVENTORY, run=run)  # type: ignore[arg-type,return-value]
    return activity


async def test_the_activity_runs_the_import_as_system_price_book() -> None:
    seen: list[tuple[Any, Any, str | None]] = []
    activity = _activity(seen)

    answer = await ActivityEnvironment().run(activity, {})

    assert PRICE_BOOK_IMPORT == "price_book_import"
    assert PRICE_BOOK_ACTOR == "system:price-book"
    assert seen == [(ORDERS, INVENTORY, "system:price-book")]
    assert answer == DONE.model_dump(mode="json")
    assert current_author() is None


@pytest.mark.parametrize("raw", [[], "x", {"extra": 1}])
async def test_an_input_that_is_not_an_empty_object_is_refused(raw: Any) -> None:
    seen: list[tuple[Any, Any, str | None]] = []

    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(_activity(seen), raw)

    assert (refused.value.type, refused.value.non_retryable) == ("invalid_input", True)
    assert seen == []
