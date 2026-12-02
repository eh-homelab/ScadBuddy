"""Stand-ins for Go's `inventory.Cost` (#9301, `tools/go/core/internal/costing`).

`newest` answers by its ``newest`` method: the cost of the highest-numbered spool that has
one; a type query (the price book import's, ``type_ids``) is answered the same way over its
types. The import tests that predate Go's costing check the import's matching, look and
links; this keeps their costs as they were. `GoRule` answers use queries by Go's rule for
one spool, for the value reads, offers' newest price points by Go's price rule
(`tools/go/core/internal/costing/prices.go`), for the spool page and the Bambuddy sync, and
invoice lines' unit costs, order items' parts and parts estimates by Go's stock rule
(`tools/go/core/internal/costing/stock.go`), for the spool page, job cost and the unit cost
history. It is test data that copies Go's rules; Go's own tests check the methods and the
rules."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from datetime import timedelta
from decimal import ROUND_HALF_EVEN, ROUND_HALF_UP, Decimal
from typing import Any
from uuid import UUID

from fastapi.testclient import TestClient
from temporalio.client import ActivityFailureError
from temporalio.exceptions import ApplicationError

from scadbuddy.api.deps import STATE_ATTR, AppState
from scadbuddy.filament.component import FILAMENT
from scadbuddy.inventory.core_client import (
    CostAnswer,
    CostBadQuantityError,
    CostQuery,
    LineCost,
    Moved,
    NewestPrice,
    PartsAnswer,
    PartsQuery,
    unavailable,
)
from scadbuddy.inventory.pricer import Pricer, spool_pricer
from scadbuddy.inventory.stock import BadQuantity
from scadbuddy.orders.currency import minor_exponent
from scadbuddy.orders.integrations import SpoolGroup
from tests.support.inventory_core import FakeTemporal, Go, install_go
from tests.support.python_stock import (
    PartsMoved,
    estimate_unit_cost,
    parts_moved,
    parts_moves,
)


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
        filament = state.components.get(FILAMENT)
        spools = {
            row.spool.id: (row.spool.number, row.spool.effective.cost_per_kg)
            for row in filament.inventory.rows()
        }
        types = {
            t.id: (t.number, t.cost_per_kg if t.cost_per_kg and t.cost_per_kg > 0 else None)
            for t in filament.types.list()
        }
        answers = [
            newest(
                (types[UUID(i)] for i in query["type_ids"])
                if query.get("type_ids")
                else (spools[UUID(i)] for i in query["spool_ids"])
            ).model_dump(mode="json")
            for query in arg["queries"]
        ]
        return {"answers": answers}

    return install_go(client, FakeTemporal(respond=respond))


_PLACES = Decimal("0.0001")
_SIX = Decimal("0.000001")


class GoRule:
    """Go's ``inventory.Cost`` use queries by its rule: a spool's cost per kg is its own
    above 0, else its type's above 0, else ``default`` (the setting
    ``filament_default_cost_per_kg``) above 0; a use's cost is its grams at that cost, both
    to 4 places, half to even (Go prices a use from the unrounded cost per kg; this stand-in
    rounds the cost per kg first, so it differs from Go only for a cost with more than 4
    places). A type query (``type_ids``) is the plain mean of its unarchived types' costs
    above 0, else ``default``. Called, it is a `SpoolPrices` for a store read; `newest` is
    a `NewestPrices` (Go's ``costing.NewestPrices``: the newest point by date, then by when
    it was written, then by id descending, in any currency; per unit and per kg rounded once
    to 4 places, half to even). `install_go_rule` puts it behind an app's `InventoryCore`.
    ``calls`` keeps each call's queries and ``offer_calls`` each `newest` call's offers;
    with ``down`` each call fails as Go out of reach does."""

    def __init__(self, pool: Any, default: Decimal | None = None, *, down: bool = False) -> None:
        self.pool = pool
        self.default = default
        self.down = down
        self.calls: list[list[CostQuery]] = []
        self.offer_calls: list[list[UUID]] = []
        self.line_calls: list[list[UUID]] = []
        self.moved_calls: list[list[str]] = []
        self.parts_calls: list[list[PartsQuery]] = []

    def _fail_when_down(self) -> None:
        if self.down:
            raise unavailable(
                "ScadBuddy's costing service did not answer. Try again.", unreachable=True
            )

    def line_costs(self, line_ids: Sequence[UUID]) -> list[LineCost | None]:
        """Go's ``costing.LineCosts``: each line's allocated cost over the units it received
        (``received_units``, else ``quantity * pack_size``), to 4 places half to even, and in
        minor units to 6 places half away from zero."""
        self.line_calls.append(list(line_ids))
        self._fail_when_down()
        return self.lines(line_ids)

    def shop_currency(self) -> str:
        """Go's ``costing.ShopCurrency``: the setting ``orders_currency``, else USD."""
        with self.pool.connection() as conn:
            row = conn.execute(
                "SELECT value #>> '{}' AS code FROM settings WHERE name = 'orders_currency'"
            ).fetchone()
        return row["code"] if row is not None and row["code"] else "USD"

    def moved(self, order_item_ids: Sequence[str]) -> list[Moved]:
        """Go's ``costing.Moved``: each order item's parts from its ``use`` and ``return``
        moves (phase 2's `parts_moved`), ``whole`` rounded half away from zero."""
        self.moved_calls.append(list(order_item_ids))
        self._fail_when_down()
        return self.parts_of(order_item_ids)

    def parts_of(self, order_item_ids: Sequence[str]) -> list[Moved]:
        currency = self.shop_currency()
        with self.pool.connection() as conn:
            found = parts_moved(parts_moves(conn, order_item_ids))
        answers = []
        for i in order_item_ids:
            parts = found.get(i, PartsMoved(Decimal(0), False, False))
            answers.append(
                Moved(
                    order_item_id=i,
                    cost_minor=parts.cost,
                    whole=int(parts.cost.quantize(Decimal(1), ROUND_HALF_UP)),
                    unknown=parts.unknown,
                    open=parts.open,
                    currency=currency,
                )
            )
        return answers

    def parts_unit_costs(self, queries: Sequence[PartsQuery]) -> list[PartsAnswer]:
        """Go's ``costing.PartsCosts``: each part's FIFO estimate (phase 2's
        `estimate_unit_cost`, which refuses an item counted in units where Go prices it)
        times its ``per_unit``; 0, and unknown when there are parts, in a currency other
        than the shop's. A take past what a move's amount holds is `CostBadQuantityError`."""
        self.parts_calls.append(list(queries))
        self._fail_when_down()
        return self.parts(queries)

    def parts(self, queries: Sequence[PartsQuery]) -> list[PartsAnswer]:
        currency = self.shop_currency()
        answers = []
        for query in queries:
            if query.currency != currency:
                answers.append(PartsAnswer(unit_cost_minor=Decimal(0), unknown=bool(query.parts)))
                continue
            total, unknown = Decimal(0), False
            with self.pool.connection() as conn:
                for part in query.parts:
                    count = Decimal(part.per_unit * query.quantity)
                    try:
                        cost, some = estimate_unit_cost(conn, part.item_id, count)
                    except BadQuantity:
                        raise CostBadQuantityError(
                            500, "the inventory activity failed: bad_quantity"
                        ) from None
                    total += cost * part.per_unit
                    unknown = unknown or some
            answers.append(PartsAnswer(unit_cost_minor=total, unknown=unknown))
        return answers

    def lines(self, line_ids: Sequence[UUID]) -> list[LineCost | None]:
        with self.pool.connection() as conn:
            rows = conn.execute(
                "SELECT l.id, l.allocated_cost,"
                " coalesce(l.received_units, l.quantity * l.pack_size) AS received, i.currency"
                " FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id"
                " WHERE l.id = ANY(%s)",
                (list(line_ids),),
            ).fetchall()
        found = {
            row["id"]: LineCost(
                line_id=row["id"],
                unit_cost=(row["allocated_cost"] / row["received"]).quantize(
                    _PLACES, ROUND_HALF_EVEN
                ),
                unit_cost_minor=(
                    row["allocated_cost"] * 10 ** minor_exponent(row["currency"]) / row["received"]
                ).quantize(_SIX, ROUND_HALF_UP),
                currency=row["currency"],
            )
            for row in rows
        }
        return [found.get(i) for i in line_ids]

    def newest(self, offer_ids: Sequence[UUID]) -> list[NewestPrice | None]:
        self.offer_calls.append(list(offer_ids))
        if self.down:
            raise unavailable(
                "ScadBuddy's costing service did not answer. Try again.", unreachable=True
            )
        return self.points(offer_ids)

    def points(self, offer_ids: Sequence[UUID]) -> list[NewestPrice | None]:
        """Each offer's newest point by Go's rule, in order; ``None`` for none."""
        with self.pool.connection() as conn:
            rows = conn.execute(
                "SELECT DISTINCT ON (pp.offer_id) pp.offer_id, pp.id, pp.price, pp.currency,"
                " pp.on_date, pp.source, o.pack_size, t.label_weight_g"
                " FROM offer_price_points pp JOIN supplier_offers o ON o.id = pp.offer_id"
                " LEFT JOIN filament_spool_types t ON t.item_id = o.item_id"
                " WHERE pp.offer_id = ANY(%s)"
                " ORDER BY pp.offer_id, pp.on_date DESC, pp.created_at DESC, pp.id DESC",
                (list(offer_ids),),
            ).fetchall()
        found: dict[UUID, NewestPrice] = {}
        for row in rows:
            price, pack, label = row["price"], row["pack_size"], row["label_weight_g"]
            per_kg = None
            if label is not None:
                per_kg = (price * 1000 / (pack * label)).quantize(_PLACES, ROUND_HALF_EVEN)
            found[row["offer_id"]] = NewestPrice(
                offer_id=row["offer_id"],
                id=row["id"],
                price=price,
                currency=row["currency"],
                on_date=row["on_date"],
                source=row["source"],
                price_per_unit=(price / pack).quantize(_PLACES, ROUND_HALF_EVEN),
                price_per_kg=per_kg,
            )
        return [found.get(i) for i in offer_ids]

    def __call__(self, queries: Sequence[CostQuery]) -> list[CostAnswer]:
        self.calls.append(list(queries))
        if self.down:
            raise unavailable(
                "ScadBuddy's costing service did not answer. Try again.", unreachable=True
            )
        return self.answers(queries, self.default)

    def answers(self, queries: Sequence[CostQuery], default: Decimal | None) -> list[CostAnswer]:
        if any(q.type_ids for q in queries):
            return [
                _rule_type_answer(self.pool, q.type_ids, default)
                if q.type_ids
                else self.answers([q], default)[0]
                for q in queries
            ]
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


class GoRuleCore:
    """`GoRule` as the core a `Pricer` asks (`inventory/pricer.py` `SpoolCosts`): each call
    answers by the rule, or fails as Go out of reach when the rule is ``down``."""

    def __init__(self, rule: GoRule) -> None:
        self.rule = rule

    async def costs(
        self, queries: Sequence[CostQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[CostAnswer]:
        return self.rule(queries)

    async def newest_prices(
        self, offer_ids: Sequence[UUID], *, schedule_to_close: timedelta | None = None
    ) -> list[NewestPrice | None]:
        return self.rule.newest(offer_ids)

    async def line_costs(
        self, line_ids: Sequence[UUID], *, schedule_to_close: timedelta | None = None
    ) -> list[LineCost | None]:
        return self.rule.line_costs(line_ids)

    async def moved(
        self, order_item_ids: Sequence[str], *, schedule_to_close: timedelta | None = None
    ) -> list[Moved]:
        return self.rule.moved(order_item_ids)

    async def parts_unit_costs(
        self, queries: Sequence[PartsQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[PartsAnswer]:
        return self.rule.parts_unit_costs(queries)


def go_prices(pool: Any, *, down: bool = False) -> tuple[GoRule, Pricer]:
    """A `GoRule` over ``pool`` and a request's `Pricer` over it. Made on the event loop."""
    rule = GoRule(pool, down=down)
    return rule, spool_pricer(GoRuleCore(rule))


def _rule_type_answer(pool: Any, type_ids: Sequence[UUID], default: Decimal | None) -> CostAnswer:
    with pool.connection() as conn:
        rows = conn.execute(
            "SELECT cost_per_kg FROM filament_spool_types"
            " WHERE id = ANY(%s) AND archived_at IS NULL AND cost_per_kg > 0",
            (list(type_ids),),
        ).fetchall()
    costs = [row["cost_per_kg"] for row in rows]
    per_kg, source = None, "none"
    if costs:
        per_kg, source = sum(costs) / len(costs), "type"
    elif default is not None and default > 0:
        per_kg, source = default, "default"
    return CostAnswer(
        cost_per_kg=None if per_kg is None else per_kg.quantize(_PLACES, ROUND_HALF_EVEN),
        currency="USD",
        method="average",
        source=source,
        priced=len(costs),
    )


def install_go_rule(client: TestClient) -> GoRule:
    """The app's `InventoryCore` answers ``inventory.Cost`` by `GoRule` over the app's own
    spools, at the app's ``filament_default_cost_per_kg`` when each call is made."""
    state: AppState = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    rule = GoRule(state.settings_store.pool)

    def respond(activity: str, arg: Any) -> Any:
        assert activity == "inventory.Cost", activity
        queries = [CostQuery.model_validate(q) for q in arg["queries"]]
        offers = [UUID(o) for o in arg.get("offers", [])]
        lines = [UUID(i) for i in arg.get("lines", [])]
        order_items: list[str] = list(arg.get("order_items", []))
        parts = [PartsQuery.model_validate(p) for p in arg.get("parts", [])]
        if queries:
            rule.calls.append(queries)
        if offers:
            rule.offer_calls.append(offers)
        if lines:
            rule.line_calls.append(lines)
        if order_items:
            rule.moved_calls.append(order_items)
        if parts:
            rule.parts_calls.append(parts)
        if rule.down:
            raise RuntimeError("connection refused")
        default = state.settings_store.read({"filament_default_cost_per_kg"})
        answers = rule.answers(queries, default["filament_default_cost_per_kg"]) if queries else []
        points = rule.points(offers)
        try:
            priced = rule.parts(parts)
        except CostBadQuantityError:
            bad = ApplicationError("bad_quantity", type="bad_quantity", non_retryable=True)
            return ActivityFailureError(cause=bad)
        return {
            "answers": [a.model_dump(mode="json") for a in answers],
            "prices": [None if p is None else p.model_dump(mode="json") for p in points],
            "line_costs": [
                None if c is None else c.model_dump(mode="json") for c in rule.lines(lines)
            ],
            "moved": [m.model_dump(mode="json") for m in rule.parts_of(order_items)],
            "parts": [p.model_dump(mode="json") for p in priced],
        }

    install_go(client, FakeTemporal(respond=respond))
    return rule
