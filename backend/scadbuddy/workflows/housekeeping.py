"""Housekeeping on a Temporal Schedule (#1054, spec 2026-10-01 §4.4).

The API process's periodic loops are two Schedules that start ``Housekeeping`` on the
``library`` queue: ``scadbuddy-housekeeping-<queue>`` runs every sweep every
``SCADBUDDY_ASSET_SWEEP_INTERVAL`` seconds (0: no Schedule), and
``scadbuddy-prune-<queue>`` prunes settled render jobs (as the render service's loop
did), sweeps old request claims and the files of lost slice starts, and repairs and
prunes the activity record every `PRUNE_INTERVAL`, whatever that interval. The
queue is served in the API process, which holds the data volume the sweeps read. Each
sweep is best effort, as the loop's were: one that fails is logged, fails its activity
(the run returns it, and Temporal's UI shows it), the rest still run, and the next tick
tries again.

The ``library`` worker is versioned (#4090): the ``scadbuddy-library`` Worker
Deployment, each API build one version of it, made current at start
(`main._run_library_worker`). ``Housekeeping`` is AUTO_UPGRADE
(`VersionedHousekeeping`): a run outlives a rollout (up to its `housekeeping_timeout`),
so it moves to the current build on its next workflow task and replays there.
``Housekeeping.run`` must stay replay-compatible: a change to its command sequence (a
step added, the loop reordered) goes behind ``workflow.patched``. A run that fails on
replay anyway ends at its `housekeeping_timeout`. The activity tasks of an
AUTO_UPGRADE run start on the run's target version, the current build, so a sweep a
new build adds to `SWEEPS` is never handed to an old replica that would fail it as
unregistered; an old replica only finishes the attempts it had already started.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any

from temporalio import workflow
from temporalio.client import (
    Client,
    Schedule,
    ScheduleActionStartWorkflow,
    ScheduleAlreadyRunningError,
    ScheduleDescription,
    ScheduleHandle,
    ScheduleInfo,
    ScheduleIntervalSpec,
    ScheduleOverlapPolicy,
    SchedulePolicy,
    ScheduleSpec,
    ScheduleUpdate,
    ScheduleUpdateInput,
)
from temporalio.common import RetryPolicy, VersioningBehavior
from temporalio.exceptions import ActivityError
from temporalio.service import RPCError, RPCStatusCode
from temporalio.worker import Worker, WorkerDeploymentConfig, WorkflowRunner
from temporalio.worker.workflow_sandbox import SandboxedWorkflowRunner

with workflow.unsafe.imports_passed_through():
    from scadbuddy.render.submit import DESCRIBE_BOUND, SETTLE_DESCRIBES
    from scadbuddy.workflows.operation_models import HEARTBEAT_THROTTLE
    from scadbuddy.workflows.registered import RegisteredActivities

logger = logging.getLogger(__name__)

HOUSEKEEPING_WORKFLOW = "Housekeeping"
HOUSEKEEPING_SCHEDULE = "scadbuddy-housekeeping"
PRUNE_SCHEDULE = "scadbuddy-prune"
#: The render service's prune loop's interval: a settled job outlives `job_ttl` by this.
PRUNE_INTERVAL = 300.0
#: A boot does not trigger a Schedule that already started a run this recently (or
#: within its interval, if shorter): each replica of each rollout booting used to run
#: the daily sweeps again, ~37 times a day (#2352). One run per window converges them.
BOOT_TRIGGER_WINDOW = 30 * 60.0


def schedule_id_for(task_queue: str) -> str:
    """One Schedule per queue: a test's app (a queue of its own) never moves another's."""
    return f"{HOUSEKEEPING_SCHEDULE}-{task_queue}"


def prune_schedule_id_for(task_queue: str) -> str:
    return f"{PRUNE_SCHEDULE}-{task_queue}"


#: The shortest interval a Temporal Schedule takes ("interval is too small" below it).
MIN_INTERVAL = 1.0

#: #902's backstop: a finished output re-render whose settling event no API heard.
BACKFILL_SWEEP = "housekeeping_attach_backfills"
#: #1007: release the Parts holds of outputs whose record is gone (library/outputs.py
#: `reap_orphan_holds`). Last, so what it frees waits for the next tick's blob sweep.
REAP_SWEEP = "housekeeping_reap_output_holds"
#: The `workflow.patched` id that adds `REAP_SWEEP` to a run (see the module docstring).
REAP_PATCH = "housekeeping-reap-output-holds"
#: #1057: end the flow runs whose execution closed without finishing them
#: (`flows/sweep.py`). Behind its own patch, like `REAP_SWEEP`.
FLOWS_SWEEP = "housekeeping_sweep_flow_runs"
FLOWS_PATCH = "housekeeping-sweep-flow-runs"
#: #2169: remove the print dialog's background slices no run queued
#: (`bambuddy.preview.sweep_preview_slices`). Behind its own patch, like `REAP_SWEEP`.
PREVIEWS_SWEEP = "housekeeping_sweep_preview_slices"
PREVIEWS_PATCH = "housekeeping-sweep-preview-slices"
#: #2715: remove what a print run's lost slice start sliced (`bambuddy.lost_slices`).
#: Its own sweep, out of `PREVIEWS_SWEEP`, so it stays on the prune Schedule: Bambuddy
#: keeps a finished job only 30 minutes. Behind its own patch. With the sweeps on it
#: runs from both Schedules, whose overlap SKIP is each its own, so two may overlap:
#: harmless, since a file is deleted only while it still has its job's name (a second
#: delete finds it gone, warns and settles on the next tick) and finishing a lost start
#: is an idempotent update.
LOST_SLICES_SWEEP = "housekeeping_sweep_lost_slices"
LOST_SLICES_PATCH = "housekeeping-sweep-lost-slices"
#: #2289: pack the models repository (`ModelHistory.maintain`) once loose objects pile
#: up, which git's own `gc --auto` lets reach thousands. Behind its own patch.
GIT_SWEEP = "housekeeping_maintain_models_git"
GIT_PATCH = "housekeeping-maintain-models-git"
#: #7317: copy the templates' files to their `templates` rows and reconcile the rows
#: with the folders (`library.template_copy.copy_templates`), as the API's start does
#: once. It repairs what no refresh wrote: a pod on an older build, a failed refresh, a
#: commit or a file edit made by hand on the volume, a restored volume. Its advisory
#: lock keeps one run at a time: a run that does not get it (another replica's, or the
#: start's copy) does nothing. Directly after `ACTIVITY_SWEEP` (which must stay right
#: after `GIT_SWEEP`: prod runs it there), behind its own patch; on the sweeps' Schedule
#: only, so it obeys their switch.
TEMPLATE_COPY_SWEEP = "housekeeping_copy_templates"
TEMPLATE_COPY_PATCH = "housekeeping-copy-templates"
#: Activity retention and repair (spec 2026-10-09 §6). Last: it reads what the sweeps
#: before it settled.
ACTIVITY_SWEEP = "housekeeping_activity"
#: The `workflow.patched` id that adds `ACTIVITY_SWEEP` to a run.
ACTIVITY_PATCH = "housekeeping-activity"
#: #3047: forget the attachments of archives deleted in Bambuddy. Behind its own patch,
#: and after `ACTIVITY_SWEEP`, so a run without the patch is today's run exactly.
ATTACHMENTS_SWEEP = "housekeeping_sweep_print_attachments"
ATTACHMENTS_PATCH = "housekeeping-sweep-print-attachments"
#: #6950 (spec D4, phase 1): remove the entities whose owner's row is gone, their files
#: and holds first, then the row and its links (`entities/sweep.py`
#: `sweep_orphan_entities`); an order's kinds only once they hold no file. After the
#: print attachments, behind its own patch; on the sweeps' Schedule only, as they are.
ENTITY_ORPHANS_SWEEP = "housekeeping_sweep_entity_orphans"
ENTITY_ORPHANS_PATCH = "housekeeping-sweep-entity-orphans"
#: The native print library's trash purge and orphan blobs (#3827); after the attachments.
LIBRARY_SWEEP = "housekeeping_sweep_library"
LIBRARY_PATCH = "housekeeping-sweep-library"
#: The native slicer's settled slices (plan 2026-10-16 Task 12): rows past
#: `PREVIEW_GRACE` deleted with their holds (`sweep_content` then collects the blobs). It
#: obeys the sweeps' switch, as
#: `PREVIEWS_SWEEP` does: with the sweeps off, `sweep_content` does not run either.
NATIVE_SLICES_SWEEP = "housekeeping_sweep_native_slices"
NATIVE_SLICES_PATCH = "housekeeping-sweep-native-slices"
#: What the slicer worker PUT (`transfer_puts`), through the internal blob route or to
#: an S3 staging object (#4231), a day on. On the prune Schedule too, like the claims, so it
#: runs with the sweeps off.
TRANSFER_PUTS_SWEEP = "housekeeping_prune_transfer_puts"
TRANSFER_PUTS_PATCH = "housekeeping-prune-transfer-puts"
#: The native slices whose execution is gone, failed (Task 12 review M1): a correctness
#: repair, not storage, so on the prune Schedule, with the sweeps off too; the TTL
#: delete (`NATIVE_SLICES_SWEEP`) stays under the switch.
LOST_NATIVE_SLICES_SWEEP = "housekeeping_stop_lost_native_slices"
LOST_NATIVE_SLICES_PATCH = "housekeeping-stop-lost-native-slices"
#: #3823: a `PrinterWatch` for every LAN-linked printer, so one that stopped (or never
#: started: its link's start failed) comes back. Last, behind its own patch; on the
#: prune Schedule too, so it comes back within `PRUNE_INTERVAL` (#4186 review I4).
PRINTER_WATCHES_SWEEP = "housekeeping_printer_watches"
PRINTER_WATCHES_PATCH = "housekeeping-printer-watches"
#: #4250 Ruling 3: drop the slice quotes' sliced-file holders §3.4 says should be gone
#: (`orders.lifecycle.reap_quote_holds`): a ref whose run never wrote its row, and one a
#: release lost between its commit and its drop. Last, behind its own patch; on the
#: prune Schedule too, so a lost drop leaks a blob for at most `PRUNE_INTERVAL`.
QUOTE_HOLDS_SWEEP = "housekeeping_reap_quote_holds"
QUOTE_HOLDS_PATCH = "housekeeping-reap-quote-holds"
#: #4439, #4747: the Bambuddy printer sync (`printers/bambuddy_sync.py`): import and link
#: Bambuddy's printers and virtual printers, and fill an empty LAN link (a failed probe is
#: tried again on the next pass). Last, behind its own patch; on the sweeps' Schedule
#: only, since it calls Bambuddy (not in `PRUNE_SWEEPS`). Runs in the API's process (the
#: ``library`` worker), so the access code it reads from Bambuddy never crosses a process
#: or a payload.
PRINTER_SYNC_SWEEP = "housekeeping_sync_bambuddy_printers"
PRINTER_SYNC_PATCH = "housekeeping-sync-bambuddy-printers"
#: #4337: the lifetime of a native run's per-print copies and slices
#: (`print_library.sweep.sweep_print_copies`): a folder's superseded copies and what
#: nothing records go to the native trash. Last, behind its own patch; on the sweeps'
#: Schedule only, so it obeys their switch as the asset sweep does: it trashes files.
NATIVE_COPIES_SWEEP = "housekeeping_sweep_native_copies"
NATIVE_COPIES_PATCH = "housekeeping-sweep-native-copies"
#: #4974: push the model and flow history to the off-box git remote, when one is set,
#: where a push after a commit did not land (`git_remote/push.py`). Last, behind its own
#: patch; on the prune Schedule too, so the remote is at most `PRUNE_INTERVAL` behind
#: once it is reachable, with the sweeps off as well.
GIT_REMOTE_SWEEP = "housekeeping_push_git_remote"
GIT_REMOTE_PATCH = "housekeeping-push-git-remote"
#: #4975 phase 2: delete the signed-in sessions no request can use again, revoked or past
#: a deadline (`auth.store.SessionStore.delete_expired`). Last, behind its own patch; on
#: the prune Schedule too, so expired rows go with the sweeps off as well.
AUTH_SESSIONS_SWEEP = "housekeeping_sweep_auth_sessions"
AUTH_SESSIONS_PATCH = "housekeeping-sweep-auth-sessions"
#: #5700: close again each provider's page whose close after a cancel or a manual payment
#: failed (`payments.service.Payments.retry_closes`), with a backoff per page. Last,
#: behind its own patch; on the prune Schedule too, so it runs with the sweeps off as well.
#: While the provider answers, a page stays payable for at most its backoff. A provider
#: that is not connected fails every try; the sweep gives such a page up on the first
#: try, at or after the `payments.store.CLOSE_GIVE_UP_ATTEMPTS`th, that finds it not
#: connected, and the order page asks the shop to
#: close it at the provider. Any other failure is tried again at most a day apart.
PAYMENT_CLOSES_SWEEP = "housekeeping_retry_payment_closes"
PAYMENT_CLOSES_PATCH = "housekeeping-retry-payment-closes"
#: #4959: settle each PayPal capture whose outcome was never told
#: (`payments.service.Payments.settle_captures`): the order is read, a capture made is
#: recorded, an approved order with no capture is captured again while the order still
#: takes money, and one never told after the backoff's last read is marked failed. Then
#: (#8676, `Payments.read_approvals`) the open requests' approvals are read, with a backoff
#: per request, so an approval whose webhook never arrived is still captured. After
#: the closes, behind its own patch; on the prune Schedule too, so it runs with the sweeps
#: off as well.
PAYMENT_CAPTURES_SWEEP = "housekeeping_settle_payment_captures"
PAYMENT_CAPTURES_PATCH = "housekeeping-settle-payment-captures"
#: #4961: read the Plaid-linked account's new deposits and suggest the orders each may pay
#: (`payments.deposits.sync_deposits`); nothing is recorded. After the captures, behind
#: its own patch; on the sweep Schedule only: it calls Plaid, so it obeys the sweeps switch.
BANK_DEPOSITS_SWEEP = "housekeeping_sync_bank_deposits"
BANK_DEPOSITS_PATCH = "housekeeping-sync-bank-deposits"
#: #5774 (spec 2026-11-17-machine-rate-actuals §3.7): read each linked printer's
#: maintenance log from Bambuddy (`orders.machine_rate.MachineRates.read_logs`), so the
#: actuals stay current without a person opening Settings. After the deposit sync, behind
#: its own patch; on the sweeps' Schedule only, since it calls Bambuddy, as
#: `PRINTER_SYNC_SWEEP` does (not in `PRUNE_SWEEPS`). Runs in the API's process (the
#: ``library`` worker), which holds the database.
MAINTENANCE_IMPORT_SWEEP = "housekeeping_import_maintenance"
MAINTENANCE_IMPORT_PATCH = "housekeeping-import-maintenance"
#: #5282: delete the storefront carts idle past ``storefront_draft_ttl_days``
#: (`orders.lifecycle.Lifecycle.sweep_drafts`: each cart's attachments and their holds,
#: then the order), then the visitors idle as long with no order and the
#: `storefront_renders` rows past a day (`VisitorStore.sweep`), then the backstop of a
#: customer's staged files (#6133, `orders.storefront.staged_files.sweep_staged`; each
#: file's own ``StagedFile`` workflow cleans it up).
#: Last, behind its own patch; on the prune Schedule too, so carts go with the sweeps off
#: as well.
STOREFRONT_DRAFTS_SWEEP = "housekeeping_sweep_storefront_drafts"
STOREFRONT_DRAFTS_PATCH = "housekeeping-sweep-storefront-drafts"
#: #5283: send the storefront mail the after-commit send left queued
#: (`orders.storefront.mail.StorefrontMail.send_queued`); a row is given up after
#: `MAX_ATTEMPTS` charged refusals. Last, behind its own patch; on the prune Schedule too,
#: as the payment closes are though they call a provider: a mail that failed reaches the
#: customer within `PRUNE_INTERVAL`, not the sweeps' interval, and with no SMTP host it
#: sends nothing.
STOREFRONT_MAIL_SWEEP = "housekeeping_send_storefront_mail"
STOREFRONT_MAIL_PATCH = "housekeeping-send-storefront-mail"
#: #4699: the print watcher (`print_watch/sweep.py`): import the prints ScadBuddy did not
#: start from Bambuddy's new archives. After the storefront mail, behind its own patch; on
#: the prune Schedule too, so a print shows within `PRUNE_INTERVAL`, with the sweeps off as
#: well. It obeys
#: its own switch (`print_auto_import`, off by default): off, it calls nothing. A LAN job
#: start also runs it alone, in a run of its own (`print_watch/nudge.py`, phase 3).
AUTO_IMPORT_SWEEP = "housekeeping_auto_import_prints"
AUTO_IMPORT_PATCH = "housekeeping-auto-import-prints"
#: #6122: drop the LAN runs' holds on their sliced files that a run's end left
#: (`bambuddy.runs.reap_run_holds`): a slice attempt that outlived its run's end, and the
#: runs the retention prune deleted. Last, behind its own patch; on the prune Schedule
#: too, as the quote holds' reaper is, so a hold an end left keeps its blob for at most
#: `PRUNE_INTERVAL`. #6871: it first records the LAN runs whose sequence is gone as
#: stopped (`api.printing.end_gone_sequences`), so a gone run heads a printer's card on
#: the Prints page for at most `PRUNE_INTERVAL` too.
RUN_HOLDS_SWEEP = "housekeeping_reap_print_run_holds"
RUN_HOLDS_PATCH = "housekeeping-reap-print-run-holds"
#: #7257 (plan D4): the outputs' copies are retired. The row copy (#7255) and the byte
#: copy (#7256) were sweeps after the output holds' reaper; this patch stopped them, and
#: #7886 removed them, their activities and their own patches. Kept for
#: ``workflow.deprecate_patch``, so a run recorded with it still replays.
OUTPUTS_CUT_OVER_PATCH = "housekeeping-outputs-cut-over"
#: #7234 (spec 2026-11-05 §4.6): one step of ``AttemptMedia`` for each order attempt of
#: the last 14 days that still lacks its finish photo or timelapse and was not read for
#: media in the last hour (`orders.archives.sweep_media`). It catches what the triggers
#: missed: Temporal down, an outcome not heard, a timelapse Bambuddy got later. Last,
#: behind its own patch; on the prune Schedule too, so it runs with the sweeps off as
#: well. It reads Bambuddy only through the workflow's step, and without a Bambuddy it
#: starts nothing.
ATTEMPT_MEDIA_SWEEP = "housekeeping_import_attempt_media"
ATTEMPT_MEDIA_PATCH = "housekeeping-import-attempt-media"
#: #7665: the default price run of each published listing whose default choices have no
#: price (`orders.storefront.prepare.warm_unpriced`): one published before #6922, a start
#: that failed, a run that ended with no price. Temporal's record of each listing's run
#: bounds it to one try per version of the listing. Last, behind its own patch; on the
#: prune Schedule too, so a listing has its price within a few intervals. With
#: ``storefront_warm_prices`` off it does nothing.
WARM_LISTINGS_SWEEP = "housekeeping_warm_listings"
WARM_LISTINGS_PATCH = "housekeeping-warm-listings"
#: #9889: end the flow tasks tied to a print block that has ended, and resolve the calls
#: an earlier end could not (`tasks.block_end.sweep_block_tasks`). The API ends them as it
#: hears `print.unblocked` and sweeps at start and on `bus.resync`; this is the backstop
#: for an end whose call stayed unresolved, and for a NOTIFY lost while every replica ran.
#: Last, behind its own patch; on the prune Schedule too, since a task left open keeps a
#: flow run waiting and a notice showing, so it runs within `PRUNE_INTERVAL` with the
#: sweeps off as well. One indexed read when no task is tied to a block.
BLOCK_TASKS_SWEEP = "housekeeping_end_block_tasks"
BLOCK_TASKS_PATCH = "housekeeping-end-block-tasks"
#: #9989: commit each filament preset version that has no commit yet to the presets' git
#: repository (`filament/preset_history.py` `sweep_pending`), and make the repository when
#: the start could not. A write commits its own version after its transaction and the
#: start commits the rest; this is the backstop for a write whose git failed. Last,
#: behind its own patch; on the prune Schedule too, so such a version gets its commit
#: within `PRUNE_INTERVAL`, with the sweeps off as well. One indexed count when every
#: version has its commit.
PRESET_HISTORY_SWEEP = "housekeeping_commit_preset_versions"
PRESET_HISTORY_PATCH = "housekeeping-commit-preset-versions"
#: #10431: give each Bambu Lab spool type Bambu Studio's system preset for each printer
#: model and nozzle it was never offered one for (`filament/system_presets.py`
#: `sweep_system_presets`). Behind its own patch; on the prune Schedule too, so a new
#: type or a printer of a new model gets its presets within `PRUNE_INTERVAL`, with the
#: sweeps off as well.
SYSTEM_PRESETS_SWEEP = "housekeeping_offer_system_presets"
SYSTEM_PRESETS_PATCH = "housekeeping-offer-system-presets"
#: #10442: start the API process's mesh-check sweep (`render_checks/checks.py`
#: `RenderChecks.sweep_soon`), which runs apart from the run, since one check can take
#: longer than a tick. The API sweeps at its start and on each ``bus.resync``; this is
#: what begins a failed check again once `checks.RETRY_FAILED_AFTER` has passed, and
#: what carries a large library's check after an analysis bump on. Last, behind its own
#: patch; on the prune Schedule too, so it runs every `PRUNE_INTERVAL`, with the sweeps
#: off as well. With ``render_mesh_check`` off the sweep checks nothing.
MESH_CHECKS_SWEEP = "housekeeping_sweep_mesh_checks"
MESH_CHECKS_PATCH = "housekeeping-sweep-mesh-checks"
#: Today's order: settled jobs first (they hold blob refs), then what they freed.
SWEEPS = (
    "housekeeping_prune_jobs",
    "housekeeping_sweep_assets",
    "housekeeping_sweep_blobs",
    "housekeeping_sweep_staging",
    "housekeeping_sweep_claims",
    BACKFILL_SWEEP,
    REAP_SWEEP,
    FLOWS_SWEEP,
    PREVIEWS_SWEEP,
    LOST_SLICES_SWEEP,
    GIT_SWEEP,
    ACTIVITY_SWEEP,
    TEMPLATE_COPY_SWEEP,
    ATTACHMENTS_SWEEP,
    ENTITY_ORPHANS_SWEEP,
    LIBRARY_SWEEP,
    NATIVE_SLICES_SWEEP,
    TRANSFER_PUTS_SWEEP,
    LOST_NATIVE_SLICES_SWEEP,
    PRINTER_WATCHES_SWEEP,
    QUOTE_HOLDS_SWEEP,
    PRINTER_SYNC_SWEEP,
    NATIVE_COPIES_SWEEP,
    GIT_REMOTE_SWEEP,
    AUTH_SESSIONS_SWEEP,
    PAYMENT_CLOSES_SWEEP,
    PAYMENT_CAPTURES_SWEEP,
    BANK_DEPOSITS_SWEEP,
    MAINTENANCE_IMPORT_SWEEP,
    STOREFRONT_DRAFTS_SWEEP,
    STOREFRONT_MAIL_SWEEP,
    AUTO_IMPORT_SWEEP,
    RUN_HOLDS_SWEEP,
    ATTEMPT_MEDIA_SWEEP,
    WARM_LISTINGS_SWEEP,
    BLOCK_TASKS_SWEEP,
    PRESET_HISTORY_SWEEP,
    SYSTEM_PRESETS_SWEEP,
    MESH_CHECKS_SWEEP,
)
#: Every `PRUNE_INTERVAL`, whatever the sweep interval: settled jobs and request claims,
#: which would otherwise pile up for good with the sweeps off (review 3c M1); the files
#: of lost slice starts, findable only while Bambuddy keeps the job (#2715); and the
#: activity rows, which every start adds to (retention and repair, spec 2026-10-09 §6);
#: and the native print library's trash purge and orphan blobs (#3827), which the generic
#: blob sweep skips, so with the sweeps off nothing else would collect them. Behind
#: `LIBRARY_PATCH` as in `SWEEPS`, so a run recorded before it replays unchanged. With the
#: sweeps on it runs from both Schedules, whose overlap SKIP is each its own, so two may
#: overlap: harmless, since a purge deletes a row only while it is still trashed past the
#: cutoff and an orphan blob only while it is still stale (`purge_trashed`,
#: `delete_if_stale`), so the second run's attempt finds nothing to do.
#: Not the dialog's background slices (`PREVIEWS_SWEEP`, `NATIVE_SLICES_SWEEP`): they
#: obey the sweeps' switch, so with the sweeps off they stay. The transfer PUTs'
#: records (`TRANSFER_PUTS_SWEEP`) are pruned here too, behind their patch. And the
#: printer watches (#3823), behind `PRINTER_WATCHES_PATCH`: a lost one is started again
#: within the interval, not the sweeps' day. And the quote holds' reaper (#4250), behind
#: `QUOTE_HOLDS_PATCH`, so a release lost after its commit leaks for one interval. Not the
#: Bambuddy printer sync (#4439, #4747): it calls Bambuddy, so it obeys the sweeps'
#: switch, and the import button, a passing connection test and each virtual printer's
#: write run it besides. And the git remote's push (#4974), behind `GIT_REMOTE_PATCH`:
#: a commit whose own push failed reaches the remote within the interval. And the expired
#: signed-in sessions (#4975), behind `AUTH_SESSIONS_PATCH`. And the payment pages whose
#: close failed (#5700), behind `PAYMENT_CLOSES_PATCH`. And the PayPal captures whose
#: outcome was never told (#4959), behind `PAYMENT_CAPTURES_PATCH`. And the idle
#: storefront carts (#5282), behind `STOREFRONT_DRAFTS_PATCH`. And the storefront mail
#: left unsent (#5283), behind `STOREFRONT_MAIL_PATCH`. And the print watcher (#4699),
#: behind `AUTO_IMPORT_PATCH`: a print ScadBuddy did not start shows within the
#: interval; with ``print_auto_import`` off it calls nothing. And the LAN runs' holds an
#: end left (#6122), behind `RUN_HOLDS_PATCH`. And the order attempts' missed media
#: (#7234), behind `ATTEMPT_MEDIA_PATCH`: imported within the hour. And the published
#: listings with no price (#7665), behind `WARM_LISTINGS_PATCH`. And the flow tasks of
#: ended print blocks (#9889), behind `BLOCK_TASKS_PATCH`. And the filament preset
#: versions git lacks (#9989), behind `PRESET_HISTORY_PATCH`. And the Bambu Lab types'
#: system presets (#10431), behind `SYSTEM_PRESETS_PATCH`. And the mesh checks' sweep
#: (#10442), behind `MESH_CHECKS_PATCH`: a failed check is begun again within the
#: interval once its `RETRY_FAILED_AFTER` has passed.
PRUNE_SWEEPS = (
    SWEEPS[0],
    SWEEPS[4],
    LOST_SLICES_SWEEP,
    ACTIVITY_SWEEP,
    LIBRARY_SWEEP,
    TRANSFER_PUTS_SWEEP,
    LOST_NATIVE_SLICES_SWEEP,
    PRINTER_WATCHES_SWEEP,
    QUOTE_HOLDS_SWEEP,
    GIT_REMOTE_SWEEP,
    AUTH_SESSIONS_SWEEP,
    PAYMENT_CLOSES_SWEEP,
    PAYMENT_CAPTURES_SWEEP,
    STOREFRONT_DRAFTS_SWEEP,
    STOREFRONT_MAIL_SWEEP,
    AUTO_IMPORT_SWEEP,
    RUN_HOLDS_SWEEP,
    ATTEMPT_MEDIA_SWEEP,
    WARM_LISTINGS_SWEEP,
    BLOCK_TASKS_SWEEP,
    PRESET_HISTORY_SWEEP,
    SYSTEM_PRESETS_SWEEP,
    MESH_CHECKS_SWEEP,
)
#: An asset sweep converges with the store over Bambuddy, at length.
SWEEP_TIMEOUT = timedelta(minutes=30)
#: Every sweep heartbeats: a worker lost mid-sweep is noticed within this, not after
#: its start-to-close timeout, so the Schedules' overlap SKIP does not hold the next
#: ticks back.
HEARTBEAT_TIMEOUT = timedelta(minutes=1)
#: The prune is two deletes, then the render service's settle (#1707): two passes, each
#: a listing of the open runs and up to `SETTLE_DESCRIBES` describes, each bounded by
#: `DESCRIBE_BOUND`. All of that on a slow Temporal, plus the deletes.
PRUNE_TIMEOUT = timedelta(seconds=2 * (1 + SETTLE_DESCRIBES) * DESCRIBE_BOUND) + timedelta(
    minutes=2
)
#: The claims sweep is one delete.
CLAIMS_TIMEOUT = timedelta(minutes=2)
#: A few Bambuddy reads and deletes per background slice past its grace, and per lost
#: slice start.
PREVIEWS_TIMEOUT = timedelta(minutes=5)
#: `ModelHistory.maintain`'s `git gc` is bounded by `history.MAINTAIN_TIMEOUT` (10 min);
#: this adds a margin for the count and the kill (#2342). Not imported: the sandbox runs
#: this module, and `library.history` is not passed through.
GIT_TIMEOUT = timedelta(minutes=12)
#: The activity sweep is a repair pass over four tables and one delete.
ACTIVITY_TIMEOUT = timedelta(minutes=5)
#: One Bambuddy archive read per print with attachments, and a delete per gone one.
ATTACHMENTS_TIMEOUT = timedelta(minutes=10)
#: A read per kind and up to 500 short transactions, each a few deletes.
ENTITY_ORPHANS_TIMEOUT = timedelta(minutes=5)
#: The library sweep purges trash past 30 days and deletes the blobs no row names.
LIBRARY_TIMEOUT = timedelta(minutes=10)
#: A delete, and a describe per running native slice past `LOST_AFTER`.
NATIVE_SLICES_TIMEOUT = timedelta(minutes=5)
#: A describe per running native slice past `LOST_AFTER`, each stopped in one update.
LOST_NATIVE_SLICES_TIMEOUT = timedelta(minutes=2)
#: One delete.
TRANSFER_PUTS_TIMEOUT = timedelta(minutes=2)
#: One start (or none) per LAN printer, each bounded by `follow.RPC_TIMEOUT`.
PRINTER_WATCHES_TIMEOUT = timedelta(minutes=2)
#: One read of the quotes that stand and one delete.
QUOTE_HOLDS_TIMEOUT = timedelta(minutes=2)
#: Two Bambuddy lists, then per printer with an empty LAN link a read and one probe
#: (`printers.component.PROBE_TIMEOUT`, 10 s), each in turn.
PRINTER_SYNC_TIMEOUT = timedelta(minutes=5)
#: Two describes per LAN run with prints still to start (`end_gone_sequences`; few run at
#: once); a few reads, then a trash, and per folder with superseded copies a lock, a read,
#: a trash and a forget per copy.
NATIVE_COPIES_TIMEOUT = timedelta(minutes=5)
#: A push per repository, each bounded by `gitrepo.PUSH_TIMEOUT` (2 min), the models'
#: meshes before theirs (`history.LFS_PUSH_TIMEOUT`, 10 min), and a margin. Not imported,
#: as `GIT_TIMEOUT`'s is not.
GIT_REMOTE_TIMEOUT = timedelta(minutes=15)
#: One delete.
AUTH_SESSIONS_TIMEOUT = timedelta(minutes=2)
#: Up to `payments.store.CLOSE_RETRY_BATCH` (8) pages, one after another, each up to
#: three provider calls (a token, the close, a read) of at most 20 s (`stripe.TIMEOUT`,
#: `paypal.TIMEOUT`): 8 minutes, and a margin.
PAYMENT_CLOSES_TIMEOUT = timedelta(minutes=10)
#: Up to `payments.store.CAPTURE_SETTLE_BATCH` (4) requests, one after another. Each is up
#: to three provider calls (a token, the read, a capture) and, for a payment that settles
#: the deposit and the balance, two page closes of three calls each (`_close_page`): 9
#: calls of at most 20 s (`paypal.TIMEOUT`), 3 minutes a request, 12 minutes in all. Then
#: (#8676) up to `payments.store.APPROVAL_READ_BATCH` (2) open requests, each a token, the
#: order's read, a capture, the capture's read and two page closes of three calls: 10
#: calls, 200 s a request, under 7 minutes. 19 minutes in all, and a margin.
PAYMENT_CAPTURES_TIMEOUT = timedelta(minutes=22)
#: Up to `payments.deposits.MAX_PAGES` (10) pages, read up to `MAX_RESTARTS` + 1 (3) times,
#: each call at most 20 s (`plaid.TIMEOUT`): 10 minutes, then the matches, and a margin.
BANK_DEPOSITS_TIMEOUT = timedelta(minutes=12)
#: Per linked printer with a profile, one after another: its task list, then up to
#: `MAX_ROWS` (50) task logs, each a Bambuddy read of up to 30 s; one printer today. The
#: sweep stops at `orders.machine_rate.READ_LOGS_BUDGET` (7 min) and leaves the printers
#: left for the next tick (#6663 review), so a slow Bambuddy never reaches this limit; the
#: rest is a margin. Not imported, as `GIT_TIMEOUT`'s is not.
MAINTENANCE_IMPORT_TIMEOUT = timedelta(minutes=10)
#: Up to 200 carts (`Lifecycle.sweep_drafts`'s limit), each a short transaction of a few
#: deletes, then two deletes, then the staged files' backstop (a listing of the staging
#: prefix and at most 1000 rows, one Temporal ``describe`` each, `SWEEP_PASS_BATCHES`).
STOREFRONT_DRAFTS_TIMEOUT = timedelta(minutes=5)
#: One `send_queued` call: a pass of up to 50 rows, and any pass a kick asked for meanwhile,
#: all of which stop claiming `mail.PASS_BUDGET` (8 min) after the call started; a row in
#: flight then has at most a few 20 s steps (`mail.SMTP_TIMEOUT`) left.
#: A server that does not answer stops the pass at its first row.
STOREFRONT_MAIL_TIMEOUT = timedelta(minutes=10)
#: Up to `print_watch.sweep.MAX_PAGES` (5) archive pages, then up to `MAX_IMPORTS` (20)
#: archives, each a lock wait of at most 30 s (`IMPORT_LOCK_WAIT_S`), the link passes
#: and a few Bambuddy reads, and with the printer allowed an FTP listing and a read:
#: most passes take none or one. Not imported, as `GIT_TIMEOUT`'s is not.
AUTO_IMPORT_TIMEOUT = timedelta(minutes=15)
#: Two describes per LAN run with prints still to start (`end_gone_sequences`, each run
#: bounded by its `SEQUENCE_CHECK_TIMEOUT`, 10 s, and the pass by half of this), then one
#: delete.
RUN_HOLDS_TIMEOUT = timedelta(minutes=2)
#: One read of the attempts, then one Temporal start per attempt; the downloads run in
#: each attempt's own ``AttemptMedia`` step, not here.
ATTEMPT_MEDIA_TIMEOUT = timedelta(minutes=5)
#: One walk of every template folder (a few stats each), one walk of the models history,
#: and a read and a write per batch of templates whose stamp or version changed.
TEMPLATE_COPY_TIMEOUT = timedelta(minutes=15)
#: One price read per published listing (a file listing's also plans its slice), then one
#: Temporal read per listing with none and at most `prepare.WARM_SWEEP_BATCH` starts; the
#: renders and slices run in each listing's own ``PrepareListing``, not here.
WARM_LISTINGS_TIMEOUT = timedelta(minutes=5)
#: A read of the blocks to end, then per block its record and its tasks, and per task a
#: mark and an Update tried up to `block_end.ATTEMPTS` times (about 16 s of waits).
BLOCK_TASKS_TIMEOUT = timedelta(minutes=5)
#: A count, then batches of `commit_pending`'s default limit, each followed by a count,
#: until the count does not fall (`commit_all_pending`): per batch a read, the documents
#: from the blob store and a git commit per version, under the write lock, whose wait is
#: bounded by the git timeout.
PRESET_HISTORY_TIMEOUT = timedelta(minutes=10)
#: A read of the types and the offers, the image's catalogue (built once per process, a few
#: seconds), and one short transaction per type with a key not yet offered.
SYSTEM_PRESETS_TIMEOUT = timedelta(minutes=5)
#: The mesh checks' sweep only starts the process's own (`MESH_CHECKS_SWEEP`).
MESH_CHECKS_TIMEOUT = timedelta(minutes=1)
#: What a run spends between its activities: workflow tasks, and a start on a busy worker.
RUN_MARGIN = timedelta(minutes=3)


def sweep_timeout(sweep: str) -> timedelta:
    """``sweep``'s start-to-close timeout."""
    if sweep == PRUNE_SWEEPS[0]:
        return PRUNE_TIMEOUT
    if sweep == PRUNE_SWEEPS[1]:
        return CLAIMS_TIMEOUT
    if sweep in (PREVIEWS_SWEEP, LOST_SLICES_SWEEP):
        return PREVIEWS_TIMEOUT
    if sweep == GIT_SWEEP:
        return GIT_TIMEOUT
    if sweep == ACTIVITY_SWEEP:
        return ACTIVITY_TIMEOUT
    if sweep == ATTACHMENTS_SWEEP:
        return ATTACHMENTS_TIMEOUT
    if sweep == ENTITY_ORPHANS_SWEEP:
        return ENTITY_ORPHANS_TIMEOUT
    if sweep == LIBRARY_SWEEP:
        return LIBRARY_TIMEOUT
    if sweep == NATIVE_SLICES_SWEEP:
        return NATIVE_SLICES_TIMEOUT
    if sweep == LOST_NATIVE_SLICES_SWEEP:
        return LOST_NATIVE_SLICES_TIMEOUT
    if sweep == TRANSFER_PUTS_SWEEP:
        return TRANSFER_PUTS_TIMEOUT
    if sweep == PRINTER_WATCHES_SWEEP:
        return PRINTER_WATCHES_TIMEOUT
    if sweep == QUOTE_HOLDS_SWEEP:
        return QUOTE_HOLDS_TIMEOUT
    if sweep == PRINTER_SYNC_SWEEP:
        return PRINTER_SYNC_TIMEOUT
    if sweep == NATIVE_COPIES_SWEEP:
        return NATIVE_COPIES_TIMEOUT
    if sweep == GIT_REMOTE_SWEEP:
        return GIT_REMOTE_TIMEOUT
    if sweep == AUTH_SESSIONS_SWEEP:
        return AUTH_SESSIONS_TIMEOUT
    if sweep == PAYMENT_CLOSES_SWEEP:
        return PAYMENT_CLOSES_TIMEOUT
    if sweep == PAYMENT_CAPTURES_SWEEP:
        return PAYMENT_CAPTURES_TIMEOUT
    if sweep == BANK_DEPOSITS_SWEEP:
        return BANK_DEPOSITS_TIMEOUT
    if sweep == MAINTENANCE_IMPORT_SWEEP:
        return MAINTENANCE_IMPORT_TIMEOUT
    if sweep == STOREFRONT_DRAFTS_SWEEP:
        return STOREFRONT_DRAFTS_TIMEOUT
    if sweep == STOREFRONT_MAIL_SWEEP:
        return STOREFRONT_MAIL_TIMEOUT
    if sweep == AUTO_IMPORT_SWEEP:
        return AUTO_IMPORT_TIMEOUT
    if sweep == RUN_HOLDS_SWEEP:
        return RUN_HOLDS_TIMEOUT
    if sweep == ATTEMPT_MEDIA_SWEEP:
        return ATTEMPT_MEDIA_TIMEOUT
    if sweep == TEMPLATE_COPY_SWEEP:
        return TEMPLATE_COPY_TIMEOUT
    if sweep == WARM_LISTINGS_SWEEP:
        return WARM_LISTINGS_TIMEOUT
    if sweep == BLOCK_TASKS_SWEEP:
        return BLOCK_TASKS_TIMEOUT
    if sweep == PRESET_HISTORY_SWEEP:
        return PRESET_HISTORY_TIMEOUT
    if sweep == SYSTEM_PRESETS_SWEEP:
        return SYSTEM_PRESETS_TIMEOUT
    if sweep == MESH_CHECKS_SWEEP:
        return MESH_CHECKS_TIMEOUT
    return SWEEP_TIMEOUT


def housekeeping_timeout(sweeps: tuple[str, ...]) -> timedelta:
    """A run's bound: each sweep's activity timeout, plus a margin. A run that can
    never finish (a workflow task that fails on replay retries forever) then ends,
    and the Schedule's overlap SKIP does not hold back every later tick."""
    return sum((sweep_timeout(sweep) for sweep in sweeps), RUN_MARGIN)


@workflow.defn(name=HOUSEKEEPING_WORKFLOW)
class Housekeeping:
    @workflow.run
    async def run(self, sweeps: list[str] | None = None) -> list[str]:
        failed: list[str] = []
        for sweep in SWEEPS if sweeps is None else sweeps:
            # Added after runs that may still replay; one recorded before it skips it.
            if sweep == REAP_SWEEP and not workflow.patched(REAP_PATCH):
                continue
            # #7886: where the retired copies were, after the reaper. A run recorded with
            # this patch has its marker here; the copies, and their own patches, are gone.
            if sweep == FLOWS_SWEEP:
                workflow.deprecate_patch(OUTPUTS_CUT_OVER_PATCH)
            if sweep == FLOWS_SWEEP and not workflow.patched(FLOWS_PATCH):
                continue
            if sweep == PREVIEWS_SWEEP and not workflow.patched(PREVIEWS_PATCH):
                continue
            if sweep == LOST_SLICES_SWEEP and not workflow.patched(LOST_SLICES_PATCH):
                continue
            if sweep == GIT_SWEEP and not workflow.patched(GIT_PATCH):
                continue
            if sweep == ACTIVITY_SWEEP and not workflow.patched(ACTIVITY_PATCH):
                continue
            if sweep == ATTACHMENTS_SWEEP and not workflow.patched(ATTACHMENTS_PATCH):
                continue
            if sweep == ENTITY_ORPHANS_SWEEP and not workflow.patched(ENTITY_ORPHANS_PATCH):
                continue
            if sweep == LIBRARY_SWEEP and not workflow.patched(LIBRARY_PATCH):
                continue
            if sweep == NATIVE_SLICES_SWEEP and not workflow.patched(NATIVE_SLICES_PATCH):
                continue
            if sweep == TRANSFER_PUTS_SWEEP and not workflow.patched(TRANSFER_PUTS_PATCH):
                continue
            if sweep == LOST_NATIVE_SLICES_SWEEP and not workflow.patched(LOST_NATIVE_SLICES_PATCH):
                continue
            if sweep == PRINTER_WATCHES_SWEEP and not workflow.patched(PRINTER_WATCHES_PATCH):
                continue
            if sweep == QUOTE_HOLDS_SWEEP and not workflow.patched(QUOTE_HOLDS_PATCH):
                continue
            if sweep == PRINTER_SYNC_SWEEP and not workflow.patched(PRINTER_SYNC_PATCH):
                continue
            if sweep == NATIVE_COPIES_SWEEP and not workflow.patched(NATIVE_COPIES_PATCH):
                continue
            if sweep == GIT_REMOTE_SWEEP and not workflow.patched(GIT_REMOTE_PATCH):
                continue
            if sweep == AUTH_SESSIONS_SWEEP and not workflow.patched(AUTH_SESSIONS_PATCH):
                continue
            if sweep == PAYMENT_CLOSES_SWEEP and not workflow.patched(PAYMENT_CLOSES_PATCH):
                continue
            if sweep == PAYMENT_CAPTURES_SWEEP and not workflow.patched(PAYMENT_CAPTURES_PATCH):
                continue
            if sweep == BANK_DEPOSITS_SWEEP and not workflow.patched(BANK_DEPOSITS_PATCH):
                continue
            if sweep == MAINTENANCE_IMPORT_SWEEP and not workflow.patched(MAINTENANCE_IMPORT_PATCH):
                continue
            if sweep == STOREFRONT_DRAFTS_SWEEP and not workflow.patched(STOREFRONT_DRAFTS_PATCH):
                continue
            if sweep == STOREFRONT_MAIL_SWEEP and not workflow.patched(STOREFRONT_MAIL_PATCH):
                continue
            if sweep == AUTO_IMPORT_SWEEP and not workflow.patched(AUTO_IMPORT_PATCH):
                continue
            if sweep == RUN_HOLDS_SWEEP and not workflow.patched(RUN_HOLDS_PATCH):
                continue
            if sweep == ATTEMPT_MEDIA_SWEEP and not workflow.patched(ATTEMPT_MEDIA_PATCH):
                continue
            if sweep == TEMPLATE_COPY_SWEEP and not workflow.patched(TEMPLATE_COPY_PATCH):
                continue
            if sweep == WARM_LISTINGS_SWEEP and not workflow.patched(WARM_LISTINGS_PATCH):
                continue
            if sweep == BLOCK_TASKS_SWEEP and not workflow.patched(BLOCK_TASKS_PATCH):
                continue
            if sweep == PRESET_HISTORY_SWEEP and not workflow.patched(PRESET_HISTORY_PATCH):
                continue
            if sweep == SYSTEM_PRESETS_SWEEP and not workflow.patched(SYSTEM_PRESETS_PATCH):
                continue
            if sweep == MESH_CHECKS_SWEEP and not workflow.patched(MESH_CHECKS_PATCH):
                continue
            try:
                await workflow.execute_activity(
                    sweep,
                    start_to_close_timeout=sweep_timeout(sweep),
                    heartbeat_timeout=HEARTBEAT_TIMEOUT,
                    # The next tick is the retry, as it was for the loop.
                    retry_policy=RetryPolicy(maximum_attempts=1),
                )
            except ActivityError:
                workflow.logger.warning("housekeeping sweep %s failed", sweep)
                failed.append(sweep)
        return failed


@workflow.defn(name=HOUSEKEEPING_WORKFLOW, versioning_behavior=VersioningBehavior.AUTO_UPGRADE)
class VersionedHousekeeping(Housekeeping):
    """``Housekeeping`` on the versioned ``library`` worker (#4090). AUTO_UPGRADE: a
    Schedule's run lasts up to its `housekeeping_timeout`, longer than a rollout, and
    Pinned it would hold the old build's last replica until it ended or be stranded
    when that replica stopped. Its own class because an unversioned worker cannot
    complete a workflow that declares a behavior (the tests' workers). Changes still
    go behind ``workflow.patched``, in ``Housekeeping``."""

    @workflow.run
    async def run(self, sweeps: list[str] | None = None) -> list[str]:
        return await super().run(sweeps)


def library_worker(
    client: Client,
    task_queue: str,
    activities: Sequence[Callable[..., Any]],
    *,
    workflows: Sequence[type] = (),
    workflow_runner: WorkflowRunner | None = None,
    graceful_shutdown_timeout: timedelta = timedelta(seconds=30),
    deployment_config: WorkerDeploymentConfig | None = None,
) -> Worker:
    """The ``library`` worker: ``Housekeeping`` and its sweeps, plus ``workflows`` (the
    library commands' ``Operation``, the preview backfill). A stop gives a running
    sweep ``graceful_shutdown_timeout`` to finish (review #1095b 5). A sweep longer
    than that (an asset sweep's converge) is then cancelled, and gets
    `main.SWEEP_SHUTDOWN_JOIN` more for its thread to return (#1708), so the lifespan
    does not close the stores under it. ``workflow_runner`` is the app's
    `client.sandboxed_runner` (#2014), passed in: this module runs in the sandbox, so
    it does not import the client's. With ``deployment_config`` (the API's,
    `client.library_deployment`, #4090) it is versioned and serves
    `VersionedHousekeeping`, and every one of ``workflows`` must name its own
    versioning behavior: the deployment has no default, so the SDK refuses one that
    does not."""
    housekeeping = Housekeeping if deployment_config is None else VersionedHousekeeping
    return Worker(
        client,
        task_queue=task_queue,
        workflows=[housekeeping, *workflows],
        activities=activities,
        workflow_runner=workflow_runner or SandboxedWorkflowRunner(),
        graceful_shutdown_timeout=graceful_shutdown_timeout,
        deployment_config=deployment_config,
        # A library command of a kind this build lacks waits for the build that has it
        # (#4139): a new API replica's request in the second before its build is current.
        interceptors=[RegisteredActivities(activities)],
        # The library commands' ``Operation`` runs heartbeat against a 30 s timeout (#4635).
        max_heartbeat_throttle_interval=HEARTBEAT_THROTTLE,
    )


def _schedule(interval: float, action: ScheduleActionStartWorkflow) -> Schedule:
    return Schedule(
        action=action,
        spec=ScheduleSpec(
            intervals=[ScheduleIntervalSpec(every=timedelta(seconds=max(interval, MIN_INTERVAL)))]
        ),
        policy=SchedulePolicy(overlap=ScheduleOverlapPolicy.SKIP),
    )


async def ensure_workflow_schedule(
    client: Client,
    schedule_id: str,
    interval: float,
    action: ScheduleActionStartWorkflow,
    *,
    boot_window: float | None = None,
    live: bool = False,
) -> bool:
    """The Schedule starting ``action`` every ``interval`` seconds (0: none), then one
    run now: the boot's, unless a run is open or one started within ``boot_window``
    seconds (default `BOOT_TRIGGER_WINDOW`; or the interval, if shorter), which
    converges this boot too (#2352). A boot that changes the action (a rollout adding
    or changing a sweep) runs it anyway, queued behind an open run (#3057). A
    Schedule an operator paused stays paused, and is not run: True says so (review
    #1095 2), since then nothing converges until it resumes. A Schedule whose own
    workflow does not answer its describe (`STUCK_DESCRIBE`) is left as it is, with no
    update and no run, and `ScheduleStuckError` is raised, since its pause was not read.
    Every Schedule the API keeps (housekeeping, the preview backfill) is made here.

    ``live``: a saved setting's change, which every replica applies (#9668). An existing
    Schedule is updated and not run; only the replica whose create made the Schedule
    runs it, so one save runs it once, not once per replica.

    An error names the Schedule and its workflow (#10452)."""
    try:
        return await _ensure_workflow_schedule(
            client, schedule_id, interval, action, boot_window=boot_window, live=live
        )
    except Exception as error:
        error.add_note(f"Schedule {schedule_id} (workflow {scheduler_workflow_id(schedule_id)})")
        raise


def scheduler_workflow_id(schedule_id: str) -> str:
    """The id of the workflow that Temporal runs for the Schedule ``schedule_id``. A
    describe of the Schedule is a query of this workflow."""
    return f"temporal-sys-scheduler:{schedule_id}"


async def _ensure_workflow_schedule(
    client: Client,
    schedule_id: str,
    interval: float,
    action: ScheduleActionStartWorkflow,
    *,
    boot_window: float | None,
    live: bool,
) -> bool:
    handle = client.get_schedule_handle(schedule_id)
    if interval <= 0:
        try:
            await handle.delete()
        except RPCError as error:
            if error.status != RPCStatusCode.NOT_FOUND:
                raise
        return False
    schedule = _schedule(interval, action)
    window = BOOT_TRIGGER_WINDOW if boot_window is None else boot_window
    #: Whether this boot changed what a run does (a sweep added or changed, #3057): the
    #: open or recent run did the old action's work, so it converges nothing new. A
    #: Schedule made now has not run.
    changed = True
    ran_lately = False
    try:
        # Live, the create and its run are one call: a retry after a lost answer finds the
        # Schedule there and runs nothing, never a second time.
        await client.create_schedule(schedule_id, schedule, trigger_immediately=live)
    except ScheduleAlreadyRunningError:
        described = await _update(handle, schedule)
        changed = await _action_changed(client, described.schedule.action, action)
        ran_lately = _ran_lately(described.info, min(window, interval))
    if live:
        return schedule.state.paused
    if not schedule.state.paused and (changed or not ran_lately):
        # A run that opens between the look and this would SKIP this one; it queues
        # behind that run instead. In a rolling deploy the old build's replicas and the
        # new one's boot in turn, and each sees the other's action as changed and
        # triggers; BUFFER_ONE keeps at most one run queued behind the open one, so
        # that costs one extra run of the sweeps, which converge whichever action won.
        await handle.trigger(overlap=ScheduleOverlapPolicy.BUFFER_ONE)
    return schedule.state.paused


async def _action_changed(
    client: Client, previous: Any, action: ScheduleActionStartWorkflow
) -> bool:
    """Whether ``action`` starts another workflow, or passes it other arguments, than
    the ``previous`` action the Schedule held (described, so its arguments encoded).
    Deliberately ignores ``execution_timeout``, ``task_timeout`` and ``task_queue``:
    every caller's execution timeout is either fixed or a deterministic function of the
    ``args`` already compared, so it never changes without ``args`` changing too. A task
    timeout (`SensorNotifyPass` sets `SHORT_TASK_TIMEOUT`, #7288) and a queue rename are
    not new work for the sweeps to converge. The update in `ensure_workflow_schedule`
    writes all three to the Schedule either way (#7531)."""
    if not isinstance(previous, ScheduleActionStartWorkflow):
        return True
    if previous.workflow != action.workflow:
        return True
    try:
        before = await client.data_converter.decode(previous.args)
    except Exception:
        # Arguments this converter cannot read (an older build's) count as changed: a
        # boot that cannot tell runs the sweeps rather than fail.
        return True
    return list(before) != list(action.args)


#: The describe's failures that mean the Schedule's own workflow is stuck: Temporal
#: refuses a query while that workflow's task has failed or timed out
#: (``FAILED_PRECONDITION``, "Workflow Task in failed state"), or the query times out
#: (``DEADLINE_EXCEEDED``, "Timeout expired"). #10452 has the logs of such a day.
STUCK_DESCRIBE = frozenset({RPCStatusCode.FAILED_PRECONDITION, RPCStatusCode.DEADLINE_EXCEEDED})


class ScheduleStuckError(Exception):
    """The Schedule ``schedule_id`` was left as it is: its describe failed with a
    `STUCK_DESCRIBE` code, so nothing was updated or run. The caller sets up its other
    Schedules and tries this one again (`main._set_up_housekeeping`)."""

    def __init__(self, schedule_id: str, error: RPCError) -> None:
        super().__init__(f"the describe of Schedule {schedule_id} did not answer: {error}")
        self.schedule_id = schedule_id
        self.workflow_id = scheduler_workflow_id(schedule_id)


async def _update(handle: ScheduleHandle, schedule: Schedule) -> ScheduleDescription:
    """Put ``schedule`` in place of the Schedule ``handle`` names, with the Schedule's
    own state (paused, its note): the operator's, not the deploy's. The description the
    update read.

    When the describe fails with a `STUCK_DESCRIBE` code, nothing is sent and
    `ScheduleStuckError` is raised. The Schedule's state can be read only from its own
    workflow, so an update without the describe could undo an operator's pause that
    workflow has not processed yet. Any other failure is raised as it is."""
    described: list[ScheduleDescription] = []

    def replace(input: ScheduleUpdateInput) -> ScheduleUpdate:
        schedule.state = input.description.schedule.state
        described.append(input.description)
        return ScheduleUpdate(schedule=schedule)

    try:
        await handle.update(replace)
    except RPCError as error:
        if described or error.status not in STUCK_DESCRIBE:
            raise
        raise ScheduleStuckError(handle.id, error) from error
    return described[-1]


def _ran_lately(info: ScheduleInfo, window: float) -> bool:
    """Whether the Schedule has a run open, or started one within ``window`` seconds.
    An open run's activities move to a live worker when a rollout stops theirs, so it
    still finishes; another boot's trigger would only run the sweeps twice."""
    if info.running_actions:
        return True
    since = datetime.now(UTC) - timedelta(seconds=window)
    return any(action.started_at >= since for action in info.recent_actions)


async def ensure_schedule(
    client: Client,
    task_queue: str,
    interval: float,
    *,
    schedule_id: str | None = None,
    sweeps: tuple[str, ...] = SWEEPS,
    boot_window: float | None = None,
    live: bool = False,
) -> bool:
    """The sweeps' Schedule at ``interval`` seconds (0: none), then one run now: the
    boot's converging sweep (`ensure_workflow_schedule`, which says what ``live``
    changes). True when it is paused."""
    schedule_id = schedule_id or schedule_id_for(task_queue)
    action = ScheduleActionStartWorkflow(
        HOUSEKEEPING_WORKFLOW,
        list(sweeps),
        id=schedule_id,
        task_queue=task_queue,
        execution_timeout=housekeeping_timeout(sweeps),
    )
    return await ensure_workflow_schedule(
        client, schedule_id, interval, action, boot_window=boot_window, live=live
    )


async def ensure_prune_schedule(client: Client, task_queue: str, *, live: bool = False) -> bool:
    """The prune's Schedule: `PRUNE_SWEEPS` every `PRUNE_INTERVAL`."""
    return await ensure_schedule(
        client,
        task_queue,
        PRUNE_INTERVAL,
        schedule_id=prune_schedule_id_for(task_queue),
        sweeps=PRUNE_SWEEPS,
        live=live,
    )


async def ensure_sweeps_schedule(
    client: Client, task_queue: str, interval: float, *, live: bool = False
) -> bool:
    """The sweeps' Schedule, every sweep at ``interval``. True when an operator has
    paused it."""
    return await ensure_schedule(client, task_queue, interval, live=live)


async def ensure_schedules(
    client: Client, task_queue: str, interval: float, *, live: bool = False
) -> bool:
    """Both Schedules: the prune's fixed one, and every sweep at ``interval``. True
    when an operator has paused the sweeps' one."""
    await ensure_prune_schedule(client, task_queue, live=live)
    return await ensure_sweeps_schedule(client, task_queue, interval, live=live)
