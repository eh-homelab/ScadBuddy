"""`TriggerStore` against Postgres (#2484, spec 2026-10-11 §12): a fire is admitted under
the trigger's row lock, so concurrent fires keep to its overlap and rate cap, and a
standing grant's limits are spent across every run it seeds, never once per run."""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import Callable, Iterator
from datetime import UTC, datetime, timedelta

import pytest

from scadbuddy.flow_triggers.models import ScheduleTiming, Trigger, state_hash
from scadbuddy.flow_triggers.store import TriggerChangedError, TriggerStore
from scadbuddy.flows.grants import (
    CallFacts,
    Consumption,
    Grant,
    GrantRule,
    GrantSpec,
    GrantUse,
    choose,
)
from scadbuddy.flows.store import FlowStore
from scadbuddy.render.projection import JobProjection
from scadbuddy.workflows.flow_triggers import FIRE_TIMEOUT

pytestmark = pytest.mark.requires_postgres

BROWSER = {"kind": "browser"}


@pytest.fixture
def jobs(pg_conninfo: str) -> Iterator[JobProjection]:
    store = JobProjection(pg_conninfo, pool_size=10)
    store.open()
    try:
        yield store
    finally:
        store.close()


@pytest.fixture
def triggers(jobs: JobProjection) -> TriggerStore:
    return TriggerStore(jobs.pool)


@pytest.fixture
def flows(jobs: JobProjection) -> FlowStore:
    return FlowStore(jobs.pool, events=None)


async def make(triggers: TriggerStore, overlap: str = "skip") -> Trigger:
    return await triggers.insert(
        Trigger.model_validate(
            {
                "id": str(uuid.uuid4()),
                "name": "swap",
                "definition_id": str(uuid.uuid4()),
                "kind": "schedule",
                "schedule": ScheduleTiming(interval_s=3600),
                "overlap": overlap,
                "paused": False,
                "created_by": BROWSER,
                "created_at": datetime.now(UTC),
            }
        )
    )


async def approved(triggers: TriggerStore, trigger: Trigger, spec: GrantSpec) -> None:
    """Attach `spec` approved, as the browser does: bound to the trigger as it is now."""
    seen = await asyncio.to_thread(triggers.live_hash, trigger)
    assert await triggers.attach_grant(trigger.id, spec, "approved", BROWSER, seen)


async def seed(triggers: TriggerStore, trigger: Trigger, run_id: str) -> str | None:
    now = await triggers.get(trigger.id)
    assert now is not None
    return await triggers.seed_run_grant(
        run_id, trigger.id, BROWSER, datetime.now(UTC), state_hash(now, None)
    )


async def admit_all(triggers: TriggerStore, trigger: Trigger, n: int, cap: int) -> list[str | None]:
    keys = [f"fire-{i}" for i in range(n)]
    for key in keys:
        assert await triggers.claim_fire(trigger.id, key, f"run-{key}", None) is not None
    return list(
        await asyncio.gather(
            *(triggers.admit(trigger.id, key, cap, state_hash(trigger, None), True) for key in keys)
        )
    )


async def test_concurrent_fires_keep_to_overlap_skip(triggers: TriggerStore) -> None:
    trigger = await make(triggers)
    verdicts = await admit_all(triggers, trigger, 8, cap=60)
    assert verdicts.count(None) == 1
    assert sorted(v for v in verdicts if v is not None) == ["overlap"] * 7


async def test_concurrent_fires_keep_to_the_rate_cap(triggers: TriggerStore) -> None:
    trigger = await make(triggers, overlap="allow_all")
    verdicts = await admit_all(triggers, trigger, 8, cap=3)
    assert verdicts.count(None) == 3
    assert verdicts.count("rate") == 5


async def test_an_admitted_fire_whose_workflow_ended_stops_counting(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    """A fire whose last attempt timed out stays `admitted` with no run: past
    `FIRE_TIMEOUT` it no longer counts toward the rate cap. A started one still does."""
    trigger = await make(triggers, overlap="allow_all")
    assert await admit_all(triggers, trigger, 3, cap=3) == [None, None, None]
    with jobs.pool.connection() as conn:
        conn.execute(
            "UPDATE flow_trigger_fires SET fired_at = now() - %s WHERE trigger_id = %s",
            (FIRE_TIMEOUT + timedelta(minutes=1), trigger.id),
        )
        conn.execute(
            "UPDATE flow_trigger_fires SET outcome = 'started'"
            " WHERE trigger_id = %s AND fire_key = 'fire-0'",
            (trigger.id,),
        )
    checked = state_hash(trigger, None)
    assert await triggers.claim_fire(trigger.id, "late", "run-late", None) is not None
    assert await triggers.admit(trigger.id, "late", 1, checked, True) == "rate"
    assert await triggers.admit(trigger.id, "late", 2, checked, True) is None


async def test_a_fire_that_began_starting_counts_however_long_its_start_takes(
    triggers: TriggerStore, jobs: JobProjection
) -> None:
    """#3347: an attempt that began its start before `FIRE_TIMEOUT` may still start its
    run after it, so the fire keeps counting toward the rate cap; one past it may not
    begin at all."""
    trigger = await make(triggers, overlap="allow_all")
    assert await admit_all(triggers, trigger, 2, cap=2) == [None, None]
    with jobs.pool.connection() as conn:
        conn.execute(
            "UPDATE flow_trigger_fires SET fired_at = now() - %s WHERE trigger_id = %s",
            (FIRE_TIMEOUT - timedelta(minutes=1), trigger.id),
        )
    assert await triggers.begin_start(trigger.id, "fire-0") is None
    with jobs.pool.connection() as conn:
        conn.execute(
            "UPDATE flow_trigger_fires SET fired_at = now() - %s WHERE trigger_id = %s",
            (FIRE_TIMEOUT + timedelta(minutes=1), trigger.id),
        )
    # fire-1 never began: its workflow has ended, so it may start nothing now.
    assert await triggers.begin_start(trigger.id, "fire-1") == "expired"
    checked = state_hash(trigger, None)
    assert await triggers.claim_fire(trigger.id, "late", "run-late", None) is not None
    assert await triggers.admit(trigger.id, "late", 1, checked, True) == "rate"
    assert await triggers.admit(trigger.id, "late", 2, checked, True) is None


async def test_a_start_on_a_deleted_trigger_is_refused_as_deleted(triggers: TriggerStore) -> None:
    """#3863 review: not `expired`, which would misname why the fire started nothing."""
    trigger = await make(triggers)
    assert await admit_all(triggers, trigger, 1, cap=1) == [None]
    assert await triggers.delete(trigger.id, "browser")
    assert await triggers.begin_start(trigger.id, "fire-0") == "deleted"


async def test_an_admitted_fire_is_admitted_again_on_a_retry(triggers: TriggerStore) -> None:
    trigger = await make(triggers)
    [first] = await admit_all(triggers, trigger, 1, cap=60)
    assert first is None
    assert await triggers.admit(trigger.id, "fire-0", 60, state_hash(trigger, None), True) is None
    # Paused, or changed, since: the retry starts nothing.
    edited = await triggers.update(trigger.id, {"overlap": "allow_all"}, BROWSER, "edit")
    assert edited is not None
    assert (
        await triggers.admit(trigger.id, "fire-0", 60, state_hash(trigger, None), True) == "changed"
    )
    await triggers.set_paused(trigger.id, True, BROWSER, None)
    assert (
        await triggers.admit(trigger.id, "fire-0", 60, state_hash(edited, None), True) == "paused"
    )


def arrange_pick(run_id: str, request_id: str) -> Callable[[Grant], Consumption | str]:
    facts = CallFacts(fn="arrange", models=["coaster"])

    def pick(locked: Grant) -> Consumption | str:
        chosen = choose(locked, facts, narrowing=None, narrowed_by=None, now=datetime.now(UTC))
        if isinstance(chosen, str):
            return chosen
        return Consumption(
            rule_index=chosen[0],
            use=GrantUse(
                request_id=request_id,
                grant_id=locked.id,
                run_id=run_id,
                fn="arrange",
                input_hash="h",
                rule_index=chosen[0],
            ),
        )

    return pick


async def test_a_standing_grants_limits_are_spent_across_its_runs(
    triggers: TriggerStore, flows: FlowStore
) -> None:
    trigger = await make(triggers, overlap="allow_all")
    spec = GrantSpec(
        expires_at=datetime.now(UTC) + timedelta(days=10),
        rules=[GrantRule(fn="arrange", max_calls=2)],
    )
    await approved(triggers, trigger, spec)
    runs = [str(uuid.uuid4()) for _ in range(4)]
    for run_id in runs:
        assert await seed(triggers, trigger, run_id)
    taken = await asyncio.gather(
        *(
            flows.consume_grant(run_id, f"req-{run_id}", arrange_pick(run_id, f"req-{run_id}"))
            for run_id in runs
        )
    )
    # Two calls across all four runs, not two each.
    assert sum(isinstance(t, GrantUse) for t in taken) == 2
    standing = await triggers.current_grant(trigger.id)
    assert standing is not None and standing.approval_id is not None
    assert standing.used[standing.approval_id]["0"].calls == 2


async def test_a_run_fired_for_an_order_is_granted_that_order_only(
    triggers: TriggerStore, flows: FlowStore
) -> None:
    """#4252 (orders spec §7.2): "any order" in the standing grant, "this order only" in
    the run grant it seeds for an order's event."""
    trigger = await make(triggers, overlap="allow_all")
    spec = GrantSpec(
        expires_at=datetime.now(UTC) + timedelta(days=10),
        rules=[
            GrantRule(fn="tool", tool="order_item_fulfil", orders="any"),
            GrantRule(fn="arrange"),
        ],
    )
    await approved(triggers, trigger, spec)
    run_id = str(uuid.uuid4())
    now = await triggers.get(trigger.id)
    assert now is not None
    assert await triggers.seed_run_grant(
        run_id, trigger.id, BROWSER, datetime.now(UTC), state_hash(now, None), "o1"
    )
    grant = await flows.get_grant(run_id)
    assert grant is not None
    assert [rule.orders for rule in grant.spec.rules] == [["o1"], None]


async def test_a_revoked_standing_grant_stops_its_runs_and_the_next_fire(
    triggers: TriggerStore, flows: FlowStore
) -> None:
    trigger = await make(triggers, overlap="allow_all")
    spec = GrantSpec(
        expires_at=datetime.now(UTC) + timedelta(days=10), rules=[GrantRule(fn="arrange")]
    )
    await approved(triggers, trigger, spec)
    run_id = str(uuid.uuid4())
    assert await seed(triggers, trigger, run_id)
    await triggers.revoke_grant(trigger.id, "browser")
    refused = await flows.consume_grant(run_id, "req", arrange_pick(run_id, "req"))
    assert isinstance(refused, str)
    assert await seed(triggers, trigger, str(uuid.uuid4())) is None


async def test_a_reapproval_never_lets_older_runs_spend_past_their_limits(
    triggers: TriggerStore, flows: FlowStore
) -> None:
    trigger = await make(triggers, overlap="allow_all")
    expires = datetime.now(UTC) + timedelta(days=10)
    await approved(
        triggers,
        trigger,
        GrantSpec(expires_at=expires, rules=[GrantRule(fn="arrange", max_calls=1)]),
    )
    old = str(uuid.uuid4())
    assert await seed(triggers, trigger, old)
    assert isinstance(await flows.consume_grant(old, "a1", arrange_pick(old, "a1")), GrantUse)
    # An edit returns the standing grant to requested; a person approves a wider spec,
    # whose rule 0 is another function, then a fresh run is seeded under it.
    edited = await triggers.update(trigger.id, {"overlap": "skip"}, BROWSER, "edit")
    assert edited is not None
    seen = await asyncio.to_thread(triggers.live_hash, edited)
    wider = GrantSpec(
        expires_at=expires,
        rules=[GrantRule(fn="queue_print"), GrantRule(fn="arrange", max_calls=5)],
    )
    assert await triggers.approve_grant(trigger.id, wider, seen)
    new = str(uuid.uuid4())
    assert await seed(triggers, edited, new)
    # The old run keeps its own approval's limit: spent, so nothing more.
    assert isinstance(await flows.consume_grant(old, "a2", arrange_pick(old, "a2")), str)
    # The new run spends the new approval's own counters.
    assert isinstance(await flows.consume_grant(new, "b1", arrange_pick(new, "b1")), GrantUse)
    standing = await triggers.current_grant(trigger.id)
    assert standing is not None
    assert sorted(sum(r.calls for r in rules.values()) for rules in standing.used.values()) == [
        1,
        1,
    ]


async def test_an_approved_attach_without_what_was_seen_is_refused(triggers: TriggerStore) -> None:
    trigger = await make(triggers)
    spec = GrantSpec(expires_at=datetime.now(UTC) + timedelta(days=1), rules=[])
    for seen in (None, "0" * 64):
        with pytest.raises(TriggerChangedError):
            await triggers.attach_grant(trigger.id, spec, "approved", BROWSER, seen)
    # A request needs none: a person approves it later against what they see then.
    assert await triggers.attach_grant(trigger.id, spec, "requested", BROWSER, None)


async def test_admission_and_seeding_need_the_hash_the_fire_decided_on(
    triggers: TriggerStore,
) -> None:
    trigger = await make(triggers)
    spec = GrantSpec(expires_at=datetime.now(UTC) + timedelta(days=1), rules=[])
    await approved(triggers, trigger, spec)
    assert await triggers.claim_fire(trigger.id, "k", "r", None) is not None
    assert await triggers.admit(trigger.id, "k", None, None, True) == "changed"  # type: ignore[arg-type]
    with pytest.raises(TriggerChangedError):
        await triggers.seed_run_grant(
            "r",
            trigger.id,
            BROWSER,
            datetime.now(UTC),
            None,  # type: ignore[arg-type]
        )
    # A Schedule's fire never admits an event trigger, nor an event's a schedule one.
    assert await triggers.admit(trigger.id, "k", None, state_hash(trigger, None), False) == (
        "not an event trigger"
    )


def _builtin(name: str) -> Trigger:
    return Trigger.model_validate(
        {
            "id": str(uuid.uuid4()),
            "name": name,
            "definition_id": str(uuid.uuid4()),
            "kind": "event",
            "event": {"kind": "print.recording.ended"},
            "overlap": "allow_all",
            "paused": False,
            "created_by": {"kind": "builtin", "name": name},
            "created_at": datetime.now(UTC),
        }
    )


async def test_a_builtin_trigger_is_made_once(triggers: TriggerStore) -> None:
    """#10489: the first call makes it; once the shop deletes it, no later call does."""
    made = await triggers.make_builtin(_builtin("print-video"))
    assert made is not None
    assert await triggers.make_builtin(_builtin("print-video")) is None
    assert await triggers.delete(made.id, "test")
    assert await triggers.make_builtin(_builtin("print-video")) is None
    assert await triggers.list_triggers(name="print-video") == []


async def test_a_builtin_trigger_already_there_only_gets_its_mark(
    triggers: TriggerStore,
) -> None:
    """A trigger the build made before the mark existed is kept, and no second is made."""
    there = await triggers.insert(_builtin("print-video"))
    assert await triggers.make_builtin(_builtin("print-video")) is None
    assert [t.id for t in await triggers.list_triggers(name="print-video")] == [there.id]
    assert await triggers.delete(there.id, "test")
    assert await triggers.make_builtin(_builtin("print-video")) is None


async def test_concurrent_starts_make_one_builtin_trigger(triggers: TriggerStore) -> None:
    made = await asyncio.gather(*(triggers.make_builtin(_builtin("print-video")) for _ in range(5)))
    assert len([m for m in made if m is not None]) == 1
    assert len(await triggers.list_triggers(name="print-video")) == 1
