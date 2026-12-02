"""An order's real cost (#4251, spec 2026-10-18 §6.4, plan 2026-11-03 Rulings 1 and 2):
the accepted quotes beside the attempts, priced at the quote's own rate, Bambuddy's cost
shown and never summed."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from uuid import UUID, uuid4

import pytest
from psycopg.types.json import Jsonb

from scadbuddy.api import orders as orders_api
from scadbuddy.core.problems import ApiError
from scadbuddy.filament import prints
from scadbuddy.filament.print_uses import SlotUse, record_uses, settle_uses
from scadbuddy.inventory import pricer as pricer_module
from scadbuddy.inventory.core_client import (
    COST_READ_SCHEDULE_TO_CLOSE,
    CostAnswer,
    CostQuery,
    CostRefusedError,
    LineCost,
    Moved,
    NewestPrice,
    PartsAnswer,
    PartsQuery,
    unavailable,
)
from scadbuddy.inventory.pricer import GO_DOWN_MEMO, spool_pricer
from scadbuddy.orders.costs import (
    CostRates,
    Margin,
    OrderMargin,
    _margin,
    order_costs,
    order_margins,
)
from scadbuddy.orders.integrations import NOT_LINKED, NotLinkedError
from scadbuddy.orders.lifecycle import (
    QUOTE_HOLDER,
    FirmLine,
    FulfilmentInput,
    LabourRate,
    OrderEdit,
    ShipmentInput,
)
from scadbuddy.orders.models import (
    ChargeInput,
    ColourSlot,
    CostEntryInput,
    FilamentInput,
    Fulfilment,
    MachineRateBreakdown,
    Order,
    OrderFilter,
    OrderItem,
    PricingPolicy,
    ShipmentItem,
    TimeEntryInput,
)
from scadbuddy.orders.parts import ItemPart
from scadbuddy.orders.pricing import Plate, PlateFilament, price
from scadbuddy.orders.report import profit_report
from scadbuddy.orders.store import OrderStore
from scadbuddy.store.refs import BlobRefs
from tests.conftest import PgPool
from tests.orders.test_archives import sb_spool
from tests.orders.test_cost_entries import usd_rate
from tests.orders.test_lifecycle import BY, Shop, _slice_quote
from tests.orders.test_parts_lifecycle import _item as stocked_item
from tests.orders.test_printing import run_row, settle, started
from tests.support.costing import GoRule, GoRuleCore, go_prices

pytestmark = pytest.mark.requires_postgres

#: The shop's settings: USD, every rate 0.
USD = CostRates(shop_currency="USD", machine_rate_per_hour="0", labour_per_item="0")


class Costs:
    """A Bambuddy whose archives cost ``costs``; one missing from it fails to read."""

    linked = True

    def __init__(self, costs: dict[int, float | None]) -> None:
        self.costs = costs

    async def archive_cost(self, archive_id: int) -> float | None:
        if archive_id not in self.costs:
            raise RuntimeError("Bambuddy is down")
        return self.costs[archive_id]


@pytest.fixture(name="shop")
def _shop(rows: OrderStore, pool: PgPool) -> Shop:
    return Shop(rows, BlobRefs(pool))


def sliced_order(shop: Shop, quantity: int = 2) -> tuple[Order, OrderItem]:
    """An accepted order whose one item's accepted quote is a slice: per unit 600 s and
    10 g of a 20-per-kg filament, so 20 minor of filament, 2 minor a gram."""
    order = shop.order()
    item = shop.item(order, quantity=quantity)
    quote = _slice_quote(shop, order, item)
    shop.lifecycle.accept_quote(order.id, item.id, quote.id, BY)
    return shop.lifecycle.accept_order(order.id, BY), shop.get_item(item)


def attempt(
    shop: Shop, order: Order, item: OrderItem, outcome: str, made: int, grams: float, archive: int
) -> Fulfilment:
    recorded = shop.lifecycle.record_fulfilment(
        order.id,
        item.id,
        FulfilmentInput.model_validate({"quantity": made, "outcome": outcome}),
        BY,
    )
    return shop.lifecycle.record_archive_facts(
        recorded,
        [archive],
        started_at=None,
        finished_at=None,
        actual_seconds=500,
        actual_grams=grams,
    )


async def test_failed_attempts_count_in_the_actual_cost(shop: Shop) -> None:
    order, item = sliced_order(shop)
    attempt(shop, order, item, "failed", 0, 7.5, 81)
    attempt(shop, order, item, "succeeded", 2, 21.0, 82)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (line,) = costs.items
    assert (line.quote_source, line.quoted_seconds, line.quoted_grams) == ("slice", 1200, 20.0)
    assert line.quoted_filament_minor == 40
    assert (line.actual_seconds, line.actual_grams) == (1000, 28.5)
    # 28.5 g at the quote's 2 minor a gram, the failure's 7.5 g among them.
    assert line.actual_filament_minor == 57
    assert (line.failed_attempts, line.failed_grams, line.failed_filament_minor) == (1, 7.5, 15)
    assert [a.filament_minor for a in line.attempts] == [15, 42]
    assert (costs.quoted_filament_minor, costs.actual_filament_minor) == (40, 57)
    assert costs.currency == "USD" and costs.minor_exponent == 2
    assert not costs.bambuddy_unavailable


async def test_bambuddy_cost_is_shown_never_summed(shop: Shop) -> None:
    order, item = sliced_order(shop)
    attempt(shop, order, item, "failed", 0, 7.5, 81)
    attempt(shop, order, item, "succeeded", 2, 21.0, 82)

    costs = await order_costs(shop.rows, Costs({81: 0.4, 82: 1.1}), order.id, USD)

    assert costs is not None
    (line,) = costs.items
    assert [a.bambuddy_cost for a in line.attempts] == [0.4, 1.1]
    assert line.actual_filament_minor == 57
    assert costs.actual_filament_minor == 57


async def test_an_unreadable_archive_is_reported_not_raised(shop: Shop) -> None:
    order, item = sliced_order(shop)
    attempt(shop, order, item, "succeeded", 2, 21.0, 82)

    costs = await order_costs(shop.rows, Costs({}), order.id, USD)

    assert costs is not None
    assert costs.bambuddy_unavailable
    assert costs.items[0].attempts[0].bambuddy_cost is None


async def test_without_bambuddy_nothing_is_asked(shop: Shop) -> None:
    order, item = sliced_order(shop)
    attempt(shop, order, item, "succeeded", 2, 21.0, 82)

    class Unlinked(Costs):
        linked = False

        async def archive_cost(self, archive_id: int) -> float | None:
            raise NotLinkedError

    costs = await order_costs(shop.rows, Unlinked({}), order.id, USD)

    assert costs is not None and not costs.bambuddy_unavailable


async def test_a_manual_quote_prices_no_grams(shop: Shop) -> None:
    order, item = shop.accepted(quantity=1)
    attempt(shop, order, item, "succeeded", 1, 12.0, 83)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (line,) = costs.items
    assert line.quote_source == "manual"
    assert (line.quoted_grams, line.quoted_filament_minor) == (None, None)
    assert (line.actual_grams, line.actual_filament_minor) == (12.0, None)
    assert line.quoted_price_minor == 1000


async def test_an_unknown_order_is_none(shop: Shop) -> None:
    assert await order_costs(shop.rows, NOT_LINKED, "nope", USD) is None


# -- job cost (spec 2026-11-05 §4, §5, #5326) ---------------------------------------------


def _set_attempt(pool: PgPool, attempt_id: str, copies: int, sliced_sha256: str) -> None:
    """The columns the print path writes, set as it would."""
    with pool.connection() as conn:
        conn.execute(
            "UPDATE order_item_fulfilments SET copies = %s, sliced_sha256 = %s WHERE id = %s",
            (copies, sliced_sha256, attempt_id),
        )


def priced_order(
    shop: Shop,
    policy: PricingPolicy,
    quantity: int = 1,
    sha: str = "b" * 64,
    breakdown: MachineRateBreakdown | None = None,
) -> tuple[Order, OrderItem]:
    """An accepted order whose item's accepted slice quote was priced under ``policy``:
    per unit 600 s and 10 g of a 20-per-kg filament in colour slot 0."""
    order = shop.order()
    item = shop.item(order, quantity=quantity)
    filament = shop.rows.insert_filament(
        FilamentInput(material="PLA", colour=f"#{len(shop.rows.filaments()):06d}", cost_per_kg="20")
    )
    plates = [
        Plate(
            index=1,
            print_seconds=600,
            filaments=[PlateFilament(slot=0, used_g=Decimal("10"))],
            blob_key="quote-b",
            sha256=sha,
        )
    ]
    priced = price(plates, {0: filament}, policy, currency="USD", quantity=quantity)
    quote_id = f"qp-{item.id}"
    assert shop.refs is not None
    shop.refs.add("quote-b", QUOTE_HOLDER, quote_id)
    quote = shop.lifecycle.record_slice_quote(
        order.id,
        item.id,
        priced,
        plates,
        sliced_sha256=sha,
        sliced_blob_key="quote-b",
        by=BY,
        revision_id=shop.get_item(item).current_revision_id or "",
        quote_id=quote_id,
        machine_rate_breakdown=breakdown,
    )
    shop.lifecycle.accept_quote(order.id, item.id, quote.id, BY)
    return shop.lifecycle.accept_order(order.id, BY), shop.get_item(item)


def by_hand(shop: Shop, order: Order, item: OrderItem, outcome: str, made: int) -> Fulfilment:
    return shop.lifecycle.record_fulfilment(
        order.id,
        item.id,
        FulfilmentInput.model_validate({"quantity": made, "outcome": outcome}),
        BY,
    )


async def test_an_attempt_with_no_grams_is_costed_from_its_quote(shop: Shop) -> None:
    order, item = sliced_order(shop, quantity=2)
    # A failed attempt by hand: no archive, no copies, nothing made. One unit's grams.
    by_hand(shop, order, item, "failed", 0)
    rates = USD.model_copy(update={"machine_rate_per_hour": "36"})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)

    assert costs is not None
    (at,) = costs.items[0].attempts
    assert (at.grams, at.seconds, at.actual_grams) == (10.0, 600, None)
    # 10 g at the quote's 2 a gram; 600 s at today's 36 an hour (no machine line).
    assert (at.filament_minor, at.machine_minor, at.cost_minor) == (20, 600, 620)
    assert at.estimated == ["grams", "seconds", "filament", "machine"]
    assert not at.unknown
    assert costs.items[0].estimated == ["prints", "labour"]


async def test_an_attempt_is_costed_from_the_quote_it_printed_and_its_copies(
    shop: Shop, pool: PgPool
) -> None:
    order, item = priced_order(shop, PricingPolicy(machine_rate_per_hour="6"), quantity=3)
    attempt_ = by_hand(shop, order, item, "succeeded", 3)
    _set_attempt(pool, attempt_.id, copies=3, sliced_sha256="b" * 64)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (at,) = costs.items[0].attempts
    # Three units of 10 g and 600 s: the quote's 2 a gram and its machine line of 100
    # for 600 s.
    assert (at.grams, at.seconds) == (30.0, 1800)
    assert (at.filament_minor, at.machine_minor) == (60, 300)
    assert at.estimated == ["grams", "seconds", "filament", "machine"]


async def test_measured_figures_at_the_quotes_rates_are_not_estimated(shop: Shop) -> None:
    order, item = priced_order(shop, PricingPolicy(machine_rate_per_hour="6"))
    attempt(shop, order, item, "succeeded", 1, 12.0, 90)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (at,) = costs.items[0].attempts
    # 12 g at 2 a gram; 500 s at 100 per 600 s.
    assert (at.filament_minor, at.machine_minor, at.estimated) == (24, 83, [])


async def test_a_manual_quote_prices_grams_at_the_price_book(shop: Shop, pool: PgPool) -> None:
    order, item = shop.accepted(quantity=1)
    filament = shop.rows.insert_filament(
        FilamentInput(material="PETG", colour="#00ff00", cost_per_kg="30")
    )
    slots = [ColourSlot(slot=0, colour="#ff0000", filament_id=filament.id)]
    with pool.connection() as conn:
        conn.execute(
            "UPDATE order_items SET colours = %s WHERE id = %s",
            (Jsonb([s.model_dump() for s in slots]), item.id),
        )
    attempt(shop, order, item, "succeeded", 1, 12.0, 83)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (at,) = costs.items[0].attempts
    # 12 g at 30 a kilogram: 36 cents; 500 s at today's rate, 0. Both estimated.
    assert (at.filament_minor, at.machine_minor) == (36, 0)
    assert at.estimated == ["filament", "machine"]
    assert at.filament_basis == "book"
    assert costs.items[0].unknown == []


async def test_a_test_print_counts_toward_the_cost(shop: Shop, pool: PgPool) -> None:
    order, item = sliced_order(shop, quantity=1)
    made = attempt(shop, order, item, "succeeded", 0, 4.0, 91)
    with pool.connection() as conn:
        row = conn.execute(
            "SELECT id FROM order_item_revisions WHERE item_id = %s LIMIT 1", (item.id,)
        ).fetchone()
        assert row is not None
        conn.execute(
            "UPDATE order_item_fulfilments SET purpose = 'test', revision_id = %s WHERE id = %s",
            (row["id"], made.id),
        )

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (at,) = costs.items[0].attempts
    # 4 g at the quote's 2 a gram, though the attempt made nothing for the order.
    assert (at.purpose, at.filament_minor) == ("test", 8)
    assert costs.items[0].prints_minor == 8


async def test_the_price_book_weighs_slots_equally_with_no_slot_grams(
    shop: Shop, pool: PgPool
) -> None:
    order, item = shop.accepted(quantity=1)  # a manual quote: no slot grams anywhere
    cheap = shop.rows.insert_filament(
        FilamentInput(material="PLA", colour="#111111", cost_per_kg="20")
    )
    dear = shop.rows.insert_filament(
        FilamentInput(material="PLA", colour="#222222", cost_per_kg="40")
    )
    slots = [
        ColourSlot(slot=0, colour="#ff0000", filament_id=cheap.id),
        ColourSlot(slot=1, colour="#00ff00", filament_id=dear.id),
    ]
    with pool.connection() as conn:
        conn.execute(
            "UPDATE order_items SET colours = %s WHERE id = %s",
            (Jsonb([s.model_dump() for s in slots]), item.id),
        )
    attempt(shop, order, item, "succeeded", 1, 10.0, 94)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (at,) = costs.items[0].attempts
    # 10 g at the two filaments' mean, 30 a kilogram: 30 cents.
    assert at.filament_minor == 30
    assert "filament" in at.estimated


async def test_the_price_book_is_weighted_by_each_colour_slots_grams(
    shop: Shop, pool: PgPool
) -> None:
    order = shop.order()
    item = shop.item(order)
    cheap = shop.rows.insert_filament(
        FilamentInput(material="PLA", colour="#111111", cost_per_kg="20")
    )
    dear = shop.rows.insert_filament(
        FilamentInput(material="PLA", colour="#222222", cost_per_kg="40")
    )
    slots = [
        ColourSlot(slot=0, colour="#ff0000", filament_id=cheap.id),
        ColourSlot(slot=1, colour="#00ff00", filament_id=dear.id),
    ]
    # A slice quote (never accepted) whose colour slot 0 took 30 g and slot 1 10 g.
    plates = [
        Plate(
            index=1,
            print_seconds=600,
            filaments=[
                PlateFilament(slot=0, used_g=Decimal("30")),
                PlateFilament(slot=1, used_g=Decimal("10")),
            ],
        )
    ]
    priced = price(plates, {0: cheap, 1: dear}, PricingPolicy(), currency="USD", quantity=1)
    shop.lifecycle.record_slice_quote(
        order.id,
        item.id,
        priced,
        plates,
        sliced_sha256="c" * 64,
        sliced_blob_key="quote-c",
        by=BY,
        revision_id=shop.get_item(item).current_revision_id or "",
        quote_id=f"qw-{item.id}",
    )
    shop.quoted(order, item)  # the accepted quote is a manual one, pricing no grams
    order = shop.lifecycle.accept_order(order.id, BY)
    # The slots' filaments, as the quote's run pins them on the item.
    with pool.connection() as conn:
        conn.execute(
            "UPDATE order_items SET colours = %s WHERE id = %s",
            (Jsonb([s.model_dump() for s in slots]), item.id),
        )
    attempt(shop, order, item, "succeeded", 1, 12.0, 92)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (at,) = costs.items[0].attempts
    # (20 x 30 + 40 x 10) / 40 = 25 a kilogram; 12 g is 30 cents.
    assert (at.filament_minor, at.estimated) == (30, ["filament", "machine"])


async def test_an_attempt_with_no_source_is_unknown(shop: Shop) -> None:
    order, item = shop.accepted(quantity=1)
    by_hand(shop, order, item, "succeeded", 1)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    line = costs.items[0]
    (at,) = line.attempts
    assert (at.grams, at.seconds, at.cost_minor, at.unknown) == (None, None, 0, True)
    assert line.unknown == ["prints"]
    assert line.margin_state == "unknown"


async def test_labour_is_the_entries_else_a_default(shop: Shop) -> None:
    order, item = priced_order(shop, PricingPolicy(labour_per_item="2.50"), quantity=2)
    rates = USD.model_copy(update={"labour_per_item": "9"})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)
    assert costs is not None
    line = costs.items[0]
    # No entries: the accepted quote's labour line, 250 a unit, for two.
    assert (line.labour_minor, line.labour_default, line.estimated) == (500, True, ["labour"])

    shop.lifecycle.add_time_entry(
        order.id,
        TimeEntryInput(order_item_id=item.id, kind="setup", minutes=20),
        BY,
        labour_rate=usd_rate("30"),
    )
    shop.lifecycle.add_time_entry(
        order.id, TimeEntryInput(kind="packing", minutes=10), BY, labour_rate=usd_rate("30")
    )
    costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)
    assert costs is not None
    line = costs.items[0]
    # One real entry replaces the default: 20 minutes at 30.00 an hour.
    assert (line.labour_minor, line.labour_default, line.estimated) == (1000, False, [])
    # Each entry carries the cost the labour sums, so the page shows it as it is.
    assert [(e.minutes, e.cost_minor) for e in line.time_entries] == [(20, 1000)]
    # The order's own 10 minutes count on the order, not the item.
    assert [(e.minutes, e.cost_minor) for e in costs.time_entries] == [(10, 500)]
    assert costs.labour_minor == 1500


async def test_an_entry_with_no_rate_has_no_cost(shop: Shop) -> None:
    order, _ = priced_order(shop, PricingPolicy(labour_per_item="2.50"))
    # A rate in another currency is copied as none.
    shop.lifecycle.add_time_entry(
        order.id,
        TimeEntryInput(kind="packing", minutes=7),
        BY,
        labour_rate=LabourRate(Decimal("10"), "EUR"),
    )
    shop.lifecycle.add_time_entry(
        order.id, TimeEntryInput(kind="setup", minutes=7), BY, labour_rate=usd_rate("10")
    )

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)
    assert costs is not None
    # 7 minutes at 10.00 an hour is 116.67 cents, rounded once, half up.
    assert sorted((e.kind, e.cost_minor) for e in costs.time_entries) == [
        ("packing", None),
        ("setup", 117),
    ]
    assert "labour" in costs.unknown


async def test_a_manual_quote_defaults_labour_to_todays_setting(shop: Shop) -> None:
    order, _ = shop.accepted(quantity=3)
    rates = USD.model_copy(update={"labour_per_item": "1.25"})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)

    assert costs is not None
    assert (costs.items[0].labour_minor, costs.items[0].labour_default) == (375, True)


async def test_charged_cost_and_margin(shop: Shop) -> None:
    order = shop.order()
    item = shop.item(order)
    shop.quoted(order, item)  # charged 1000
    shop.lifecycle.edit_order(
        order.id,
        BY,
        OrderEdit(
            charges=[
                ChargeInput(kind="shipping", label="Post", amount_minor=500),
                ChargeInput(kind="discount", label="Friend", amount_minor=-100),
                ChargeInput(kind="tax", label="VAT", amount_minor=200),
            ]
        ),
    )
    order = shop.lifecycle.accept_order(order.id, BY)
    shop.lifecycle.add_cost_entry(
        order.id, CostEntryInput(order_item_id=item.id, kind="material", amount_minor=300), BY
    )
    shop.lifecycle.add_cost_entry(order.id, CostEntryInput(kind="payment_fee", amount_minor=50), BY)
    shop.fulfilled(order, shop.get_item(item))
    shop.lifecycle.add_shipment(
        order.id,
        ShipmentInput(
            carrier="Post", cost_minor=450, items=[ShipmentItem(order_item_id=item.id, quantity=1)]
        ),
        BY,
    )
    rates = USD.model_copy(update={"labour_per_item": "1"})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)

    assert costs is not None
    line = costs.items[0]
    # The attempt by hand has no source (0, unknown); labour 100 by default; 300 material.
    assert (line.cost_minor, line.revenue_minor, line.margin_minor) == (400, 1000, 600)
    assert (line.margin_percent, line.margin_state) == (60.0, "unknown")
    # 1000 + 500 - 100 charged (tax is not revenue); 400 + 50 + 450 shipping in the cost.
    assert (costs.charges_minor, costs.revenue_minor) == (400, 1400)
    assert (costs.shipping_minor, costs.other_minor, costs.cost_minor) == (450, 800, 900)
    assert (costs.margin_minor, costs.margin_percent) == (500, 35.7)


def test_thin_is_judged_on_the_unrounded_percent() -> None:
    """14.96% reads 15.0, and is still thin under 15 (#5338's review)."""
    view = Margin(revenue_minor=2500, cost_minor=2126)
    _margin(view, Decimal("15"))
    assert (view.margin_percent, view.margin_state) == (15.0, "thin")


async def test_thin_and_loss(shop: Shop) -> None:
    order, item = shop.accepted(quantity=1)  # charged 1000
    shop.lifecycle.add_cost_entry(
        order.id, CostEntryInput(order_item_id=item.id, kind="material", amount_minor=900), BY
    )
    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)
    assert costs is not None
    assert (costs.items[0].margin_percent, costs.items[0].margin_state) == (10.0, "thin")
    assert costs.margin_state == "thin"

    shop.lifecycle.add_cost_entry(
        order.id, CostEntryInput(order_item_id=item.id, kind="other", amount_minor=200), BY
    )
    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)
    assert costs is not None
    assert (costs.items[0].margin_minor, costs.items[0].margin_state) == (-100, "loss")


async def test_a_cancelled_item_is_charged_nothing_and_its_cost_counts(shop: Shop) -> None:
    order, item = sliced_order(shop, quantity=1)
    attempt(shop, order, item, "failed", 0, 7.5, 81)
    shop.lifecycle.cancel_order(order.id, BY, None)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    line = costs.items[0]
    # 7.5 g at 2 a gram; no default labour for what was never made.
    assert (line.revenue_minor, line.cost_minor, line.labour_minor) == (0, 15, 0)
    assert (line.margin_minor, line.margin_state) == (-15, "loss")
    assert (costs.revenue_minor, costs.margin_state) == (0, "loss")


async def test_a_cancelled_order_is_charged_nothing_its_charges_included(shop: Shop) -> None:
    """§5: a cancelled order follows the cancelled item's rule, so its shipping charge
    never shows a job that fell through as profit (#5338's review)."""
    order = shop.order()
    item = shop.item(order)
    shop.quoted(order, item)
    shop.lifecycle.edit_order(
        order.id,
        BY,
        OrderEdit(charges=[ChargeInput(kind="shipping", label="Post", amount_minor=500)]),
    )
    shop.lifecycle.accept_order(order.id, BY)
    shop.lifecycle.add_cost_entry(order.id, CostEntryInput(kind="payment_fee", amount_minor=30), BY)
    shop.lifecycle.cancel_order(order.id, BY, None)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    assert costs.items[0].revenue_minor == 0
    assert (costs.charges_minor, costs.revenue_minor, costs.cost_minor) == (500, 0, 30)
    assert (costs.margin_minor, costs.margin_state) == (-30, "loss")


async def test_an_order_whose_every_item_is_cancelled_is_charged_nothing(shop: Shop) -> None:
    order = shop.order()
    item = shop.item(order)
    shop.quoted(order, item)
    shop.lifecycle.edit_order(
        order.id,
        BY,
        OrderEdit(charges=[ChargeInput(kind="shipping", label="Post", amount_minor=500)]),
    )
    shop.lifecycle.accept_order(order.id, BY)
    shop.lifecycle.cancel_item(order.id, item.id, BY)
    current = shop.rows.order(order.id)
    assert current is not None and current.status != "cancelled"  # the order stays open

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    assert (costs.revenue_minor, costs.margin_minor, costs.margin_state) == (0, 0, None)


async def test_a_custom_item_costs_only_its_entries(shop: Shop) -> None:
    order = shop.order()
    item = shop.lifecycle.add_custom_item(
        order.id, BY, title="Engraving", quantity=2, unit_price_minor=500
    )
    rates = USD.model_copy(update={"labour_per_item": "9"})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)

    assert costs is not None
    line = costs.items[0]
    assert line.item_id == item.id
    assert (line.revenue_minor, line.cost_minor, line.labour_default) == (1000, 0, False)
    assert line.margin_state == "ok"


async def test_a_custom_items_print_counts_with_no_default_labour(shop: Shop) -> None:
    order = shop.order()
    item = shop.lifecycle.add_custom_item(
        order.id, BY, title="Stand", quantity=1, unit_price_minor=500, requires_printing=True
    )
    order = shop.lifecycle.accept_order(order.id, BY)
    attempt(shop, order, item, "succeeded", 1, 12.0, 93)
    rates = USD.model_copy(update={"labour_per_item": "9", "machine_rate_per_hour": "36"})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)

    assert costs is not None
    line = costs.items[0]
    (at,) = line.attempts
    # 500 s at today's rate, estimated; no colour slot names a filament to price 12 g.
    assert (at.machine_minor, at.filament_minor, at.unknown) == (500, None, True)
    assert (line.labour_minor, line.labour_default, line.cost_minor) == (0, False, 500)
    assert line.unknown == ["prints"]


async def test_an_attempt_with_no_quote_rate_is_costed_at_its_printers_machine_rate(
    shop: Shop, pool: PgPool
) -> None:
    """#4625: with no slice quote's rate, an attempt's seconds are priced at the machine
    rate of the printer it printed on, else today's book rate, estimated either way."""
    order = shop.order()
    item = shop.lifecycle.add_custom_item(
        order.id, BY, title="Stand", quantity=1, unit_price_minor=500, requires_printing=True
    )
    order = shop.lifecycle.accept_order(order.id, BY)
    on_printer = attempt(shop, order, item, "succeeded", 1, 12.0, 93)
    attempt(shop, order, item, "failed", 0, 1.0, 94)
    with pool.connection() as conn:
        conn.execute(
            "UPDATE order_item_fulfilments SET printer = 'p-a' WHERE id = %s", (on_printer.id,)
        )
    rates = USD.model_copy(update={"machine_rate_per_hour": "36", "printer_rates": {"p-a": "72"}})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)

    assert costs is not None
    first, second = costs.items[0].attempts
    # 500 s at 72 per hour, then 500 s at 36.
    assert (first.machine_minor, "machine" in first.estimated) == (1000, True)
    assert (second.machine_minor, "machine" in second.estimated) == (500, True)


async def test_an_attempt_on_a_merged_away_printer_is_costed_at_the_kept_printers_rate(
    shop: Shop, pool: PgPool
) -> None:
    """#4625: a merge deletes the row an attempt names; the kept row holds its serial,
    so the attempt is priced at that printer's rate by the serial it kept."""
    order = shop.order()
    item = shop.lifecycle.add_custom_item(
        order.id, BY, title="Stand", quantity=1, unit_price_minor=500, requires_printing=True
    )
    order = shop.lifecycle.accept_order(order.id, BY)
    gone = attempt(shop, order, item, "succeeded", 1, 12.0, 93)
    with pool.connection() as conn:
        conn.execute(
            "UPDATE order_item_fulfilments SET printer = 'p-gone', printer_serial = 'S1'"
            " WHERE id = %s",
            (gone.id,),
        )
    rates = USD.model_copy(
        update={
            "machine_rate_per_hour": "36",
            "printer_rates": {"p-kept": "72"},
            "serial_rates": {"S1": "72"},
        }
    )

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)

    assert costs is not None
    assert costs.items[0].attempts[0].machine_minor == 1000


# -- #5774: which machine rate priced an attempt (machine-rate actuals spec §6) ------------


def _breakdown(actuals: bool, confidence: int | None) -> MachineRateBreakdown:
    return MachineRateBreakdown(
        source="profile",
        rate_per_hour="6",
        currency="USD",
        actuals=actuals,
        actuals_window=3,
        confidence=confidence,
    )


@pytest.mark.parametrize(
    ("actuals", "confidence", "basis"),
    [(True, 100, "quote_actuals"), (False, 33, "quote_estimate"), (False, None, "quote_estimate")],
)
async def test_an_attempt_at_its_quotes_machine_line_takes_the_quotes_basis(
    shop: Shop, actuals: bool, confidence: int | None, basis: str
) -> None:
    breakdown = _breakdown(actuals, confidence)
    order, item = priced_order(shop, PricingPolicy(machine_rate_per_hour="6"), breakdown=breakdown)
    attempt(shop, order, item, "succeeded", 1, 12.0, 90)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (at,) = costs.items[0].attempts
    # The figure is the quote's, as before: 500 s at 100 per 600 s.
    assert at.machine_minor == 83
    assert (at.machine_rate_basis, at.machine_rate_confidence) == (basis, confidence)
    assert costs.machine_rate_bases == [basis]


async def test_a_quote_recorded_with_no_breakdown_reads_as_an_estimate(shop: Shop) -> None:
    """A slice quote priced at the book's rate (no printer) records no breakdown: its
    machine line is still the quote's, and nothing in it came from actuals."""
    order, item = priced_order(shop, PricingPolicy(machine_rate_per_hour="6"))
    attempt(shop, order, item, "succeeded", 1, 12.0, 90)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (at,) = costs.items[0].attempts
    assert (at.machine_rate_basis, at.machine_rate_confidence) == ("quote_estimate", None)


async def test_a_storefront_quote_takes_the_basis_of_the_rate_its_variant_was_priced_at(
    shop: Shop,
) -> None:
    """A storefront line's firm price carries the rate its variant was sliced and priced
    at (``FirmLine.machine_rate_breakdown``), so its quote reads the printer's basis and
    confidence, not an estimate it cannot tell."""
    order = shop.order()
    item = shop.item(order)
    filament = shop.rows.insert_filament(
        FilamentInput(material="PLA", colour="#00aa00", cost_per_kg="20")
    )
    plates = [
        Plate(index=1, print_seconds=600, filaments=[PlateFilament(slot=0, used_g=Decimal("10"))])
    ]
    priced = price(
        plates, {0: filament}, PricingPolicy(machine_rate_per_hour="6"), currency="USD", quantity=1
    )
    line = FirmLine(
        lines=tuple(priced.lines),
        unit_cost_minor=priced.unit_cost_minor,
        unit_price_minor=priced.unit_price_minor,
        currency="USD",
        printer="p-1",
        plates=tuple(plate.model_dump(mode="json") for plate in plates),
        machine_rate_breakdown=_breakdown(True, 66),
    )
    with shop.rows.transaction() as conn:
        _, [(_, quote)] = shop.lifecycle._firm_quotes(conn, order, BY, {item.id: line})  # type: ignore[misc]
    assert quote.source == "storefront"
    assert quote.machine_rate_breakdown == _breakdown(True, 66)
    shop.lifecycle.accept_quote(order.id, item.id, quote.id, BY)
    order = shop.lifecycle.accept_order(order.id, BY)
    attempt(shop, order, shop.get_item(item), "succeeded", 1, 12.0, 90)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (at,) = costs.items[0].attempts
    assert (at.machine_rate_basis, at.machine_rate_confidence) == ("quote_actuals", 66)


async def test_a_kits_attempt_is_costed_over_every_output(shop: Shop, pool: PgPool) -> None:
    """#5701 PR 5: a storefront kit's quote holds every output's plates, renumbered, each
    filament by kit slot (spec 2026-11-17 §7.4). An attempt recorded by hand for the kit,
    after the order page printed each output, is costed over all of them, at every kit
    slot's filament."""
    order = shop.order()
    item = shop.item(order)
    red = shop.rows.insert_filament(
        FilamentInput(material="PLA", colour="#ff0000", cost_per_kg="20")
    )
    blue = shop.rows.insert_filament(
        FilamentInput(material="PLA", colour="#0000ff", cost_per_kg="40")
    )
    slots = [
        ColourSlot(slot=0, colour="#ff0000", filament_id=red.id),
        ColourSlot(slot=1, colour="#0000ff", filament_id=blue.id),
    ]
    # Output 0's plate uses kit slot 0; output 1's, numbered after it, kit slot 1 alone.
    plates = [
        Plate(index=1, print_seconds=600, filaments=[PlateFilament(slot=0, used_g=Decimal("10"))]),
        Plate(index=2, print_seconds=900, filaments=[PlateFilament(slot=1, used_g=Decimal("30"))]),
    ]
    priced = price(plates, {0: red, 1: blue}, PricingPolicy(), currency="USD", quantity=1)
    line = FirmLine(
        lines=tuple(priced.lines),
        unit_cost_minor=priced.unit_cost_minor,
        unit_price_minor=priced.unit_price_minor,
        currency="USD",
        printer="p-1",
        plates=tuple(plate.model_dump(mode="json") for plate in plates),
    )
    with shop.rows.transaction() as conn:
        _, [(_, quote)] = shop.lifecycle._firm_quotes(conn, order, BY, {item.id: line})  # type: ignore[misc]
    shop.lifecycle.accept_quote(order.id, item.id, quote.id, BY)
    order = shop.lifecycle.accept_order(order.id, BY)
    # The kit's slots, as the submit pins them on the item.
    with pool.connection() as conn:
        conn.execute(
            "UPDATE order_items SET colours = %s WHERE id = %s",
            (Jsonb([s.model_dump() for s in slots]), item.id),
        )
    by_hand(shop, order, shop.get_item(item), "succeeded", 1)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (at,) = costs.items[0].attempts
    # 10 g at 20 a kilogram and 30 g at 40: 140 cents, the quote's own filament line.
    assert (at.grams, at.seconds, at.filament_minor) == (40.0, 1500, 140)
    assert sum(ln.amount_minor for ln in quote.lines if ln.kind == "filament") == 140


async def test_an_attempt_at_todays_rate_takes_its_printers_basis(shop: Shop, pool: PgPool) -> None:
    order = shop.order()
    item = shop.lifecycle.add_custom_item(
        order.id, BY, title="Stand", quantity=1, unit_price_minor=500, requires_printing=True
    )
    order = shop.lifecycle.accept_order(order.id, BY)
    placed = {
        "p-act": (None, attempt(shop, order, item, "succeeded", 1, 12.0, 91)),
        "p-est": (None, attempt(shop, order, item, "failed", 0, 1.0, 92)),
        "p-book": (None, attempt(shop, order, item, "failed", 0, 1.0, 93)),
        "p-gone": ("S-ACT", attempt(shop, order, item, "failed", 0, 1.0, 94)),
    }
    unplaced = attempt(shop, order, item, "failed", 0, 1.0, 95)
    with pool.connection() as conn:
        for printer, (serial, at) in placed.items():
            conn.execute(
                "UPDATE order_item_fulfilments SET printer = %s, printer_serial = %s WHERE id = %s",
                (printer, serial, at.id),
            )
    rates = USD.model_copy(
        update={
            "machine_rate_per_hour": "36",
            "printer_rates": {"p-act": "72", "p-est": "72", "p-book": "36"},
            "serial_rates": {"S-ACT": "72"},
            # A printer with no profile is in the rate maps (at the book's rate) but not
            # in the actuals maps.
            "printer_actuals": {"p-act": True, "p-est": False},
            "serial_actuals": {"S-ACT": True},
            "printer_confidence": {"p-act": 100, "p-est": 33},
            "serial_confidence": {"S-ACT": 66},
        }
    )

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)

    assert costs is not None
    by_id = {a.fulfilment_id: a for a in costs.items[0].attempts}
    got = {
        printer: (by_id[at.id].machine_rate_basis, by_id[at.id].machine_rate_confidence)
        for printer, (_, at) in placed.items()
    }
    assert got == {
        "p-act": ("printer_actuals", 100),
        "p-est": ("printer_estimate", 33),
        "p-book": ("price_book", None),
        "p-gone": ("printer_actuals", 66),
    }
    left = by_id[unplaced.id]
    assert (left.machine_rate_basis, left.machine_rate_confidence) == ("price_book", None)
    # The figures are as before: 500 s at 72, 72, 36 and 72 an hour.
    assert [by_id[at.id].machine_minor for _, at in placed.values()] == [1000, 1000, 500, 1000]
    assert costs.machine_rate_bases == ["price_book", "printer_actuals", "printer_estimate"]


async def test_an_attempt_naming_no_printer_takes_the_default_printers_basis(
    shop: Shop,
) -> None:
    order = shop.order()
    item = shop.lifecycle.add_custom_item(
        order.id, BY, title="Stand", quantity=1, unit_price_minor=500, requires_printing=True
    )
    order = shop.lifecycle.accept_order(order.id, BY)
    attempt(shop, order, item, "succeeded", 1, 12.0, 91)
    rates = USD.model_copy(
        update={
            "machine_rate_per_hour": "72",
            "default_printer": "p-def",
            "printer_rates": {"p-def": "72"},
            "printer_actuals": {"p-def": False},
            "printer_confidence": {"p-def": 66},
        }
    )

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)

    assert costs is not None
    (at,) = costs.items[0].attempts
    assert (at.machine_minor, at.machine_rate_basis, at.machine_rate_confidence) == (
        1000,
        "printer_estimate",
        66,
    )


async def test_an_attempt_with_no_machine_figure_has_no_basis(shop: Shop) -> None:
    order = shop.lifecycle.create_order(shop.customer.id, BY, currency="EUR")
    item = shop.lifecycle.add_custom_item(
        order.id, BY, title="Stand", quantity=1, unit_price_minor=500, requires_printing=True
    )
    order = shop.lifecycle.accept_order(order.id, BY)
    attempt(shop, order, item, "succeeded", 1, 12.0, 91)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    (at,) = costs.items[0].attempts
    assert at.machine_minor is None
    assert (at.machine_rate_basis, at.machine_rate_confidence) == (None, None)
    assert costs.machine_rate_bases == []


async def test_a_cancelled_item_with_no_cost_has_no_margin_state(shop: Shop) -> None:
    order = shop.order()
    item = shop.item(order)
    shop.quoted(order, item)
    shop.lifecycle.cancel_item(order.id, item.id, BY)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    line = costs.items[0]
    # Charged nothing and cost nothing: no percent, and no state to tint it.
    assert (line.revenue_minor, line.margin_minor) == (0, 0)
    assert (line.margin_percent, line.margin_state) == (None, None)


async def test_an_item_with_no_accepted_quote_has_no_margin(shop: Shop) -> None:
    order = shop.order()
    item = shop.item(order)
    shop.lifecycle.add_time_entry(
        order.id,
        TimeEntryInput(order_item_id=item.id, kind="design", minutes=90),
        BY,
        labour_rate=usd_rate("20"),
    )

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD)

    assert costs is not None
    line = costs.items[0]
    assert (line.labour_minor, line.cost_minor) == (3000, 3000)
    assert (line.revenue_minor, line.margin_minor, line.margin_state) == (None, None, None)
    assert (costs.revenue_minor, costs.margin_state) == (None, None)


async def test_another_currency_leaves_todays_rates_unknown(shop: Shop) -> None:
    order = shop.lifecycle.create_order(shop.customer.id, BY, currency="EUR")
    item = shop.item(order)
    shop.quoted(order, item)
    order = shop.lifecycle.accept_order(order.id, BY)
    shop.lifecycle.add_cost_entry(
        order.id, CostEntryInput(order_item_id=item.id, kind="material", amount_minor=100), BY
    )
    rates = USD.model_copy(update={"labour_per_item": "1", "machine_rate_per_hour": "5"})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)

    assert costs is not None
    line = costs.items[0]
    # The entry still counts; today's labour (in USD) does not.
    assert (line.cost_minor, line.labour_minor, line.unknown) == (100, 0, ["labour"])
    # A default with no source is unknown, never also estimated (#5338's review).
    assert line.estimated == []
    assert line.margin_state == "unknown"


async def test_the_lists_margins_equal_the_per_order_read(shop: Shop) -> None:
    """§8 (#5327): the orders list's margins, from one read of every order's rows, are
    the figures each order's own costs read gives, in every state and with no charged
    figure."""
    rates = USD.model_copy(update={"labour_per_item": "1", "machine_rate_per_hour": "36"})
    made: list[str] = []

    loss, item = shop.accepted(quantity=1)  # charged 1000; labour 100 by default
    entry = CostEntryInput(order_item_id=item.id, kind="material", amount_minor=1200)
    shop.lifecycle.add_cost_entry(loss.id, entry, BY)
    made.append(loss.id)

    thin, item = shop.accepted(quantity=1)
    entry = CostEntryInput(order_item_id=item.id, kind="material", amount_minor=850)
    shop.lifecycle.add_cost_entry(thin.id, entry, BY)
    made.append(thin.id)

    ok, _ = shop.accepted(quantity=2)
    made.append(ok.id)

    # A loss: the quote (PricingPolicy() with every rate 0) has one filament line, 20 a
    # unit, so it charges 40 for two. The attempts' 28.5 g at its 2 a gram cost 57. The
    # quote has no machine_time line, so 1000 s at today's 36 an hour (1 a second) cost
    # 1000. It has no labour line, so labour is today's 100 a unit, 200. Cost 1257.
    sliced, item = sliced_order(shop)
    attempt(shop, sliced, item, "failed", 0, 7.5, 81)
    attempt(shop, sliced, item, "succeeded", 2, 21.0, 82)
    made.append(sliced.id)

    unknown, item = shop.accepted(quantity=1)
    by_hand(shop, unknown, item, "succeeded", 1)
    made.append(unknown.id)

    uncharged = shop.order()
    item = shop.item(uncharged)
    shop.lifecycle.add_time_entry(
        uncharged.id,
        TimeEntryInput(order_item_id=item.id, kind="design", minutes=30),
        BY,
        labour_rate=usd_rate("20"),
    )
    made.append(uncharged.id)

    cancelled, item = sliced_order(shop, quantity=1)
    attempt(shop, cancelled, item, "failed", 0, 7.5, 83)
    shop.lifecycle.cancel_order(cancelled.id, BY, None)
    made.append(cancelled.id)

    made.append(shop.order().id)  # no items

    orders = [o for o in (shop.rows.order(i) for i in made) if o is not None]
    margins = order_margins(shop.rows, orders, rates)

    states = []
    for order in orders:
        costs = await order_costs(shop.rows, NOT_LINKED, order.id, rates)
        assert costs is not None
        listed = margins[order.id]
        assert listed.model_dump() == costs.model_dump(include=set(OrderMargin.model_fields))
        states.append(listed.margin_state)
    assert states == ["loss", "thin", "ok", "loss", "unknown", None, "loss", None]
    assert margins[uncharged.id].revenue_minor is None
    assert order_margins(shop.rows, [], rates) == {}


# -- parts (#7067 Task 8: job cost reads part cost from stock moves) --------------------------


def _parts_order(
    shop: Shop, hook: str, quantity: int = 3, per_unit: int = 2
) -> tuple[Order, OrderItem]:
    order, item = shop.accepted(quantity=quantity)
    shop.lifecycle.set_item_parts(
        order.id, item.id, [ItemPart(item_id=hook, per_unit=per_unit)], BY
    )
    shop.fulfilled(order, item)
    return order, shop.get_item(item)


async def test_parts_cost_is_the_items_use_and_return_moves(shop: Shop) -> None:
    """Spec §6.6: an item's parts cost is `-sum(amount_minor)` of its `use` and `return`
    moves, rounded once; in `cost_minor`, never in `other_minor`."""
    hook = stocked_item(shop, "Silver hook", on_hand=10, cost="599.5")
    order, item = _parts_order(shop, hook)
    go, prices = go_prices(shop.rows._pool)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, prices)

    assert costs is not None
    (line,) = costs.items
    assert (line.parts_minor, line.other_minor) == (3597, 0)
    assert line.cost_minor == line.prints_minor + line.labour_minor + line.parts_minor
    assert "parts" not in line.unknown
    assert (costs.parts_minor, costs.other_minor) == (3597, 0)
    assert costs.cost_minor == (
        costs.prints_minor + costs.labour_minor + costs.other_minor + costs.parts_minor
    )

    assert go.moved_calls == [[item.id]]
    shop.lifecycle.unfulfil_item(order.id, item.id, BY)
    after = await order_costs(shop.rows, NOT_LINKED, order.id, USD, prices)
    assert after is not None
    assert (after.items[0].parts_minor, after.parts_minor) == (0, 0)
    assert "parts" not in after.items[0].unknown


async def test_an_order_with_no_stock_moves_asks_go_nothing(shop: Shop) -> None:
    order, _ = shop.accepted(quantity=1)
    go, prices = go_prices(shop.rows._pool, down=True)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, prices)

    assert costs is not None
    assert (costs.parts_minor, "parts" in costs.unknown) == (0, False)
    assert go.moved_calls == []


class _OldGo(GoRuleCore):
    """An older Go that refuses the order items query as ``invalid_input``."""

    async def moved(
        self, order_item_ids: Sequence[str], *, schedule_to_close: timedelta | None = None
    ) -> list[Moved]:
        raise CostRefusedError(500, "the inventory activity failed: unknown field order_items")


async def test_parts_are_unknown_when_go_does_not_answer(shop: Shop) -> None:
    """Go out of reach, an older Go that refuses the query (`CostRefusedError`), or no
    costing at all: an item with stock moves has its parts unknown and 0; the read does not
    fail."""
    hook = stocked_item(shop, "Silver hook", on_hand=10, cost="5")
    order, _ = _parts_order(shop, hook, quantity=1, per_unit=1)
    go, down = go_prices(shop.rows._pool, down=True)
    old = spool_pricer(_OldGo(GoRule(shop.rows._pool)))

    for prices in (down, old, None):
        costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, prices)
        assert costs is not None
        (line,) = costs.items
        assert (line.parts_minor, "parts" in line.unknown) == (0, True)
        assert costs.margin_state == "unknown"
    assert len(go.moved_calls) == 1


async def test_an_order_sums_its_items_parts(shop: Shop) -> None:
    hook = stocked_item(shop, "Silver hook", on_hand=20, cost="1.5")
    order = shop.order()
    first, second = shop.item(order, quantity=1), shop.item(order, quantity=3)
    for line in (first, second):
        shop.quoted(order, line)
        shop.lifecycle.set_item_parts(order.id, line.id, [ItemPart(item_id=hook, per_unit=1)], BY)
    order = shop.lifecycle.accept_order(order.id, BY)
    shop.fulfilled(order, shop.get_item(first))
    shop.fulfilled(order, shop.get_item(second))
    _, prices = go_prices(shop.rows._pool)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, prices)

    assert costs is not None
    # 1.5 rounds to 2 and 4.5 to 5: each item rounds once, and the order sums them.
    assert [i.parts_minor for i in costs.items] == [2, 5]
    assert costs.parts_minor == 7
    margins = await asyncio.to_thread(order_margins, shop.rows, [shop.get(order)], USD, prices)
    assert margins[order.id].cost_minor == costs.cost_minor


async def test_a_cost_unknown_move_makes_parts_unknown(shop: Shop) -> None:
    """R-P2-19: a take from an item with no lot opens a lot of unknown cost; its move
    makes the item's parts unknown, and the margin unknown."""
    bare = stocked_item(shop, "Bare hook", on_hand=0)
    order, _ = _parts_order(shop, bare, quantity=1, per_unit=1)
    _, prices = go_prices(shop.rows._pool)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, prices)

    assert costs is not None
    (line,) = costs.items
    assert "parts" in line.unknown and "parts" in costs.unknown
    assert line.parts_minor == 0
    assert (line.margin_state, costs.margin_state) == ("unknown", "unknown")


async def test_parts_of_an_order_outside_the_shops_currency_are_unknown(shop: Shop) -> None:
    """Stock costs are in the shop's currency, which Go's answer names: an order in another
    one cannot add them."""
    hook = stocked_item(shop, "Silver hook", on_hand=10, cost="5")
    order, _ = _parts_order(shop, hook, quantity=1, per_unit=1)
    with shop.rows._pool.connection() as conn:
        conn.execute(
            "INSERT INTO settings (name, value) VALUES ('orders_currency', '\"EUR\"')"
            " ON CONFLICT (name) DO UPDATE SET value = excluded.value"
        )
    eur_shop = CostRates(shop_currency="EUR", machine_rate_per_hour="0", labour_per_item="0")
    _, prices = go_prices(shop.rows._pool)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, eur_shop, prices)

    assert costs is not None
    assert (costs.items[0].parts_minor, "parts" in costs.items[0].unknown) == (0, True)


async def test_the_profit_report_carries_parts(shop: Shop) -> None:
    hook = stocked_item(shop, "Silver hook", on_hand=10, cost="5")
    order, _ = _parts_order(shop, hook, quantity=1, per_unit=3)
    accepted = shop.get(order).accepted_at
    assert accepted is not None
    _, prices = go_prices(shop.rows._pool)

    report = await asyncio.to_thread(
        lambda: profit_report(
            shop.rows,
            USD,
            since=accepted - timedelta(days=1),
            until=accepted + timedelta(days=1),
            prices=prices,
        )
    )

    model, total = report.rows
    assert (model.group, model.parts_minor) == ("model", 15)
    assert (total.group, total.parts_minor) == ("total", 15)


class Spools:
    """Go's ``inventory.Cost`` over spools of a cost per kg each: a use's cost is its grams
    at its spool's cost, to 4 places. A spool not in ``per_kg`` has no cost. With ``down``,
    Go is out of reach; with ``error``, each call raises it; a call that names a spool in
    ``refuse`` is refused as ``invalid_input``."""

    def __init__(
        self,
        per_kg: dict[UUID, str],
        *,
        down: bool = False,
        error: Exception | None = None,
        refuse: frozenset[UUID] = frozenset(),
    ) -> None:
        self.per_kg = per_kg
        self.down = down
        self.error = error
        self.refuse = refuse
        self.calls: list[list[CostQuery]] = []
        self.deadlines: list[timedelta | None] = []

    async def costs(
        self, queries: Sequence[CostQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[CostAnswer]:
        self.calls.append(list(queries))
        self.deadlines.append(schedule_to_close)
        if self.down:
            raise unavailable(
                "ScadBuddy's costing service did not answer. Try again.", unreachable=True
            )
        if self.error is not None:
            raise self.error
        if any(q.spool_ids[0] in self.refuse for q in queries):
            raise CostRefusedError(500, "the inventory activity failed: bad grams")
        answers = []
        for q in queries:
            per_kg = self.per_kg.get(q.spool_ids[0])
            cost = None
            if per_kg is not None and q.grams is not None:
                cost = (Decimal(per_kg) * q.grams / 1000).quantize(Decimal("0.0001"))
            answers.append(
                CostAnswer(
                    cost_per_kg=None if per_kg is None else Decimal(per_kg),
                    currency="USD",
                    method="average",
                    source="spool" if per_kg else "none",
                    priced=1 if per_kg else 0,
                    cost=cost,
                )
            )
        return answers

    async def newest_prices(
        self, offer_ids: Sequence[UUID], *, schedule_to_close: timedelta | None = None
    ) -> list[NewestPrice | None]:
        raise AssertionError("an order's cost asks no price point")

    async def line_costs(
        self, line_ids: Sequence[UUID], *, schedule_to_close: timedelta | None = None
    ) -> list[LineCost | None]:
        raise AssertionError("an order's cost asks no invoice line")

    async def moved(
        self, order_item_ids: Sequence[str], *, schedule_to_close: timedelta | None = None
    ) -> list[Moved]:
        raise AssertionError("these orders have no stock moves")

    async def parts_unit_costs(
        self, queries: Sequence[PartsQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[PartsAnswer]:
        raise AssertionError("an order's cost asks no parts estimate")


def lan_attempt(
    shop: Shop,
    pool: PgPool,
    order: Order,
    item: OrderItem,
    uses: list[tuple[UUID, float]],
    *,
    settled: bool = True,
    grams: float | None = None,
    outcome: str = "finished",
) -> tuple[Fulfilment, str]:
    """An attempt whose LAN run's one plate booked ``uses`` (spool, grams) on SB spools,
    settled as printed to the end unless ``settled`` is false, and its print followed to
    ``outcome``; its grams are the uses' unless ``grams`` says otherwise."""
    run_id = run_row(pool)
    t0 = datetime(2026, 11, 30, 9, tzinfo=UTC)
    lan = [{"subtask_name": "p1", "started_at": t0.isoformat(), "plate_id": 1}]
    result = {"library_file_id": 0, "copies": 1, "path": "native", "lan": lan}
    with pool.connection() as conn:
        conn.execute("UPDATE print_runs SET result = %s WHERE id = %s", (Jsonb(result), run_id))
    attempt = started(shop, order, item, run_id)
    record_uses(
        pool,
        run_id,
        "p1",
        [
            SlotUse(slot_id=n, spool_id=s, grams=g, plate_started_at=t0)
            for n, (s, g) in enumerate(uses, start=1)
        ],
    )
    if settled:
        settle_uses(pool, run_id, ["done"])
        settle(pool, run_id, outcome)
        followed = shop.lifecycle.follow_print(run_id)
        assert followed is not None
        attempt = followed
    recorded = shop.lifecycle.record_archive_facts(
        attempt,
        [],
        started_at=None,
        finished_at=None,
        actual_seconds=500,
        actual_grams=sum(g for _, g in uses) if grams is None else grams,
    )
    return recorded, run_id


async def test_an_attempt_is_costed_from_the_spools_that_printed_it(
    shop: Shop, pool: PgPool
) -> None:
    """#9301: each use of the run is its grams at its own spool's cost, as Go answers it;
    the sum is the attempt's filament, not estimated. The quote would price 10 g at 20."""
    order, item = sliced_order(shop)
    cheap, dear = sb_spool(pool), sb_spool(pool)
    lan_attempt(shop, pool, order, item, [(cheap, 6.0), (dear, 4.0)])
    go = Spools({cheap: "20", dear: "40.5"})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, spool_pricer(go))

    assert costs is not None
    [attempt] = costs.items[0].attempts
    # 6 g at 20 a kg is 0.12, 4 g at 40.5 is 0.162: 0.282, 28 minor.
    assert (attempt.filament_minor, attempt.filament_basis) == (28, "spools")
    assert "filament" not in attempt.estimated
    assert costs.items[0].actual_filament_minor == 28
    [queries] = go.calls
    assert sorted((str(q.spool_ids[0]), q.grams) for q in queries) == sorted(
        [(str(cheap), Decimal("6.0")), (str(dear), Decimal("4.0"))]
    )


def test_the_run_uses_name_their_spools(shop: Shop, pool: PgPool) -> None:
    order, item = sliced_order(shop)
    one, two = sb_spool(pool), sb_spool(pool)
    _, run_id = lan_attempt(shop, pool, order, item, [(one, 6.0), (two, 4.0)])

    with pool.connection() as conn:
        uses = prints.run_uses(conn, run_id)

    assert sorted(u.spool_id for u in uses) == sorted([str(one), str(two)])


async def test_an_open_use_falls_back_to_the_quote(shop: Shop, pool: PgPool) -> None:
    order, item = sliced_order(shop)
    one = sb_spool(pool)
    lan_attempt(shop, pool, order, item, [(one, 10.0)], settled=False)
    go = Spools({one: "20"})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, spool_pricer(go))

    assert costs is not None
    [attempt] = costs.items[0].attempts
    # 10 g at the quote's 2 minor a gram.
    assert (attempt.filament_minor, attempt.filament_basis) == (20, "quote")
    assert go.calls == []


async def test_grams_the_uses_do_not_hold_fall_back_to_the_quote(shop: Shop, pool: PgPool) -> None:
    """The attempt's grams count a slot no SB spool held: the spools' cost would miss it."""
    order, item = sliced_order(shop)
    one = sb_spool(pool)
    lan_attempt(shop, pool, order, item, [(one, 6.0)], grams=10.0)
    go = Spools({one: "20"})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, spool_pricer(go))

    assert costs is not None
    [attempt] = costs.items[0].attempts
    assert (attempt.filament_minor, attempt.filament_basis) == (20, "quote")
    assert go.calls == []


async def test_an_unpriced_spool_falls_back_estimated(shop: Shop, pool: PgPool) -> None:
    order, item = sliced_order(shop)
    priced, free = sb_spool(pool), sb_spool(pool)
    lan_attempt(shop, pool, order, item, [(priced, 6.0), (free, 4.0)])

    costs = await order_costs(
        shop.rows, NOT_LINKED, order.id, USD, spool_pricer(Spools({priced: "20"}))
    )

    assert costs is not None
    [attempt] = costs.items[0].attempts
    assert (attempt.filament_minor, attempt.filament_basis) == (20, "quote")
    assert "filament" in attempt.estimated


async def test_go_out_of_reach_falls_back_without_failing(
    shop: Shop, pool: PgPool, caplog: pytest.LogCaptureFixture
) -> None:
    order, item = sliced_order(shop)
    one, two = sb_spool(pool), sb_spool(pool)
    # A failed print gives the item back for the next.
    lan_attempt(shop, pool, order, item, [(one, 10.0)], outcome="failed")
    lan_attempt(shop, pool, order, item, [(two, 10.0)])
    go = Spools({one: "20", two: "20"}, down=True)

    with caplog.at_level(logging.WARNING, logger="scadbuddy.inventory.pricer"):
        costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, spool_pricer(go))

    assert costs is not None
    attempts = costs.items[0].attempts
    assert [(a.filament_minor, a.filament_basis) for a in attempts] == [(20, "quote")] * 2
    assert all("filament" in a.estimated for a in attempts)
    # One call for the whole read, at a read's deadline; `InventoryCore.costs` logs it.
    assert len(go.calls) == 1
    assert go.deadlines == [COST_READ_SCHEDULE_TO_CLOSE]
    assert [r for r in caplog.records if r.name == "scadbuddy.inventory.pricer"] == []


async def test_a_wrong_answer_falls_back_logged_once(
    shop: Shop, pool: PgPool, caplog: pytest.LogCaptureFixture
) -> None:
    """Any failure of the call, not only a problem, falls back: the read never fails."""
    order, item = sliced_order(shop)
    one = sb_spool(pool)
    lan_attempt(shop, pool, order, item, [(one, 10.0)])
    go = Spools({one: "20"}, error=ValueError("not an answer"))

    with caplog.at_level(logging.WARNING, logger="scadbuddy.inventory.pricer"):
        costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, spool_pricer(go))

    assert costs is not None
    [attempt] = costs.items[0].attempts
    assert (attempt.filament_minor, attempt.filament_basis) == (20, "quote")
    assert "filament" in attempt.estimated
    [line] = [r for r in caplog.records if r.name == "scadbuddy.inventory.pricer"]
    assert "ValueError" in line.getMessage()


def two_printed_orders(shop: Shop, pool: PgPool) -> list[Order]:
    """Two accepted orders, each with one attempt its LAN run's spool printed."""
    orders = []
    for _ in range(2):
        order, item = sliced_order(shop)
        lan_attempt(shop, pool, order, item, [(sb_spool(pool), 10.0)])
        orders.append(shop.get(order))
    return orders


async def test_go_down_is_waited_on_once_a_report(
    shop: Shop, pool: PgPool, caplog: pytest.LogCaptureFixture
) -> None:
    """A report of two batches with Go out of reach waits on one call: the pricer then
    answers unavailable at once, and logs nothing more."""
    first, second = two_printed_orders(shop, pool)
    assert first.accepted_at is not None and second.accepted_at is not None
    since, until = first.accepted_at - timedelta(days=1), second.accepted_at + timedelta(days=1)
    go = Spools({}, error=ValueError("not an answer"))
    prices = spool_pricer(go)

    with caplog.at_level(logging.WARNING, logger="scadbuddy.inventory.pricer"):
        report = await asyncio.to_thread(
            lambda: profit_report(shop.rows, USD, since=since, until=until, batch=1, prices=prices)
        )

    assert report.rows
    assert len(go.calls) == 1
    assert len([r for r in caplog.records if r.name == "scadbuddy.inventory.pricer"]) == 1


async def test_go_down_is_waited_on_once_a_margin_scan(
    shop: Shop, pool: PgPool, monkeypatch: pytest.MonkeyPatch
) -> None:
    two_printed_orders(shop, pool)
    monkeypatch.setattr(orders_api, "SCAN_PAGE_SIZE", 1)
    go = Spools({}, down=True)
    prices = spool_pricer(go)

    page = await asyncio.to_thread(
        orders_api._order_page,
        shop.rows,
        OrderFilter(),
        ["ok", "thin", "loss", "unknown"],
        None,
        10,
        USD,
        prices,
    )

    assert len(page.items) == 2
    assert len(go.calls) == 1


async def test_uses_of_no_grams_are_not_sent_and_cost_nothing(shop: Shop, pool: PgPool) -> None:
    """A use whose end booked 0 g costs 0 and is not asked of Go; a tiny one is sent as a
    plain decimal (`test_core_client_costs.py`)."""
    order, item = sliced_order(shop)
    one, none, tiny = sb_spool(pool), sb_spool(pool), sb_spool(pool)
    lan_attempt(shop, pool, order, item, [(one, 10.0), (none, 0.0), (tiny, 1e-07)])
    go = Spools({one: "20", none: "20", tiny: "20"})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, spool_pricer(go))

    assert costs is not None
    [attempt] = costs.items[0].attempts
    assert (attempt.filament_minor, attempt.filament_basis) == (20, "spools")
    [queries] = go.calls
    assert sorted(str(q.spool_ids[0]) for q in queries) == sorted([str(one), str(tiny)])


async def test_a_refused_attempt_does_not_unprice_the_others(shop: Shop, pool: PgPool) -> None:
    """Go refuses the batch as ``invalid_input``: each attempt is asked alone, so only the
    refused one falls back."""
    order, item = sliced_order(shop)
    bad, good = sb_spool(pool), sb_spool(pool)
    lan_attempt(shop, pool, order, item, [(bad, 10.0)], outcome="failed")
    lan_attempt(shop, pool, order, item, [(good, 6.0)])
    go = Spools({bad: "20", good: "20"}, refuse=frozenset({bad}))

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, spool_pricer(go))

    assert costs is not None
    failed, printed = costs.items[0].attempts
    assert failed.filament_basis == "quote" and "filament" in failed.estimated
    assert (printed.filament_minor, printed.filament_basis) == (12, "spools")
    assert len(go.calls) == 3


class SlowSpools(Spools):
    """`Spools` whose every call takes ``step`` seconds of ``clock``."""

    def __init__(
        self,
        per_kg: dict[UUID, str],
        *,
        clock: list[float],
        step: float = 2,
        refuse: frozenset[UUID] = frozenset(),
    ) -> None:
        super().__init__(per_kg, refuse=refuse)
        self.clock = clock
        self.step = step

    async def costs(
        self, queries: Sequence[CostQuery], *, schedule_to_close: timedelta | None = None
    ) -> list[CostAnswer]:
        self.clock[0] += self.step
        return await super().costs(queries, schedule_to_close=schedule_to_close)


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    """The pricer module's clock, in seconds, set by the test."""
    now = [0.0]
    monkeypatch.setattr(pricer_module, "clock", lambda: now[0])
    return now


async def test_the_retries_share_the_reads_deadline(
    shop: Shop, pool: PgPool, clock: list[float]
) -> None:
    """Go refuses the batch and each call takes 2 s: each attempt asked alone gets only
    what is left of the read's 5 s, and once none is left the rest are not asked."""
    order, item = sliced_order(shop)
    bad, *good = [sb_spool(pool) for _ in range(4)]
    lan_attempt(shop, pool, order, item, [(bad, 10.0)], outcome="failed")
    for n, spool in enumerate(good):
        last = n == len(good) - 1
        lan_attempt(
            shop, pool, order, item, [(spool, 6.0)], outcome="finished" if last else "failed"
        )
    go = SlowSpools(dict.fromkeys([bad, *good], "20"), refuse=frozenset({bad}), clock=clock)

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, spool_pricer(go))

    assert costs is not None
    assert go.deadlines == [
        COST_READ_SCHEDULE_TO_CLOSE,
        timedelta(seconds=3),
        timedelta(seconds=1),
    ]
    assert [a.filament_basis for a in costs.items[0].attempts] == [
        "quote",
        "spools",
        "quote",
        "quote",
    ]
    assert all("filament" in a.estimated for a in costs.items[0].attempts[2:])


def one_query() -> list[CostQuery]:
    return [CostQuery(spool_ids=[uuid4()], grams=Decimal(1))]


async def test_go_out_of_reach_is_remembered_by_every_pricer(clock: list[float]) -> None:
    """After one pricer finds Go out of reach, another does not ask it within
    ``GO_DOWN_MEMO``, and does after it."""
    with pytest.raises(ApiError):
        await asyncio.to_thread(spool_pricer(Spools({}, down=True)), one_query())
    go = Spools({})

    clock[0] = GO_DOWN_MEMO.total_seconds() - 1
    with pytest.raises(ApiError) as raised:
        await asyncio.to_thread(spool_pricer(go), one_query())
    assert raised.value.status == 503
    assert go.calls == []

    clock[0] = GO_DOWN_MEMO.total_seconds()
    await asyncio.to_thread(spool_pricer(go), one_query())
    assert len(go.calls) == 1


async def test_a_refusal_is_not_remembered(clock: list[float]) -> None:
    query = one_query()
    refusing = Spools({}, refuse=frozenset(query[0].spool_ids))
    with pytest.raises(CostRefusedError):
        await asyncio.to_thread(spool_pricer(refusing), query)
    go = Spools({})

    await asyncio.to_thread(spool_pricer(go), one_query())

    assert len(go.calls) == 1


async def test_an_order_outside_the_shops_currency_asks_go_nothing(
    shop: Shop, pool: PgPool
) -> None:
    """Go prices in the shop's currency: an order in another one keeps its quote, and is
    not marked unpriced for it."""
    order, item = sliced_order(shop)
    one = sb_spool(pool)
    lan_attempt(shop, pool, order, item, [(one, 10.0)])
    go = Spools({one: "20"})
    eur_shop = CostRates(shop_currency="EUR", machine_rate_per_hour="0", labour_per_item="0")

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, eur_shop, spool_pricer(go))

    assert costs is not None
    [attempt] = costs.items[0].attempts
    assert (attempt.filament_minor, attempt.filament_basis) == (20, "quote")
    assert "filament" not in attempt.estimated
    assert go.calls == []


def test_the_store_reads_the_uses_of_every_run_at_once(shop: Shop, pool: PgPool) -> None:
    order, item = sliced_order(shop)
    one, two, three = sb_spool(pool), sb_spool(pool), sb_spool(pool)
    _, first = lan_attempt(shop, pool, order, item, [(one, 6.0), (two, 4.0)], outcome="failed")
    _, second = lan_attempt(shop, pool, order, item, [(three, 5.0)], settled=False)

    uses = shop.rows.run_uses([second, first, first])

    assert {run: sorted(u.spool_id for u in found) for run, found in uses.items()} == {
        first: sorted([str(one), str(two)]),
        second: [str(three)],
    }
    assert [u.grams for u in uses[second]] == [None]
    with pool.connection() as conn:
        assert uses[first] == prints.run_uses(conn, first)


def test_a_run_id_with_like_characters_matches_only_itself(pool: PgPool) -> None:
    spool = sb_spool(pool)
    t0 = datetime(2026, 11, 30, 9, tzinfo=UTC)
    for run_id in ("r%", "r_", "rXY", "rX", "r%x"):
        record_uses(
            pool, run_id, "p1", [SlotUse(slot_id=1, spool_id=spool, grams=1.0, plate_started_at=t0)]
        )

    with pool.connection() as conn:
        uses = prints.runs_uses(conn, ["r%", "r_"])

    assert {run: [u.subtask for u in found] for run, found in uses.items()} == {
        "r%": ["p1"],
        "r_": ["p1"],
    }


async def test_a_single_refused_attempt_is_not_asked_again(shop: Shop, pool: PgPool) -> None:
    order, item = sliced_order(shop)
    bad = sb_spool(pool)
    lan_attempt(shop, pool, order, item, [(bad, 10.0)])
    go = Spools({bad: "20"}, refuse=frozenset({bad}))

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, spool_pricer(go))

    assert costs is not None
    [attempt] = costs.items[0].attempts
    assert attempt.filament_basis == "quote" and "filament" in attempt.estimated
    assert len(go.calls) == 1


async def test_an_attempt_with_no_run_takes_the_quote(shop: Shop) -> None:
    order, item = sliced_order(shop)
    attempt(shop, order, item, "succeeded", 2, 21.0, 82)
    go = Spools({})

    costs = await order_costs(shop.rows, NOT_LINKED, order.id, USD, spool_pricer(go))

    assert costs is not None
    assert [a.filament_basis for a in costs.items[0].attempts] == ["quote"]
    assert go.calls == []


async def test_the_profit_report_and_the_list_price_the_spools_that_printed(
    shop: Shop, pool: PgPool
) -> None:
    order, item = sliced_order(shop)
    cheap, dear = sb_spool(pool), sb_spool(pool)
    lan_attempt(shop, pool, order, item, [(cheap, 6.0), (dear, 4.0)])
    accepted = shop.get(order).accepted_at
    assert accepted is not None
    prices = spool_pricer(Spools({cheap: "20", dear: "40.5"}))

    page = await order_costs(shop.rows, NOT_LINKED, order.id, USD, prices)
    report = await asyncio.to_thread(
        lambda: profit_report(
            shop.rows,
            USD,
            since=accepted - timedelta(days=1),
            until=accepted + timedelta(days=1),
            prices=prices,
        )
    )
    margins = await asyncio.to_thread(order_margins, shop.rows, [order], USD, prices)

    assert page is not None and page.items[0].attempts[0].filament_minor == 28
    assert report.rows[0].cost_minor == page.items[0].cost_minor
    assert margins[order.id].cost_minor == page.cost_minor
