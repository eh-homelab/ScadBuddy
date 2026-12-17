"""Housekeeping as a Temporal Schedule (#1054, spec 2026-10-01 §4.4)."""

from __future__ import annotations

import asyncio
import uuid
from collections.abc import AsyncIterator
from contextlib import suppress
from datetime import timedelta
from typing import Any

import pytest
from temporalio import activity
from temporalio.client import (
    Client,
    DescribeScheduleInput,
    Interceptor,
    OutboundInterceptor,
    ScheduleActionExecutionStartWorkflow,
    ScheduleActionStartWorkflow,
    ScheduleDescription,
    ScheduleOverlapPolicy,
    UpdateScheduleInput,
)
from temporalio.service import RPCError, RPCStatusCode
from temporalio.worker import Worker

from scadbuddy.library.history import MAINTAIN_TIMEOUT
from scadbuddy.orders.machine_rate import READ_LOGS_BUDGET
from scadbuddy.render.submit import DESCRIBE_BOUND, SETTLE_DESCRIBES
from scadbuddy.render_checks.checks import RETRY_FAILED_AFTER
from scadbuddy.workflows.housekeeping import (
    ACTIVITY_SWEEP,
    ACTIVITY_TIMEOUT,
    ATTACHMENTS_SWEEP,
    ATTACHMENTS_TIMEOUT,
    ATTEMPT_MEDIA_SWEEP,
    ATTEMPT_MEDIA_TIMEOUT,
    AUTH_SESSIONS_SWEEP,
    AUTH_SESSIONS_TIMEOUT,
    AUTO_IMPORT_SWEEP,
    AUTO_IMPORT_TIMEOUT,
    BANK_DEPOSITS_SWEEP,
    BANK_DEPOSITS_TIMEOUT,
    BLOCK_TASKS_SWEEP,
    BLOCK_TASKS_TIMEOUT,
    CLAIMS_TIMEOUT,
    ENTITY_ORPHANS_SWEEP,
    ENTITY_ORPHANS_TIMEOUT,
    GIT_REMOTE_SWEEP,
    GIT_REMOTE_TIMEOUT,
    GIT_SWEEP,
    GIT_TIMEOUT,
    HEARTBEAT_TIMEOUT,
    LIBRARY_SWEEP,
    LIBRARY_TIMEOUT,
    LOST_NATIVE_SLICES_SWEEP,
    LOST_NATIVE_SLICES_TIMEOUT,
    LOST_SLICES_SWEEP,
    MAINTENANCE_IMPORT_SWEEP,
    MAINTENANCE_IMPORT_TIMEOUT,
    MESH_CHECKS_SWEEP,
    MESH_CHECKS_TIMEOUT,
    NATIVE_COPIES_SWEEP,
    NATIVE_COPIES_TIMEOUT,
    NATIVE_SLICES_SWEEP,
    NATIVE_SLICES_TIMEOUT,
    PAYMENT_CAPTURES_SWEEP,
    PAYMENT_CAPTURES_TIMEOUT,
    PAYMENT_CLOSES_SWEEP,
    PAYMENT_CLOSES_TIMEOUT,
    PRESET_HISTORY_SWEEP,
    PRESET_HISTORY_TIMEOUT,
    PREVIEWS_SWEEP,
    PREVIEWS_TIMEOUT,
    PRINTER_SYNC_SWEEP,
    PRINTER_SYNC_TIMEOUT,
    PRINTER_WATCHES_SWEEP,
    PRINTER_WATCHES_TIMEOUT,
    PRUNE_INTERVAL,
    PRUNE_SWEEPS,
    PRUNE_TIMEOUT,
    QUOTE_HOLDS_SWEEP,
    QUOTE_HOLDS_TIMEOUT,
    RUN_HOLDS_SWEEP,
    RUN_HOLDS_TIMEOUT,
    STOREFRONT_DRAFTS_SWEEP,
    STOREFRONT_DRAFTS_TIMEOUT,
    STOREFRONT_MAIL_SWEEP,
    STOREFRONT_MAIL_TIMEOUT,
    SWEEP_TIMEOUT,
    SWEEPS,
    SYSTEM_PRESETS_SWEEP,
    SYSTEM_PRESETS_TIMEOUT,
    TEMPLATE_COPY_SWEEP,
    TEMPLATE_COPY_TIMEOUT,
    TRANSFER_PUTS_SWEEP,
    TRANSFER_PUTS_TIMEOUT,
    WARM_LISTINGS_SWEEP,
    WARM_LISTINGS_TIMEOUT,
    Housekeeping,
    ScheduleStuckError,
    ensure_schedule,
    ensure_schedules,
    housekeeping_timeout,
    library_worker,
    prune_schedule_id_for,
    schedule_id_for,
    sweep_timeout,
)
from tests.support.temporal import NO_TICK, temporal_client, terminate_open_workflows

pytestmark = pytest.mark.requires_temporal


class FakeSweeps:
    def __init__(self, failing: str | None = None) -> None:
        self.ran: list[str] = []
        self.failing = failing
        self.timeouts: dict[str, tuple[timedelta | None, timedelta | None]] = {}

    def all(self) -> list[object]:
        def make(name: str) -> object:
            @activity.defn(name=name)
            async def sweep() -> None:
                self.ran.append(name)
                info = activity.info()
                self.timeouts[name] = (info.start_to_close_timeout, info.heartbeat_timeout)
                if name == self.failing:
                    raise RuntimeError(f"{name} broke")

            return sweep

        return [make(name) for name in SWEEPS]


@pytest.fixture
async def client() -> AsyncIterator[Client]:
    async with temporal_client() as connected:
        yield connected


async def test_housekeeping_runs_every_sweep_in_order(client: Client) -> None:
    queue = f"library-{uuid.uuid4().hex[:8]}"
    fake = FakeSweeps()
    async with Worker(client, task_queue=queue, workflows=[Housekeeping], activities=fake.all()):  # type: ignore[arg-type]
        await client.execute_workflow(
            Housekeeping.run, id=f"housekeeping-{uuid.uuid4().hex}", task_queue=queue
        )
    assert fake.ran == list(SWEEPS)


async def test_a_failing_sweep_does_not_stop_the_rest(client: Client) -> None:
    queue = f"library-{uuid.uuid4().hex[:8]}"
    fake = FakeSweeps(failing=SWEEPS[1])
    async with Worker(client, task_queue=queue, workflows=[Housekeeping], activities=fake.all()):  # type: ignore[arg-type]
        failed = await client.execute_workflow(
            Housekeeping.run, id=f"housekeeping-{uuid.uuid4().hex}", task_queue=queue
        )
    assert fake.ran == list(SWEEPS)
    assert failed == [SWEEPS[1]]


async def test_the_prune_is_short_and_every_sweep_heartbeats(client: Client) -> None:
    """Review #1095 2: a worker lost mid-sweep is noticed within the heartbeat
    timeout, not after `SWEEP_TIMEOUT`; the prune's settle too (#1707)."""
    queue = f"library-{uuid.uuid4().hex[:8]}"
    fake = FakeSweeps()
    async with Worker(client, task_queue=queue, workflows=[Housekeeping], activities=fake.all()):  # type: ignore[arg-type]
        await client.execute_workflow(
            Housekeeping.run, id=f"housekeeping-{uuid.uuid4().hex}", task_queue=queue
        )
    expected = {
        PRUNE_SWEEPS[0]: PRUNE_TIMEOUT,
        PRUNE_SWEEPS[1]: CLAIMS_TIMEOUT,
        PREVIEWS_SWEEP: PREVIEWS_TIMEOUT,
        LOST_SLICES_SWEEP: PREVIEWS_TIMEOUT,
        GIT_SWEEP: GIT_TIMEOUT,
        ACTIVITY_SWEEP: ACTIVITY_TIMEOUT,
        ATTACHMENTS_SWEEP: ATTACHMENTS_TIMEOUT,
        ENTITY_ORPHANS_SWEEP: ENTITY_ORPHANS_TIMEOUT,
        LIBRARY_SWEEP: LIBRARY_TIMEOUT,
        NATIVE_SLICES_SWEEP: NATIVE_SLICES_TIMEOUT,
        LOST_NATIVE_SLICES_SWEEP: LOST_NATIVE_SLICES_TIMEOUT,
        TRANSFER_PUTS_SWEEP: TRANSFER_PUTS_TIMEOUT,
        PRINTER_WATCHES_SWEEP: PRINTER_WATCHES_TIMEOUT,
        QUOTE_HOLDS_SWEEP: QUOTE_HOLDS_TIMEOUT,
        PRINTER_SYNC_SWEEP: PRINTER_SYNC_TIMEOUT,
        NATIVE_COPIES_SWEEP: NATIVE_COPIES_TIMEOUT,
        GIT_REMOTE_SWEEP: GIT_REMOTE_TIMEOUT,
        AUTH_SESSIONS_SWEEP: AUTH_SESSIONS_TIMEOUT,
        PAYMENT_CLOSES_SWEEP: PAYMENT_CLOSES_TIMEOUT,
        PAYMENT_CAPTURES_SWEEP: PAYMENT_CAPTURES_TIMEOUT,
        BANK_DEPOSITS_SWEEP: BANK_DEPOSITS_TIMEOUT,
        MAINTENANCE_IMPORT_SWEEP: MAINTENANCE_IMPORT_TIMEOUT,
        STOREFRONT_DRAFTS_SWEEP: STOREFRONT_DRAFTS_TIMEOUT,
        STOREFRONT_MAIL_SWEEP: STOREFRONT_MAIL_TIMEOUT,
        AUTO_IMPORT_SWEEP: AUTO_IMPORT_TIMEOUT,
        RUN_HOLDS_SWEEP: RUN_HOLDS_TIMEOUT,
        ATTEMPT_MEDIA_SWEEP: ATTEMPT_MEDIA_TIMEOUT,
        WARM_LISTINGS_SWEEP: WARM_LISTINGS_TIMEOUT,
        BLOCK_TASKS_SWEEP: BLOCK_TASKS_TIMEOUT,
        PRESET_HISTORY_SWEEP: PRESET_HISTORY_TIMEOUT,
        SYSTEM_PRESETS_SWEEP: SYSTEM_PRESETS_TIMEOUT,
        MESH_CHECKS_SWEEP: MESH_CHECKS_TIMEOUT,
        TEMPLATE_COPY_SWEEP: TEMPLATE_COPY_TIMEOUT,
    }
    for sweep in SWEEPS:
        assert fake.timeouts[sweep] == (expected.get(sweep, SWEEP_TIMEOUT), HEARTBEAT_TIMEOUT)


def test_the_storefront_drafts_sweep_is_on_both_schedules() -> None:
    """#5282: idle carts go even with the sweeps off, behind their own patch."""
    assert SWEEPS[-10] == PRUNE_SWEEPS[-10] == STOREFRONT_DRAFTS_SWEEP
    assert sweep_timeout(STOREFRONT_DRAFTS_SWEEP) == STOREFRONT_DRAFTS_TIMEOUT


def test_the_storefront_mail_sweep_is_on_both_schedules() -> None:
    """#5283: the storefront mail a send after its commit left is tried again within the
    prune interval, even with the sweeps off, behind its own patch."""
    assert SWEEPS[-9] == PRUNE_SWEEPS[-9] == STOREFRONT_MAIL_SWEEP
    assert sweep_timeout(STOREFRONT_MAIL_SWEEP) == STOREFRONT_MAIL_TIMEOUT


def test_the_print_watcher_is_on_both_schedules() -> None:
    """#4699: a print ScadBuddy did not start shows within the prune interval, even with
    the sweeps off, behind its own patch."""
    assert SWEEPS[-8] == PRUNE_SWEEPS[-8] == AUTO_IMPORT_SWEEP
    assert sweep_timeout(AUTO_IMPORT_SWEEP) == AUTO_IMPORT_TIMEOUT


def test_the_entity_orphans_sweep_follows_the_print_attachments_on_the_sweeps_schedule() -> None:
    """#6950 (spec D4, phase 1): the entities whose owner is gone go on the sweeps'
    Schedule only, behind their own patch."""
    assert SWEEPS[SWEEPS.index(ATTACHMENTS_SWEEP) + 1] == ENTITY_ORPHANS_SWEEP
    assert ENTITY_ORPHANS_SWEEP not in PRUNE_SWEEPS
    assert sweep_timeout(ENTITY_ORPHANS_SWEEP) == ENTITY_ORPHANS_TIMEOUT


def test_the_maintenance_import_follows_the_deposit_sync_on_the_sweeps_schedule() -> None:
    """#5774 (spec 2026-11-17-machine-rate-actuals §3.7): Bambuddy's maintenance log is
    read on the sweeps' Schedule only, behind its own patch."""
    assert SWEEPS[SWEEPS.index(BANK_DEPOSITS_SWEEP) + 1] == MAINTENANCE_IMPORT_SWEEP
    assert MAINTENANCE_IMPORT_SWEEP not in PRUNE_SWEEPS
    assert sweep_timeout(MAINTENANCE_IMPORT_SWEEP) == MAINTENANCE_IMPORT_TIMEOUT


def test_the_run_holds_reaper_is_on_both_schedules() -> None:
    """#6122: a LAN run's hold that its end left goes within the prune interval, even
    with the sweeps off, behind its own patch."""
    assert SWEEPS[-7] == PRUNE_SWEEPS[-7] == RUN_HOLDS_SWEEP
    assert sweep_timeout(RUN_HOLDS_SWEEP) == RUN_HOLDS_TIMEOUT


def test_the_attempt_media_sweep_is_on_both_schedules() -> None:
    """#7234 (spec 2026-11-05 §4.6): an attempt's media the triggers missed is imported
    within the hour, even with the sweeps off, behind its own patch."""
    assert SWEEPS[-6] == PRUNE_SWEEPS[-6] == ATTEMPT_MEDIA_SWEEP
    assert sweep_timeout(ATTEMPT_MEDIA_SWEEP) == ATTEMPT_MEDIA_TIMEOUT


def test_the_listing_prices_sweep_is_on_both_schedules() -> None:
    """#7665: a published listing with no price gets its run within a few prune intervals,
    even with the sweeps off, behind its own patch."""
    assert SWEEPS[-5] == PRUNE_SWEEPS[-5] == WARM_LISTINGS_SWEEP
    assert sweep_timeout(WARM_LISTINGS_SWEEP) == WARM_LISTINGS_TIMEOUT


def test_the_block_tasks_sweep_is_on_both_schedules() -> None:
    """#9889: a flow task whose print block ended unheard ends within the prune interval,
    even with the sweeps off, behind its own patch."""
    assert SWEEPS[-4] == PRUNE_SWEEPS[-4] == BLOCK_TASKS_SWEEP
    assert sweep_timeout(BLOCK_TASKS_SWEEP) == BLOCK_TASKS_TIMEOUT


def test_the_preset_history_sweep_is_on_both_schedules() -> None:
    """#9989: a filament preset version whose git commit failed gets it within the prune
    interval, even with the sweeps off, behind its own patch."""
    assert SWEEPS[-3] == PRUNE_SWEEPS[-3] == PRESET_HISTORY_SWEEP
    assert sweep_timeout(PRESET_HISTORY_SWEEP) == PRESET_HISTORY_TIMEOUT


def test_the_mesh_checks_sweep_is_last_on_both_schedules() -> None:
    """#10442: a mesh check that failed (a worker of the older build answered during a
    rollout) is begun again within the prune interval once it may be, with no restart,
    even with the sweeps off, behind its own patch."""
    assert SWEEPS[-1] == PRUNE_SWEEPS[-1] == MESH_CHECKS_SWEEP
    assert sweep_timeout(MESH_CHECKS_SWEEP) == MESH_CHECKS_TIMEOUT
    assert timedelta(seconds=PRUNE_INTERVAL) <= RETRY_FAILED_AFTER


def test_the_system_presets_sweep_is_on_both_schedules() -> None:
    """#10431: a new Bambu Lab type, or a printer of a new model, gets Bambu Studio's
    system presets within the prune interval, even with the sweeps off, behind its own
    patch."""
    assert SWEEPS[-2] == PRUNE_SWEEPS[-2] == SYSTEM_PRESETS_SWEEP
    assert sweep_timeout(SYSTEM_PRESETS_SWEEP) == SYSTEM_PRESETS_TIMEOUT


def test_the_template_copy_follows_the_activity_sweep_on_the_sweeps_schedule() -> None:
    """#7317 (plan decision 9): the copy of the templates' files to rows runs in each
    sweep run, right after the activity sweep (which stays right after the models
    repository's gc, as prod runs it), behind its own patch. Sweeps off
    (`asset_sweep_interval` 0) turns it off, as every sweep."""
    assert SWEEPS[SWEEPS.index(GIT_SWEEP) + 1] == ACTIVITY_SWEEP
    assert SWEEPS[SWEEPS.index(ACTIVITY_SWEEP) + 1] == TEMPLATE_COPY_SWEEP
    assert TEMPLATE_COPY_SWEEP not in PRUNE_SWEEPS
    assert sweep_timeout(TEMPLATE_COPY_SWEEP) == timedelta(minutes=15)


def test_the_git_sweeps_timeout_covers_its_gc_and_no_more() -> None:
    """#2342: the models-git sweep is bounded by its `git gc`'s own timeout plus a
    margin, not the asset sweep's 30 minutes."""
    assert timedelta(seconds=MAINTAIN_TIMEOUT) < GIT_TIMEOUT < SWEEP_TIMEOUT


def test_the_maintenance_imports_timeout_covers_its_read_budget_and_a_margin() -> None:
    """#6663 review: the sweep stops reading logs at `READ_LOGS_BUDGET`, well inside its
    start-to-close, so a slow Bambuddy never times the activity out."""
    margin = MAINTENANCE_IMPORT_TIMEOUT - timedelta(seconds=READ_LOGS_BUDGET)
    assert margin >= timedelta(minutes=2)


def test_the_prunes_timeout_covers_its_settle() -> None:
    """#1707: the prune settles in its `finally`: two passes, each a listing of the
    open runs and up to `SETTLE_DESCRIBES` describes, each bounded by
    `DESCRIBE_BOUND`. All of that fits in its timeout, with the deletes besides."""
    settle = timedelta(seconds=2 * (1 + SETTLE_DESCRIBES) * DESCRIBE_BOUND)
    assert settle + timedelta(minutes=1) <= PRUNE_TIMEOUT
    assert timedelta(seconds=PRUNE_INTERVAL) * 4 > PRUNE_TIMEOUT


async def test_a_sweep_in_flight_finishes_before_the_worker_stops(client: Client) -> None:
    """Review #1095b 5: the lifespan closes the stores the sweeps use once the worker
    has stopped, so a stop lets a running sweep finish instead of cancelling its task
    while its thread goes on."""
    queue = f"library-{uuid.uuid4().hex[:8]}"
    started = asyncio.Event()
    finished: list[str] = []

    @activity.defn(name=SWEEPS[1])
    async def sweep() -> None:
        started.set()
        await asyncio.sleep(0.5)
        finished.append(SWEEPS[1])

    worker = library_worker(client, queue, [sweep])
    running = asyncio.create_task(worker.run())
    try:
        await client.start_workflow(
            Housekeeping.run,
            [SWEEPS[1]],
            id=f"housekeeping-{uuid.uuid4().hex}",
            task_queue=queue,
        )
        await asyncio.wait_for(started.wait(), 10)
        await worker.shutdown()
    finally:
        await asyncio.gather(running, return_exceptions=True)
        await terminate_open_workflows(client, queue)
    assert finished == [SWEEPS[1]]


async def test_ensure_schedule_creates_then_updates_the_interval(client: Client) -> None:
    schedule_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    queue = f"library-{uuid.uuid4().hex[:8]}"
    try:
        await ensure_schedule(client, queue, 600.0, schedule_id=schedule_id)
        first = await client.get_schedule_handle(schedule_id).describe()
        await ensure_schedule(client, queue, 120.0, schedule_id=schedule_id)
        second = await client.get_schedule_handle(schedule_id).describe()
    finally:
        await client.get_schedule_handle(schedule_id).delete()
        await terminate_open_workflows(client, queue)
    assert first.schedule.spec.intervals[0].every == timedelta(seconds=600)
    assert second.schedule.spec.intervals[0].every == timedelta(seconds=120)
    assert second.schedule.policy.overlap == ScheduleOverlapPolicy.SKIP


async def test_an_interval_under_temporals_minimum_is_the_minimum(client: Client) -> None:
    """Temporal refuses a Schedule interval under a second; a smaller setting is not
    a Schedule that never gets made."""
    schedule_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    queue = f"library-{uuid.uuid4().hex[:8]}"
    try:
        await ensure_schedule(client, queue, 0.05, schedule_id=schedule_id)
        described = await client.get_schedule_handle(schedule_id).describe()
    finally:
        await client.get_schedule_handle(schedule_id).delete()
        await terminate_open_workflows(client, queue)
    assert described.schedule.spec.intervals[0].every == timedelta(seconds=1)


async def test_an_interval_of_zero_deletes_the_schedule(client: Client) -> None:
    schedule_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    queue = f"library-{uuid.uuid4().hex[:8]}"
    handle = client.get_schedule_handle(schedule_id)
    try:
        await ensure_schedule(client, queue, 600.0, schedule_id=schedule_id)
        await ensure_schedule(client, queue, 0.0, schedule_id=schedule_id)
        with pytest.raises(RPCError):
            await handle.describe()
        # And zero with no Schedule is not an error.
        await ensure_schedule(client, queue, 0.0, schedule_id=schedule_id)
    finally:
        with suppress(RPCError):  # gone, as it should be
            await handle.delete()
        await terminate_open_workflows(client, queue)


async def test_housekeeping_runs_only_the_sweeps_it_is_given(client: Client) -> None:
    queue = f"library-{uuid.uuid4().hex[:8]}"
    fake = FakeSweeps()
    async with Worker(client, task_queue=queue, workflows=[Housekeeping], activities=fake.all()):  # type: ignore[arg-type]
        await client.execute_workflow(
            Housekeeping.run,
            list(PRUNE_SWEEPS),
            id=f"housekeeping-{uuid.uuid4().hex}",
            task_queue=queue,
        )
    assert fake.ran == list(PRUNE_SWEEPS)


async def test_the_prune_keeps_its_own_cadence_when_the_sweeps_are_off(client: Client) -> None:
    """Review I1: settled jobs (and the blob refs they hold) are pruned every
    `PRUNE_INTERVAL`, as the loop did, whatever the sweep interval, even 0."""
    queue = f"library-{uuid.uuid4().hex[:8]}"
    prune = client.get_schedule_handle(prune_schedule_id_for(queue))
    try:
        await ensure_schedules(client, queue, 0.0)
        described = await prune.describe()
        with pytest.raises(RPCError):
            await client.get_schedule_handle(schedule_id_for(queue)).describe()
    finally:
        await prune.delete()
        await terminate_open_workflows(client, queue)
    assert described.schedule.spec.intervals[0].every == timedelta(seconds=300)
    # Review 3c M1: claims are swept even with the sweeps off, or they pile up for good;
    # so is the activity record (spec 2026-10-09 §6), and the files of lost slice starts,
    # which only the next 30 minutes can find (#2715). The dialog's background slices
    # obey the switch: with the sweeps off they are not swept. The native library's trash
    # purge and orphan blobs run on it too (#3827), and the printer watches.
    action = described.schedule.action
    assert isinstance(action, ScheduleActionStartWorkflow)
    (sweeps,) = await client.data_converter.decode(action.args)
    assert list(sweeps) == [
        "housekeeping_prune_jobs",
        "housekeeping_sweep_claims",
        "housekeeping_sweep_lost_slices",
        "housekeeping_activity",
        "housekeeping_sweep_library",
        "housekeeping_prune_transfer_puts",
        # Task 12 review M1: a lost native slice is failed with the sweeps off too.
        "housekeeping_stop_lost_native_slices",
        # #4186 review I4: a lost printer watch is back within the interval.
        "housekeeping_printer_watches",
        # #4250 Ruling 3: a quote's hold a release lost is dropped within the interval.
        "housekeeping_reap_quote_holds",
        # #4974: a commit whose own push failed reaches the git remote within the interval.
        "housekeeping_push_git_remote",
        # #4975: expired and revoked signed-in sessions go with the sweeps off too.
        "housekeeping_sweep_auth_sessions",
        # #5700: a provider's page whose close failed is tried again within the interval.
        "housekeeping_retry_payment_closes",
        # #4959: a PayPal capture never told is settled within the interval.
        "housekeeping_settle_payment_captures",
        # #5282: idle storefront carts go with the sweeps off too.
        "housekeeping_sweep_storefront_drafts",
        # #5283: storefront mail left unsent is tried again within the interval.
        "housekeeping_send_storefront_mail",
        # #4699: a print ScadBuddy did not start shows within the interval.
        "housekeeping_auto_import_prints",
        # #6122: a LAN run's hold that its end left goes within the interval.
        "housekeeping_reap_print_run_holds",
        # #7234: an attempt's media the triggers missed is imported within the hour.
        "housekeeping_import_attempt_media",
        # #7665: a published listing with no price gets its run within a few intervals.
        "housekeeping_warm_listings",
        # #9889: a flow task whose print block ended unheard ends within the interval.
        "housekeeping_end_block_tasks",
        # #9989: a filament preset version git lacks gets its commit within the interval.
        "housekeeping_commit_preset_versions",
        # #10431: a Bambu Lab type gets its system presets within the interval.
        "housekeeping_offer_system_presets",
        # #10442: a mesh check that failed is begun again within the interval.
        "housekeeping_sweep_mesh_checks",
    ]
    # #4439, #4747: the Bambuddy printer sync calls Bambuddy, so it obeys the switch.
    assert PRINTER_SYNC_SWEEP not in sweeps
    # #4961: the deposit sync calls Plaid and suggests, so it obeys the switch.
    assert BANK_DEPOSITS_SWEEP not in sweeps
    # #5774: the maintenance log import calls Bambuddy, so it obeys the switch.
    assert MAINTENANCE_IMPORT_SWEEP not in sweeps
    # #4337: the per-print copies' sweep trashes files, so it obeys the switch.
    assert NATIVE_COPIES_SWEEP not in sweeps
    # The native slices obey the switch, as the Bambuddy background slices do.
    assert PREVIEWS_SWEEP not in sweeps and NATIVE_SLICES_SWEEP not in sweeps


async def _actions(client: Client, schedule_id: str, count: int) -> int:
    """The Schedule's action count once it reaches ``count``, or after ~5 s."""
    for _ in range(50):
        described = await client.get_schedule_handle(schedule_id).describe()
        if described.info.num_actions >= count:
            break
        await asyncio.sleep(0.1)
    return described.info.num_actions


async def test_a_boot_while_a_run_is_open_does_not_run_the_sweeps_again(
    client: Client,
) -> None:
    """#2352: every replica of every rollout used to queue a run behind the open one,
    ~37 runs a day of a daily Schedule. The open run converges this boot too: its
    activities move to a live worker when a rollout stops theirs."""
    schedule_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    queue = f"library-{uuid.uuid4().hex[:8]}"
    started = asyncio.Event()
    release = asyncio.Event()
    ran: list[str] = []

    @activity.defn(name=PRUNE_SWEEPS[0])
    async def prune() -> None:
        ran.append(PRUNE_SWEEPS[0])
        started.set()
        await release.wait()

    try:
        async with Worker(client, task_queue=queue, workflows=[Housekeeping], activities=[prune]):
            await ensure_schedule(
                client, queue, NO_TICK, schedule_id=schedule_id, sweeps=PRUNE_SWEEPS
            )
            await asyncio.wait_for(started.wait(), 10)
            for _ in range(3):
                await ensure_schedule(
                    client, queue, NO_TICK, schedule_id=schedule_id, sweeps=PRUNE_SWEEPS
                )
            release.set()
            # Polled for a second action, not slept on (#3057).
            actions = await _actions(client, schedule_id, 2)
    finally:
        await client.get_schedule_handle(schedule_id).delete()
        await terminate_open_workflows(client, queue)
    assert actions == 1
    assert ran == [PRUNE_SWEEPS[0]]


async def test_a_boot_runs_the_sweeps_only_once_the_last_run_is_old_enough(
    client: Client,
) -> None:
    """#2352: a run started within the window converges a boot; after it, a boot runs
    them again."""
    schedule_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    queue = f"library-{uuid.uuid4().hex[:8]}"
    handle = client.get_schedule_handle(schedule_id)
    try:
        await ensure_schedule(client, queue, NO_TICK, schedule_id=schedule_id)
        assert await _actions(client, schedule_id, 1) == 1
        started = (await handle.describe()).info.recent_actions[-1].action
        assert isinstance(started, ScheduleActionExecutionStartWorkflow)
        await client.get_workflow_handle(
            started.workflow_id, run_id=started.first_execution_run_id
        ).terminate("ended by the test")
        await ensure_schedule(client, queue, NO_TICK, schedule_id=schedule_id)
        within = await _actions(client, schedule_id, 2)
        await ensure_schedule(client, queue, NO_TICK, schedule_id=schedule_id, boot_window=0.0)
        after = await _actions(client, schedule_id, 2)
    finally:
        await handle.delete()
        await terminate_open_workflows(client, queue)
    assert (within, after) == (1, 2)


async def test_a_boot_that_changes_the_sweeps_runs_them_within_the_window(
    client: Client,
) -> None:
    """#3057: the run within the window did the old sweeps, so a rollout that adds or
    changes one would wait for the next tick, up to a day. A boot that changes them
    runs them; one that changes nothing still converges on the recent run."""
    schedule_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    queue = f"library-{uuid.uuid4().hex[:8]}"
    handle = client.get_schedule_handle(schedule_id)

    async def end_the_last_run() -> None:
        started = (await handle.describe()).info.recent_actions[-1].action
        assert isinstance(started, ScheduleActionExecutionStartWorkflow)
        await client.get_workflow_handle(
            started.workflow_id, run_id=started.first_execution_run_id
        ).terminate("ended by the test")

    try:
        await ensure_schedule(client, queue, NO_TICK, schedule_id=schedule_id, sweeps=PRUNE_SWEEPS)
        assert await _actions(client, schedule_id, 1) == 1
        await end_the_last_run()
        await ensure_schedule(client, queue, NO_TICK, schedule_id=schedule_id, sweeps=PRUNE_SWEEPS)
        unchanged = await _actions(client, schedule_id, 2)
        await ensure_schedule(
            client, queue, NO_TICK, schedule_id=schedule_id, sweeps=PRUNE_SWEEPS[:1]
        )
        changed = await _actions(client, schedule_id, 2)
    finally:
        await handle.delete()
        await terminate_open_workflows(client, queue)
    assert (unchanged, changed) == (1, 2)


async def test_a_saved_change_runs_the_sweeps_only_where_it_made_the_schedule(
    client: Client,
) -> None:
    """#9668: every replica applies a saved interval. A live set-up of a Schedule that
    exists only updates it, however its action changed or however long ago it ran; the
    replica whose create made it runs it, once."""
    schedule_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    queue = f"library-{uuid.uuid4().hex[:8]}"
    handle = client.get_schedule_handle(schedule_id)
    try:
        for _ in range(2):  # two replicas hear the save that turned the sweeps on
            await ensure_schedule(
                client, queue, NO_TICK, schedule_id=schedule_id, sweeps=PRUNE_SWEEPS, live=True
            )
        made = await _actions(client, schedule_id, 2)
        started = (await handle.describe()).info.recent_actions[-1].action
        assert isinstance(started, ScheduleActionExecutionStartWorkflow)
        await client.get_workflow_handle(
            started.workflow_id, run_id=started.first_execution_run_id
        ).terminate("ended by the test")
        # A boot would run these (another action, outside the window); a save does not.
        for _ in range(2):
            await ensure_schedule(
                client,
                queue,
                NO_TICK / 2,
                schedule_id=schedule_id,
                sweeps=PRUNE_SWEEPS[:1],
                boot_window=0.0,
                live=True,
            )
        updated = await _actions(client, schedule_id, 2)
        described = await handle.describe()
    finally:
        await handle.delete()
        await terminate_open_workflows(client, queue)
    assert (made, updated) == (1, 1)
    assert described.schedule.spec.intervals[0].every == timedelta(seconds=NO_TICK / 2)


async def test_a_run_is_bounded_by_its_sweeps_timeouts(client: Client) -> None:
    """Review #1095 1b: a run that can never finish (a workflow task that fails on
    replay) ends, so the Schedule's overlap SKIP does not hold back every later tick."""
    queue = f"library-{uuid.uuid4().hex[:8]}"
    prune = client.get_schedule_handle(prune_schedule_id_for(queue))
    sweeps = client.get_schedule_handle(schedule_id_for(queue))
    try:
        await ensure_schedules(client, queue, 600.0)
        prune_action = (await prune.describe()).schedule.action
        sweeps_action = (await sweeps.describe()).schedule.action
    finally:
        await prune.delete()
        await sweeps.delete()
        await terminate_open_workflows(client, queue)
    assert isinstance(prune_action, ScheduleActionStartWorkflow)
    assert isinstance(sweeps_action, ScheduleActionStartWorkflow)
    assert prune_action.execution_timeout == housekeeping_timeout(PRUNE_SWEEPS)
    # 95 minutes since #5700's payment closes (10 minutes), #4959's pending captures
    # (15 minutes), #5282's idle storefront carts (5 minutes) and #5283's storefront mail
    # (10 minutes) joined the prune Schedule; 110 since #4699's print watcher (15 minutes);
    # 112 since #6122's run holds reaper (2 minutes); 117 since #7234's attempt media
    # sweep (5 minutes); 127 since #7314's meshes, which the git remote's push sends
    # first (10 minutes); 132 since #7665's listing prices (5 minutes); 139 since #8676's
    # approval reads joined the captures' sweep (7 more minutes); 144 since #9889's tasks of
    # ended print blocks (5 minutes); 154 since #9989's filament preset versions (10 minutes);
    # 159 since #10431's system presets (5 minutes); 160 since #10442's mesh checks
    # (1 minute).
    assert PRUNE_TIMEOUT + CLAIMS_TIMEOUT < prune_action.execution_timeout <= timedelta(minutes=160)
    assert sweeps_action.execution_timeout == housekeeping_timeout(SWEEPS)
    assert sweeps_action.execution_timeout > 3 * SWEEP_TIMEOUT + PRUNE_TIMEOUT


async def test_a_paused_schedule_stays_paused_and_is_not_triggered(client: Client) -> None:
    """Review #1095 1c: a restart neither resumes a Schedule an operator paused nor
    runs it."""
    schedule_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    queue = f"library-{uuid.uuid4().hex[:8]}"
    handle = client.get_schedule_handle(schedule_id)
    try:
        assert not await ensure_schedule(client, queue, NO_TICK, schedule_id=schedule_id)
        assert await _actions(client, schedule_id, 1) == 1
        # The boot's run, ended: no open run that a trigger could queue behind.
        started = (await handle.describe()).info.recent_actions[-1].action
        assert isinstance(started, ScheduleActionExecutionStartWorkflow)
        await client.get_workflow_handle(
            started.workflow_id, run_id=started.first_execution_run_id
        ).terminate("ended by the test")
        await handle.pause(note="incident")
        # Said, so the boot converges the uploads itself (review #1095 2).
        assert await ensure_schedule(client, queue, 2 * NO_TICK, schedule_id=schedule_id)
        actions = await _actions(client, schedule_id, 2)
        described = await handle.describe()
    finally:
        await handle.delete()
        await terminate_open_workflows(client, queue)
    assert described.schedule.state.paused
    assert described.schedule.state.note == "incident"
    assert described.schedule.spec.intervals[0].every == timedelta(seconds=2 * NO_TICK)
    assert actions == 1


#: What Temporal answers a Schedule's describe while the Schedule's own workflow
#: (``temporal-sys-scheduler:<id>``) has a workflow task that failed or timed out (#10452).
FAILED_TASK = "Unable to query workflow due to Workflow Task in failed state."


class _RefuseDescribes(Interceptor):
    """A client whose Schedule describes fail with ``status``, as Temporal fails them
    (``FAILED_PRECONDITION``) while the Schedule's workflow task is in a failed state.
    An update describes first, so it fails too."""

    def __init__(self, status: RPCStatusCode, message: str) -> None:
        self.status = status
        self.message = message

    def intercept_client(self, next: OutboundInterceptor) -> OutboundInterceptor:
        status, message = self.status, self.message

        class Refusing(OutboundInterceptor):
            async def describe_schedule(self, input: DescribeScheduleInput) -> ScheduleDescription:
                raise RPCError(message, status, b"")

            async def update_schedule(self, input: UpdateScheduleInput) -> None:
                raise RPCError(message, status, b"")

        return Refusing(next)


def _refusing_describes(
    client: Client,
    status: RPCStatusCode = RPCStatusCode.FAILED_PRECONDITION,
    message: str = FAILED_TASK,
) -> Client:
    config = client.config()
    config["interceptors"] = [_RefuseDescribes(status, message)]
    return Client(**config)


async def test_a_schedule_whose_workflow_does_not_answer_is_left_then_set_up(
    client: Client,
) -> None:
    """#10452: prod's API retried its set-up for hours because each describe of the
    prune Schedule failed while the Schedule's own workflow task timed out. While it is
    stuck, the set-up leaves that Schedule as it is (no update, no run) and raises
    `ScheduleStuckError` naming it. It sends no state of its own, so an operator's pause
    the stuck workflow has not processed yet cannot be undone (review of 61669683e).
    Once the describe answers, a saved change (``live``) is applied, pause and note kept
    (review of 2bb3586b0)."""
    schedule_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    paused_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    queue = f"library-{uuid.uuid4().hex[:8]}"
    handle = client.get_schedule_handle(schedule_id)
    paused = client.get_schedule_handle(paused_id)
    refusing = _refusing_describes(client)
    try:
        for each in (schedule_id, paused_id):
            await ensure_schedule(client, queue, NO_TICK, schedule_id=each, sweeps=PRUNE_SWEEPS)
            assert await _actions(client, each, 1) == 1
            started = (
                (await client.get_schedule_handle(each).describe()).info.recent_actions[-1].action
            )
            assert isinstance(started, ScheduleActionExecutionStartWorkflow)
            await client.get_workflow_handle(
                started.workflow_id, run_id=started.first_execution_run_id
            ).terminate("ended by the test")
        await paused.pause(note="incident")
        stuck: list[ScheduleStuckError] = []
        for each in (schedule_id, paused_id):
            with pytest.raises(ScheduleStuckError) as raised:
                await ensure_schedule(
                    refusing, queue, NO_TICK / 2, schedule_id=each, sweeps=PRUNE_SWEEPS
                )
            stuck.append(raised.value)
        ran = await _actions(client, schedule_id, 2)
        held = await _actions(client, paused_id, 2)
        left = await handle.describe()
        left_paused = await paused.describe()
        # The describe answers again: a saved change takes, and runs nothing.
        for each in (schedule_id, paused_id):
            await ensure_schedule(
                client, queue, NO_TICK / 2, schedule_id=each, sweeps=PRUNE_SWEEPS, live=True
            )
        described = await handle.describe()
        described_paused = await paused.describe()
    finally:
        await handle.delete()
        await paused.delete()
        await terminate_open_workflows(client, queue)
    # While stuck: no run, the old interval, the operator's pause and note.
    assert (ran, held) == (1, 1)
    assert left.schedule.spec.intervals[0].every == timedelta(seconds=NO_TICK)
    assert left_paused.schedule.spec.intervals[0].every == timedelta(seconds=NO_TICK)
    assert left_paused.schedule.state.paused
    assert left_paused.schedule.state.note == "incident"
    assert [e.workflow_id for e in stuck] == [
        f"temporal-sys-scheduler:{schedule_id}",
        f"temporal-sys-scheduler:{paused_id}",
    ]
    assert all(FAILED_TASK in str(e) for e in stuck)
    # Once it answers: the new interval, the pause and note kept.
    assert described.schedule.spec.intervals[0].every == timedelta(seconds=NO_TICK / 2)
    assert described_paused.schedule.spec.intervals[0].every == timedelta(seconds=NO_TICK / 2)
    assert described_paused.schedule.state.paused
    assert described_paused.schedule.state.note == "incident"


async def test_the_sdks_own_describe_failing_leaves_the_schedule(
    client: Client, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#10575: the describe that ``ScheduleHandle.update`` runs inside the SDK, the one
    #10452's logs show, fails at the service with ``FAILED_PRECONDITION``. The update runs
    for real up to that describe; the set-up raises `ScheduleStuckError`, sends no
    update and runs nothing."""
    schedule_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    queue = f"library-{uuid.uuid4().hex[:8]}"
    handle = client.get_schedule_handle(schedule_id)
    service = client.workflow_service
    updates: list[object] = []
    update_schedule = service.update_schedule

    async def refuse(*args: object, **kwargs: object) -> object:
        raise RPCError(FAILED_TASK, RPCStatusCode.FAILED_PRECONDITION, b"")

    async def count(*args: Any, **kwargs: Any) -> Any:
        updates.append(args[0])
        return await update_schedule(*args, **kwargs)

    try:
        await ensure_schedule(client, queue, NO_TICK, schedule_id=schedule_id, sweeps=PRUNE_SWEEPS)
        assert await _actions(client, schedule_id, 1) == 1
        with monkeypatch.context() as patched:
            patched.setattr(service, "describe_schedule", refuse)
            patched.setattr(service, "update_schedule", count)
            with pytest.raises(ScheduleStuckError) as raised:
                await ensure_schedule(
                    client, queue, NO_TICK / 2, schedule_id=schedule_id, sweeps=PRUNE_SWEEPS
                )
        ran = await _actions(client, schedule_id, 2)
        left = await handle.describe()
    finally:
        await handle.delete()
        await terminate_open_workflows(client, queue)
    assert updates == []
    assert ran == 1
    assert left.schedule.spec.intervals[0].every == timedelta(seconds=NO_TICK)
    assert raised.value.workflow_id == f"temporal-sys-scheduler:{schedule_id}"
    assert FAILED_TASK in str(raised.value)


async def test_a_describe_that_fails_for_another_reason_fails_the_set_up(client: Client) -> None:
    """Only a Schedule's stuck workflow is left alone. Any other describe failure (no
    permission, the Schedule gone) fails the set-up as before, and names the Schedule."""
    schedule_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    queue = f"library-{uuid.uuid4().hex[:8]}"
    handle = client.get_schedule_handle(schedule_id)
    refusing = _refusing_describes(client, RPCStatusCode.PERMISSION_DENIED, "denied")
    try:
        await ensure_schedule(client, queue, NO_TICK, schedule_id=schedule_id, sweeps=PRUNE_SWEEPS)
        with pytest.raises(RPCError) as raised:
            await ensure_schedule(
                refusing, queue, NO_TICK / 2, schedule_id=schedule_id, sweeps=PRUNE_SWEEPS
            )
    finally:
        await handle.delete()
        await terminate_open_workflows(client, queue)
    assert raised.value.status == RPCStatusCode.PERMISSION_DENIED
    assert f"temporal-sys-scheduler:{schedule_id}" in "".join(
        getattr(raised.value, "__notes__", [])
    )


async def test_a_schedule_that_cannot_be_set_up_is_named(client: Client) -> None:
    """#10452: a set-up that fails names the Schedule and its workflow in the error the
    API logs, not only the call that failed."""
    schedule_id = f"housekeeping-test-{uuid.uuid4().hex[:8]}"
    queue = f"library-{uuid.uuid4().hex[:8]}"
    config = client.config()
    config["namespace"] = f"missing-{uuid.uuid4().hex[:8]}"
    elsewhere = Client(**config)
    with pytest.raises(RPCError) as raised:
        await ensure_schedule(elsewhere, queue, NO_TICK, schedule_id=schedule_id)
    notes = getattr(raised.value, "__notes__", [])
    assert f"temporal-sys-scheduler:{schedule_id}" in "".join(notes)
