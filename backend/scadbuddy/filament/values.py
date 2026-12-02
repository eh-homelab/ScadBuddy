"""A spool's value left from Go's costing (#9301): its grams left priced by Go's ``cost`` for
a use query (`InventoryCore.costs`, `tools/go/core/internal/costing`), so a value uses the
cost the price book uses (the spool's own cost per kg above 0, else its type's, else
``filament_default_cost_per_kg``). Python sums Go's answers and rounds each total it shows
once.

A read asks Go once, through ``prices``: a `SpoolPrices` the route makes on the event loop
(`inventory/pricer.py` `spool_pricer`) and the read calls from its thread. A spool with no
grams left (0 or less) is worth 0 and is not asked; one whose grams are not known, or not
finite, has no value. When the call fails (Go out of reach, or a refusal) every value of
the read is unknown, and the read says so (``value_unknown``) rather than failing."""

from __future__ import annotations

import logging
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from decimal import Decimal
from math import isfinite
from uuid import UUID

from scadbuddy.core.problems import ApiError
from scadbuddy.filament import models as m
from scadbuddy.inventory.core_client import CostAnswer, CostQuery, CostRefusedError

logger = logging.getLogger(__name__)

#: Go's answers to use queries, in their order: called from the thread a read runs on.
SpoolPrices = Callable[[Sequence[CostQuery]], Sequence[CostAnswer]]


def ask(prices: SpoolPrices | None, queries: Sequence[CostQuery]) -> list[CostAnswer] | None:
    """``prices(queries)`` once; ``None`` when there is no ``prices`` or the call fails (an
    answer of another length counts as a failure). No queries ask nothing and answer
    ``[]``. Go out of reach or a refusal is logged where it happens (`InventoryCore.costs`,
    the `Pricer`); any other exception is logged here."""
    if not queries:
        return []
    if prices is None:
        return None
    try:
        answers = list(prices(queries))
    except (ApiError, CostRefusedError):
        return None
    except Exception:
        logger.exception("a spool's value could not be priced")
        return None
    return answers if len(answers) == len(queries) else None


def use_query(spool_id: UUID, grams: float) -> CostQuery | None:
    """The use query for ``grams`` of one spool; ``None`` for grams that are not finite."""
    if not isfinite(grams):
        return None
    return CostQuery(spool_ids=[spool_id], grams=Decimal(str(grams)))


@dataclass(frozen=True)
class SpoolValues:
    """Each asked spool's answer, or ``unknown`` when the call failed."""

    answers: Mapping[UUID, CostAnswer] = field(default_factory=dict)
    unknown: bool = False

    def of(self, spool: m.Spool) -> Decimal | None:
        """The spool's value left: Go's ``cost`` for its grams left; 0 with none left;
        ``None`` when its grams are not known, it has no cost, or the call failed."""
        grams = spool.grams_left
        if self.unknown or grams is None or not isfinite(grams):
            return None
        if grams <= 0:
            return Decimal(0)
        found = self.answers.get(spool.id)
        return None if found is None else found.cost


def spool_values(prices: SpoolPrices | None, spools: Iterable[m.Spool]) -> SpoolValues:
    """Go's value of each spool's grams left, in one call."""
    asked: list[tuple[UUID, CostQuery]] = []
    for spool in spools:
        if spool.grams_left is not None and spool.grams_left > 0:
            query = use_query(spool.id, spool.grams_left)
            if query is not None:
                asked.append((spool.id, query))
    answers = ask(prices, [q for _, q in asked])
    if answers is None:
        return SpoolValues(unknown=True)
    return SpoolValues(
        answers={spool_id: a for (spool_id, _), a in zip(asked, answers, strict=True)}
    )


def add(total: Decimal | None, value: Decimal | None) -> Decimal | None:
    """``total`` plus ``value``; a ``None`` value adds nothing."""
    if value is None:
        return total
    return (total or Decimal(0)) + value
