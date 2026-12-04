"""The default-render preview backfill on a Temporal Schedule (#1054, spec 2026-10-01 §4.4).

What the boot's pass over every model (`PreviewScheduler.request_all`) did is
``PreviewBackfill`` on the ``library`` queue, served in the API process, which holds
the data volume the listing reads. The Schedule ``scadbuddy-previews-<queue>`` starts
it every `BACKFILL_INTERVAL` and once at each boot; with previews off there is no
Schedule. A run lists the models whose preview is missing, stale or no longer wanted
(``previews_due``, which only reads) and refreshes them one at a time
(``preview_refresh``: `PreviewScheduler.refresh`, whose render is a ``RenderPreview``
on the render queue), pausing after each render as the scheduler does. A render that
could not be run (the render queue unreachable) ends the run, that model failed: the
rest would only wait out the same timeout. After the first pass a run renders nothing:
a current preview is skipped. The per-change requests stay the scheduler's own,
in-process.

On the versioned ``library`` worker (#4090) it is AUTO_UPGRADE
(`VersionedPreviewBackfill`), so a run left open across a deploy replays on the new
code: ``PreviewBackfill.run`` must stay replay-compatible. A change to its command
sequence goes behind ``workflow.patched``. A run that fails on replay anyway ends at
`BACKFILL_TIMEOUT`.
"""

from __future__ import annotations

from datetime import timedelta

from temporalio import workflow
from temporalio.client import Client, ScheduleActionStartWorkflow
from temporalio.common import RetryPolicy, VersioningBehavior
from temporalio.exceptions import ActivityError, ApplicationError

from scadbuddy.workflows.housekeeping import HEARTBEAT_TIMEOUT, ensure_workflow_schedule

PREVIEW_BACKFILL_WORKFLOW = "PreviewBackfill"
PREVIEW_SCHEDULE = "scadbuddy-previews"
DUE_ACTIVITY = "previews_due"
REFRESH_ACTIVITY = "preview_refresh"
#: The type of a refresh's failure when its render could not be run at all (the
#: render queue unreachable, no worker polling), rather than failed.
UNRUN_FAILURE = "PreviewUnrun"
#: Every hour, and at each boot: after the first pass a tick is one listing, and it
#: retries what a render that could not be run (not one that failed) left behind.
BACKFILL_INTERVAL = 3600.0
#: The pause after each render, so a backlog never runs back to back: the scheduler's
#: too (`DEFAULT_INTERVAL`).
PAUSE = timedelta(seconds=1)
#: Refreshes per run before the rest go on in a new run, so a first boot over hundreds
#: of models does not grow one history without bound.
BATCH = 100
#: A listing of the catalogue and a look at each model's preview: reads only.
DUE_TIMEOUT = timedelta(minutes=5)
#: A refresh's least bound, and its bound in a run given none (one the Schedule
#: started before the bound was passed). It heartbeats while it waits.
REFRESH_TIMEOUT = timedelta(hours=1)
#: Beside the two renders a refresh may wait on, the snapshot's transfer on a remote
#: store.
TRANSFER_ALLOWANCE = timedelta(minutes=15)
#: The whole continue-as-new chain: a run that can never finish ends, and the
#: Schedule's overlap SKIP stops holding later ticks back. A longer backlog resumes at
#: the next tick, since what was rendered is skipped.
BACKFILL_TIMEOUT = timedelta(hours=12)


def preview_schedule_id_for(task_queue: str) -> str:
    """One Schedule per queue: a test's app (a queue of its own) never moves another's."""
    return f"{PREVIEW_SCHEDULE}-{task_queue}"


def refresh_timeout_for(render_bound: float) -> float:
    """A refresh's bound, in seconds, for previews rendered within ``render_bound``
    (3 x `render_timeout`): it may wait out the scheduler's render for the lock, then
    run its own."""
    return max(
        REFRESH_TIMEOUT.total_seconds(), 2 * render_bound + TRANSFER_ALLOWANCE.total_seconds()
    )


@workflow.defn(name=PREVIEW_BACKFILL_WORKFLOW)
class PreviewBackfill:
    @workflow.run
    async def run(
        self, slugs: list[str] | None = None, refresh_timeout: float | None = None
    ) -> list[str]:
        """Refresh the preview of each model due one (``slugs``, or the listing's when
        None), each within ``refresh_timeout`` seconds (`refresh_timeout_for`;
        `REFRESH_TIMEOUT` when None); the slugs whose refresh failed in this run."""
        bound = REFRESH_TIMEOUT if refresh_timeout is None else timedelta(seconds=refresh_timeout)
        if slugs is None:
            slugs = await workflow.execute_activity(
                DUE_ACTIVITY,
                result_type=list[str],
                start_to_close_timeout=DUE_TIMEOUT,
                # The next tick is the retry, as it is for the sweeps.
                retry_policy=RetryPolicy(maximum_attempts=1),
            )
        failed: list[str] = []
        for index, slug in enumerate(slugs):
            if index >= BATCH or workflow.info().is_continue_as_new_suggested():
                workflow.continue_as_new(args=[slugs[index:], refresh_timeout])
            try:
                rendered = await workflow.execute_activity(
                    REFRESH_ACTIVITY,
                    slug,
                    result_type=bool,
                    start_to_close_timeout=bound,
                    heartbeat_timeout=HEARTBEAT_TIMEOUT,
                    retry_policy=RetryPolicy(maximum_attempts=1),
                )
            except ActivityError as error:
                failed.append(slug)
                if isinstance(error.cause, ApplicationError) and error.cause.type == UNRUN_FAILURE:
                    # Each later refresh would wait out the same timeout: the next
                    # tick is the retry.
                    workflow.logger.warning(
                        "could not run the render for the preview of %s; the run ends", slug
                    )
                    return failed
                workflow.logger.warning("could not refresh the preview of %s", slug)
                continue
            if rendered:
                await workflow.sleep(PAUSE)
        return failed


@workflow.defn(name=PREVIEW_BACKFILL_WORKFLOW, versioning_behavior=VersioningBehavior.AUTO_UPGRADE)
class VersionedPreviewBackfill(PreviewBackfill):
    """``PreviewBackfill`` on the versioned ``library`` worker (#4090). AUTO_UPGRADE: a
    chain may run for `BACKFILL_TIMEOUT` (12 h), longer than any rollout, and its
    continue-as-new runs start on the current build anyway. Its own class because an
    unversioned worker cannot complete a workflow that declares a behavior."""

    @workflow.run
    async def run(
        self, slugs: list[str] | None = None, refresh_timeout: float | None = None
    ) -> list[str]:
        return await super().run(slugs, refresh_timeout)


async def ensure_preview_schedule(
    client: Client, task_queue: str, render_bound: float | None, *, live: bool = False
) -> None:
    """The backfill's Schedule, its refreshes bounded for previews rendered within
    ``render_bound`` seconds, then one run now (the boot's pass); none with previews
    off (None). A Schedule an operator paused stays paused, and is not run. ``live``:
    `ensure_workflow_schedule`'s."""
    schedule_id = preview_schedule_id_for(task_queue)
    enabled = render_bound is not None
    action = ScheduleActionStartWorkflow(
        PREVIEW_BACKFILL_WORKFLOW,
        args=[None, refresh_timeout_for(render_bound or 0.0)],
        id=schedule_id,
        task_queue=task_queue,
        execution_timeout=BACKFILL_TIMEOUT,
    )
    await ensure_workflow_schedule(
        client, schedule_id, BACKFILL_INTERVAL if enabled else 0.0, action, live=live
    )
