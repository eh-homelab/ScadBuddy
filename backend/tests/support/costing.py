"""A stand-in for Go's `inventory.Cost` (#9301, `tools/go/core/internal/costing`) by its
``newest`` method: the cost of the highest-numbered spool that has one. The import tests
that predate Go's costing check the import's matching, look and links; this keeps their
costs as they were. Go's own tests check the methods."""

from __future__ import annotations

from collections.abc import Iterable
from decimal import Decimal
from typing import Any
from uuid import UUID

from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR, AppState
from scadbuddy.filament.component import FILAMENT
from scadbuddy.inventory.core_client import CostAnswer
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
