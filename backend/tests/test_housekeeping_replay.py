"""``Housekeeping`` replays the histories it wrote (#1846).

The ``library`` worker is unversioned, so a run left open across a deploy replays on
the new code (``workflows/housekeeping.py``'s docstring). A change to the commands
``Housekeeping.run`` issues (a sweep added, `SWEEPS` reordered) goes behind
``workflow.patched``; this test is what says so.

``before_reap`` was recorded by the workflow as it was before ``REAP_PATCH``
(327f66551^, six sweeps), started with no list, so it runs `SWEEPS`. ``reap`` was
recorded by the patched workflow, which also runs ``REAP_SWEEP``. ``flow_runs`` was
recorded by the workflow with ``FLOWS_PATCH`` too (#1057), which also runs
``FLOWS_SWEEP``, and ``preview_slices`` with ``PREVIEWS_PATCH`` (#2169), which also
runs ``PREVIEWS_SWEEP``, ``models_git`` with ``GIT_PATCH`` (#2289), which also runs
``GIT_SWEEP``, ``activity`` with ``ACTIVITY_PATCH`` (spec 2026-10-09 §6), which also
runs ``ACTIVITY_SWEEP``, and ``lost_slices`` with ``LOST_SLICES_PATCH`` (#2715's sweep
out of ``PREVIEWS_SWEEP``), which also runs ``LOST_SLICES_SWEEP``, and
``print_attachments`` with ``ATTACHMENTS_PATCH`` (#3047), which also runs
``ATTACHMENTS_SWEEP``, and ``native_slices`` with ``LIBRARY_PATCH`` (#3827, recorded
with none of its own), ``NATIVE_SLICES_PATCH``, ``TRANSFER_PUTS_PATCH`` and
``LOST_NATIVE_SLICES_PATCH`` (plan 2026-10-16-native-slicer-rust-worker Task 12), which
also run ``LIBRARY_SWEEP``, ``NATIVE_SLICES_SWEEP``, ``TRANSFER_PUTS_SWEEP`` and
``LOST_NATIVE_SLICES_SWEEP``, and ``quote_holds`` with ``PRINTER_WATCHES_PATCH`` (#3823,
recorded with none of its own) and ``QUOTE_HOLDS_PATCH`` (#4250), which also run
``PRINTER_WATCHES_SWEEP`` and ``QUOTE_HOLDS_SWEEP``, and ``printer_sync`` with
``PRINTER_SYNC_PATCH`` (#4439, #4747), which also runs ``PRINTER_SYNC_SWEEP``, and
``native_copies`` with ``NATIVE_COPIES_PATCH`` (#4337), which also runs
``NATIVE_COPIES_SWEEP``, and ``git_remote`` with ``GIT_REMOTE_PATCH`` (#4974), which
also runs ``GIT_REMOTE_SWEEP``, and ``auth_sessions`` with ``AUTH_SESSIONS_PATCH`` (#4975),
which also runs ``AUTH_SESSIONS_SWEEP``, and ``payment_closes`` with
``PAYMENT_CLOSES_PATCH`` (#5700), which also runs ``PAYMENT_CLOSES_SWEEP``, and
``payment_captures`` with ``PAYMENT_CAPTURES_PATCH`` (#4959), which also runs
``PAYMENT_CAPTURES_SWEEP``, and
``bank_deposits`` with ``BANK_DEPOSITS_PATCH`` (#4961), which also runs
``BANK_DEPOSITS_SWEEP``, and ``storefront_drafts`` with ``STOREFRONT_DRAFTS_PATCH``
(#5282), which also runs ``STOREFRONT_DRAFTS_SWEEP``, and ``storefront_mail`` with
``STOREFRONT_MAIL_PATCH`` (#5283), which also runs ``STOREFRONT_MAIL_SWEEP``, and
``auto_import`` with ``AUTO_IMPORT_PATCH`` (#4699), which also runs ``AUTO_IMPORT_SWEEP``,
and ``run_holds`` with ``RUN_HOLDS_PATCH`` (#6122), which also runs ``RUN_HOLDS_SWEEP``,
and ``maintenance_import`` with ``MAINTENANCE_IMPORT_PATCH`` (#5774), which also runs
``MAINTENANCE_IMPORT_SWEEP``, and ``entity_orphans`` with ``ENTITY_ORPHANS_PATCH``
(#6950), which also runs ``ENTITY_ORPHANS_SWEEP``, and ``attempt_media`` with
``ATTEMPT_MEDIA_PATCH`` (#7234), which also runs ``ATTEMPT_MEDIA_SWEEP``, and
``template_copy`` with ``TEMPLATE_COPY_PATCH`` (#7317, recorded without
``ATTEMPT_MEDIA_PATCH``), which also runs ``TEMPLATE_COPY_SWEEP``, and
``template_copy_attempt_media`` with ``TEMPLATE_COPY_PATCH`` and ``ATTEMPT_MEDIA_PATCH``,
which runs both, and ``outputs_cut_over`` with ``OUTPUTS_CUT_OVER_PATCH`` (#7257) and
every patch before it, ``WARM_LISTINGS_PATCH`` (#7665) among them, which also runs
``WARM_LISTINGS_SWEEP``. #7886 removed the outputs' two copy sweeps (#7255, #7256), their
patches and their activities, and retired ``OUTPUTS_CUT_OVER_PATCH`` with
``workflow.deprecate_patch``. The histories that scheduled a copy went with them:
``output_copy``, ``output_copy_attempt_media``, ``output_bytes``,
``output_bytes_attempt_media``, ``template_output_copy``, ``template_output_bytes`` and
``warm_listings``. No run recorded before ``OUTPUTS_CUT_OVER_PATCH`` was still open on
prod then. ``SCADBUDDY_RECORD_HISTORIES=1`` runs the recordings below, which write a
history of the code as it is now (``output_copies_removed.json``, ``block_tasks.json``,
``preset_history.json``, ``system_presets.json``, ``mesh_checks.json``).
``block_tasks`` was recorded with ``BLOCK_TASKS_PATCH`` (#9889) and every patch before it,
and also runs ``BLOCK_TASKS_SWEEP``; ``preset_history`` with ``PRESET_HISTORY_PATCH``
(#9989) and every patch before it, which also runs ``PRESET_HISTORY_SWEEP``;
``system_presets`` with ``SYSTEM_PRESETS_PATCH`` (#10431) and every patch before it, which
also runs ``SYSTEM_PRESETS_SWEEP``; ``mesh_checks`` with ``MESH_CHECKS_PATCH`` (#10442) and
every patch before it, which also runs ``MESH_CHECKS_SWEEP``.
Never re-record them: a later change adds a history recorded on the changed code beside
them. ``template_copy`` and ``template_copy_attempt_media`` (and the removed
``template_output_copy``) were recorded again before #7317 merged, when
``TEMPLATE_COPY_SWEEP`` moved after ``ACTIVITY_SWEEP``: no deployed build had run the old
order.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from temporalio import activity
from temporalio.client import Client, WorkflowHistory
from temporalio.worker import Replayer, Worker

from scadbuddy.workflows.housekeeping import SWEEPS, Housekeeping
from tests.support.temporal import temporal_server

HISTORIES = Path(__file__).parent / "fixtures" / "housekeeping_histories"


@pytest.mark.parametrize(
    "name",
    [
        "before_reap",
        "reap",
        "flow_runs",
        "preview_slices",
        "models_git",
        "activity",
        "lost_slices",
        "print_attachments",
        "native_slices",
        "quote_holds",
        "printer_sync",
        "native_copies",
        "git_remote",
        "auth_sessions",
        "payment_closes",
        "payment_captures",
        "bank_deposits",
        "storefront_drafts",
        "storefront_mail",
        "auto_import",
        "run_holds",
        "maintenance_import",
        "entity_orphans",
        "attempt_media",
        "template_copy",
        "template_copy_attempt_media",
        "outputs_cut_over",
        "block_tasks",
        "preset_history",
        "system_presets",
        "mesh_checks",
    ],
)
async def test_housekeeping_replays_its_recorded_history(name: str) -> None:
    history = WorkflowHistory.from_json(
        f"housekeeping-{name}", (HISTORIES / f"{name}.json").read_text()
    )
    await Replayer(workflows=[Housekeeping]).replay_workflow(history)


@pytest.fixture
def recording_temporal() -> Iterator[str]:
    with temporal_server() as address:
        yield address


@pytest.mark.requires_temporal
@pytest.mark.skipif(os.environ.get("SCADBUDDY_RECORD_HISTORIES") != "1", reason="records a history")
async def test_record_output_copies_removed(recording_temporal: str) -> None:
    await _record(recording_temporal, "output_copies_removed")


@pytest.mark.requires_temporal
@pytest.mark.skipif(os.environ.get("SCADBUDDY_RECORD_HISTORIES") != "1", reason="records a history")
async def test_record_block_tasks(recording_temporal: str) -> None:
    await _record(recording_temporal, "block_tasks")


@pytest.mark.requires_temporal
@pytest.mark.skipif(os.environ.get("SCADBUDDY_RECORD_HISTORIES") != "1", reason="records a history")
async def test_record_preset_history(recording_temporal: str) -> None:
    await _record(recording_temporal, "preset_history")


@pytest.mark.requires_temporal
@pytest.mark.skipif(os.environ.get("SCADBUDDY_RECORD_HISTORIES") != "1", reason="records a history")
async def test_record_system_presets(recording_temporal: str) -> None:
    await _record(recording_temporal, "system_presets")


@pytest.mark.requires_temporal
@pytest.mark.skipif(os.environ.get("SCADBUDDY_RECORD_HISTORIES") != "1", reason="records a history")
async def test_record_mesh_checks(recording_temporal: str) -> None:
    await _record(recording_temporal, "mesh_checks")


async def _record(recording_temporal: str, name: str) -> None:
    """Every sweep a stub, so only the workflow's own commands are recorded."""

    def stub(name: str) -> Any:
        @activity.defn(name=name)
        async def sweep() -> None:
            return None

        return sweep

    client = await Client.connect(recording_temporal)
    queue = f"hk-{uuid.uuid4().hex[:8]}"
    async with Worker(
        client,
        task_queue=queue,
        workflows=[Housekeeping],
        activities=[stub(name) for name in SWEEPS],
    ):
        handle = await client.start_workflow(
            Housekeeping.run, id=f"housekeeping-{queue}", task_queue=queue
        )
        assert await handle.result() == []
        history = await handle.fetch_history()
    names = [
        e.activity_task_scheduled_event_attributes.activity_type.name
        for e in history.events
        if e.HasField("activity_task_scheduled_event_attributes")
    ]
    assert names == list(SWEEPS)
    (HISTORIES / f"{name}.json").write_text(history.to_json())
