"""`filament/values.py` (#9301): a spool's value left is Go's ``cost`` for its grams left."""

from __future__ import annotations

import logging
from collections.abc import Sequence
from decimal import Decimal
from typing import Any
from uuid import UUID, uuid4

import pytest

from scadbuddy.filament import models as m
from scadbuddy.filament.values import spool_values
from scadbuddy.inventory.core_client import CostAnswer, CostQuery, unavailable


def _spool(grams: float | None) -> m.Spool:
    spool: Any = type("S", (), {"id": uuid4(), "grams_left": grams})()
    return spool  # type: ignore[no-any-return]


def _answer(cost: str | None) -> CostAnswer:
    return CostAnswer(
        cost_per_kg=None if cost is None else Decimal("20"),
        currency="USD",
        method="average",
        source="spool" if cost else "none",
        priced=1 if cost else 0,
        cost=None if cost is None else Decimal(cost),
    )


class Prices:
    def __init__(self, costs: dict[UUID, str | None] | None = None, *, down: bool = False):
        self.costs = costs or {}
        self.down = down
        self.calls: list[list[CostQuery]] = []

    def __call__(self, queries: Sequence[CostQuery]) -> list[CostAnswer]:
        self.calls.append(list(queries))
        if self.down:
            raise unavailable("ScadBuddy's costing service did not answer. Try again.")
        return [_answer(self.costs.get(q.spool_ids[0])) for q in queries]


def test_each_spool_with_grams_left_is_asked_once_in_one_call() -> None:
    priced, unpriced, empty, unknown = _spool(500.0), _spool(250.0), _spool(-3.0), _spool(None)
    prices = Prices({priced.id: "10.0000"})

    values = spool_values(prices, [priced, unpriced, empty, unknown])

    [call] = prices.calls
    assert [(q.spool_ids, q.grams) for q in call] == [
        ([priced.id], Decimal("500.0")),
        ([unpriced.id], Decimal("250.0")),
    ]
    assert values.of(priced) == Decimal("10.0000")
    assert values.of(unpriced) is None
    assert values.of(empty) == Decimal(0)
    assert values.of(unknown) is None


def test_grams_are_sent_as_plain_decimals() -> None:
    tiny = _spool(1e-05)
    prices = Prices()

    spool_values(prices, [tiny])

    assert prices.calls[0][0].model_dump(mode="json", exclude_none=True)["grams"] == "0.00001"


def test_no_spool_with_grams_left_asks_nothing() -> None:
    prices = Prices()

    values = spool_values(prices, [_spool(0.0), _spool(None), _spool(float("inf"))])

    assert prices.calls == []
    assert not values.unknown


def test_a_failed_call_makes_every_value_unknown() -> None:
    priced, empty = _spool(500.0), _spool(0.0)
    prices = Prices(down=True)

    values = spool_values(prices, [priced, empty])

    assert values.unknown
    assert (values.of(priced), values.of(empty)) == (None, None)
    assert len(prices.calls) == 1


def test_no_prices_is_unknown() -> None:
    assert spool_values(None, [_spool(5.0)]).unknown


def test_a_pricer_that_raises_leaves_the_values_unknown_and_logs_it(
    caplog: pytest.LogCaptureFixture,
) -> None:
    def broken(queries: Sequence[CostQuery]) -> list[CostAnswer]:
        raise RuntimeError("the pricer broke")

    spool = _spool(500.0)

    with caplog.at_level(logging.ERROR, logger="scadbuddy.filament.values"):
        values = spool_values(broken, [spool])

    assert values.unknown
    assert values.of(spool) is None
    [record] = caplog.records
    assert record.exc_info is not None
    assert isinstance(record.exc_info[1], RuntimeError)
