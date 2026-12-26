"""`PrintRunStore` (#470, #1052): a run's record in Postgres, written only by its
`PrintRun` workflow's activities."""

from __future__ import annotations

import asyncio
import logging
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any, cast

import psycopg
import pytest
from psycopg import Connection
from temporalio.service import RPCError, RPCStatusCode

from scadbuddy.bambuddy.print_run import PrintRunResult
from scadbuddy.bambuddy.runs import (
    LOST,
    LOST_UNQUEUED,
    PrintRun,
    PrintRunError,
    PrintRunStore,
)
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.core.events import Event, PrintBlocked, PrintRunEvent, PrintUnblocked
from scadbuddy.filament.catalog import CatalogStore
from scadbuddy.filament.models import Material, SpoolCreate
from scadbuddy.filament.spools import FilamentSpoolStore
from scadbuddy.printers.lan_models import AwaitedSpool, Block, LanQueued, LanStarted, LanStopped
from scadbuddy.printers.models import PrinterCreate
from scadbuddy.printers.progress import live_place, with_live_place
from scadbuddy.printers.store import PrinterStore
from scadbuddy.render.pg_store import MIGRATIONS_DIR
from scadbuddy.render.projection import JobProjection
from scadbuddy.workflows import client as client_module
from scadbuddy.workflows.client import reconcile_lost_runs
from tests.conftest import PgPool
from tests.printers.conftest import KEK
from tests.support.temporal import DownClient, namespace_not_found_error, temporal_client

pytestmark = pytest.mark.requires_postgres

OUTPUT = "a" * 32
RESULT = PrintRunResult(library_file_id=1, copies=1, bambuddy_url="http://b/queue")
_AT = datetime(2026, 11, 29, 9, tzinfo=UTC)
REFUSED = PrintRunError(status=422, title="Unprocessable Content", detail="no spool")


class Events:
    """Records what is published inside a transaction."""

    def __init__(self) -> None:
        self.published: list[Event] = []

    def publish_in(self, conn: Connection[Any], event: Event) -> None:
        self.published.append(event)


@pytest.fixture
def jobs(pg_conninfo: str) -> Iterator[JobProjection]:
    """The pool the runs share with the render projection, as the app builds it."""
    store = JobProjection(pg_conninfo, pool_size=2)
    store.open()
    try:
        yield store
    finally:
        store.close()


@pytest.fixture
def events() -> Events:
    return Events()


@pytest.fixture
def store(jobs: JobProjection, events: Events) -> PrintRunStore:
    return PrintRunStore(jobs.pool, events=events)


async def accept(
    store: PrintRunStore, key: str = "k", *, run_id: str = "r1", wf_run: str = "w1"
) -> PrintRun:
    return await store.insert_accepted(
        run_id,
        subject=PrintSubject.output(OUTPUT),
        key=key,
        slug="demo",
        workflow_id=f"print-{key}",
        workflow_run_id=wf_run,
        retention=None,
    )


async def test_insert_accepted_twice_returns_the_first_row_and_publishes_once(
    store: PrintRunStore, events: Events
) -> None:
    """Temporal retries the first activity when its worker died after the commit but
    before it reported (§4.2 step 3): the retry must not add a row or announce twice."""
    first = await accept(store, run_id="r1")
    again = await accept(store, run_id="r2")

    assert again.id == first.id == "r1"
    assert again.status == "running"
    assert [type(e) for e in events.published] == [PrintRunEvent]


async def test_a_new_execution_of_the_same_workflow_id_is_a_new_row(store: PrintRunStore) -> None:
    first = await accept(store, run_id="r1", wf_run="w1")
    second = await accept(store, run_id="r2", wf_run="w2")
    assert {first.id, second.id} == {"r1", "r2"}


async def test_finish_is_guarded_on_running_and_publishes_in_the_transaction(
    store: PrintRunStore, events: Events
) -> None:
    run = await accept(store)
    done = await store.succeed(run.id, "demo", RESULT)
    late = await store.fail(run.id, "demo", REFUSED)

    assert done.status == "succeeded" and done.result == RESULT
    assert late.status == "succeeded"  # the second end changed nothing
    assert len(events.published) == 2  # accepted, succeeded; not the no-op fail


async def test_update_result_rewrites_only_a_succeeded_run(
    store: PrintRunStore, events: Events
) -> None:
    """#4541: a LAN run's later starts rewrite its result; a running or failed run's
    record is never touched, and the change is announced as the end was."""
    running = await accept(store)
    later = RESULT.model_copy(update={"lan_waiting": [1]})
    assert (await store.update_result(running.id, "demo", later)).result is None
    await store.succeed(running.id, "demo", RESULT)
    updated = await store.update_result(running.id, "demo", later)
    assert updated.status == "succeeded" and updated.result == later
    assert (await store.get(running.id)) == updated
    assert len(events.published) == 3  # accepted, succeeded, updated; not the no-op
    failed = await accept(store, "k2", run_id="r2", wf_run="w2")
    await store.fail(failed.id, "demo", REFUSED)
    assert (await store.update_result(failed.id, "demo", later)).result is None
    with pytest.raises(LookupError):
        await store.update_result("nope", "demo", later)


WAITING = RESULT.model_copy(update={"path": "native", "lan_waiting": [1]})


def _block(n: int, *, ended: bool = False, how: str | None = None) -> Block:
    return Block(
        block_id=f"r1:{n}",
        reason="plate_clear",
        detail="Clear the plate.",
        waiting=1,
        since=_AT,
        ended_at=_AT + timedelta(minutes=n) if ended else None,
        how=cast(Any, how or ("answered" if ended else None)),
    )


def _block_events(events: Events) -> list[tuple[str, str, str]]:
    return [
        (e.kind, e.run_id, e.block_id)
        for e in events.published
        if isinstance(e, PrintBlocked | PrintUnblocked)
    ]


async def _waiting_run(store: PrintRunStore) -> PrintRun:
    run = await accept(store)
    await store.succeed(run.id, "demo", WAITING)
    return run


async def test_a_new_block_publishes_print_blocked(store: PrintRunStore, events: Events) -> None:
    """#9889: a block new in the result is announced in the write that records it, beside
    its ``print.run``."""
    run = await _waiting_run(store)
    await store.update_result(run.id, "demo", WAITING.model_copy(update={"blocks": [_block(1)]}))
    assert _block_events(events) == [("print.blocked", "r1", "r1:1")]
    assert isinstance(events.published[-1], PrintRunEvent)
    assert await store.block("r1", "r1:1") == _block(1)
    assert await store.block("r1", "r1:2") is None
    assert await store.block("nope", "r1:1") is None


async def test_an_ended_block_publishes_print_unblocked(
    store: PrintRunStore, events: Events
) -> None:
    """A block whose ``ended_at`` became set is ``print.unblocked``; a block new and ended in
    one write is both, blocked first."""
    run = await _waiting_run(store)
    await store.update_result(run.id, "demo", WAITING.model_copy(update={"blocks": [_block(1)]}))
    ended = [_block(1, ended=True), _block(2, ended=True)]
    await store.update_result(run.id, "demo", WAITING.model_copy(update={"blocks": ended}))
    assert _block_events(events) == [
        ("print.blocked", "r1", "r1:1"),
        ("print.unblocked", "r1", "r1:1"),
        ("print.blocked", "r1", "r1:2"),
        ("print.unblocked", "r1", "r1:2"),
    ]


async def test_an_unchanged_result_publishes_no_block_event(
    store: PrintRunStore, events: Events
) -> None:
    """The same blocks written again (a retried activity), or a write that changes another
    field and leaves the blocks as they were, announces no block."""
    run = await _waiting_run(store)
    blocked = WAITING.model_copy(update={"blocks": [_block(1)]})
    await store.update_result(run.id, "demo", blocked)
    await store.update_result(run.id, "demo", blocked)
    await store.update_result(run.id, "demo", blocked.model_copy(update={"lan_waiting": [1, 2]}))
    assert _block_events(events) == [("print.blocked", "r1", "r1:1")]


async def test_a_swept_run_ends_its_open_block(store: PrintRunStore, events: Events) -> None:
    """A stop recorded outside the sequence (`record_lan_stopped`) ends the open block
    ``stopped`` and announces it; an ended block stays as it was."""
    run = await _waiting_run(store)
    blocks = [_block(1, ended=True), _block(2)]
    await store.update_result(run.id, "demo", WAITING.model_copy(update={"blocks": blocks}))
    events.published.clear()

    stopped = await store.record_lan_stopped(
        run.id, LanStopped(stage="cancelled", message="Stopped.")
    )

    assert stopped is not None and stopped.result is not None
    first, second = stopped.result.blocks
    assert first == _block(1, ended=True)
    assert second.how == "stopped" and second.ended_at is not None
    assert _block_events(events) == [("print.unblocked", "r1", "r1:2")]
    assert isinstance(events.published[-1], PrintRunEvent)

    # The sequence's own late write ends the same block another way: it ended already.
    late = stopped.result.model_copy(update={"blocks": [first, _block(2, ended=True, how="other")]})
    events.published.clear()
    await store.update_result(run.id, "demo", late)
    assert _block_events(events) == []


async def test_a_stop_ends_an_open_block_with_nothing_left_to_start(
    store: PrintRunStore, events: Events
) -> None:
    """A run whose prints all started but whose block is still open has it ended
    ``stopped`` by a stop; nothing waits, so no stop is recorded on the run."""
    run = await accept(store)
    await store.succeed(run.id, "demo", RESULT.model_copy(update={"path": "native"}))
    open_block = RESULT.model_copy(update={"path": "native", "blocks": [_block(1)]})
    await store.update_result(run.id, "demo", open_block)
    events.published.clear()

    stopped = await store.record_lan_stopped(
        run.id, LanStopped(stage="cancelled", message="Stopped.")
    )

    assert stopped is not None and stopped.result is not None
    (block,) = stopped.result.blocks
    assert block.how == "stopped" and block.ended_at is not None
    assert stopped.result.lan_stopped is None
    assert _block_events(events) == [("print.unblocked", "r1", "r1:1")]


async def test_a_clear_said_ends_the_open_plate_clear_block_at_once(
    store: PrintRunStore, events: Events
) -> None:
    """#9889 (I1): a clear said from the Prints page, the assistant or another flow ends
    the open ``plate_clear`` block ``answered`` and publishes ``print.unblocked`` in its
    own write, before any next start. The sequence's later record of that block, ended at
    its own time, keeps the first end and publishes nothing; a resend of the record from
    before the clear does not open it again."""
    run = await _waiting_run(store)
    awaiting = WAITING.model_copy(update={"lan_awaiting_clear": True, "blocks": [_block(1)]})
    await store.update_result(run.id, "demo", awaiting)
    events.published.clear()

    said = await store.record_clear_said(run.id, 0)

    assert said is not None and said.result is not None
    (block,) = said.result.blocks
    assert block.how == "answered" and block.ended_at is not None
    assert said.result.open_block() is None
    assert _block_events(events) == [("print.unblocked", "r1", "r1:1")]
    assert isinstance(events.published[-1], PrintRunEvent)

    events.published.clear()
    later = said.result.model_copy(
        update={"lan_clear_said": False, "blocks": [_block(1, ended=True)]}
    )
    recorded = await store.update_result(run.id, "demo", later)
    assert recorded.result is not None and recorded.result.blocks == [block]
    resent = await store.update_result(run.id, "demo", awaiting)
    assert resent.result is not None and resent.result.blocks == [block]
    assert _block_events(events) == []


async def test_a_clear_said_leaves_a_block_of_another_reason_open(
    store: PrintRunStore, events: Events
) -> None:
    """Only a ``plate_clear`` block ends with a clear."""
    run = await _waiting_run(store)
    busy = _block(1).model_copy(update={"reason": "printer_busy"})
    awaiting = WAITING.model_copy(update={"lan_awaiting_clear": True, "blocks": [busy]})
    await store.update_result(run.id, "demo", awaiting)
    events.published.clear()

    said = await store.record_clear_said(run.id, 0)

    assert said is not None and said.result is not None
    assert said.result.blocks == [busy]
    assert _block_events(events) == []


async def test_a_first_write_that_holds_a_block_publishes_print_blocked(
    store: PrintRunStore, events: Events
) -> None:
    """Every writer of a result announces its blocks: a run that succeeds already
    holding an open block publishes ``print.blocked`` with its ``print.run``."""
    run = await accept(store)
    await store.succeed(run.id, "demo", WAITING.model_copy(update={"blocks": [_block(1)]}))
    assert _block_events(events) == [("print.blocked", "r1", "r1:1")]
    assert isinstance(events.published[-1], PrintRunEvent)


async def test_lan_waiting_reads_each_printers_oldest_run_with_prints_to_start(
    store: PrintRunStore, jobs: JobProjection
) -> None:
    """#4942: the Prints page's controls. A printer's oldest succeeded run whose prints
    still to start were neither all started nor stopped; nothing for any other run. With
    two runs queued on one busy printer (#6871), it is the one `queue_place` puts first,
    so the card's controls start the runs in the order the print dialog announced."""
    printers = PrinterStore(jobs.pool, KEK)
    one = printers.create(PrinterCreate(serial="01P00A000000001", name="One")).id
    two = printers.create(PrinterCreate(serial="01P00A000000002", name="Two")).id
    waiting = RESULT.model_copy(update={"path": "native", "lan_waiting": [1]})
    stopped = waiting.model_copy(
        update={"lan_stopped": LanStopped(stage="cancelled", message="Stopped.")}
    )
    for run_id, printer, result in [
        ("old", one, waiting),
        ("new", one, waiting),
        ("stopped", two, stopped),
        ("done", two, RESULT),
    ]:
        await store.insert_accepted(
            run_id,
            subject=PrintSubject.output(OUTPUT),
            key=run_id,
            slug="demo",
            workflow_id=f"print-{run_id}",
            workflow_run_id="w",
            retention=None,
            printer=printer,
        )
        await store.succeed(run_id, "demo", result)
    running = await accept(store, "k3", run_id="running", wf_run="w3")
    assert running.status == "running"
    found = await store.lan_waiting([one, two])
    assert {printer: run.id for printer, run in found.items()} == {one: "old"}
    assert await store.queue_place(one, "old") == 1
    assert await store.queue_place(one, "new") == 2
    assert await store.lan_waiting([]) == {}


async def test_a_run_waiting_for_its_spools_never_hides_a_run_that_can_print(
    store: PrintRunStore, jobs: JobProjection
) -> None:
    """#8683: the card shows a printer's oldest run that does not wait for a spool: a run
    waiting for its spools blocks none behind it. A printer whose every waiting run waits
    for spools shows the oldest of them. A run's place counts an older run that waits for
    its spools (review of b51e915): once they are loaded it may go back to the busy queue
    ahead of the newer run."""
    printers = PrinterStore(jobs.pool, KEK)
    one = printers.create(PrinterCreate(serial="01P00A000000001", name="One")).id
    two = printers.create(PrinterCreate(serial="01P00A000000002", name="Two")).id
    waiting = RESULT.model_copy(update={"path": "native", "lan_waiting": [1]})
    spools = waiting.model_copy(
        update={"lan_awaiting_spools": [AwaitedSpool(slot_id=1, sb_number=7, label="S-7")]}
    )
    for run_id, printer, result in [
        ("spools", one, spools),
        ("ready", one, waiting),
        ("only-spools", two, spools),
    ]:
        await store.insert_accepted(
            run_id,
            subject=PrintSubject.output(OUTPUT),
            key=run_id,
            slug="demo",
            workflow_id=f"print-{run_id}",
            workflow_run_id="w",
            retention=None,
            printer=printer,
        )
        await store.succeed(run_id, "demo", result)
    found = await store.lan_waiting([one, two])
    assert {printer: run.id for printer, run in found.items()} == {
        one: "ready",
        two: "only-spools",
    }
    assert await store.queue_place(one, "ready") == 2
    assert await store.queue_place(one, "spools") == 1


async def test_a_run_waiting_for_a_supports_answer_never_hides_a_run_that_can_print(
    store: PrintRunStore, jobs: JobProjection
) -> None:
    """#11924: the card shows the first run that waits for no answer about supports, also
    when a person put the one that does first. With no such run, it shows the one that waits
    for the answer, before one that waits for its spools."""
    printers = PrinterStore(jobs.pool, KEK)
    one = printers.create(PrinterCreate(serial="01P00A000000001", name="One")).id
    two = printers.create(PrinterCreate(serial="01P00A000000002", name="Two")).id
    waiting = RESULT.model_copy(update={"path": "native", "lan_waiting": [1]})
    supports = waiting.model_copy(update={"lan_awaiting_supports": True})
    spools = waiting.model_copy(
        update={"lan_awaiting_spools": [AwaitedSpool(slot_id=1, sb_number=7, label="S-7")]}
    )
    for run_id, printer, result in [
        ("supports", one, supports),
        ("ready", one, waiting),
        ("spools", two, spools),
        ("only-supports", two, supports),
    ]:
        await store.insert_accepted(
            run_id,
            subject=PrintSubject.output(OUTPUT),
            key=run_id,
            slug="demo",
            workflow_id=f"print-{run_id}",
            workflow_run_id="w",
            retention=None,
            printer=printer,
        )
        await store.succeed(run_id, "demo", result)
    await store.order_waiting(one, ["supports", "ready"])
    found = await store.lan_waiting([one, two])
    assert {printer: run.id for printer, run in found.items()} == {
        one: "ready",
        two: "only-supports",
    }
    # Its place still counts the run before it.
    assert await store.queue_place(one, "ready") == 2


async def test_the_spools_a_waiting_run_names_are_listed_as_awaited(
    store: PrintRunStore, jobs: JobProjection, pg_pool: PgPool
) -> None:
    """#8683: ``GET /filament/spools?awaited=true``, a "Needs you" source: the spools a
    succeeded native run still waits for; not once the run stopped or started them."""
    material = next(
        row.id
        for row in CatalogStore(pg_pool).list("materials")
        if isinstance(row, Material) and row.name == "PLA"
    )
    spools = FilamentSpoolStore(pg_pool)
    numbers = [
        spools.create(SpoolCreate(material_id=material), actor="ann").number for _ in range(3)
    ]
    waiting = RESULT.model_copy(update={"path": "native", "lan_waiting": [1]})

    since = datetime(2026, 11, 28, 9, tzinfo=UTC)

    def awaits(number: int, **extra: object) -> PrintRunResult:
        spool = AwaitedSpool.model_validate(
            {"slot_id": 1, "sb_number": number, "label": f"S-{number}", "since": since, **extra}
        )
        return waiting.model_copy(update={"lan_awaiting_spools": [spool]})

    stopped = awaits(numbers[1]).model_copy(
        update={"lan_stopped": LanStopped(stage="cancelled", message="Stopped.")}
    )
    # A spool whose trays could not be read is not known to be missing: nobody is asked.
    unread = awaits(numbers[2], unread=True)
    for run_id, result in [
        ("waits", awaits(numbers[0])),
        ("stopped", stopped),
        ("unread", unread),
    ]:
        await accept(store, run_id, run_id=run_id, wf_run=run_id)
        await store.succeed(run_id, "demo", result)
    [listed] = spools.list(awaited=True)
    assert listed.number == numbers[0] and listed.awaited_since == since
    # #11778: with no name known, the run is still counted.
    assert [run.model_dump() for run in listed.awaited_by] == [
        {"run_id": "waits", "print_name": None, "printer_name": None}
    ]
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO outputs (output_id, slug, meta, created_at)"
            " VALUES (%s, 'demo', %s, now())",
            (PrintSubject.output(OUTPUT).id, '{"name": "Name tag"}'),
        )
    printer = (
        PrinterStore(jobs.pool, KEK)
        .create(PrinterCreate(serial="01P00A000000001", name="Garage"))
        .id
    )
    await store.insert_accepted(
        "later",
        subject=PrintSubject.output(OUTPUT),
        key="later",
        slug="demo",
        workflow_id="print-later",
        workflow_run_id="w",
        retention=None,
        printer=printer,
    )
    await store.succeed("later", "demo", awaits(numbers[0], since=since + timedelta(hours=1)))
    [listed] = spools.list(awaited=True)
    assert listed.awaited_since == since
    assert [(r.run_id, r.print_name, r.printer_name) for r in listed.awaited_by] == [
        ("waits", "Name tag", None),
        ("later", "Name tag", "Garage"),
    ]
    # A library file's run is named after the file (#11836).
    file = 1_000_000_042
    with pg_pool.connection() as conn:
        conn.execute(
            "INSERT INTO library_files (id, name, size, sha256, blob_key, media_type)"
            " VALUES (%s, 'cube.3mf', 1, 'ab', 'library/cube', 'model/3mf')",
            (file,),
        )
    await store.insert_accepted(
        "from-library",
        subject=PrintSubject.library(file),
        key="from-library",
        slug="",
        workflow_id="print-from-library",
        workflow_run_id="w",
        retention=None,
        printer=printer,
    )
    await store.succeed("from-library", "", awaits(numbers[0], since=since + timedelta(hours=2)))
    [listed] = spools.list(awaited=True)
    assert [(r.run_id, r.print_name) for r in listed.awaited_by] == [
        ("waits", "Name tag"),
        ("later", "Name tag"),
        ("from-library", "cube.3mf"),
    ]
    others = spools.list(awaited=False)
    assert [spool.number for spool in others] == numbers[1:]
    assert all(spool.awaited_since is None and not spool.awaited_by for spool in others)


async def test_the_tray_colours_a_waiting_run_names_are_listed_as_awaited_trays(
    store: PrintRunStore, jobs: JobProjection, pg_pool: PgPool
) -> None:
    """#8841: ``GET /filament/awaited-trays``, a "Needs you" source: each slot a succeeded
    native run waits for whose tray lost its planned colour (no SB number), with the
    printer's name, the material and colour and the side, the oldest first. Not an SB
    spool's slot (``?awaited=true`` lists that), an ``unread`` one, or a stopped run's."""
    printer = (
        PrinterStore(jobs.pool, KEK).create(PrinterCreate(serial="01P00A000000001", name="H2C")).id
    )
    waiting = RESULT.model_copy(update={"path": "native", "lan_waiting": [1]})
    early = datetime(2026, 11, 28, 9, tzinfo=UTC)
    late = early + timedelta(hours=1)

    def awaits(*slots: dict[str, object]) -> PrintRunResult:
        spools = [AwaitedSpool.model_validate(slot) for slot in slots]
        return waiting.model_copy(update={"lan_awaiting_spools": spools})

    red = {"slot_id": 2, "label": "PLA red", "side": "L", "since": late}
    blue = {"slot_id": 1, "label": "PETG blue", "since": early}
    sb = {"slot_id": 3, "sb_number": 7, "label": "S-7", "since": early}
    unread = {"slot_id": 4, "label": "PLA green", "since": early, "unread": True}
    stopped = awaits(blue).model_copy(
        update={"lan_stopped": LanStopped(stage="cancelled", message="Stopped.")}
    )
    for run_id, result in [
        ("late", awaits(red, sb, unread)),
        ("early", awaits(blue)),
        ("stopped", stopped),
        ("done", RESULT),
    ]:
        await store.insert_accepted(
            run_id,
            subject=PrintSubject.output(OUTPUT),
            key=run_id,
            slug="demo",
            workflow_id=f"print-{run_id}",
            workflow_run_id="w",
            retention=None,
            printer=printer,
        )
        await store.succeed(run_id, "demo", result)
    listed = FilamentSpoolStore(pg_pool).awaited_trays()
    assert [tray.model_dump() for tray in listed] == [
        {
            "run_id": "early",
            "print_name": None,
            "printer_id": printer,
            "printer_name": "H2C",
            "slot_id": 1,
            "label": "PETG blue",
            "side": None,
            "since": early,
        },
        {
            "run_id": "late",
            "print_name": None,
            "printer_id": printer,
            "printer_name": "H2C",
            "slot_id": 2,
            "label": "PLA red",
            "side": "L",
            "since": late,
        },
    ]
    # Loaded: the run names no slot, and nothing is listed for it.
    await store.update_result("late", "demo", waiting)
    assert [tray.run_id for tray in FilamentSpoolStore(pg_pool).awaited_trays()] == ["early"]


async def test_a_newer_runs_shown_place_is_read_when_it_is_shown(
    store: PrintRunStore, jobs: JobProjection
) -> None:
    """#8908: two runs queued on one busy printer. The older waits for its spool, then
    its spool is loaded and it goes back into the busy queue: the newer run's shown place
    (``GET /print/runs/{run_id}``'s and the progress's, `live_place`) stays 2. Once the
    older run starts its print, the newer run's shown place is 1, though the place it
    stored when it checked the printer is still 2."""
    printer = (
        PrinterStore(jobs.pool, KEK).create(PrinterCreate(serial="01P00A000000001", name="H2C")).id
    )
    busy = LanQueued(state="RUNNING", job=LanStarted(subtask_name="theirs", started_at=_AT))
    queued = RESULT.model_copy(update={"path": "native", "lan_waiting": [1]})
    for run_id, place in [("older", 1), ("newer", 2)]:
        await store.insert_accepted(
            run_id,
            subject=PrintSubject.output(OUTPUT),
            key=run_id,
            slug="demo",
            workflow_id=f"print-{run_id}",
            workflow_run_id="w",
            retention=None,
            printer=printer,
        )
        stored = busy.model_copy(update={"place": place})
        await store.succeed(run_id, "demo", queued.model_copy(update={"lan_queued": stored}))

    async def shown() -> int | None:
        run = await store.get("newer")
        assert run is not None
        live = await with_live_place(store.queue_place, run)
        assert live.result is not None and live.result.lan_queued is not None
        assert live.result.lan_queued.place == await live_place(store.queue_place, run)
        return live.result.lan_queued.place

    assert await shown() == 2
    spool = AwaitedSpool(slot_id=1, sb_number=7, label="S-7", since=_AT)
    waits = queued.model_copy(update={"lan_awaiting_spools": [spool]})
    await store.update_result("older", "demo", waits)
    assert await shown() == 2
    back = queued.model_copy(update={"lan_queued": busy.model_copy(update={"place": 1})})
    await store.update_result("older", "demo", back)
    assert await shown() == 2
    started = RESULT.model_copy(update={"path": "native", "lan_waiting": []})
    await store.update_result("older", "demo", started)
    assert await shown() == 1
    newer = await store.get("newer")
    assert newer is not None and newer.result is not None and newer.result.lan_queued is not None
    assert newer.result.lan_queued.place == 2
    # A place that cannot be read is not shown: never the stale stored one.

    async def unreadable(printer: str, run_id: str) -> int:
        raise psycopg.OperationalError("the database is gone")

    gone = await with_live_place(unreadable, newer)
    assert gone.result is not None and gone.result.lan_queued is not None
    assert gone.result.lan_queued.place is None
    # A stopped run is in no queue: it shows no place, whatever it stored, and none is read.
    stopped = newer.model_copy(
        update={
            "result": newer.result.model_copy(
                update={"lan_stopped": LanStopped(stage="cancelled", message="Stopped.")}
            )
        }
    )
    shown_stopped = await with_live_place(unreadable, stopped)
    assert shown_stopped.result is not None and shown_stopped.result.lan_queued is not None
    assert shown_stopped.result.lan_queued.place is None


async def test_a_queued_runs_place_counts_the_printers_runs_waiting_before_it(
    store: PrintRunStore, jobs: JobProjection
) -> None:
    """#6871: a run queued on a busy printer stands after every older run of that printer
    with prints still to start, stopped or not; another printer's runs, a stopped run and
    a newer one do not count."""
    printers = PrinterStore(jobs.pool, KEK)
    one = printers.create(PrinterCreate(serial="01P00A000000001", name="One")).id
    two = printers.create(PrinterCreate(serial="01P00A000000002", name="Two")).id
    waiting = RESULT.model_copy(update={"path": "native", "lan_waiting": [1]})
    stopped = waiting.model_copy(
        update={"lan_stopped": LanStopped(stage="cancelled", message="Stopped.")}
    )
    for run_id, printer, result in [
        ("a", one, waiting),
        ("b", one, stopped),
        ("c", two, waiting),
        ("d", one, waiting),
        ("me", one, None),
        ("later", one, waiting),
    ]:
        await store.insert_accepted(
            run_id,
            subject=PrintSubject.output(OUTPUT),
            key=run_id,
            slug="demo",
            workflow_id=f"print-{run_id}",
            workflow_run_id="w",
            retention=None,
            printer=printer,
        )
        if result is not None:
            await store.succeed(run_id, "demo", result)
    assert await store.queue_place(one, "me") == 3
    assert await store.queue_place(two, "me") == 2
    assert await store.queue_place(one, "a") == 1


async def test_a_run_with_prints_still_to_start_is_still_using_its_files(
    store: PrintRunStore,
) -> None:
    """#4337: a LAN run succeeds once its first print starts, and starts the rest from its
    sliced files later (#4541), so until it has started (or stopped) every one it still
    uses them, as a running run does: an output delete refuses while it waits, and the
    per-print copies' sweep leaves its subject alone."""
    waiting = RESULT.model_copy(update={"path": "native", "lan_waiting": [1]})
    stopped = waiting.model_copy(
        update={"lan_stopped": LanStopped(stage="cancelled", message="Stopped.")}
    )
    subjects = {
        "running": PrintSubject.output("o-running"),
        "waiting": PrintSubject.library(1_000_000_042),
        "stopped": PrintSubject.output("o-stopped"),
        "done": PrintSubject.output("o-done"),
    }
    for run_id, subject in subjects.items():
        await store.insert_accepted(
            run_id,
            subject=subject,
            key=run_id,
            slug="demo",
            workflow_id=f"print-{run_id}",
            workflow_run_id="w",
            retention=None,
        )
    await store.succeed("waiting", "demo", waiting)
    await store.succeed("stopped", "demo", stopped)
    await store.succeed("done", "demo", RESULT)

    assert await store.subjects_in_use() == {"o-running", "library:1000000042"}
    assert [r.id for r in await store.running_for("library:1000000042")] == ["waiting"]
    assert await store.running_for("o-stopped") == []
    assert await store.running_for("o-done") == []


async def test_running_for_outputs_groups_each_outputs_runs_newest_first(
    store: PrintRunStore, jobs: JobProjection
) -> None:
    """#5420 (#5408 review): one query for several outputs. Each output's in-use runs
    are under its own id, newest first by ``created_at`` (pinned here, against the
    insert order); an output with none, and an id asked twice, are still keys, each
    once."""
    for run_id, output_id in [("a-new", "o-a"), ("b-done", "o-b"), ("a-old", "o-a")]:
        await store.insert_accepted(
            run_id,
            subject=PrintSubject.output(output_id),
            key=run_id,
            slug="demo",
            workflow_id=f"print-{run_id}",
            workflow_run_id="w",
            retention=None,
        )
    await store.succeed("b-done", "demo", RESULT)
    with jobs.pool.connection() as conn:
        for run_id, created in [("a-old", "2026-01-01"), ("a-new", "2026-01-02")]:
            conn.execute(
                "UPDATE print_runs SET created_at = %s::timestamptz WHERE id = %s",
                (created, run_id),
            )

    found = await store.running_for_outputs(["o-a", "o-b", "o-a"])

    assert {k: [r.id for r in v] for k, v in found.items()} == {
        "o-a": ["a-new", "a-old"],
        "o-b": [],
    }
    assert await store.running_for_outputs([]) == {}


async def test_start_enqueue_marks_may_have_queued_on_a_later_failure(store: PrintRunStore) -> None:
    run = await accept(store)
    await store.start_enqueue(run.id)
    failed = await store.fail(run.id, "demo", REFUSED)
    assert failed.may_have_queued


async def test_an_unqueued_failure_clears_the_started_enqueue(store: PrintRunStore) -> None:
    """A run cancelled once ``start_enqueue`` wrote, before any ``POST /queue/``, records
    that nothing was queued (review #1316 (8) 2)."""
    run = await accept(store)
    await store.start_enqueue(run.id)
    failed = await store.fail(run.id, "demo", REFUSED, unqueued=True)
    assert failed.status == "failed" and not failed.may_have_queued


async def test_a_failure_before_any_enqueue_may_not_have_queued(store: PrintRunStore) -> None:
    run = await accept(store)
    failed = await store.fail(run.id, "demo", REFUSED)
    assert not failed.may_have_queued


async def test_find_with_a_request_id_returns_a_failed_run_of_any_age(
    jobs: JobProjection, events: Events
) -> None:
    store = PrintRunStore(jobs.pool, events=events, repeat_window=timedelta(0))
    run = await accept(store)
    await store.fail(run.id, "demo", REFUSED)

    found = await store.find("k", has_request_id=True)
    assert found is not None and found.id == run.id
    assert await store.find("k", has_request_id=False) is None


async def test_find_without_a_request_id_keeps_the_repeat_window(store: PrintRunStore) -> None:
    run = await accept(store)
    running = await store.find("k", has_request_id=False)
    assert running is not None and running.id == run.id
    await store.succeed(run.id, "demo", RESULT)
    found = await store.find("k", has_request_id=False)
    assert found is not None and found.status == "succeeded"
    other = await accept(store, "other", run_id="r9", wf_run="w9")
    await store.fail(other.id, "demo", REFUSED)
    assert await store.find("other", has_request_id=False) is None


async def test_retention_none_keeps_every_row_and_a_number_prunes_older_finished_rows(
    store: PrintRunStore,
) -> None:
    old = await accept(store, "old", run_id="old", wf_run="w-old")
    await store.succeed(old.id, "demo", RESULT)
    await accept(store, "a", run_id="a", wf_run="w-a")
    assert await store.get("old") is not None

    await asyncio.sleep(0.05)
    await store.insert_accepted(
        "b",
        subject=PrintSubject.output(OUTPUT),
        key="b",
        slug="demo",
        workflow_id="print-b",
        workflow_run_id="w-b",
        retention=timedelta(milliseconds=10),
    )
    assert await store.get("old") is None
    assert await store.get("a") is not None  # still running: never pruned


async def test_get_reads_a_row_and_an_unknown_id_is_none(store: PrintRunStore) -> None:
    run = await accept(store)
    got = await store.get(run.id)
    assert got is not None and got.output_id == OUTPUT
    assert await store.get("nope") is None


async def test_a_run_reads_back_its_subject_and_the_output_id_it_always_answered(
    store: PrintRunStore,
) -> None:
    # #1750: `subject` is the key; `output_id` stays what clients read before it, an
    # output's bare id and a library file's `library:<file id>`.
    output = await accept(store, "k1", run_id="r1")
    library = await store.insert_accepted(
        "r2",
        subject=PrintSubject.library(41),
        key="k2",
        slug="library-41",
        workflow_id="print-k2",
        workflow_run_id="w2",
        retention=None,
    )
    for run, subject, output_id in (
        (output, f"output:{OUTPUT}", OUTPUT),
        (library, "library:41", "library:41"),
    ):
        got = await store.get(run.id)
        assert got is not None
        assert (got.subject, got.output_id) == (subject, output_id)
        assert got.model_dump(mode="json")["output_id"] == output_id
        assert got.model_dump(mode="json")["subject"] == subject


def test_a_run_from_before_1750_still_reads() -> None:
    # Temporal history and the accept Update carry runs serialized with `output_id` only.
    old = {
        "id": "r1",
        "output_id": OUTPUT,
        "status": "running",
        "created_at": "2026-10-06T10:00:00Z",
    }
    run = PrintRun.model_validate(old)
    assert (run.subject, run.output_id) == (f"output:{OUTPUT}", OUTPUT)
    assert PrintRun.model_validate(run.model_dump(mode="json")) == run


async def test_fail_lost_says_whether_anything_could_have_been_queued(
    store: PrintRunStore, events: Events
) -> None:
    """Review #1061 F1: a run whose execution ended without recording an outcome."""
    unqueued = await accept(store, "k1", run_id="r1")
    queueing = await accept(store, "k2", run_id="r2")
    await store.start_enqueue(queueing.id)

    first = await store.fail_lost(unqueued.id)
    second = await store.fail_lost(queueing.id)

    assert first.status == second.status == "failed"
    assert first.error == LOST_UNQUEUED and not first.may_have_queued
    assert second.error == LOST and second.may_have_queued
    announced = [event for event in events.published if isinstance(event, PrintRunEvent)]
    assert [event.slug for event in announced[-2:]] == ["demo", "demo"]


async def test_fail_lost_leaves_an_ended_run_alone(store: PrintRunStore) -> None:
    run = await accept(store)
    await store.succeed(run.id, "demo", RESULT)
    assert (await store.fail_lost(run.id)).status == "succeeded"


async def test_running_executions_names_each_running_rows_execution(
    store: PrintRunStore,
) -> None:
    running = await accept(store, "k1", run_id="r1", wf_run="w1")
    done = await accept(store, "k2", run_id="r2", wf_run="w2")
    await store.succeed(done.id, "demo", RESULT)

    assert await store.running_executions(timedelta(0)) == [(running.id, "print-k1", "w1")]
    assert await store.running_executions(timedelta(hours=1)) == []


def test_the_migration_says_every_run_it_ends_may_have_queued(
    jobs: JobProjection,
) -> None:
    """Review #1061 (third) 1: during a rolling update an old pod may still queue a run
    the migration ends, so no row it ends says nothing was queued."""
    migration = (MIGRATIONS_DIR / "20261003T0223Z_print_runs_on_temporal.sql").read_text()
    update = migration[migration.index("UPDATE print_runs") :]
    with jobs.pool.connection() as conn:
        for run_id, attempted in (("r1", False), ("r2", True)):
            conn.execute(
                "INSERT INTO print_runs (id, output_id, idempotency_key, status,"
                " enqueue_attempted) VALUES (%s, %s, %s, 'running', %s)",
                (run_id, OUTPUT, run_id, attempted),
            )
        conn.execute(update)
        rows = conn.execute(
            "SELECT error->>'detail' AS detail, enqueue_attempted FROM print_runs"
        ).fetchall()
    assert len(rows) == 2
    for row in rows:
        assert row["enqueue_attempted"]
        assert "check Bambuddy's queue before printing again" in row["detail"]


async def test_reconcile_fails_the_runs_whose_execution_is_gone_or_closed(
    store: PrintRunStore,
) -> None:
    """Review #1061 F1: a terminated execution, or one that is gone, never ends its
    row itself; one still running is left to end it."""
    async with temporal_client() as client:
        queue = f"unserved-{uuid.uuid4().hex[:8]}"
        live = await client.start_workflow(
            "PrintRun", "x", id=f"print-live-{uuid.uuid4().hex[:8]}", task_queue=queue
        )
        killed = await client.start_workflow(
            "PrintRun", "x", id=f"print-killed-{uuid.uuid4().hex[:8]}", task_queue=queue
        )
        await killed.terminate("an operator ended it")
        for run_id, handle in (("live", live), ("killed", killed)):
            await store.insert_accepted(
                run_id,
                subject=PrintSubject.output(OUTPUT),
                key=run_id,
                slug="demo",
                workflow_id=handle.id,
                workflow_run_id=handle.result_run_id or "",
                retention=None,
            )
        await accept(store, "gone", run_id="gone", wf_run=str(uuid.uuid4()))
        try:
            ended = await reconcile_lost_runs(client, store, older_than=timedelta(0))
        finally:
            await live.terminate("test over")
    assert ended == 2
    assert (await store.get("live")).status == "running"  # type: ignore[union-attr]
    assert (await store.get("killed")).error == LOST_UNQUEUED  # type: ignore[union-attr]
    assert (await store.get("gone")).status == "failed"  # type: ignore[union-attr]


async def test_reconcile_leaves_a_run_whose_workflow_was_reset_and_still_runs(
    store: PrintRunStore,
) -> None:
    """Review #1061 (third) 2: a reset terminates the run that inserted the row and
    goes on under a new run id with the same row; the row is not lost."""
    async with temporal_client() as client:
        queue = f"unserved-{uuid.uuid4().hex[:8]}"
        workflow_id = f"print-reset-{uuid.uuid4().hex[:8]}"
        first = await client.start_workflow("PrintRun", "x", id=workflow_id, task_queue=queue)
        await first.terminate("reset")
        reset = await client.start_workflow("PrintRun", "x", id=workflow_id, task_queue=queue)
        await store.insert_accepted(
            "reset",
            subject=PrintSubject.output(OUTPUT),
            key="reset",
            slug="demo",
            workflow_id=workflow_id,
            workflow_run_id=first.result_run_id or "",
            retention=None,
        )
        try:
            ended = await reconcile_lost_runs(client, store, older_than=timedelta(0))
        finally:
            await reset.terminate("test over")
    assert ended == 0
    assert (await store.get("reset")).status == "running"  # type: ignore[union-attr]


async def _unavailable() -> Any:
    raise RPCError("connection refused", RPCStatusCode.UNAVAILABLE, b"")


async def _hangs() -> Any:
    await asyncio.Event().wait()


async def _no_namespace() -> Any:
    raise namespace_not_found_error()


async def _exhausted() -> Any:
    raise RPCError("namespace rate limit exceeded", RPCStatusCode.RESOURCE_EXHAUSTED, b"")


async def _denied() -> Any:
    raise RPCError("request unauthorized", RPCStatusCode.PERMISSION_DENIED, b"")


async def _unauthenticated() -> Any:
    raise RPCError("missing credentials", RPCStatusCode.UNAUTHENTICATED, b"")


@pytest.mark.parametrize(
    ("describe", "level"),
    [
        (_unavailable, logging.WARNING),
        (_hangs, logging.WARNING),
        (_no_namespace, logging.WARNING),
        (_exhausted, logging.WARNING),
        # Temporal refused: about Temporal, not the row, so it stops the pass too, but
        # once, at ERROR (review #1316 (11) 2, (12) 1).
        (_denied, logging.ERROR),
        (_unauthenticated, logging.ERROR),
    ],
    ids=["unavailable", "hangs", "namespace", "exhausted", "denied", "unauthenticated"],
)
async def test_temporal_down_stops_the_pass_once(
    store: PrintRunStore,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    describe: Any,
    level: int,
) -> None:
    """Review #1316 (10) 1: a Temporal that does not answer stops the pass at the first
    describe, logged once, and each describe is bounded. A missing namespace's NOT_FOUND
    is about Temporal, not the execution: it never ends a live row. Every other failure
    of the describe is about Temporal too, read as the route reads it (review #1316 (12)
    1)."""
    monkeypatch.setattr(client_module, "DESCRIBE_SECONDS", 0.05)
    monkeypatch.setattr(client_module, "CONNECT_MARGIN_SECONDS", 0.05)
    for run_id in ("one", "two", "three"):
        await accept(store, run_id, run_id=run_id, wf_run=str(uuid.uuid4()))
    client = DownClient(describe)

    with caplog.at_level(logging.WARNING, logger=client_module.__name__):
        ended = await reconcile_lost_runs(cast(Any, client), store, older_than=timedelta(0))

    assert ended == 0
    assert (await store.get("one")).status == "running"  # type: ignore[union-attr]
    assert (await store.get("two")).status == "running"  # type: ignore[union-attr]
    assert len(client.timeouts) == 1 and client.timeouts[0] is not None
    records = [r for r in caplog.records if r.name == client_module.__name__]
    assert [r.levelno for r in records] == [level]


async def test_waiting_runs_start_in_the_order_a_person_gave_them(
    store: PrintRunStore, jobs: JobProjection
) -> None:
    """#11779: the card's run, the places and the list follow the order; a run nobody
    ordered comes last, and an id that waits on another printer or not at all is passed
    over. A run gives way only to one that was moved ahead and can start."""
    printers = PrinterStore(jobs.pool, KEK)
    one = printers.create(PrinterCreate(serial="01P00A000000001", name="One")).id
    two = printers.create(PrinterCreate(serial="01P00A000000002", name="Two")).id
    waiting = RESULT.model_copy(update={"path": "native", "lan_waiting": [1]})

    async def add(run_id: str, printer: str) -> None:
        await store.insert_accepted(
            run_id,
            subject=PrintSubject.output(OUTPUT),
            key=run_id,
            slug="demo",
            workflow_id=f"print-{run_id}",
            workflow_run_id="w",
            retention=None,
            printer=printer,
        )
        await store.succeed(run_id, "demo", waiting)

    async def order() -> list[str]:
        return [row.run.id for row in await store.waiting_prints() if row.run.printer == one]

    for run_id, printer in [("a", one), ("b", one), ("c", one), ("other", two)]:
        await add(run_id, printer)
    assert await order() == ["a", "b", "c"]
    # Age puts "a" first, and "c" gives way to no one for it.
    assert not await store.moved_ahead(one, "c")

    await store.order_waiting(one, ["c", "other", "gone", "a", "b"])
    await add("new", one)
    assert await order() == ["c", "a", "b", "new"]
    assert [await store.queue_place(one, r) for r in ("c", "a", "b", "new")] == [1, 2, 3, 4]
    assert (await store.lan_waiting([one]))[one].id == "c"
    assert await store.queue_place(two, "other") == 1
    assert await store.moved_ahead(one, "a") and await store.moved_ahead(one, "new")
    assert not await store.moved_ahead(one, "c")

    # One that waits for a spool, or for an answer about supports, holds up no run.
    spool = AwaitedSpool(slot_id=1, sb_number=7, label="S-7")
    for held in ({"lan_awaiting_spools": [spool]}, {"lan_awaiting_supports": True}):
        await store.update_result("c", "demo", waiting.model_copy(update=held))
        assert not await store.moved_ahead(one, "a")

    # The runs left out keep the order they had, after the named one.
    await store.order_waiting(one, ["b"])
    assert await order() == ["b", "c", "a", "new"]
