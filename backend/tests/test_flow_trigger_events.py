"""Order events as trigger events (#4252, orders spec §7.1): their keys, the subjects a
trigger is narrowed to, `match`, and the facts read from the order's row at fire time.
Print blocks (#9889) likewise, their facts read from the run's record of the block. A
registered payload kind (spec 2026-12-14 §3.5) builds its trigger event from its payload."""

from __future__ import annotations

import json
import logging
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from typing import Any

import pytest
from psycopg.types.json import Jsonb
from temporalio.exceptions import WorkflowAlreadyStartedError

from scadbuddy.bambuddy.print_run import PrintRunResult
from scadbuddy.bambuddy.runs import PrintRunStore
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.core.events import (
    JobEvent,
    OpaqueEvent,
    OrderChanged,
    OrderItemChanged,
    PrintBlocked,
    PrintUnblocked,
    decode_event,
)
from scadbuddy.flow_triggers.events import fire_event, trigger_event
from scadbuddy.flow_triggers.models import EventTiming, Trigger
from scadbuddy.flow_triggers.store import TriggerStore
from scadbuddy.printers.lan_models import AwaitedSpool, Block
from scadbuddy.printers.models import PrinterCreate
from scadbuddy.printers.store import PrinterStore
from scadbuddy.render.projection import JobProjection
from scadbuddy.workflows.flow_triggers import SCHEDULE_PREFIX
from tests.printers.conftest import KEK


def test_an_order_event_is_keyed_by_its_order() -> None:
    """Each fire adds the status change it is for (`_change_fires`)."""
    found = trigger_event(OrderChanged(order_id="o1", status="accepted"))
    assert found is not None
    assert found.kind == "order.changed"
    assert found.key == "order:o1"
    assert found.subjects == {"order": "o1"}
    assert found.facts == {"kind": "order.changed", "order_id": "o1", "status": "accepted"}


def test_an_item_event_is_keyed_by_its_item() -> None:
    found = trigger_event(
        OrderItemChanged(order_id="o1", item_id="i1", status="printed", attempt=2)
    )
    assert found is not None
    assert found.kind == "order_item.changed"
    assert found.key == "order_item:i1"
    assert found.subjects == {"order": "o1", "order_item": "i1"}
    assert found.facts["attempt"] == 2


def test_a_block_event_is_keyed_by_its_block() -> None:
    """#9889: ids only; `_block_fires` reads the rest from the run."""
    for event in (
        PrintBlocked(run_id="r1", block_id="r1:2"),
        PrintUnblocked(run_id="r1", block_id="r1:2"),
    ):
        found = trigger_event(event)
        assert found is not None
        assert found.kind == event.kind
        assert found.key == "block:r1:2"
        assert found.facts == {"kind": event.kind, "run_id": "r1", "block_id": "r1:2"}


def test_an_unrelated_event_fires_nothing() -> None:
    assert trigger_event(JobEvent(kind="job.running", job_id="j", slug="box")) is None


# -- registered payload kinds (spec 2026-12-14 §3.5) ------------------------------------

SPOOL_ID = "7E1B5C2A-0D3F-4A9B-8C6E-1F2A3B4C5D6E"
LEDGER_ROW = "0b8f6c1d-2e3a-4b5c-9d6e-7f8a9b0c1d2e"


def opaque(kind: str, **payload: Any) -> OpaqueEvent:
    """An event as the bus decodes a kind this process has no model for."""
    envelope = {"id": "ev1", "at": "2026-12-14T00:00:00Z", "kind": kind, "topics": []}
    event = decode_event(json.dumps({**envelope, "retention_seconds": 2592000, **payload}))
    assert isinstance(event, OpaqueEvent)
    return event


def test_spool_changed_builds_a_trigger_event() -> None:
    """Extra keys, such as `values_in_log`, are ignored; the spool id is stored lower case."""
    event = opaque(
        "spool.changed",
        spool_id=SPOOL_ID,
        event_id=LEDGER_ROW,
        event_kind="loaded",
        values_in_log=True,
        new_key=1,
    )
    found = trigger_event(event)
    assert found is not None
    assert found.kind == "spool.changed"
    assert found.key == "event:ev1"
    assert found.subjects == {"spool": SPOOL_ID.lower()}
    assert found.facts == {
        "kind": "spool.changed",
        "spool_id": SPOOL_ID.lower(),
        "event_id": LEDGER_ROW,
        "event_kind": "loaded",
    }


class _NoReads:
    """A trigger store that must not be read."""

    async def event_triggers(self, *_: Any) -> list[str]:
        raise AssertionError("the store was read")


async def test_ams_reading_builds_nothing_and_reads_no_store() -> None:
    event = opaque(
        "spool.changed", spool_id=SPOOL_ID, event_id=LEDGER_ROW, event_kind="ams_reading"
    )
    assert trigger_event(event) is None
    assert await fire_event(_Client(), "library", _NoReads(), event) == []  # type: ignore[arg-type]


def test_an_invalid_payload_builds_nothing(caplog: pytest.LogCaptureFixture) -> None:
    event = opaque("spool.changed", event_id=LEDGER_ROW, event_kind="loaded")
    with caplog.at_level(logging.WARNING, logger="scadbuddy.flow_triggers.events"):
        assert trigger_event(event) is None
    (warned,) = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert "spool.changed" in warned.getMessage()
    assert "ev1" in warned.getMessage()


def test_an_unregistered_opaque_kind_builds_nothing() -> None:
    assert trigger_event(opaque("fleet.message", body={"a": 1})) is None


def test_spool_type_changed_null_type_has_no_subject() -> None:
    found = trigger_event(opaque("spool_type.changed", type_id=None))
    assert found is not None
    assert found.subjects == {}
    assert found.facts == {"kind": "spool_type.changed", "type_id": None}
    typed = trigger_event(opaque("spool_type.changed", type_id=SPOOL_ID))
    assert typed is not None
    assert typed.subjects == {"spool_type": SPOOL_ID.lower()}


def test_price_settings_changed_has_no_subject() -> None:
    found = trigger_event(opaque("price_settings.changed", name="orders_currency"))
    assert found is not None
    assert found.subjects == {}
    assert found.facts == {"kind": "price_settings.changed", "name": "orders_currency"}


# -- the store --------------------------------------------------------------------------

pg = pytest.mark.requires_postgres


@pytest.fixture
def jobs(pg_conninfo: str) -> Iterator[JobProjection]:
    store = JobProjection(pg_conninfo, pool_size=4)
    store.open()
    try:
        yield store
    finally:
        store.close()


@pytest.fixture
def triggers(jobs: JobProjection) -> TriggerStore:
    return TriggerStore(jobs.pool)


async def on(triggers: TriggerStore, event: dict[str, Any]) -> str:
    trigger = await triggers.insert(
        Trigger.model_validate(
            {
                "id": str(uuid.uuid4()),
                "name": "fulfil",
                "definition_id": str(uuid.uuid4()),
                "kind": "event",
                "event": EventTiming.model_validate(event),
                "overlap": "skip",
                "paused": False,
                "created_by": {"kind": "browser"},
                "created_at": datetime.now(UTC),
            }
        )
    )
    return trigger.id


async def heard(triggers: TriggerStore, event: OrderChanged | OrderItemChanged) -> list[str]:
    found = trigger_event(event)
    assert found is not None
    return await triggers.event_triggers(found.kind, found.subjects, found.facts)


@pg
async def test_a_trigger_fires_on_its_order_only_and_on_the_statuses_it_matches(
    triggers: TriggerStore,
) -> None:
    every = await on(triggers, {"kind": "order.changed"})
    accepted = await on(triggers, {"kind": "order.changed", "match": {"status": ["accepted"]}})
    mine = await on(triggers, {"kind": "order.changed", "subject": {"kind": "order", "id": "o1"}})
    assert sorted(await heard(triggers, OrderChanged(order_id="o1", status="accepted"))) == sorted(
        [every, accepted, mine]
    )
    assert await heard(triggers, OrderChanged(order_id="o2", status="quoted")) == [every]


@pg
async def test_an_item_trigger_fires_on_its_order_or_its_item(triggers: TriggerStore) -> None:
    of_order = await on(
        triggers, {"kind": "order_item.changed", "subject": {"kind": "order", "id": "o1"}}
    )
    of_item = await on(
        triggers,
        {
            "kind": "order_item.changed",
            "subject": {"kind": "order_item", "id": "i1"},
            "match": {"status": ["printed", "failed"]},
        },
    )
    printed = OrderItemChanged(order_id="o1", item_id="i1", status="printed", attempt=1)
    assert sorted(await heard(triggers, printed)) == sorted([of_order, of_item])
    queued = OrderItemChanged(order_id="o1", item_id="i1", status="queued", attempt=1)
    assert await heard(triggers, queued) == [of_order]
    other = OrderItemChanged(order_id="o1", item_id="i2", status="printed", attempt=1)
    assert await heard(triggers, other) == [of_order]


@pg
async def test_a_trigger_stored_with_a_slug_still_fires_on_its_template(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    trigger_id = await on(triggers, {"kind": "render.finished"})
    with jobs.pool.connection() as conn:
        conn.execute(
            "UPDATE flow_triggers SET event = %s WHERE id = %s",
            (Jsonb({"kind": "render.finished", "slug": "box"}), trigger_id),
        )
    stored = await triggers.get(trigger_id)
    assert stored is not None and stored.event is not None
    assert stored.event.subject is not None and stored.event.subject.id == "box"
    box = trigger_event(JobEvent(kind="job.done", job_id="j", slug="box"))
    other = trigger_event(JobEvent(kind="job.done", job_id="j", slug="cup"))
    assert box is not None and other is not None
    assert await triggers.event_triggers(box.kind, box.subjects, box.facts) == [trigger_id]
    assert await triggers.event_triggers(other.kind, other.subjects, other.facts) == []


@pg
async def test_a_stored_event_that_no_longer_reads_stops_only_its_own_trigger(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    broken = await on(triggers, {"kind": "order.changed"})
    fine = await on(triggers, {"kind": "order.changed"})
    with jobs.pool.connection() as conn:
        conn.execute(
            "UPDATE flow_triggers SET event = %s WHERE id = %s",
            (Jsonb({"kind": "order.changed", "match": {"status": ["gone"]}}), broken),
        )
    assert await heard(triggers, OrderChanged(order_id="o1", status="quoted")) == [fine]


class _Client:
    def __init__(self) -> None:
        self.started: list[tuple[str, list[Any]]] = []

    async def start_workflow(self, _name: str, *, args: list[Any], id: str, **_: Any) -> None:
        self.started.append((id, args))


def new_order(jobs: JobProjection, item: bool = False) -> None:
    with jobs.pool.connection() as conn:
        conn.execute("INSERT INTO customers (id, display_name) VALUES ('c1', 'C')")
        conn.execute(
            "INSERT INTO orders (id, number, customer_id, currency, created_by)"
            " VALUES ('o1', 'ORD-2026-1', 'c1', 'USD', '{}')"
        )
        if item:
            conn.execute(
                "INSERT INTO order_items (id, order_id, position, quantity, title, kind)"
                " VALUES ('i1', 'o1', 0, 1, 'Bracket', 'custom')"
            )


def set_status(jobs: JobProjection, status: str, table: str = "orders", id_: str = "o1") -> None:
    with jobs.pool.connection() as conn:
        conn.execute(f"UPDATE {table} SET status = %s WHERE id = %s", (status, id_))


@pg
async def test_a_fire_takes_the_customer_from_the_order_row(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    trigger_id = await on(triggers, {"kind": "order.changed", "match": {"status": ["accepted"]}})
    new_order(jobs)
    set_status(jobs, "accepted")
    client = _Client()
    started = await fire_event(
        client,  # type: ignore[arg-type]
        "library",
        triggers,
        OrderChanged(order_id="o1", status="accepted"),
    )
    assert len(started) == 1
    (_, args) = client.started[0]
    assert args == [
        trigger_id,
        {"kind": "order.changed", "order_id": "o1", "status": "accepted", "customer_id": "c1"},
    ]
    # An order gone since fires nothing.
    assert (
        await fire_event(
            client,  # type: ignore[arg-type]
            "library",
            triggers,
            OrderChanged(order_id="gone", status="accepted"),
        )
        == []
    )


@pg
async def test_a_return_to_a_status_fires_again_and_an_edit_in_it_does_not(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    """One fire per status change (§7.1, review of #5644): `ready`, an edit while
    `ready`, `in_production`, `ready` again is two fires on `ready`, not one, nor three."""
    await on(triggers, {"kind": "order.changed", "match": {"status": ["ready"]}})
    await on(triggers, {"kind": "order_item.changed", "match": {"status": ["approved"]}})
    new_order(jobs, item=True)
    client = _Client()

    async def heard_order() -> list[str]:
        event = OrderChanged(order_id="o1", status="x")
        return await fire_event(client, "library", triggers, event)  # type: ignore[arg-type]

    set_status(jobs, "ready")
    first = await heard_order()
    assert len(first) == 1
    claim(triggers, first)
    assert await heard_order() == []  # an edit while ready: no change, no fire
    set_status(jobs, "in_production")
    assert await heard_order() == []
    set_status(jobs, "ready")
    second = await heard_order()
    assert len(second) == 1 and second != first

    async def heard_item() -> list[str]:
        event = OrderItemChanged(order_id="o1", item_id="i1", status="x")
        return await fire_event(client, "library", triggers, event)  # type: ignore[arg-type]

    set_status(jobs, "approved", "order_items", "i1")
    approved = await heard_item()
    claim(triggers, approved)
    set_status(jobs, "failed", "order_items", "i1")
    assert await heard_item() == []
    set_status(jobs, "approved", "order_items", "i1")
    again = await heard_item()
    assert len(again) == 1 and again != approved


def claim(triggers: TriggerStore, workflow_ids: list[str]) -> None:
    """What the fire's activity records first (`claim_fire`), so a fire is known."""
    with triggers._pool.connection() as conn:
        for workflow_id in workflow_ids:
            conn.execute(
                "INSERT INTO flow_trigger_fires (trigger_id, fire_key, run_id, outcome)"
                " SELECT id, %s, %s, 'started' FROM flow_triggers"
                " WHERE starts_with(%s, %s || id) LIMIT 1",
                (workflow_id, str(uuid.uuid4()), workflow_id, SCHEDULE_PREFIX),
            )


@pg
async def test_a_status_reached_before_the_trigger_listened_never_fires(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    """Review of #5644: a trigger made after the order reached its status fires nothing
    on the next edit or hold."""
    new_order(jobs)
    set_status(jobs, "accepted")
    await on(triggers, {"kind": "order.changed", "match": {"status": ["accepted"]}})
    client = _Client()
    event = OrderChanged(order_id="o1", status="accepted")
    assert await fire_event(client, "library", triggers, event) == []  # type: ignore[arg-type]


@pg
async def test_a_change_made_while_paused_never_fires_after_the_resume(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    """Review of #5644: resumed, a trigger hears only what changes from then on."""
    new_order(jobs)
    trigger_id = await on(triggers, {"kind": "order.changed", "match": {"status": ["accepted"]}})
    await triggers.set_paused(trigger_id, True, {"kind": "browser"}, "a while")
    set_status(jobs, "accepted")
    await triggers.set_paused(trigger_id, False, None, None)
    client = _Client()
    event = OrderChanged(order_id="o1", status="accepted")
    assert await fire_event(client, "library", triggers, event) == []  # type: ignore[arg-type]
    set_status(jobs, "ready")
    set_status(jobs, "accepted")
    assert len(await fire_event(client, "library", triggers, event)) == 1  # type: ignore[arg-type]


@pg
async def test_an_edit_that_makes_a_trigger_match_a_past_change_never_fires_it(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    """Review of #5644: an order became `ready` while the trigger matched `accepted`;
    edited to match `ready`, the next plain edit of the order fires nothing."""
    trigger_id = await on(triggers, {"kind": "order.changed", "match": {"status": ["accepted"]}})
    new_order(jobs)
    set_status(jobs, "ready")
    await triggers.update(
        trigger_id,
        {"event": {"kind": "order.changed", "match": {"status": ["ready"]}}},
        {"kind": "browser"},
        "browser",
    )
    client = _Client()
    event = OrderChanged(order_id="o1", status="ready")
    assert await fire_event(client, "library", triggers, event) == []  # type: ignore[arg-type]


@pg
async def test_changes_made_before_their_events_are_heard_each_fire(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    """X, Y, X before the first event is handled: two fires on X, each its own change."""
    await on(triggers, {"kind": "order.changed", "match": {"status": ["ready"]}})
    new_order(jobs)
    for status in ("ready", "in_production", "ready"):
        set_status(jobs, status)
    client = _Client()
    event = OrderChanged(order_id="o1", status="ready")
    assert len(await fire_event(client, "library", triggers, event)) == 2  # type: ignore[arg-type]


@pg
async def test_a_burst_heard_late_gives_no_fire_a_wrong_attempt(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    """Review of #5644: `printed` (attempt 1), `queued`, `printed` (attempt 2) before the
    first event is heard: two fires on `printed`, neither given attempt 1, which is only
    one of theirs. Heard in time, the change keeps its event's attempt."""
    await on(triggers, {"kind": "order_item.changed", "match": {"status": ["printed"]}})
    new_order(jobs, item=True)
    client = _Client()
    set_status(jobs, "printed", "order_items", "i1")
    event = OrderItemChanged(order_id="o1", item_id="i1", status="printed", attempt=1)
    claim(triggers, await fire_event(client, "library", triggers, event))  # type: ignore[arg-type]
    assert [args[1]["attempt"] for _, args in client.started] == [1]
    for status in ("queued", "printed", "queued", "printed"):
        set_status(jobs, status, "order_items", "i1")
    late = _Client()
    event = OrderItemChanged(order_id="o1", item_id="i1", status="printed", attempt=2)
    assert len(await fire_event(late, "library", triggers, event)) == 2  # type: ignore[arg-type]
    assert [args[1]["attempt"] for _, args in late.started] == [None, None]


@pg
async def test_a_rename_keeps_what_the_trigger_heard(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    """Review of #5644: only an edit of its event listens anew; a change made just before
    a rename, not yet heard, still fires."""
    trigger_id = await on(triggers, {"kind": "order.changed", "match": {"status": ["accepted"]}})
    new_order(jobs)
    set_status(jobs, "accepted")
    await triggers.update(trigger_id, {"name": "renamed"}, {"kind": "browser"}, "browser")
    client = _Client()
    event = OrderChanged(order_id="o1", status="accepted")
    assert len(await fire_event(client, "library", triggers, event)) == 1  # type: ignore[arg-type]


@pg
async def test_an_item_gone_since_fires_nothing(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    await on(triggers, {"kind": "order_item.changed"})
    new_order(jobs, item=True)
    with jobs.pool.connection() as conn:
        conn.execute("DELETE FROM order_items WHERE id = 'i1'")
    client = _Client()
    event = OrderItemChanged(order_id="o1", item_id="i1", status="draft")
    assert await fire_event(client, "library", triggers, event) == []  # type: ignore[arg-type]


def new_cart(jobs: JobProjection) -> None:
    """A storefront visitor's cart (#5282): no customer, no number, not submitted."""
    with jobs.pool.connection() as conn:
        conn.execute(
            "INSERT INTO orders (id, currency, created_by, source)"
            " VALUES ('cart', 'USD', '{}', 'storefront')"
        )
        conn.execute(
            "INSERT INTO order_items (id, order_id, position, quantity, title, kind)"
            " VALUES ('ci', 'cart', 0, 1, 'Bracket', 'custom')"
        )


@pg
async def test_a_carts_order_event_fires_no_trigger(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    # #5282: a visitor must never start the owner's flows.
    await on(triggers, {"kind": "order.changed"})
    await on(triggers, {"kind": "order_item.changed"})
    new_cart(jobs)
    client = _Client()
    for event in (
        OrderChanged(order_id="cart", status="draft", cart=True),
        OrderItemChanged(order_id="cart", item_id="ci", status="draft", cart=True),
    ):
        assert trigger_event(event) is None
        assert await fire_event(client, "library", triggers, event) == []  # type: ignore[arg-type]
    assert client.started == []


@pg
async def test_a_submitted_orders_event_still_fires(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    order_trigger = await on(triggers, {"kind": "order.changed"})
    item_trigger = await on(triggers, {"kind": "order_item.changed"})
    new_order(jobs, item=True)
    client = _Client()
    for event in (
        OrderChanged(order_id="o1", status="draft"),
        OrderItemChanged(order_id="o1", item_id="i1", status="draft"),
    ):
        assert len(await fire_event(client, "library", triggers, event)) == 1  # type: ignore[arg-type]
    assert [args[0] for _, args in client.started] == [order_trigger, item_trigger]


class _RejectingClient(_Client):
    """Temporal's `REJECT_DUPLICATE`: a second start of one workflow id is refused."""

    async def start_workflow(self, _name: str, *, args: list[Any], id: str, **_: Any) -> None:
        if any(started == id for started, _ in self.started):
            raise WorkflowAlreadyStartedError(id, _name)
        self.started.append((id, args))


_SINCE = datetime(2026, 12, 5, 9, tzinfo=UTC)
SPOOL = AwaitedSpool(slot_id=1, sb_number=12, label="S-12 PLA Red", side="L", since=_SINCE)


def _block(reason: str = "spools", *, ended: bool = False) -> Block:
    return Block.model_validate(
        {
            "block_id": "r1:1",
            "reason": reason,
            "detail": "Load S-12 PLA Red into the left AMS.",
            "waiting": 2,
            "spools": [SPOOL] if reason == "spools" else [],
            "since": _SINCE,
            "ended_at": _SINCE if ended else None,
            "how": "printer" if ended else None,
        }
    )


LIBRARY_7 = PrintSubject.library(7)


async def blocked_run(
    jobs: JobProjection,
    block: Block,
    subject: PrintSubject = LIBRARY_7,
    slug: str = "library-7",
) -> str:
    """A native run of ``subject`` on a registry printer named "Bench" whose result holds
    ``block``; the printer's id."""
    printer = (
        PrinterStore(jobs.pool, KEK)
        .create(PrinterCreate(serial="01P00A000000001", name="Bench"))
        .id
    )
    runs = PrintRunStore(jobs.pool)
    await runs.insert_accepted(
        "r1",
        subject=subject,
        key="k",
        slug=slug,
        workflow_id="print-k",
        workflow_run_id="w",
        retention=None,
        printer=printer,
    )
    result = PrintRunResult(library_file_id=7, copies=2, path="native", lan_waiting=[1, 2])
    await runs.succeed("r1", slug, result.model_copy(update={"blocks": [block]}))
    return printer


@pg
async def test_a_block_fires_each_trigger_once(triggers: TriggerStore, jobs: JobProjection) -> None:
    """#9889: a trigger on the printer and the block's reason fires once per block, with
    the block's facts and the printer's name; the same block heard twice starts nothing
    more. A trigger on another reason, another printer or another template fires nothing."""
    printer = await blocked_run(jobs, _block())
    mine = await on(
        triggers,
        {
            "kind": "print.blocked",
            "subject": {"kind": "printer", "id": printer},
            "match": {"reason": ["spools"]},
        },
    )
    of_file = await on(
        triggers, {"kind": "print.blocked", "subject": {"kind": "template", "id": "library-7"}}
    )
    await on(triggers, {"kind": "print.blocked", "match": {"reason": ["plate_clear"]}})
    await on(
        triggers,
        {"kind": "print.blocked", "subject": {"kind": "printer", "id": str(uuid.uuid4())}},
    )
    await on(triggers, {"kind": "print.blocked", "subject": {"kind": "template", "id": "box"}})
    client = _RejectingClient()
    event = PrintBlocked(run_id="r1", block_id="r1:1")

    first = await fire_event(client, "library", triggers, event)  # type: ignore[arg-type]
    again = await fire_event(client, "library", triggers, event)  # type: ignore[arg-type]

    assert len(first) == 2 and again == []
    assert sorted(args[0] for _, args in client.started) == sorted([mine, of_file])
    facts = client.started[0][1][1]
    assert facts == {
        "kind": "print.blocked",
        "run_id": "r1",
        "block_id": "r1:1",
        "slug": "library-7",
        "printer": printer,
        "printer_name": "Bench",
        "reason": "spools",
        "detail": "Load S-12 PLA Red into the left AMS.",
        "waiting": 2,
        "spools": [SPOOL.model_dump(mode="json")],
        "since": "2026-12-05T09:00:00Z",
    }


@pg
async def test_an_unblocked_trigger_reads_how_the_block_ended(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    printer = await blocked_run(jobs, _block("plate_clear", ended=True))
    await on(triggers, {"kind": "print.unblocked", "match": {"reason": ["plate_clear"]}})
    client = _Client()
    event = PrintUnblocked(run_id="r1", block_id="r1:1")
    assert len(await fire_event(client, "library", triggers, event)) == 1  # type: ignore[arg-type]
    assert client.started[0][1][1] == {
        "kind": "print.unblocked",
        "run_id": "r1",
        "block_id": "r1:1",
        "slug": "library-7",
        "printer": printer,
        "reason": "plate_clear",
        "how": "printer",
    }
    # A block the run does not hold fires nothing.
    gone = PrintUnblocked(run_id="r1", block_id="r1:9")
    assert await fire_event(client, "library", triggers, gone) == []  # type: ignore[arg-type]
    assert await triggers.block_ended("r1", "r1:1")
    assert await triggers.block_ended("r1", "r1:9")


@pg
async def test_a_block_keeps_its_slug_once_its_output_is_gone(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    """The slug is the run's own (`print_runs.slug`): a run of an output that no `outputs`
    row holds any more still fires a trigger narrowed to its template, with that slug."""
    await blocked_run(jobs, _block(), PrintSubject.output("a" * 32), "coaster")
    with jobs.pool.connection() as conn:
        held = conn.execute("SELECT 1 FROM outputs WHERE output_id = %s", ("a" * 32,)).fetchone()
    assert held is None
    coaster = await on(
        triggers, {"kind": "print.blocked", "subject": {"kind": "template", "id": "coaster"}}
    )
    client = _Client()
    event = PrintBlocked(run_id="r1", block_id="r1:1")
    assert len(await fire_event(client, "library", triggers, event)) == 1  # type: ignore[arg-type]
    (_, args) = client.started[0]
    assert args[0] == coaster
    assert args[1]["slug"] == "coaster"
