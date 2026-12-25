"""Storefront drafts (#5282, spec 2026-11-02 §5.4, §6.1): a visitor's cart is an order
with no customer and no number until it is submitted, one per visitor. The visitor row
holds only the sha256 of the visitor id."""

from __future__ import annotations

import asyncio
import hashlib
import threading
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any, cast

import psycopg
import pytest
from psycopg import Connection
from psycopg.rows import DictRow, dict_row

from scadbuddy.core.events import OrderChanged, OrderItemChanged
from scadbuddy.core.problems import ApiError
from scadbuddy.orders.lifecycle import (
    LabourRate,
    Lifecycle,
    LifecycleError,
    ManualQuoteInput,
    NewCustomItem,
    NewModelItem,
    NewRequestItem,
    UsdRate,
)
from scadbuddy.orders.models import CostEntryInput, Order, OrderFilter, TimeEntryInput
from scadbuddy.orders.printing import print_check
from scadbuddy.orders.printing import test_print_check as check_test_print
from scadbuddy.orders.quote import SliceQuoteRequest, quote_check
from scadbuddy.orders.store import ATTACHMENT_HOLDER, OrderStore
from scadbuddy.orders.storefront.visitors import Visitor, VisitorStore, visitor_actor
from scadbuddy.store.refs import BlobRefs
from tests.conftest import PgPool
from tests.orders.test_lifecycle import BY, Shop, resolved
from tests.orders.test_quote import DIALOG, POLICY

pytestmark = pytest.mark.requires_postgres


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


@pytest.fixture
def shop(rows: OrderStore) -> Shop:
    return Shop(rows)


@pytest.fixture
def visitors(pool: PgPool) -> VisitorStore:
    return VisitorStore(pool)


@pytest.fixture
def visitor(visitors: VisitorStore) -> Visitor:
    return visitors.ensure("v" * 43)


@pytest.fixture
def owner_conn(pg_conninfo: str, pool: PgPool) -> Iterator[Connection[DictRow]]:
    # ``pool`` first: it migrates the schema.
    with psycopg.connect(pg_conninfo, autocommit=True, row_factory=dict_row) as conn:
        yield conn


def order_counter(conn: Connection[DictRow]) -> list[Any]:
    return [r["last"] for r in conn.execute("SELECT last FROM order_numbers ORDER BY year")]


@pytest.fixture
def draft_with_item(shop: Shop, visitor: Visitor) -> Order:
    order = shop.lifecycle.ensure_draft(visitor.id, visitor_actor(visitor), currency="USD")
    shop.lifecycle.add_items(
        order.id, visitor_actor(visitor), [NewModelItem(resolved=resolved(), quantity=1)]
    )
    return order


def test_a_draft_needs_no_customer_and_no_number(
    shop: Shop, visitor: Visitor, owner_conn: Connection[DictRow]
) -> None:
    before = order_counter(owner_conn)
    by = visitor_actor(visitor)
    order = shop.lifecycle.ensure_draft(visitor.id, by, currency="USD")
    assert (order.source, order.customer_id, order.number, order.submitted_at) == (
        "storefront",
        None,
        None,
        None,
    )
    assert (order.storefront_visitor_id, order.status, order.created_by) == (
        visitor.id,
        "draft",
        by,
    )
    assert shop.lifecycle.ensure_draft(visitor.id, by, currency="USD").id == order.id
    assert order_counter(owner_conn) == before
    [created] = shop.rows.events(order.id)
    assert (created.kind, created.detail, created.by) == (
        "order.created",
        {"source": "storefront"},
        by,
    )
    assert shop.rows.draft_of(visitor.id) == order


def test_the_visitors_actor_names_its_row() -> None:
    now = datetime.now(UTC)
    actor = visitor_actor(Visitor(id="r1", created_at=now, last_seen_at=now))
    assert (actor.kind, actor.principal, actor.session) == (
        "visitor",
        "storefront_visitor:r1",
        None,
    )


def test_two_ensures_at_once_make_one_draft(
    shop: Shop, visitor: Visitor, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Both read "no draft" before either inserts: the unique index refuses the second
    # insert, and that call answers with the winner.
    barrier = threading.Barrier(2)
    real = OrderStore.draft_of
    first_reads: set[int] = set()

    def draft_of(self: OrderStore, visitor_id: str, **kw: Any) -> Order | None:
        found = real(self, visitor_id, **kw)
        me = threading.get_ident()
        if me not in first_reads:
            first_reads.add(me)
            barrier.wait(timeout=10)
        return found

    monkeypatch.setattr(OrderStore, "draft_of", draft_of)
    made: list[Order] = []

    def ensure() -> None:
        made.append(shop.lifecycle.ensure_draft(visitor.id, visitor_actor(visitor), currency="USD"))

    threads = [threading.Thread(target=ensure) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(made) == 2 and made[0].id == made[1].id
    drafts = shop.rows.orders(OrderFilter(source="storefront", unsubmitted=True), None, 10)[0]
    assert [d.id for d in drafts] == [made[0].id]


def test_a_back_office_order_still_needs_its_customer_and_number(
    owner_conn: Connection[DictRow],
) -> None:
    with pytest.raises(psycopg.errors.CheckViolation):
        owner_conn.execute("INSERT INTO orders (currency, created_by) VALUES ('USD', '{}')")
    # A storefront order once submitted needs them too.
    with pytest.raises(psycopg.errors.CheckViolation):
        owner_conn.execute(
            "INSERT INTO orders (currency, created_by, source, submitted_at)"
            " VALUES ('USD', '{}', 'storefront', now())"
        )
    with pytest.raises(psycopg.errors.CheckViolation):
        owner_conn.execute(
            "INSERT INTO orders (currency, created_by, source) VALUES ('USD', '{}', 'shop')"
        )


def test_one_draft_per_visitor(
    shop: Shop, visitor: Visitor, owner_conn: Connection[DictRow]
) -> None:
    shop.lifecycle.ensure_draft(visitor.id, visitor_actor(visitor), currency="USD")
    with pytest.raises(psycopg.errors.UniqueViolation):
        owner_conn.execute(
            "INSERT INTO orders (currency, created_by, source, storefront_visitor_id)"
            " VALUES ('USD', '{}', 'storefront', %s)",
            (visitor.id,),
        )


def test_the_visitor_is_found_by_its_token_hash_only(
    visitors: VisitorStore, owner_conn: Connection[DictRow]
) -> None:
    v = visitors.ensure("a" * 43)
    assert visitors.find("a" * 43) == v and visitors.find("b" * 43) is None
    row = owner_conn.execute("SELECT token_sha256 FROM storefront_visitors").fetchone()
    assert row is not None and row["token_sha256"] == sha256_hex("a" * 43)
    assert visitors.ensure("a" * 43).id == v.id


def test_find_touches_last_seen_at_at_most_once_a_minute(
    visitors: VisitorStore, owner_conn: Connection[DictRow]
) -> None:
    v = visitors.ensure("a" * 43)
    owner_conn.execute(
        "UPDATE storefront_visitors SET last_seen_at = now() - interval '30 seconds'"
    )
    recent = visitors.find("a" * 43)
    assert recent is not None and recent.last_seen_at < v.last_seen_at
    owner_conn.execute("UPDATE storefront_visitors SET last_seen_at = now() - interval '2 minutes'")
    touched = visitors.find("a" * 43)
    assert touched is not None and touched.last_seen_at > recent.last_seen_at
    assert touched.id == v.id


def _accept(shop: Shop, order: Order) -> object:
    return shop.lifecycle.accept_order(order.id, BY)


def _manual_quote(shop: Shop, order: Order) -> object:
    [item] = shop.rows.items(order.id)
    return shop.lifecycle.record_manual_quote(
        order.id, item.id, ManualQuoteInput(unit_price_minor=100, label="typed"), BY
    )


def _only_item(shop: Shop, order: Order) -> str:
    [item] = shop.rows.items(order.id)
    return item.id


def _custom_on_cart(shop: Shop, order: Order) -> str:
    """A custom item put on the cart by hand: no route may price one there."""
    with shop.rows.transaction() as conn:
        item = shop.rows.insert_custom_item(
            conn,
            order.id,
            title="Design",
            quantity=1,
            notes="",
            sku=None,
            requires_printing=False,
        )
    return item.id


ACTS: dict[str, Callable[[Shop, Order], object]] = {
    "accept": _accept,
    "manual_quote": _manual_quote,
    "accept_quote": lambda shop, order: shop.lifecycle.accept_quote(
        order.id, _only_item(shop, order), "any", BY
    ),
    "slice_quote": lambda shop, order: shop.lifecycle.record_slice_quote(
        order.id,
        _only_item(shop, order),
        cast(Any, None),
        [],
        sliced_sha256="0" * 64,
        sliced_blob_key="k",
        by=BY,
        revision_id=None,
    ),
    "archive_quote": lambda shop, order: shop.lifecycle.record_archive_quote(
        order.id, _only_item(shop, order), cast(Any, None), [], BY
    ),
    "claim_print": lambda shop, order: shop.lifecycle.claim_print(
        order.id,
        _only_item(shop, order),
        BY,
        request_id="r1",
        sliced_sha256=None,
        sliced_blob_key=None,
    ),
    "add_custom_item": lambda shop, order: shop.lifecycle.add_items(
        order.id, BY, [NewCustomItem(title="Design", quantity=1, unit_price_minor=500)]
    ),
    "add_custom_item_unaccepted": lambda shop, order: shop.lifecycle.add_items(
        order.id,
        BY,
        [NewCustomItem(title="Design", quantity=1, unit_price_minor=500, accept=False)],
    ),
    "price_custom_item": lambda shop, order: shop.lifecycle.update_item(
        order.id, _custom_on_cart(shop, order), BY, unit_price_minor=700
    ),
    "payment": lambda shop, order: shop.lifecycle.add_payment(order.id, BY, amount_minor=500),
    "payment_request": lambda shop, order: shop.lifecycle.open_payment_request(
        order.id, BY, kind="deposit", amount_minor=500, provider=None
    ),
    "cancel": lambda shop, order: shop.lifecycle.cancel_order(order.id, BY),
    "hold": lambda shop, order: shop.lifecycle.hold(order.id, BY),
    # The assistant's spend (#5330) writes money onto an order too.
    "assistant_cost": lambda shop, order: shop.lifecycle.add_assistant_cost(
        order.id,
        session_id="0b0e3c55-6f1e-4a39-9d0e-8a1c2b3d4e5f",
        order_item_id=None,
        cost_usd=Decimal("1"),
        usd_rate=UsdRate(Decimal("1"), "USD"),
        by=BY,
    ),
    # The sweep would drop them with the cart (review of #5789).
    "time_entry": lambda shop, order: shop.lifecycle.add_time_entry(
        order.id,
        TimeEntryInput(kind="design", minutes=5),
        BY,
        labour_rate=LabourRate(Decimal("30"), "USD"),
    ),
    "cost_entry": lambda shop, order: shop.lifecycle.add_cost_entry(
        order.id, CostEntryInput(kind="other", amount_minor=100), BY
    ),
}


@pytest.mark.parametrize("act", list(ACTS))
def test_the_shop_cannot_act_on_an_unsubmitted_draft(
    shop: Shop, draft_with_item: Order, act: str
) -> None:
    events = shop.kinds(draft_with_item)
    revisions = [shop.rows.revisions(i.id) for i in shop.rows.items(draft_with_item.id)]
    with pytest.raises(LifecycleError) as refused:
        ACTS[act](shop, draft_with_item)
    assert refused.value.slug == "order_not_submitted"
    assert str(refused.value) == f"cart {draft_with_item.id} is not yet submitted"
    # The refusal wrote nothing: no quote, no audit row, no repaired revision.
    items = shop.rows.items(draft_with_item.id)
    assert all(shop.rows.quotes(i.id) == [] for i in items)
    assert shop.rows.payments(draft_with_item.id) == []
    assert shop.rows.time_entries(draft_with_item.id) == []
    assert shop.rows.cost_entries(draft_with_item.id) == []
    with shop.rows.transaction() as conn:
        requests = conn.execute(
            "SELECT count(*) AS n FROM payment_requests WHERE order_id = %s", (draft_with_item.id,)
        ).fetchone()
    assert requests is not None and requests["n"] == 0
    assert shop.kinds(draft_with_item) == events
    assert [shop.rows.revisions(i.id) for i in items][: len(revisions)] == revisions
    after = shop.get(draft_with_item)
    assert (after.status, after.on_hold) == ("draft", False)


def test_a_refusal_names_a_cart_by_its_id(shop: Shop, draft_with_item: Order) -> None:
    with pytest.raises(LifecycleError) as refused:
        shop.lifecycle.update_item(draft_with_item.id, "nobody", BY, title="T")
    assert str(refused.value) == f"no item nobody of order cart {draft_with_item.id}"
    assert draft_with_item.label == f"cart {draft_with_item.id}"
    assert shop.order().label.startswith("ORD-")


def test_a_bad_visitor_id_is_refused(visitors: VisitorStore) -> None:
    for bad in ("a" * 42, "a" * 44, "a" * 42 + "+", "a" * 42 + "=", ""):
        with pytest.raises(ValueError):
            visitors.ensure(bad)
        with pytest.raises(ValueError):
            visitors.find(bad)
    assert visitors.find("-_" + "A" * 41) is None


def test_the_list_hides_drafts_unless_asked(shop: Shop, draft_with_item: Order) -> None:
    placed = shop.order()

    def ids(**filters: Any) -> list[str]:
        return [o.id for o in shop.rows.orders(OrderFilter(**filters), None, 10)[0]]

    assert ids() == [placed.id]
    assert ids(source="back_office") == [placed.id]
    assert ids(source="storefront") == []
    assert ids(unsubmitted=True) == [draft_with_item.id]
    assert ids(source="storefront", unsubmitted=True) == [draft_with_item.id]
    assert ids(source="back_office", unsubmitted=True) == []
    assert placed.source == "back_office" and placed.number is not None


def test_the_quote_and_print_checks_refuse_an_unsubmitted_draft(
    shop: Shop, draft_with_item: Order
) -> None:
    [item] = shop.rows.items(draft_with_item.id)
    request = SliceQuoteRequest.model_validate(DIALOG)
    with pytest.raises(ApiError) as quoting:
        quote_check(shop.rows, POLICY, draft_with_item.id, item.id, request)
    # Nothing past the order's row is read: no outputs, no blobs.
    with pytest.raises(ApiError) as printing:
        asyncio.run(
            print_check(shop.rows, cast(Any, None), cast(Any, None), draft_with_item.id, item.id)
        )
    with pytest.raises(ApiError) as testing:
        asyncio.run(
            check_test_print(
                shop.lifecycle,
                cast(Any, None),
                cast(Any, None),
                draft_with_item.id,
                item.id,
                "any",
                by=BY,
            )
        )
    for refused in (quoting, printing, testing):
        assert refused.value.status == 409
        assert refused.value.type == "https://scadbuddy.dev/problems/orders/order_not_submitted"


def test_a_carts_events_say_it_is_a_cart(shop: Shop, draft_with_item: Order) -> None:
    # #5282: the flow triggers skip them (`flow_triggers/events.py` `trigger_event`).
    placed = shop.order()
    shop.item(placed)
    told = [e for e in shop.events if isinstance(e, OrderChanged | OrderItemChanged)]
    assert {e.cart for e in told if e.order_id == draft_with_item.id} == {True}
    assert {e.cart for e in told if e.order_id == placed.id} == {False}


# -- the draft sweep (#5282, plan Task 10) --------------------------------------------

NOW = datetime.now(UTC)
#: Past the 30-day TTL the sweep is given below.
IDLE = timedelta(days=40)


@pytest.fixture
def refs(pool: PgPool) -> BlobRefs:
    return BlobRefs(pool)


@pytest.fixture
def lifecycle(rows: OrderStore, refs: BlobRefs) -> Lifecycle:
    return Shop(rows, refs).lifecycle


def holders(pool: PgPool, key: str) -> list[tuple[str, str]]:
    with pool.connection() as conn:
        found = conn.execute(
            "SELECT holder_kind, holder_id FROM blob_refs WHERE key = %s ORDER BY holder_id",
            (key,),
        ).fetchall()
    return [(r["holder_kind"], r["holder_id"]) for r in found]


def attachment_key(order: Order) -> str:
    return f"attachment-{order.id}"


def _idle(owner_conn: Connection[DictRow], order: Order | None, visitor: Visitor | None) -> None:
    if order is not None:
        owner_conn.execute(
            "UPDATE orders SET updated_at = %s WHERE id = %s", (NOW - IDLE, order.id)
        )
    if visitor is not None:
        owner_conn.execute(
            "UPDATE storefront_visitors SET last_seen_at = %s WHERE id = %s",
            (NOW - IDLE, visitor.id),
        )


def _draft(lifecycle: Lifecycle, visitor: Visitor) -> Order:
    by = visitor_actor(visitor)
    order = lifecycle.ensure_draft(visitor.id, by, currency="USD")
    lifecycle.add_items(
        order.id, by, [NewModelItem(resolved=resolved(), quantity=1)], cart_of=visitor.id
    )
    return order


@pytest.fixture
def idle_draft_with_request(
    lifecycle: Lifecycle, visitors: VisitorStore, owner_conn: Connection[DictRow]
) -> Order:
    """A cart with a model item and a design request whose file is held twice, as the
    storefront keeps it: the packed copy and the raw `request-file-<sha>` copy."""
    visitor = visitors.ensure("i" * 43)
    order = _draft(lifecycle, visitor)
    by = visitor_actor(visitor)
    [item] = lifecycle.add_items(
        order.id,
        by,
        [NewRequestItem(title="Design", quantity=1, notes="a hook")],
        cart_of=visitor.id,
    )
    with lifecycle.store.transaction() as conn:
        attachment = lifecycle.add_attachment(
            order.id,
            item.id,
            by,
            attachment_id=f"att-{order.id}",
            kind="image",
            role="reference",
            filename="hook.png",
            media_type="image/png",
            size_bytes=1,
            sha256="a" * 64,
            blob_key=attachment_key(order),
            caption="",
            cart_of=visitor.id,
            conn=conn,
        )
        lifecycle.store.hold_with_attachment(conn, f"request-file-{order.id}", attachment.id)
    _idle(owner_conn, order, visitor)
    return order


@pytest.fixture
def fresh_draft(lifecycle: Lifecycle, visitors: VisitorStore) -> Order:
    return _draft(lifecycle, visitors.ensure("f" * 43))


@pytest.fixture
def old_placed(shop: Shop, owner_conn: Connection[DictRow]) -> Order:
    order = shop.order()
    shop.item(order)
    _idle(owner_conn, order, None)
    return order


@pytest.fixture
def old_draft_recent_visitor(
    lifecycle: Lifecycle, visitors: VisitorStore, owner_conn: Connection[DictRow]
) -> Order:
    order = _draft(lifecycle, visitors.ensure("r" * 43))
    _idle(owner_conn, order, None)
    return order


def test_a_carts_files_say_a_visitor_put_them_there(
    lifecycle: Lifecycle, idle_draft_with_request: Order, pool: PgPool
) -> None:
    """A visitor starts none of the owner's flows (#5282): not when its file is added, nor
    when the sweep deletes the cart (#11618)."""
    lifecycle.sweep_drafts(NOW - timedelta(days=30))
    with pool.connection() as conn:
        conn.execute("SELECT scadbuddy_relay_events(1000)")
        rows = conn.execute(
            "SELECT payload FROM events WHERE kind = 'attachment.changed' ORDER BY seq"
        ).fetchall()
    said = [(r["payload"]["action"], r["payload"].get("visitor")) for r in rows]
    assert said == [("created", True), ("deleted", True)]


def test_the_sweep_deletes_an_idle_draft_its_attachments_and_their_holds(
    lifecycle: Lifecycle, idle_draft_with_request: Order, pool: PgPool
) -> None:
    key = attachment_key(idle_draft_with_request)
    assert lifecycle.sweep_drafts(NOW - timedelta(days=30)) == [idle_draft_with_request.id]
    assert lifecycle.store.order(idle_draft_with_request.id) is None
    assert holders(pool, key) == []
    assert holders(pool, f"request-file-{idle_draft_with_request.id}") == []
    assert lifecycle.store.attachments(idle_draft_with_request.id) == []
    assert lifecycle.store.items(idle_draft_with_request.id) == []


def test_the_sweep_tells_the_bus_the_cart_is_gone(
    rows: OrderStore, refs: BlobRefs, visitors: VisitorStore, owner_conn: Connection[DictRow]
) -> None:
    # Review of #5789: an open orders list and an ``order:<id>`` page drop it.
    shop = Shop(rows, refs)
    visitor = visitors.ensure("t" * 43)
    order = _draft(shop.lifecycle, visitor)
    _idle(owner_conn, order, visitor)
    shop.events.clear()
    assert shop.lifecycle.sweep_drafts(NOW - timedelta(days=30)) == [order.id]
    told = [(type(e), e.model_dump(include={"order_id", "cart", "deleted"})) for e in shop.events]
    assert told == [(OrderChanged, {"order_id": order.id, "cart": True, "deleted": True})]


def test_a_cart_kept_by_the_sweep_tells_nothing(
    rows: OrderStore, refs: BlobRefs, visitors: VisitorStore
) -> None:
    shop = Shop(rows, refs)
    _draft(shop.lifecycle, visitors.ensure("u" * 43))
    shop.events.clear()
    assert shop.lifecycle.sweep_drafts(NOW - timedelta(days=30)) == []
    assert shop.events == []


@pytest.mark.parametrize("table", ["order_time_entries", "order_cost_entries"])
def test_the_sweep_keeps_a_cart_with_a_time_or_cost_entry(
    lifecycle: Lifecycle,
    idle_draft_with_request: Order,
    owner_conn: Connection[DictRow],
    pool: PgPool,
    table: str,
) -> None:
    # Review of #5789: the lifecycle refuses them on a cart; one written past it (an
    # older row, a hand-made one) is never dropped with the cart.
    if table == "order_time_entries":
        owner_conn.execute(
            "INSERT INTO order_time_entries (id, order_id, kind, minutes, created_by)"
            " VALUES ('te1', %s, 'design', 5, '{}'::jsonb)",
            (idle_draft_with_request.id,),
        )
    else:
        owner_conn.execute(
            "INSERT INTO order_cost_entries (id, order_id, kind, amount_minor, created_by)"
            " VALUES ('ce1', %s, 'other', 100, '{}'::jsonb)",
            (idle_draft_with_request.id,),
        )
    _idle(owner_conn, idle_draft_with_request, None)
    assert lifecycle.sweep_drafts(NOW - timedelta(days=30)) == []
    _intact(lifecycle, idle_draft_with_request, pool)


def test_the_sweep_keeps_a_recent_draft_and_every_back_office_order(
    lifecycle: Lifecycle, fresh_draft: Order, old_placed: Order
) -> None:
    assert lifecycle.sweep_drafts(NOW - timedelta(days=30)) == []
    assert lifecycle.store.order(fresh_draft.id) is not None
    assert lifecycle.store.order(old_placed.id) is not None


def test_a_visitor_seen_recently_keeps_an_old_cart(
    lifecycle: Lifecycle, old_draft_recent_visitor: Order
) -> None:
    assert lifecycle.sweep_drafts(NOW - timedelta(days=30)) == []


def test_the_sweep_never_takes_a_submitted_storefront_order(
    shop: Shop, lifecycle: Lifecycle, owner_conn: Connection[DictRow]
) -> None:
    order = shop.order()
    owner_conn.execute(
        "UPDATE orders SET source = 'storefront', submitted_at = %s, updated_at = %s WHERE id = %s",
        (NOW - IDLE, NOW - IDLE, order.id),
    )
    assert lifecycle.sweep_drafts(NOW - timedelta(days=30)) == []
    assert lifecycle.store.order(order.id) is not None


def test_the_sweep_skips_a_draft_locked_by_a_visitors_write(
    lifecycle: Lifecycle, idle_draft_with_request: Order, pg_conninfo: str
) -> None:
    with psycopg.connect(pg_conninfo) as other, other.transaction():
        other.execute(
            "SELECT 1 FROM orders WHERE id = %s FOR UPDATE", (idle_draft_with_request.id,)
        )
        assert lifecycle.sweep_drafts(NOW - timedelta(days=30)) == []
    assert lifecycle.sweep_drafts(NOW - timedelta(days=30)) == [idle_draft_with_request.id]


def test_the_sweep_takes_at_most_its_limit(
    lifecycle: Lifecycle, visitors: VisitorStore, owner_conn: Connection[DictRow]
) -> None:
    drafts = []
    for letter in "xyz":
        visitor = visitors.ensure(letter * 43)
        order = _draft(lifecycle, visitor)
        _idle(owner_conn, order, visitor)
        drafts.append(order.id)
    first = lifecycle.sweep_drafts(NOW - timedelta(days=30), limit=2)
    assert len(first) == 2
    rest = lifecycle.sweep_drafts(NOW - timedelta(days=30), limit=2)
    assert sorted(first + rest) == sorted(drafts)


def _render(owner_conn: Connection[DictRow], visitor: Visitor, age: timedelta) -> None:
    owner_conn.execute(
        "INSERT INTO storefront_renders (visitor_id, client, listing_id, render_key, counted,"
        " created_at) VALUES (%s, '203.0.113.1', 'l1', 'k1', true, %s)",
        (visitor.id, NOW - age),
    )


def test_the_visitor_sweep_takes_idle_visitors_with_no_order_and_old_renders(
    shop: Shop,
    lifecycle: Lifecycle,
    visitors: VisitorStore,
    owner_conn: Connection[DictRow],
    pool: PgPool,
) -> None:
    idle = visitors.ensure("a" * 43)
    recent = visitors.ensure("b" * 43)
    with_cart = visitors.ensure("c" * 43)
    _draft(lifecycle, with_cart)
    for visitor in (idle, with_cart):
        _idle(owner_conn, None, visitor)
    _render(owner_conn, recent, timedelta(hours=2))
    _render(owner_conn, recent, timedelta(minutes=5))
    with pool.connection() as conn:
        swept = visitors.sweep(
            conn, visitors_before=NOW - timedelta(days=30), renders_before=NOW - timedelta(days=1)
        )
    assert swept == (1, 0)
    left = {r["id"] for r in owner_conn.execute("SELECT id FROM storefront_visitors")}
    assert left == {recent.id, with_cart.id}
    _render(owner_conn, recent, timedelta(days=2))
    with pool.connection() as conn:
        swept = visitors.sweep(
            conn, visitors_before=NOW - timedelta(days=30), renders_before=NOW - timedelta(days=1)
        )
    assert swept == (0, 1)
    ages = owner_conn.execute("SELECT count(*) AS n FROM storefront_renders").fetchone()
    assert ages is not None and ages["n"] == 2


def test_the_visitor_sweep_keeps_a_visitor_that_joined_an_account(
    visitors: VisitorStore,
    owner_conn: Connection[DictRow],
    pool: PgPool,
) -> None:
    joined = visitors.ensure("j" * 43)
    alone = visitors.ensure("k" * 43)
    customer = owner_conn.execute(
        "INSERT INTO customers (display_name) VALUES ('Ada') RETURNING id"
    ).fetchone()
    assert customer is not None
    account = owner_conn.execute(
        "INSERT INTO storefront_accounts (email, customer_id) VALUES ('ada@example.com', %s)"
        " RETURNING id",
        (customer["id"],),
    ).fetchone()
    assert account is not None
    owner_conn.execute(
        "UPDATE storefront_visitors SET account_id = %s WHERE id = %s",
        (account["id"], joined.id),
    )
    for visitor in (joined, alone):
        _idle(owner_conn, None, visitor)
    with pool.connection() as conn:
        swept = visitors.sweep(
            conn, visitors_before=NOW - timedelta(days=30), renders_before=NOW - timedelta(days=1)
        )
    assert swept == (1, 0)
    left = {r["id"] for r in owner_conn.execute("SELECT id FROM storefront_visitors")}
    assert left == {joined.id}


def _listed(lifecycle: Lifecycle) -> list[str]:
    """The sweep's candidates, read and released: a list that may be stale by the time
    each cart is taken."""
    with lifecycle.store.transaction() as conn:
        return lifecycle.store.idle_drafts(conn, before=NOW - timedelta(days=30), limit=200)


def _intact(lifecycle: Lifecycle, order: Order, pool: PgPool) -> None:
    assert lifecycle.store.order(order.id) is not None
    assert len(lifecycle.store.attachments(order.id)) == 1
    assert holders(pool, attachment_key(order)) == [(ATTACHMENT_HOLDER, f"att-{order.id}")]
    assert holders(pool, f"request-file-{order.id}") == [(ATTACHMENT_HOLDER, f"att-{order.id}")]


def test_a_visitor_seen_after_the_listing_keeps_its_cart(
    lifecycle: Lifecycle,
    idle_draft_with_request: Order,
    visitors: VisitorStore,
    pool: PgPool,
) -> None:
    # Review Minor 1: the visitor's touch commits between the listing and the cart's
    # own transaction; the predicate is checked again under the lock.
    assert _listed(lifecycle) == [idle_draft_with_request.id]
    assert visitors.find("i" * 43) is not None
    assert not lifecycle.sweep_draft(idle_draft_with_request.id, NOW - timedelta(days=30))
    _intact(lifecycle, idle_draft_with_request, pool)


def test_a_cart_changed_after_the_listing_loses_nothing(
    lifecycle: Lifecycle,
    idle_draft_with_request: Order,
    owner_conn: Connection[DictRow],
    pool: PgPool,
) -> None:
    # Review Minor 2: a cart that no longer qualifies keeps its attachments and holds.
    assert _listed(lifecycle) == [idle_draft_with_request.id]
    owner_conn.execute(
        "UPDATE orders SET updated_at = now() WHERE id = %s", (idle_draft_with_request.id,)
    )
    assert not lifecycle.sweep_draft(idle_draft_with_request.id, NOW - timedelta(days=30))
    _intact(lifecycle, idle_draft_with_request, pool)


def test_the_visitor_sweep_takes_at_most_its_limit(
    visitors: VisitorStore, owner_conn: Connection[DictRow], pool: PgPool
) -> None:
    # Review Minor 4: a backlog drains over later runs.
    old = [visitors.ensure(letter * 43) for letter in "pq"]
    for visitor in old:
        _idle(owner_conn, None, visitor)
        _render(owner_conn, visitor, timedelta(days=2))
    keeper = visitors.ensure("k" * 43)
    _render(owner_conn, keeper, timedelta(days=2))
    _render(owner_conn, keeper, timedelta(days=3))
    cutoffs = {
        "visitors_before": NOW - timedelta(days=30),
        "renders_before": NOW - timedelta(days=1),
    }
    with pool.connection() as conn:
        assert visitors.sweep(conn, **cutoffs, limit=1) == (1, 1)
    with pool.connection() as conn:
        assert visitors.sweep(conn, **cutoffs, limit=10) == (1, 2)
    with pool.connection() as conn:
        assert visitors.sweep(conn, **cutoffs, limit=10) == (0, 0)
