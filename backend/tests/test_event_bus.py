"""The event bus (#264, #266): fan-out, bounded queues, thread-safe publishing, and
the publishers that live below the API (the history, settings)."""

from __future__ import annotations

import asyncio
import json
import logging
import threading
from pathlib import Path

import pytest

from scadbuddy.bambuddy.progress import PrintProgress, ProgressObserver
from scadbuddy.core.events import (
    EVENT_KINDS,
    AnyEvent,
    Event,
    FontInstalled,
    InProcessEventBus,
    JobEvent,
    ModelEvent,
    OpaqueEvent,
    OrderChanged,
    OrderItemChanged,
    SessionBusEvent,
    SettingsChanged,
    Subscription,
    decode_event,
    emit,
    encode_event,
)
from scadbuddy.core.settings import Settings
from scadbuddy.library.history import ModelHistory
from scadbuddy.library.outputs import OutputMeta
from scadbuddy.library.settings_store import ModelProject, SettingsPatch, SettingsStore
from scadbuddy.render.solids import WRAPPER_PREFIX
from tests.conftest import UNUSED_TEMPORAL_ADDRESS
from tests.support.printers import bambuddy_printer


def _model(slug: str, kind: str = "model.updated") -> ModelEvent:
    return ModelEvent(kind=kind, slug=slug)  # type: ignore[arg-type]


async def test_every_subscriber_gets_every_event() -> None:
    bus = InProcessEventBus()
    first, second = bus.subscribe(), bus.subscribe()

    bus.publish(_model("a"))
    bus.publish(_model("b"))

    for subscription in (first, second):
        assert _slugs([await subscription.get(), await subscription.get()]) == ["a", "b"]


async def test_a_subscriber_can_filter_by_kind() -> None:
    bus = InProcessEventBus()
    fonts = bus.subscribe(kinds={"font.installed"})

    bus.publish(_model("a"))
    bus.publish(FontInstalled(family="Pacifico"))

    event = await fonts.get()
    assert event.kind == "font.installed"
    assert fonts.get_nowait() is None


async def test_an_unknown_kind_is_refused() -> None:
    with pytest.raises(ValueError, match="unknown event kinds"):
        InProcessEventBus().subscribe(kinds={"model.renamed"})


def _drain(subscription: Subscription) -> list[AnyEvent]:
    events: list[AnyEvent] = []
    while (event := subscription.get_nowait()) is not None:
        events.append(event)
    return events


def _slugs(events: list[AnyEvent]) -> list[str]:
    return [event.slug for event in events if isinstance(event, ModelEvent)]


async def test_a_slow_subscriber_loses_its_oldest_events_and_counts_them() -> None:
    bus = InProcessEventBus(queue_size=2)
    slow, roomy = bus.subscribe(), bus.subscribe(maxsize=10)

    for slug in ("a", "b", "c", "d"):
        bus.publish(_model(slug))

    assert slow.dropped == 2
    assert _slugs(_drain(slow)) == ["c", "d"]
    # One subscriber falling behind costs nobody else anything.
    assert roomy.dropped == 0
    assert _slugs(_drain(roomy)) == ["a", "b", "c", "d"]


async def test_drop_oldest_keeps_the_newest() -> None:
    bus = InProcessEventBus(queue_size=2)
    slow = bus.subscribe()
    for slug in ("a", "b", "c"):
        bus.publish(_model(slug))
    assert slow.dropped == 1
    assert _slugs(_drain(slow)) == ["b", "c"]


async def test_publishing_from_a_worker_thread_reaches_the_loop() -> None:
    bus = InProcessEventBus()
    subscription = bus.subscribe()

    thread = threading.Thread(target=bus.publish, args=(_model("from-a-thread"),))
    thread.start()
    thread.join()

    event = await asyncio.wait_for(subscription.get(), timeout=1)
    assert _slugs([event]) == ["from-a-thread"]


async def test_closing_ends_iteration_and_unsubscribes() -> None:
    bus = InProcessEventBus()
    subscription = bus.subscribe()
    bus.publish(_model("a"))
    received: list[AnyEvent] = []

    async def consume() -> None:
        async for event in subscription:
            received.append(event)

    task = asyncio.create_task(consume())
    await asyncio.sleep(0)
    assert bus.subscriber_count == 1
    await bus.aclose()
    await asyncio.wait_for(task, timeout=1)

    assert _slugs(received) == ["a"]
    assert bus.subscriber_count == 0
    bus.publish(_model("b"))  # nobody left, and nothing raises


async def test_a_subscription_is_a_context_manager() -> None:
    bus = InProcessEventBus()
    async with bus.subscribe() as subscription:
        assert bus.subscriber_count == 1
    assert subscription.closed
    assert bus.subscriber_count == 0


def test_a_failing_listener_is_logged_not_raised(caplog: pytest.LogCaptureFixture) -> None:
    bus = InProcessEventBus()
    seen: list[Event] = []

    def broken(event: Event) -> None:
        raise RuntimeError("boom")

    bus.add_listener(broken)
    remove = bus.add_listener(seen.append)
    with caplog.at_level(logging.ERROR):
        bus.publish(_model("a"))
    assert [event.kind for event in seen] == ["model.updated"]
    assert "an event listener failed" in caplog.text

    remove()
    bus.publish(_model("b"))
    assert len(seen) == 1


def test_emit_never_lets_publishing_break_the_caller(caplog: pytest.LogCaptureFixture) -> None:
    class Broken(InProcessEventBus):
        def publish(self, event: Event) -> None:
            raise RuntimeError("the bus is down")

    with caplog.at_level(logging.ERROR):
        emit(Broken(), _model("a"))
        emit(None, _model("a"))
    assert "could not publish an event" in caplog.text


def test_events_round_trip_through_their_wire_form() -> None:
    event = JobEvent(kind="job.done", job_id="f" * 32, slug="demo")
    assert decode_event(encode_event(event)) == event
    # Ids only: the payload names what changed and never carries it.
    assert set(event.model_dump()) == {"id", "at", "kind", "job_id", "slug"}


def test_order_events_round_trip() -> None:
    # #4249: ids and the new status only, as spec 2026-10-18 §7.1 has them, and whether
    # the order is a storefront cart (#5282), which the flow triggers skip, or a cart the
    # draft sweep deleted.
    order = OrderChanged(order_id="o1", status="accepted")
    assert decode_event(encode_event(order)) == order
    assert set(order.model_dump()) == {
        "id",
        "at",
        "kind",
        "order_id",
        "status",
        "cart",
        "deleted",
    }
    cart = OrderChanged(order_id="o2", status="draft", cart=True)
    assert decode_event(encode_event(cart)) == cart
    swept = OrderChanged(order_id="o3", status="draft", cart=True, deleted=True)
    assert decode_event(encode_event(swept)) == swept
    item = OrderItemChanged(order_id="o1", item_id="i1", status="fulfilled", attempt=2)
    assert decode_event(encode_event(item)) == item
    assert set(item.model_dump()) == {
        "id",
        "at",
        "kind",
        "order_id",
        "item_id",
        "status",
        "attempt",
        "cart",
    }


def test_decodes_the_agents_session_events() -> None:
    # What agent/src/sessions/busEvents.ts NOTIFYs (#300): decoded, not logged
    # as undecodable, whether or not it carries a status.
    wire = (
        '{"id":"0123456789abcdef0123456789abcdef","at":"2026-09-29T02:49:00.000Z",'
        '"kind":"session.done","session_id":"0e5a3c1e-1111-4222-8333-944455556666",'
        '"seq":12,"status":"idle","replica":"r1"}'
    )
    event = decode_event(wire)
    assert isinstance(event, SessionBusEvent)
    assert (event.kind, event.seq, event.status) == ("session.done", 12, "idle")
    bare = decode_event('{"id":"x","kind":"session.message","session_id":"s","seq":1}')
    assert isinstance(bare, SessionBusEvent)
    assert bare.status is None


def test_every_kind_from_the_spec_is_known() -> None:
    assert {
        "job.pending",
        "job.running",
        "job.done",
        "job.progress",
        "job.failed",
        "job.superseded",
        "job.cancelled",
        "model.created",
        "model.updated",
        "model.deleted",
        "source.changed",
        "version.committed",
        "upstream.available",
        "output.created",
        "output.deleted",
        "output.updated",
        "print.progress",
        "print.settled",
        "print.run",
        "print.outcome",
        # A native run's block began or ended (#9889).
        "print.blocked",
        "print.unblocked",
        "operation.changed",
        "flow_run.changed",
        # #265: a flow's definition, and the dialog's background slice.
        "flow.changed",
        "preview_slice.progress",
        "preview_slice.settled",
        # A task a flow asks a person (#7364).
        "task.changed",
        "library.changed",
        "library.removed",
        "font.installed",
        "presets.changed",
        "settings.changed",
        # A plugin package's pin or a hosted plugin changed (#7460).
        "plugin_packages.changed",
        "analyzer.decision",
        "activity.changed",
        "needs_you.changed",
        "printer.report",
        "printer.changed",
        # Camera recording: a printer's feed state changed.
        "camera.feed",
        # Camera live view: a person asked to restart a printer's camera pull.
        "camera.reconnect",
        # A print recording was opened (#11617), and ended (#7329).
        "print.recording.started",
        "print.recording.ended",
        "print.video.produced",
        # A print recording's timelapse was made (#7331).
        "print.timelapse.produced",
        # Orders (#4249, spec 2026-10-18 §7.1).
        "order.changed",
        "order_item.changed",
        # A deposit sync suggested a bank deposit for an order (#4961).
        "order.bank_deposits",
        # The agent service's own (#300, agent/src/sessions/busEvents.ts).
        "session.started",
        "session.owner",
        "session.waiting",
        "session.done",
        "session.message",
        "ai_operation.changed",
        # scadbuddy-core's record of an inventory activity (#6949 K1, R-K1-22).
        "inventory_operation.changed",
        # A signed-in session revoked (#4975).
        "auth.session_revoked",
        # Not a state change: the Postgres bus's marker for a listener gap.
        "bus.resync",
    } == EVENT_KINDS


# ── publishers below the API ─────────────────────────────────────────────────────


def _record(bus: InProcessEventBus) -> list[AnyEvent]:
    seen: list[AnyEvent] = []
    bus.add_listener(seen.append)
    return seen


def _jobs(seen: list[AnyEvent]) -> list[tuple[str, str]]:
    return [(e.kind, e.job_id) for e in seen if isinstance(e, JobEvent)]


def test_every_settings_write_is_announced_with_its_section(
    tmp_path: Path, pg_conninfo: str
) -> None:
    bus = InProcessEventBus()
    seen = _record(bus)
    store = SettingsStore(
        Settings(
            data_dir=tmp_path, database_url=pg_conninfo, temporal_address=UNUSED_TEMPORAL_ADDRESS
        ),
        events=bus,
    )
    store.open()
    try:
        store.save(SettingsPatch(public_url="https://scad.example"))
        store.set_printer_bed_type(bambuddy_printer(pg_conninfo, 1), "Cool Plate")
        store.set_model_project("demo", None, ModelProject(project_id=7))
    finally:
        store.close()

    assert [e.section for e in seen if isinstance(e, SettingsChanged)] == [
        "connection",
        "printer_bed_type",
        "model_project",
    ]


def _meta() -> OutputMeta:
    return OutputMeta.model_validate(
        {
            "id": "o1",
            "slug": "demo",
            "job_id": "j1",
            "created_at": "2026-09-27T00:00:00Z",
            "bbox_mm": {"min": [0, 0, 0], "max": [1, 1, 1], "size": [1, 1, 1]},
        }
    )


def _progress(stage: str, *, settled: bool = False) -> PrintProgress:
    return PrintProgress(route="slice_queue", stage=stage, settled=settled, bambuddy_url="x")  # type: ignore[arg-type]


def test_progress_is_announced_on_change_and_settled_once() -> None:
    bus = InProcessEventBus()
    seen = _record(bus)
    observer = ProgressObserver(bus)
    meta = _meta()

    observer.observe(meta, None)  # never printed: nothing to say
    observer.observe(meta, _progress("running"))
    observer.observe(meta, _progress("running"))  # a poll that found nothing new
    observer.observe(meta, _progress("done", settled=True))
    observer.observe(meta, _progress("done", settled=True))

    assert [e.kind for e in seen] == ["print.progress", "print.progress", "print.settled"]


def test_starting_a_print_is_progress_and_forgets_what_was_seen() -> None:
    bus = InProcessEventBus()
    seen = _record(bus)
    observer = ProgressObserver(bus)
    meta = _meta()
    observer.observe(meta, _progress("done", settled=True))
    seen.clear()

    observer.started(meta)
    observer.observe(meta, _progress("done", settled=True))

    assert [e.kind for e in seen] == ["print.progress", "print.progress", "print.settled"]


@pytest.mark.parametrize("distinct", [False, True], ids=["same-read", "different-reads"])
def test_concurrent_reads_publish_settled_exactly_once(distinct: bool) -> None:
    """Several pollers of one output finding it settled at the same moment: whichever
    order they land in, one of them is first and only that one publishes it."""
    bus = InProcessEventBus()
    seen = _record(bus)
    observer = ProgressObserver(bus)
    meta = _meta()
    observer.observe(meta, _progress("running"))
    seen.clear()
    readers = 16
    barrier = threading.Barrier(readers)

    def read(index: int) -> None:
        progress = _progress("done", settled=True)
        if distinct:
            # Settled, but not byte-identical: each read differs in a detail.
            progress = progress.model_copy(update={"copies_completed": index})
        barrier.wait()
        for _ in range(50):
            observer.observe(meta, progress)

    threads = [threading.Thread(target=read, args=(index,)) for index in range(readers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert [e.kind for e in seen].count("print.settled") == 1
    if not distinct:
        assert [e.kind for e in seen] == ["print.progress", "print.settled"]


def test_the_observer_remembers_a_bounded_number_of_outputs() -> None:
    observer = ProgressObserver(None, capacity=2)
    for index in range(5):
        meta = _meta().model_copy(update={"id": f"o{index}"})
        observer.observe(meta, _progress("running"))
    assert len(observer._seen) == 2


@pytest.mark.requires_git
def test_the_history_reports_each_commit_and_the_templates_it_touched(
    tmp_path: Path,
) -> None:
    history = ModelHistory(tmp_path / "models", wrapper_prefix=WRAPPER_PREFIX)
    history.ensure_repo()
    seen: list[tuple[str, list[str]]] = []
    history.on_commit = lambda commit, touched: seen.append((commit, touched))

    (tmp_path / "models" / "demo").mkdir(parents=True)
    (tmp_path / "models" / "demo" / "model.scad").write_text("cube(1);\n", encoding="utf-8")
    created = history.commit("Add demo", "demo")

    assert seen == [(created, ["demo"])]
    assert history.commit("Nothing", "demo") is None
    assert len(seen) == 1  # no commit, no announcement


@pytest.mark.requires_git
def test_a_failing_commit_listener_does_not_fail_the_commit(
    tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    history = ModelHistory(tmp_path / "models", wrapper_prefix=WRAPPER_PREFIX)
    history.ensure_repo()

    def broken(commit: str, touched: list[str]) -> None:
        raise RuntimeError("boom")

    history.on_commit = broken
    (tmp_path / "models" / "demo").mkdir(parents=True)
    (tmp_path / "models" / "demo" / "model.scad").write_text("cube(1);\n", encoding="utf-8")
    with caplog.at_level(logging.ERROR):
        assert history.commit("Add demo", "demo") is not None
    assert "a commit listener failed" in caplog.text


# --- opaque events: a kind this process has no model for ----------------------------------

FLEET_MESSAGE = (
    '{"id":"x","at":"2026-11-25T00:00:00Z","kind":"fleet.message",'
    '"topics":["fleet:agent:54a63686"],"seq":1}'
)


def test_decode_unknown_kind_is_opaque() -> None:
    event = decode_event(FLEET_MESSAGE)
    assert isinstance(event, OpaqueEvent)
    assert event.kind == "fleet.message"
    assert event.topics == ["fleet:agent:54a63686"]
    assert event.payload["seq"] == 1
    assert event.retention_seconds is None
    assert encode_event(event) == json.dumps(event.payload)


def test_decode_known_kind_unchanged() -> None:
    event = decode_event(encode_event(ModelEvent(kind="model.created", slug="m")))
    assert isinstance(event, ModelEvent)


def test_opaque_extra_fields() -> None:
    event = decode_event(
        '{"id":"x","at":"2026-11-25T00:00:00Z","kind":"fleet.message","body":{"a":[1]},'
        '"retention_seconds":5.5}'
    )
    assert isinstance(event, OpaqueEvent)
    assert event.payload["body"] == {"a": [1]}
    assert event.retention_seconds == 5.5
    assert event.topics == []


@pytest.mark.parametrize(
    "payload",
    [
        '{"id":"x","at":"2026-11-25T00:00:00Z"}',
        '{"id":"x","at":"2026-11-25T00:00:00Z","kind":"Bad"}',
        '{"id":"x","at":"2026-11-25T00:00:00Z","kind":"nodot"}',
        '{"id":"x","at":"2026-11-25T00:00:00Z","kind":"fleet.message","topics":"fleet:a"}',
        '{"id":"x","at":"2026-11-25T00:00:00Z","kind":"fleet.message","topics":[1]}',
        '{"at":"2026-11-25T00:00:00Z","kind":"fleet.message"}',
        '{"id":"x","at":"not a time","kind":"fleet.message"}',
        '["fleet.message"]',
        "not json",
    ],
)
def test_decode_broken_envelope_refused(payload: str) -> None:
    with pytest.raises(ValueError):
        decode_event(payload)


@pytest.mark.parametrize(
    "topics",
    [[f"fleet:{n}" for n in range(65)], ["fleet:" + "x" * 195]],
)
def test_opaque_topics_are_bounded(topics: list[str]) -> None:
    payload = json.dumps(
        {"id": "x", "at": "2026-11-25T00:00:00Z", "kind": "fleet.message", "topics": topics}
    )
    with pytest.raises(ValueError):
        decode_event(payload)


def test_opaque_topics_at_the_bound_are_kept() -> None:
    topics = [f"fleet:{n}" for n in range(64)]
    payload = json.dumps(
        {"id": "x", "at": "2026-11-25T00:00:00Z", "kind": "fleet.message", "topics": topics}
    )
    assert isinstance(decode_event(payload), OpaqueEvent)


def test_a_known_kind_with_a_bad_body_is_still_refused() -> None:
    with pytest.raises(ValueError):
        decode_event('{"id":"x","at":"2026-11-25T00:00:00Z","kind":"model.created"}')


async def test_an_opaque_event_reaches_subscribers_but_not_listeners() -> None:
    bus = InProcessEventBus()
    heard: list[object] = []
    bus.add_listener(heard.append)
    subscription = bus.subscribe()
    event = decode_event(FLEET_MESSAGE)
    bus.deliver(event)
    assert await asyncio.wait_for(subscription.get(), 1) == event
    assert heard == []


def test_an_opaque_listener_gets_opaque_events() -> None:
    bus = InProcessEventBus()
    heard: list[AnyEvent] = []
    remove = bus.add_listener(heard.append, opaque=True)
    opaque = decode_event(FLEET_MESSAGE)
    bus.deliver(opaque)
    bus.publish(_model("a"))
    assert heard[0] == opaque
    assert [event.kind for event in heard] == ["fleet.message", "model.updated"]
    remove()
    bus.deliver(opaque)
    assert len(heard) == 2


def test_a_default_listener_does_not() -> None:
    bus = InProcessEventBus()
    heard: list[Event] = []
    bus.add_listener(heard.append)
    bus.deliver(decode_event(FLEET_MESSAGE))
    bus.publish(_model("a"))
    assert [event.kind for event in heard] == ["model.updated"]
