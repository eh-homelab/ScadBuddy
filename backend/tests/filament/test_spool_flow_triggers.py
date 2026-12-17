"""A spool ledger row starts a `spool.changed` flow trigger (#10450, spec 2026-12-14
§3.5): the row's bus event, decoded as the bus hears it, fires through `fire_event`."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

import pytest

from scadbuddy.core.events import OpaqueEvent, decode_event
from scadbuddy.filament.ledger import record
from scadbuddy.filament.models import EventKind
from scadbuddy.flow_triggers.events import fire_event
from scadbuddy.flow_triggers.models import EventTiming, Trigger
from scadbuddy.flow_triggers.store import TriggerStore
from tests.conftest import PgPool
from tests.filament.test_spool_bus_events import _after, _seq, _spool

pg = pytest.mark.requires_postgres


class _Client:
    def __init__(self) -> None:
        self.started: list[tuple[str, list[Any]]] = []

    async def start_workflow(self, _name: str, *, args: list[Any], id: str, **_: Any) -> None:
        self.started.append((id, args))


async def _on(triggers: TriggerStore, event: dict[str, Any]) -> str:
    trigger = await triggers.insert(
        Trigger.model_validate(
            {
                "id": str(uuid.uuid4()),
                "name": "spool",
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


def _book(pool: PgPool, spool: UUID, kind: EventKind, **fields: Any) -> OpaqueEvent:
    """Book a ledger row and return its `spool.changed` event as the bus decodes it."""
    before = _seq(pool)
    with pool.connection() as conn:
        assert record(conn, spool, kind, **fields) is not None
    (payload,) = _after(pool, before, "spool.changed")
    event = decode_event(json.dumps(payload))
    assert isinstance(event, OpaqueEvent)
    return event


@pg
async def test_a_loaded_row_fires_a_spool_changed_trigger(pg_pool: PgPool) -> None:
    triggers = TriggerStore(pg_pool)
    spool = _spool(pg_pool)
    trigger_id = await _on(
        triggers,
        {
            "kind": "spool.changed",
            "subject": {"kind": "spool", "id": str(spool)},
            "match": {"event_kind": ["loaded"]},
        },
    )
    event = _book(pg_pool, spool, "loaded", source="person")
    client = _Client()
    started = await fire_event(client, "library", triggers, event)  # type: ignore[arg-type]
    assert len(started) == 1
    ((workflow_id, (fired, facts)),) = client.started
    assert workflow_id == started[0]
    assert fired == trigger_id
    assert facts["kind"] == "spool.changed"
    assert facts["spool_id"] == str(spool)
    assert facts["event_kind"] == "loaded"


@pg
async def test_an_ams_reading_row_fires_nothing(pg_pool: PgPool) -> None:
    triggers = TriggerStore(pg_pool)
    spool = _spool(pg_pool)
    # No `match` on purpose: the API refuses that shape, so only `trigger_event`'s early
    # return keeps this event from firing.
    await _on(triggers, {"kind": "spool.changed"})
    event = _book(pg_pool, spool, "ams_reading", source="ams_remain", absolute_g=500.0)
    client = _Client()
    assert await fire_event(client, "library", triggers, event) == []  # type: ignore[arg-type]
    assert client.started == []


def _count_reads(triggers: TriggerStore, monkeypatch: pytest.MonkeyPatch) -> dict[str, int]:
    """Count the store's reads of `flow_triggers`: its live kinds and its event triggers."""
    reads = {"live_kinds": 0, "event_triggers": 0}
    live, each = triggers._live_event_kinds, triggers._event_triggers_each

    def live_kinds() -> frozenset[str]:
        reads["live_kinds"] += 1
        return live()

    def event_triggers(*args: Any) -> list[list[str]]:
        reads["event_triggers"] += 1
        return each(*args)

    monkeypatch.setattr(triggers, "_live_event_kinds", live_kinds)
    monkeypatch.setattr(triggers, "_event_triggers_each", event_triggers)
    return reads


@pg
async def test_spool_rows_with_no_spool_trigger_read_the_triggers_once(
    pg_pool: PgPool, monkeypatch: pytest.MonkeyPatch
) -> None:
    # #10529: a bulk import books many rows; with no live spool.changed trigger they read
    # no trigger rows, and only the first reads which kinds have one.
    triggers = TriggerStore(pg_pool)
    await _on(triggers, {"kind": "order.changed"})
    reads = _count_reads(triggers, monkeypatch)
    spool = _spool(pg_pool)
    client = _Client()
    for _ in range(3):
        event = _book(pg_pool, spool, "loaded", source="person")
        assert await fire_event(client, "library", triggers, event) == []  # type: ignore[arg-type]
    assert reads == {"live_kinds": 1, "event_triggers": 0}
    assert client.started == []


@pg
async def test_a_spool_trigger_made_after_the_answer_was_kept_fires_on_the_next_row(
    pg_pool: PgPool,
) -> None:
    triggers = TriggerStore(pg_pool)
    spool = _spool(pg_pool)
    client = _Client()
    first = _book(pg_pool, spool, "loaded", source="person")
    assert await fire_event(client, "library", triggers, first) == []  # type: ignore[arg-type]
    # Another store on the same pool, as the orders component's: its write drops the answer too.
    trigger_id = await _on(
        TriggerStore(pg_pool),
        {"kind": "spool.changed", "match": {"event_kind": ["loaded"]}},
    )
    second = _book(pg_pool, spool, "loaded", source="person")
    assert len(await fire_event(client, "library", triggers, second)) == 1  # type: ignore[arg-type]
    assert [args[0] for _, args in client.started] == [trigger_id]


@pg
async def test_a_spool_trigger_resumed_after_the_answer_was_kept_fires_on_the_next_row(
    pg_pool: PgPool,
) -> None:
    # #10543: a pause and a resume go through the store's write too, so each drops the kept
    # answer of which kinds have a live trigger.
    triggers = TriggerStore(pg_pool)
    trigger_id = await _on(triggers, {"kind": "spool.changed", "match": {"event_kind": ["loaded"]}})
    assert await triggers.set_paused(trigger_id, True, {"kind": "browser"}, "test") is not None
    spool = _spool(pg_pool)
    client = _Client()
    first = _book(pg_pool, spool, "loaded", source="person")
    assert await fire_event(client, "library", triggers, first) == []  # type: ignore[arg-type]
    resumed = await TriggerStore(pg_pool).set_paused(trigger_id, False, {"kind": "browser"}, None)
    assert resumed is not None
    second = _book(pg_pool, spool, "loaded", source="person")
    assert len(await fire_event(client, "library", triggers, second)) == 1  # type: ignore[arg-type]
    assert [args[0] for _, args in client.started] == [trigger_id]


@pg
async def test_a_flow_paused_after_the_answer_was_kept_reads_no_trigger_rows(
    pg_pool: PgPool, monkeypatch: pytest.MonkeyPatch
) -> None:
    # #10543: `pause_flow` drops the kept answer, so the next row asks again which kinds
    # are live and, finding none, reads no trigger rows.
    triggers = TriggerStore(pg_pool)
    await _on(triggers, {"kind": "spool.changed", "match": {"event_kind": ["loaded"]}})
    reads = _count_reads(triggers, monkeypatch)
    spool = _spool(pg_pool)
    client = _Client()
    first = _book(pg_pool, spool, "loaded", source="person")
    assert len(await fire_event(client, "library", triggers, first)) == 1  # type: ignore[arg-type]
    assert reads == {"live_kinds": 1, "event_triggers": 1}
    paused = await TriggerStore(pg_pool).pause_flow("spool", "test", {"kind": "browser"})
    assert len(paused) == 1
    second = _book(pg_pool, spool, "loaded", source="person")
    assert await fire_event(client, "library", triggers, second) == []  # type: ignore[arg-type]
    assert reads == {"live_kinds": 2, "event_triggers": 1}
