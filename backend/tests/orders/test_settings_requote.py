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
from scadbuddy.orders.revisions import RevisionAnswerInput
from scadbuddy.orders.store import OrderStore
from scadbuddy.orders.storefront.customers import customer_actor
from scadbuddy.orders.totals import item_price
from scadbuddy.store.refs import BlobRefs
from tests.conftest import PgPool
from tests.orders.storefront.test_customer_actor import storefront_order
from tests.orders.storefront.test_mail import link, queued
from tests.orders.test_lifecycle import BY, Shop, _priced, resolved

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
    # It names the quote it re-prices, which the page reads to offer its Accept.
    assert new.requotes_quote_id == old.id
    assert old.requotes_quote_id is None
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


# -- which quote is a settings re-quote, and who accepts one --------------------------


def test_a_slice_quote_made_before_acceptance_is_not_a_settings_requote(shop: Shop) -> None:
    order = shop.order()
    item = shop.lifecycle.add_library_item(order.id, BY, FILE, quantity=1)
    older = slice_quote(shop, order, item)
    shop.quoted(order, item)
    order = shop.lifecycle.accept_order(order.id, BY)
    agreed = accepted_quote(shop, item)

    with pytest.raises(LifecycleError) as taken:
        shop.lifecycle.accept_quote(order.id, item.id, older.id, BY)
    assert taken.value.slug == "quote_stale"
    assert accepted_quote(shop, item) == agreed


def test_a_settings_requote_of_an_earlier_agreed_price_is_stale(shop: Shop) -> None:
    order, item = accepted_library_item(shop)
    first = slice_quote(shop, order, item)
    second = slice_quote(shop, order, item)
    shop.lifecycle.accept_quote(order.id, item.id, second.id, BY)

    with pytest.raises(LifecycleError) as taken:
        shop.lifecycle.accept_quote(order.id, item.id, first.id, BY)
    assert taken.value.slug == "quote_stale"
    assert accepted_quote(shop, item).id == second.id


def test_a_settings_requote_of_another_library_file_is_stale(shop: Shop) -> None:
    order, item = accepted_library_item(shop)
    new = slice_quote(shop, order, item)
    shop.lifecycle.move_library_file(order.id, item.id, BY, FILE.id, 90, "bracket.3mf")

    with pytest.raises(LifecycleError) as taken:
        shop.lifecycle.accept_quote(order.id, item.id, new.id, BY)
    assert taken.value.slug == "quote_stale"


def test_a_settings_requote_of_another_revision_is_stale(shop: Shop) -> None:
    order, item = shop.accepted()
    new = slice_quote(shop, order, item)
    revision = shop.lifecycle.add_revision(order.id, item.id, BY, resolved(), after_acceptance=True)
    with shop.rows.transaction() as conn:
        # The item back in the settings re-quote's state on another revision, and the
        # quote naming none, so only the re-quote's own check of the revision is left.
        conn.execute(
            "UPDATE order_items SET revised_after_acceptance = false, status = 'approved'"
            " WHERE id = %s",
            (item.id,),
        )
        conn.execute("UPDATE order_item_quotes SET revision_id = NULL WHERE id = %s", (new.id,))
    assert shop.get_item(item).current_revision_id == revision.id

    with pytest.raises(LifecycleError) as taken:
        shop.lifecycle.accept_quote(order.id, item.id, new.id, BY)
    assert taken.value.slug == "quote_stale"


def test_only_the_shop_accepts_a_settings_requote(shop: Shop, pool: PgPool) -> None:
    order = storefront_order(shop, pool, 1)
    [item] = shop.rows.items(order.id)
    customer = customer_actor(shop.customer.id, "visitor-row-1")
    revision = shop.rows.revisions(item.id)[-1]
    shop.lifecycle.answer_revision(
        order.id, item.id, revision.id, RevisionAnswerInput(answer="accepted"), customer
    )
    order = shop.get(order)
    assert order.status == "accepted"
    agreed = accepted_quote(shop, item)
    new = slice_quote(shop, order, item)

    # The customer's own accept (the storefront order page's) never sees one.
    with pytest.raises(LifecycleError) as theirs:
        shop.lifecycle.accept_quote(order.id, item.id, new.id, customer)
    assert theirs.value.slug == "quote_not_found"
    # Nor does the shop accept it as the customer's.
    with pytest.raises(LifecycleError) as for_them:
        shop.lifecycle.accept_for_customer(order.id, item.id, "quote", new.id, "asked by phone", BY)
    assert for_them.value.slug == "requote_shop_accepts"
    assert accepted_quote(shop, item) == agreed

    shop.lifecycle.accept_quote(order.id, item.id, new.id, BY)
    assert accepted_quote(shop, item).id == new.id


def test_a_settings_requote_mails_the_customer_no_price(shop: Shop) -> None:
    """Only the shop accepts a settings re-quote, so the customer gets no `price_ready`
    mail for it; the item's first quote still mails one."""
    shop.lifecycle.mail_ready = lambda: True
    order = shop.order()
    item = shop.lifecycle.add_library_item(order.id, BY, FILE, quantity=1)
    link(shop.rows, order)
    shop.quoted(order, item)
    order = shop.lifecycle.accept_order(order.id, BY)
    assert len(queued(shop.rows, "price_ready")) == 1

    slice_quote(shop, order, shop.get_item(item))

    assert len(queued(shop.rows, "price_ready")) == 1


# -- the price policy of a settings re-quote's accept (#9090) -------------------------


def charged(shop: Shop, item: OrderItem) -> int:
    found = item_price(shop.get_item(item), shop.rows.quotes(item.id))
    assert found is not None
    return found[0]


def test_absorb_keeps_the_agreed_price_and_books_the_new_cost(shop: Shop) -> None:
    order, item = accepted_library_item(shop)
    agreed = accepted_quote(shop, item)
    new = slice_quote(shop, order, item)
    assert new.total_minor != agreed.total_minor

    shop.lifecycle.accept_quote(order.id, item.id, new.id, BY, price="absorb")

    taken = accepted_quote(shop, item)
    assert taken.id == new.id
    assert (taken.unit_price_minor, taken.total_minor) == (
        agreed.unit_price_minor,
        agreed.total_minor,
    )
    assert taken.unit_cost_minor == new.unit_cost_minor
    # The lines stay the slice's: they add up to the quoted price, not the agreed total.
    assert taken.lines == new.lines
    assert sum(line.amount_minor for line in taken.lines) == new.total_minor
    assert (taken.price_policy, taken.absorbed_minor) == (
        "absorb",
        new.total_minor - agreed.total_minor,
    )
    assert charged(shop, item) == agreed.total_minor
    [event] = [e for e in shop.rows.events(order.id) if e.kind == "quote.requote_priced"]
    assert event.detail["policy"] == "absorb"
    assert event.detail["agreed_quote_id"] == agreed.id
    assert event.detail["quoted_total_minor"] == new.total_minor
    assert event.detail["charged_total_minor"] == agreed.total_minor


def test_update_charge_charges_the_new_price(shop: Shop) -> None:
    order, item = accepted_library_item(shop)
    new = slice_quote(shop, order, item)

    shop.lifecycle.accept_quote(order.id, item.id, new.id, BY, price="update_charge")

    taken = accepted_quote(shop, item)
    assert (taken.id, taken.total_minor) == (new.id, new.total_minor)
    assert (taken.price_policy, taken.absorbed_minor) == ("update_charge", None)
    assert charged(shop, item) == new.total_minor


def test_a_price_policy_is_only_for_a_settings_requote(shop: Shop) -> None:
    order = shop.order()
    item = shop.lifecycle.add_library_item(order.id, BY, FILE, quantity=1)
    quote = shop.lifecycle.record_manual_quote(
        order.id, item.id, ManualQuoteInput(unit_price_minor=500, label="typed"), BY
    )
    with pytest.raises(LifecycleError) as taken:
        shop.lifecycle.accept_quote(order.id, item.id, quote.id, BY, price="absorb")
    assert taken.value.slug == "price_not_requote"


def test_the_one_step_print_takes_a_library_item_in_production(shop: Shop) -> None:
    """#9090's own case: a library file item of an `in_production` order whose attempt is
    recorded and not accepted is checked, then accepted once whatever retries."""
    order, item = accepted_library_item(shop, quantity=2)
    shop.lifecycle.record_fulfilment(
        order.id, item.id, FulfilmentInput(quantity=1, outcome="failed"), BY
    )
    order, item = shop.get(order), shop.get_item(item)
    assert (order.status, item.status) == ("in_production", "failed")
    with shop.rows.transaction() as conn:
        # The slice priced the item's quantity, as the quote's run prices it.
        conn.execute("UPDATE order_items SET quantity = 1 WHERE id = %s", (item.id,))
    new = slice_quote(shop, order, item)

    assert shop.lifecycle.check_settings_requote(order.id, item.id, new.id, BY).id == new.id
    shop.lifecycle.accept_requote_to_print(order.id, item.id, new.id, BY, "absorb")
    again = shop.lifecycle.accept_requote_to_print(order.id, item.id, new.id, BY, "update_charge")

    assert again.status == "approved"
    assert accepted_quote(shop, item).price_policy == "absorb"
    priced = [e for e in shop.rows.events(order.id) if e.kind == "quote.requote_priced"]
    assert len(priced) == 1
    # The accepted quote passes the check as it is.
    assert shop.lifecycle.check_settings_requote(order.id, item.id, new.id, BY).accepted


def test_the_one_step_print_refuses_a_stale_requote(shop: Shop) -> None:
    order, item = accepted_library_item(shop)
    first = slice_quote(shop, order, item)
    second = slice_quote(shop, order, item)
    shop.lifecycle.accept_quote(order.id, item.id, second.id, BY)
    with pytest.raises(LifecycleError) as checked:
        shop.lifecycle.check_settings_requote(order.id, item.id, first.id, BY)
    assert checked.value.slug == "quote_stale"


def test_the_one_step_print_check_refuses_a_print_in_flight(shop: Shop) -> None:
    """#11187: the check before the 202 refuses what the run's claim would refuse."""
    order, item = accepted_library_item(shop)
    new = slice_quote(shop, order, item)
    shop.lifecycle.claim_print(
        order.id, item.id, BY, request_id="req-1", sliced_sha256="a" * 64, sliced_blob_key="q-a"
    )
    with pytest.raises(LifecycleError) as checked:
        shop.lifecycle.check_settings_requote(order.id, item.id, new.id, BY)
    assert checked.value.slug == "print_in_flight"
