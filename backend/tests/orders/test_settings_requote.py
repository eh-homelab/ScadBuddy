"""A settings-only re-quote of an accepted item (#9091): a `slice` quote of the agreed
design with other slicer settings, on an `accepted`, `in_production` or `ready` order, for
any kind of item (a library file item too), while no attempt of it is accepted. The old
accepted price stands until the new quote is accepted."""

from __future__ import annotations

from typing import Any

import pytest

from scadbuddy.bambuddy.filaments import FilamentPlan
from scadbuddy.bambuddy.resolver import NozzleChoice, PrintChoices
from scadbuddy.core.problems import ApiError
from scadbuddy.orders.lifecycle import (
    QUOTE_HOLDER,
    FulfilmentInput,
    LifecycleError,
    ManualQuoteInput,
)
from scadbuddy.orders.models import LibraryFileRef, Order, OrderItem, PricingPolicy, Quote
from scadbuddy.orders.quote import (
    ArchiveQuoteRequest,
    SliceQuoteRequest,
    print_setup,
    quote_check,
)
from scadbuddy.orders.store import OrderStore
from scadbuddy.store.refs import BlobRefs
from tests.conftest import PgPool
from tests.orders.test_lifecycle import BY, Shop, _priced

pytestmark = pytest.mark.requires_postgres

FILE = LibraryFileRef(id=89, filename="bracket.3mf", library="bambuddy")

REQUEST = SliceQuoteRequest(
    filament_plan=FilamentPlan(slots=[]),
    choices=PrintChoices(nozzles=[NozzleChoice(size="0.4")]),
    process_overrides={"outer_wall_speed": "50"},
    filament_profiles=["silk-pla"],
)


@pytest.fixture
def shop(rows: OrderStore, pool: PgPool) -> Shop:
    return Shop(rows, BlobRefs(pool))


def accepted_library_item(shop: Shop, quantity: int = 1) -> tuple[Order, OrderItem]:
    order = shop.order()
    item = shop.lifecycle.add_library_item(order.id, BY, FILE, quantity=quantity)
    shop.quoted(order, item)
    return shop.lifecycle.accept_order(order.id, BY), shop.get_item(item)


def slice_quote(shop: Shop, order: Order, item: OrderItem, **setup: Any) -> Quote:
    """As the quote's run records one: the ref first, under the id made first."""
    priced, plates = _priced(shop)
    quote_id = f"q{len(shop.rows.quotes(item.id))}-{item.id}"
    assert shop.refs is not None
    shop.refs.add(f"quote-{quote_id}", QUOTE_HOLDER, quote_id)
    return shop.lifecycle.record_slice_quote(
        order.id,
        item.id,
        priced,
        plates,
        sliced_sha256="a" * 64,
        sliced_blob_key=f"quote-{quote_id}",
        by=BY,
        revision_id=shop.get_item(item).current_revision_id,
        quote_id=quote_id,
        choices=print_setup(REQUEST),
        filament_plan=REQUEST.filament_plan.model_dump(mode="json"),
        **setup,
    )


def accepted_quote(shop: Shop, item: OrderItem) -> Quote:
    return next(q for q in shop.rows.quotes(item.id) if q.accepted)


def test_a_library_item_in_production_is_quoted_again_with_new_settings(shop: Shop) -> None:
    order, item = accepted_library_item(shop, quantity=2)
    # An attempt recorded but not accepted locks nothing (#9091).
    shop.lifecycle.record_fulfilment(
        order.id, item.id, FulfilmentInput(quantity=1, outcome="partial"), BY
    )
    order, item = shop.get(order), shop.get_item(item)
    assert order.status == "in_production"
    old = accepted_quote(shop, item)

    quote_check(shop.rows, PricingPolicy(machine_rate_per_hour="1"), order.id, item.id, REQUEST)
    new = slice_quote(shop, order, item, part_settings={"1": {"layer_height": "0.16"}})

    assert (new.accepted, new.choices, new.part_settings) == (
        False,
        print_setup(REQUEST),
        {"1": {"layer_height": "0.16"}},
    )
    assert new.choices is not None and new.choices["filament_profiles"] == ["silk-pla"]
    # The agreed price stands until the new quote is accepted.
    assert accepted_quote(shop, item) == old

    item = shop.lifecycle.accept_quote(order.id, item.id, new.id, BY)
    assert item.status == "approved"
    assert accepted_quote(shop, item).id == new.id
    assert not next(q for q in shop.rows.quotes(item.id) if q.id == old.id).accepted


def test_a_model_item_takes_one_with_no_revision(shop: Shop) -> None:
    order, item = shop.accepted()
    revisions = shop.rows.revisions(item.id)
    new = slice_quote(shop, order, item)
    assert new.revision_id == item.current_revision_id
    assert shop.rows.revisions(item.id) == revisions
    item = shop.lifecycle.accept_quote(order.id, item.id, new.id, BY)
    assert (item.status, item.revised_after_acceptance) == ("approved", False)


def test_an_accepted_attempt_refuses_it(shop: Shop) -> None:
    order, item = accepted_library_item(shop, quantity=2)
    new = slice_quote(shop, order, item)
    attempt = shop.lifecycle.record_fulfilment(
        order.id, item.id, FulfilmentInput(quantity=1, outcome="succeeded"), BY
    )
    shop.lifecycle.accept_fulfilment(order.id, item.id, attempt.id, BY)
    item = shop.get_item(item)
    assert item.status == "failed" or item.status == "approved"

    with pytest.raises(ApiError) as checked:
        quote_check(shop.rows, PricingPolicy(machine_rate_per_hour="1"), order.id, item.id, REQUEST)
    assert checked.value.type.endswith("order_not_open")
    with pytest.raises(LifecycleError) as recorded:
        slice_quote(shop, order, item)
    assert recorded.value.slug == "item_locked"
    with pytest.raises(LifecycleError) as taken:
        shop.lifecycle.accept_quote(order.id, item.id, new.id, BY)
    assert taken.value.slug == "item_locked"


def test_only_a_slice_quote_is_a_settings_requote(shop: Shop) -> None:
    order, item = accepted_library_item(shop)
    with pytest.raises(LifecycleError) as typed:
        shop.lifecycle.record_manual_quote(
            order.id, item.id, ManualQuoteInput(unit_price_minor=1, label="typed"), BY
        )
    assert typed.value.slug == "item_locked"
    with pytest.raises(ApiError) as archive:
        quote_check(
            shop.rows,
            PricingPolicy(machine_rate_per_hour="1"),
            order.id,
            item.id,
            ArchiveQuoteRequest(),
        )
    assert archive.value.type.endswith("order_not_open")
