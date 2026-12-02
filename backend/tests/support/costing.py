"""Stand-ins for Go's `inventory.Cost` (#9301, `tools/go/core/internal/costing`).

`newest` answers by its ``newest`` method: the cost of the highest-numbered spool that has
one. The import tests that predate Go's costing check the import's matching, look and
links; this keeps their costs as they were. `GoRule` answers use queries by Go's rule for
one spool, for the value reads. Go's own tests check the methods and the rule."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from decimal import ROUND_HALF_EVEN, Decimal
from typing import Any
from uuid import UUID

from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR, AppState
from scadbuddy.filament.component import FILAMENT
from scadbuddy.inventory.core_client import CostAnswer, CostQuery, unavailable
from scadbuddy.orders.integrations import SpoolGroup
from tests.support.inventory_core import FakeTemporal, Go, install_go


def newest(spools: Iterable[tuple[int, Decimal | None]]) -> CostAnswer:
    """The answer for spools given as ``(number, cost)``."""
    priced = sorted((n, c) for n, c in spools if c is not None)
    return CostAnswer(
        cost_per_kg=priced[-1][1] if priced else None,
        currency="USD",
        method="newest",
        source="spools",
        priced=len(priced),
    )


def newest_answers(groups: list[SpoolGroup]) -> list[CostAnswer]:
    """One answer per group, in its order."""
    return [newest(g.spools) for g in groups]


def install_newest_costs(client: TestClient) -> Go:
    """The app's `InventoryCore` answers `inventory.Cost` from the app's own spools."""
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]

    def respond(activity: str, arg: Any) -> Any:
        assert activity == "inventory.Cost", activity
        spools = {
            row.spool.id: (row.spool.number, row.spool.effective.cost_per_kg)
            for row in state.components.get(FILAMENT).inventory.rows()
        }
        answers = [
            newest(spools[UUID(i)] for i in query["spool_ids"]).model_dump(mode="json")
            for query in arg["queries"]
        ]
        return {"answers": answers}

    return install_go(client, FakeTemporal(respond=respond))


_PLACES = Decimal("0.0001")


class GoRule:
    """Go's ``inventory.Cost`` use queries by its rule: a spool's cost per kg is its own
    above 0, else its type's above 0, else ``default`` (the setting
    ``filament_default_cost_per_kg``) above 0; a use's cost is its grams at that cost, both
    to 4 places, half to even (Go prices a use from the unrounded cost per kg; this stand-in
    rounds the cost per kg first, so it differs from Go only for a cost with more than 4
    places). Called, it is a `SpoolPrices` for a store read;
    `install_go_rule` puts it behind an app's `InventoryCore`. ``calls`` keeps each call's
    queries; with ``down`` each call fails as Go out of reach does."""

    def __init__(self, pool: Any, default: Decimal | None = None, *, down: bool = False) -> None:
        self.pool = pool
        self.default = default
        self.down = down
        self.calls: list[list[CostQuery]] = []

    def __call__(self, queries: Sequence[CostQuery]) -> list[CostAnswer]:
        self.calls.append(list(queries))
        if self.down:
            raise unavailable("ScadBuddy's costing service did not answer. Try again.")
        return self.answers(queries, self.default)

    def answers(self, queries: Sequence[CostQuery], default: Decimal | None) -> list[CostAnswer]:
        ids = [q.spool_ids[0] for q in queries]
        with self.pool.connection() as conn:
            rows = conn.execute(
                "SELECT s.id, s.cost_per_kg AS own, t.cost_per_kg AS kind"
                " FROM filament_spools s LEFT JOIN filament_spool_types t ON t.id = s.type_id"
                " WHERE s.id = ANY(%s)",
                (ids,),
            ).fetchall()
        found: dict[UUID, tuple[Decimal | None, str]] = {}
        for row in rows:
            own, kind = row["own"], row["kind"]
            if own is not None and own > 0:
                found[row["id"]] = (own, "spool")
            elif kind is not None and kind > 0:
                found[row["id"]] = (kind, "type")
            elif default is not None and default > 0:
                found[row["id"]] = (default, "default")
            else:
                found[row["id"]] = (None, "none")
        answers = []
        for query in queries:
            per_kg, source = found.get(query.spool_ids[0], (None, "none"))
            if per_kg is not None:
                per_kg = per_kg.quantize(_PLACES, ROUND_HALF_EVEN)
            cost = None
            if per_kg is not None and query.grams is not None:
                cost = (per_kg * query.grams / 1000).quantize(_PLACES, ROUND_HALF_EVEN)
            answers.append(
                CostAnswer(
                    cost_per_kg=per_kg,
                    currency="USD",
                    method="average",
                    source=source,
                    priced=0 if per_kg is None else 1,
                    cost=cost,
                )
            )
        return answers


def install_go_rule(client: TestClient) -> GoRule:
    """The app's `InventoryCore` answers ``inventory.Cost`` by `GoRule` over the app's own
    spools, at the app's ``filament_default_cost_per_kg`` when each call is made."""
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    rule = GoRule(state.settings_store.pool)

    def respond(activity: str, arg: Any) -> Any:
        assert activity == "inventory.Cost", activity
        queries = [CostQuery.model_validate(q) for q in arg["queries"]]
        rule.calls.append(queries)
        if rule.down:
            raise RuntimeError("connection refused")
        default = state.settings_store.read({"filament_default_cost_per_kg"})
        answers = rule.answers(queries, default["filament_default_cost_per_kg"])
        return {"answers": [a.model_dump(mode="json") for a in answers]}

    install_go(client, FakeTemporal(respond=respond))
    return rule
