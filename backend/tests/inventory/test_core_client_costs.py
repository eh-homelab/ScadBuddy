"""`InventoryCore.costs` and `InventoryCore.newest_prices` (#9301, costing design §2): each
call starts Go's read-only `inventory.Cost` as a standalone activity with an id of its own,
and gives its answers in the order of the queries or the offers. Temporal is a fake
(`tests/support/inventory_core.py`)."""

from __future__ import annotations

import asyncio
from datetime import date, timedelta
from decimal import Decimal
from typing import Any
from uuid import UUID

import pytest
from temporalio.client import ActivityFailureError
from temporalio.common import ActivityIDReusePolicy
from temporalio.exceptions import ApplicationError, TimeoutType
from temporalio.exceptions import TimeoutError as ActivityTimeout

from scadbuddy.core.problems import ApiError
from scadbuddy.inventory.core_client import (
    CostAnswer,
    CostBadQuantityError,
    CostQuery,
    CostRefusedError,
    GoUnreachableError,
    LineCost,
    Moved,
    NewestPrice,
    PartsAnswer,
    PartsQuery,
    PartUse,
)
from scadbuddy.inventory.pricer import spool_pricer
from tests.support.inventory_core import FakeHandle, FakeTemporal, core

A = UUID("00000000-0000-4000-8000-00000000000a")
B = UUID("00000000-0000-4000-8000-00000000000b")


def _answer(cost: str | None, source: str = "spools", priced: int = 2) -> dict[str, object]:
    return {
        "cost_per_kg": cost,
        "currency": "USD",
        "method": "average",
        "source": source,
        "priced": priced,
    }


async def test_costs_starts_inventory_cost_with_a_fresh_id() -> None:
    temporal = FakeTemporal(
        answers=[
            {"answers": [_answer("12.3456"), _answer(None, "none", 0)]},
            {"answers": [_answer("20.0000", "spool", 1)]},
        ]
    )
    inventory = core(temporal)

    first = await inventory.costs([CostQuery(spool_ids=[A, B]), CostQuery(spool_ids=[B])])
    second = await inventory.costs([CostQuery(spool_ids=[A], method="newest")])

    assert first == [
        CostAnswer(
            cost_per_kg=Decimal("12.3456"),
            currency="USD",
            method="average",
            source="spools",
            priced=2,
        ),
        CostAnswer(cost_per_kg=None, currency="USD", method="average", source="none", priced=0),
    ]
    assert [a.cost_per_kg for a in second] == [Decimal("20.0000")]
    ids = [s.options["id"] for s in temporal.starts]
    assert all(i.startswith("inventory.Cost:") for i in ids)
    assert len(set(ids)) == 2
    [one, two] = temporal.starts
    assert one.name == "inventory.Cost"
    # No method unless the caller asks: Go reads the setting.
    assert one.arg == {"queries": [{"spool_ids": [str(A), str(B)]}, {"spool_ids": [str(B)]}]}
    assert two.arg == {"queries": [{"spool_ids": [str(A)], "method": "newest"}]}
    options = one.options
    assert options["task_queue"] == "inventory"
    assert options["id_reuse_policy"] == ActivityIDReusePolicy.ALLOW_DUPLICATE
    assert options["start_to_close_timeout"] == timedelta(seconds=10)
    assert options["schedule_to_close_timeout"] == timedelta(seconds=30)


async def test_a_type_query_sends_its_types_and_no_spools() -> None:
    """#9301: the price book import's query of a row that only spool types hold."""
    temporal = FakeTemporal(answers=[{"answers": [_answer("20.0000", "type", 1)]}])

    [answer] = await core(temporal).costs([CostQuery(type_ids=[A], keep=Decimal("19.5"))])

    assert answer.source == "type"
    assert temporal.starts[0].arg == {
        "queries": [{"spool_ids": [], "type_ids": [str(A)], "keep": "19.5"}]
    }


async def test_a_keep_is_sent_as_a_string() -> None:
    temporal = FakeTemporal(answers=[{"answers": [_answer("24.0000")]}])

    await core(temporal).costs([CostQuery(spool_ids=[A], keep=Decimal("24.0000"))])

    assert temporal.starts[0].arg == {"queries": [{"spool_ids": [str(A)], "keep": "24.0000"}]}


async def test_a_use_sends_its_grams_as_a_string_and_reads_its_cost() -> None:
    use = {**_answer("20.0000", "spool", 1), "cost": "0.2500"}
    temporal = FakeTemporal(answers=[{"answers": [use]}])

    [answer] = await core(temporal).costs([CostQuery(spool_ids=[A], grams=Decimal("12.5"))])

    assert temporal.starts[0].arg == {"queries": [{"spool_ids": [str(A)], "grams": "12.5"}]}
    assert answer.cost == Decimal("0.2500")


async def test_costs_out_of_reach_is_503() -> None:
    temporal = FakeTemporal(refuse=True)

    with pytest.raises(ApiError) as refused:
        await core(temporal).costs([CostQuery(spool_ids=[A])])

    assert refused.value.status == 503
    assert refused.value.extensions["code"] == "inventory_unavailable"


async def test_grams_and_keep_are_sent_as_plain_decimals() -> None:
    """Go reads a plain decimal only: never an exponent or a sign."""
    temporal = FakeTemporal(answers=[{"answers": [_answer("20.0000", "spool", 1)] * 3}])

    await core(temporal).costs(
        [
            CostQuery(spool_ids=[A], grams=Decimal(str(1e-07))),
            CostQuery(spool_ids=[A], grams=Decimal("1.5E+1")),
            CostQuery(spool_ids=[A, B], keep=Decimal("-0")),
        ]
    )

    assert temporal.starts[0].arg == {
        "queries": [
            {"spool_ids": [str(A)], "grams": "0.0000001"},
            {"spool_ids": [str(A)], "grams": "15"},
            {"spool_ids": [str(A), str(B)], "keep": "0"},
        ]
    }


async def test_a_read_passes_its_own_deadline() -> None:
    temporal = FakeTemporal(answers=[{"answers": [_answer("20.0000", "spool", 1)]}])

    await core(temporal).costs([CostQuery(spool_ids=[A])], schedule_to_close=timedelta(seconds=5))

    options = temporal.starts[0].options
    assert options["schedule_to_close_timeout"] == timedelta(seconds=5)
    assert options["start_to_close_timeout"] == timedelta(seconds=5)


async def test_a_query_go_refuses_is_a_cost_refused_error() -> None:
    refused = ApplicationError("bad grams", type="invalid_input", non_retryable=True)
    temporal = FakeTemporal(answers=[ActivityFailureError(cause=refused)])

    with pytest.raises(CostRefusedError) as failed:
        await core(temporal).costs([CostQuery(spool_ids=[A], grams=Decimal("1"))])

    assert failed.value.status == 500
    assert failed.value.extensions["code"] == "inventory_activity_failed"


async def test_a_start_that_hangs_is_bounded_by_the_deadline() -> None:
    class Hangs(FakeTemporal):
        async def start_activity(self, activity: str, arg: Any, **options: Any) -> FakeHandle:
            await asyncio.sleep(3600)
            raise AssertionError("unreachable")

    with pytest.raises(ApiError) as refused:
        await core(Hangs()).costs(
            [CostQuery(spool_ids=[A])], schedule_to_close=timedelta(milliseconds=50)
        )

    assert refused.value.status == 503
    assert refused.value.extensions["code"] == "inventory_unavailable"
    assert not isinstance(refused.value, GoUnreachableError)


async def test_a_run_that_timed_out_is_not_go_unreachable() -> None:
    timed_out = ActivityFailureError(
        cause=ActivityTimeout(
            "schedule to close", type=TimeoutType.SCHEDULE_TO_CLOSE, last_heartbeat_details=[]
        )
    )
    temporal = FakeTemporal(answers=[timed_out])

    with pytest.raises(ApiError) as failed:
        await core(temporal).costs([CostQuery(spool_ids=[A])])

    assert failed.value.status == 503
    assert not isinstance(failed.value, GoUnreachableError)


async def test_temporal_out_of_reach_is_go_unreachable() -> None:
    with pytest.raises(GoUnreachableError) as failed:
        await core(FakeTemporal(refuse=True)).costs([CostQuery(spool_ids=[A])])

    assert failed.value.status == 503
    assert failed.value.extensions["code"] == "inventory_unavailable"


def _point(offer: UUID, kg: str | None = "10.7000") -> dict[str, object]:
    return {
        "offer_id": str(offer),
        "id": "00000000-0000-4000-8000-0000000000ff",
        "price": "21.4001",
        "currency": "EUR",
        "on_date": "2026-11-02",
        "source": "manual",
        "price_per_unit": "10.7000",
        "price_per_kg": kg,
    }


async def test_newest_prices_sends_offers_with_a_fresh_id_and_reads_them_in_order() -> None:
    temporal = FakeTemporal(answers=[{"answers": None, "prices": [None, _point(A, None)]}])

    got = await core(temporal).newest_prices([B, A], schedule_to_close=timedelta(seconds=5))

    [start] = temporal.starts
    assert start.name == "inventory.Cost"
    assert start.options["id"].startswith("inventory.Cost:")
    assert start.arg == {"queries": [], "offers": [str(B), str(A)]}
    assert start.options["schedule_to_close_timeout"] == timedelta(seconds=5)
    assert got[0] is None
    assert got[1] == NewestPrice(
        offer_id=A,
        id=UUID("00000000-0000-4000-8000-0000000000ff"),
        price=Decimal("21.4001"),
        currency="EUR",
        on_date=date(2026, 11, 2),
        source="manual",
        price_per_unit=Decimal("10.7000"),
        price_per_kg=None,
    )


async def test_newest_prices_of_no_offers_asks_nothing() -> None:
    temporal = FakeTemporal()

    assert await core(temporal).newest_prices([]) == []
    assert temporal.starts == []


async def test_newest_prices_of_another_length_is_an_error() -> None:
    temporal = FakeTemporal(answers=[{"answers": None, "prices": [_point(A)]}])

    with pytest.raises(ApiError) as failed:
        await core(temporal).newest_prices([A, B])

    assert failed.value.extensions["code"] == "inventory_activity_failed"


async def test_newest_prices_out_of_reach_is_503_and_a_refusal_is_cost_refused() -> None:
    with pytest.raises(ApiError) as down:
        await core(FakeTemporal(refuse=True)).newest_prices([A])
    assert down.value.status == 503

    refused = ApplicationError("no queries", type="invalid_input", non_retryable=True)
    with pytest.raises(CostRefusedError):
        await core(FakeTemporal(answers=[ActivityFailureError(cause=refused)])).newest_prices([A])


async def test_line_costs_send_lines_with_a_fresh_id_and_read_them_in_order() -> None:
    line = {
        "line_id": str(A),
        "unit_cost": "8.3333",
        "unit_cost_minor": "833.333333",
        "currency": "USD",
    }
    temporal = FakeTemporal(answers=[{"answers": None, "line_costs": [None, line]}])

    got = await core(temporal).line_costs([B, A], schedule_to_close=timedelta(seconds=5))

    [start] = temporal.starts
    assert start.options["id"].startswith("inventory.Cost:")
    assert start.arg == {"queries": [], "lines": [str(B), str(A)]}
    assert start.options["schedule_to_close_timeout"] == timedelta(seconds=5)
    assert got == [
        None,
        LineCost(
            line_id=A,
            unit_cost=Decimal("8.3333"),
            unit_cost_minor=Decimal("833.333333"),
            currency="USD",
        ),
    ]


async def test_moved_sends_order_items_and_reads_them_in_order() -> None:
    moved = {
        "order_item_id": "oi-b",
        "cost_minor": "4.5",
        "whole": "5",
        "unknown": False,
        "open": True,
        "currency": "USD",
    }
    temporal = FakeTemporal(answers=[{"answers": None, "moved": [moved]}])

    [got] = await core(temporal).moved(["oi-b"])

    assert temporal.starts[0].arg == {"queries": [], "order_items": ["oi-b"]}
    assert got == Moved(
        order_item_id="oi-b",
        cost_minor=Decimal("4.5"),
        whole=5,
        unknown=False,
        open=True,
        currency="USD",
    )


async def test_parts_unit_costs_send_each_query_and_read_its_answer() -> None:
    temporal = FakeTemporal(
        answers=[{"answers": None, "parts": [{"unit_cost_minor": "3", "unknown": True}]}]
    )
    query = PartsQuery(parts=[PartUse(item_id=A, per_unit=2)], quantity=3, currency="USD")

    [got] = await core(temporal).parts_unit_costs([query])

    assert temporal.starts[0].arg == {
        "queries": [],
        "parts": [
            {"parts": [{"item_id": str(A), "per_unit": 2}], "quantity": 3, "currency": "USD"}
        ],
    }
    assert got == PartsAnswer(unit_cost_minor=Decimal(3), unknown=True)


async def test_no_lines_order_items_or_parts_ask_nothing() -> None:
    temporal = FakeTemporal()
    inventory = core(temporal)

    assert await inventory.line_costs([]) == []
    assert await inventory.moved([]) == []
    assert await inventory.parts_unit_costs([]) == []
    assert temporal.starts == []


async def test_a_parts_bad_quantity_is_its_own_error_and_a_refusal() -> None:
    bad = ApplicationError("bad_quantity: too much", type="bad_quantity", non_retryable=True)
    temporal = FakeTemporal(answers=[ActivityFailureError(cause=bad)])
    query = PartsQuery(parts=[PartUse(item_id=A, per_unit=1)], quantity=1, currency="USD")

    with pytest.raises(CostBadQuantityError) as failed:
        await core(temporal).parts_unit_costs([query])

    assert isinstance(failed.value, CostRefusedError)


async def test_any_refusal_go_marks_non_retryable_is_a_cost_refused_error() -> None:
    """A refusal such as ``item_not_found`` or ``wrong_counting`` is the caller's: it does
    not make the request's `Pricer` treat Go as down, so its later calls still ask Go. A
    failure Go did not mark non-retryable is a plain `ApiError`."""
    moved = {
        "order_item_id": "oi-a",
        "cost_minor": "0",
        "whole": "0",
        "unknown": False,
        "open": False,
        "currency": "USD",
    }
    gone = ApplicationError("no such item", type="item_not_found", non_retryable=True)
    counted = ApplicationError("counted in units", type="wrong_counting", non_retryable=True)
    retryable = ApplicationError("busy", type="store_busy")
    temporal = FakeTemporal(
        answers=[
            ActivityFailureError(cause=gone),
            ActivityFailureError(cause=counted),
            {"answers": None, "moved": [moved]},
            ActivityFailureError(cause=retryable),
        ]
    )
    prices = spool_pricer(core(temporal))
    query = PartsQuery(parts=[PartUse(item_id=A, per_unit=1)], quantity=1, currency="USD")

    for _ in range(2):
        with pytest.raises(CostRefusedError) as refused:
            await asyncio.to_thread(prices.parts_unit_costs, [query])
        assert not isinstance(refused.value, CostBadQuantityError)
    [got] = await asyncio.to_thread(prices.moved, ["oi-a"])
    with pytest.raises(ApiError) as failed:
        await core(temporal).moved(["oi-a"])

    assert got.order_item_id == "oi-a"
    assert not isinstance(failed.value, CostRefusedError)
    assert len(temporal.starts) == 4


async def test_an_answer_of_another_length_or_out_of_reach_fails_as_costs_does() -> None:
    temporal = FakeTemporal(answers=[{"answers": None, "moved": []}])
    with pytest.raises(ApiError) as failed:
        await core(temporal).moved(["oi-a"])
    assert failed.value.extensions["code"] == "inventory_activity_failed"

    with pytest.raises(GoUnreachableError):
        await core(FakeTemporal(refuse=True)).line_costs([A])
