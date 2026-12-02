"""The slicer presets of an invoice's new Bambu spool types (#8774, Ruling C1).

``FilaPresets`` runs on the ``library`` queue (the API's worker), one execution per
invoice, id ``fila-presets:<invoice id>``. An invoice confirm or amend starts it after
the profile fetches (`filament/fila_presets.py` `start_fila_presets`). Its one activity,
``invoice_fila_presets`` (`filament/fila_presets.py` `set_fila_presets`), sets the presets
of each new type whose proposed type carries a ``bambu_fila_id``. A failure of the run
never fails or undoes the confirm.

On the versioned ``library`` worker it is AUTO_UPGRADE (`VersionedFilaPresets`). A change
to the commands ``run`` issues goes behind ``workflow.patched``.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any
from uuid import UUID

from temporalio import workflow
from temporalio.common import RetryPolicy, VersioningBehavior

FILA_PRESETS_WORKFLOW = "FilaPresets"
FILA_PRESETS_ACTIVITY = "invoice_fila_presets"
#: The workflow id's prefix: one run per invoice.
WORKFLOW_PREFIX = "fila-presets:"
#: The activity reads the invoice, the image's catalogue and the printers, and writes
#: each type's presets.
STEP_TIMEOUT = timedelta(minutes=5)
#: The first try and two retries: the body logs a type it cannot set and goes on, so a
#: retry covers a failed read of the invoice, a lost worker or a timeout.
STEP_RETRY = RetryPolicy(
    initial_interval=timedelta(seconds=10),
    backoff_coefficient=2.0,
    maximum_attempts=3,
)
#: The longest a run lasts.
EXECUTION_TIMEOUT = timedelta(minutes=30)


def workflow_id(invoice_id: UUID | str) -> str:
    return f"{WORKFLOW_PREFIX}{invoice_id}"


@workflow.defn(name=FILA_PRESETS_WORKFLOW)
class FilaPresets:
    @workflow.run
    async def run(self, start: dict[str, Any]) -> Any:
        """The activity's answer. Its input is the JSON object the activity checks."""
        return await workflow.execute_activity(
            FILA_PRESETS_ACTIVITY,
            start,
            start_to_close_timeout=STEP_TIMEOUT,
            retry_policy=STEP_RETRY,
        )


@workflow.defn(name=FILA_PRESETS_WORKFLOW, versioning_behavior=VersioningBehavior.AUTO_UPGRADE)
class VersionedFilaPresets(FilaPresets):
    """``FilaPresets`` on the versioned ``library`` worker (#4090). AUTO_UPGRADE: every
    workflow there is. Its own class because an unversioned worker cannot complete a
    workflow that declares a behavior."""

    @workflow.run
    async def run(self, start: dict[str, Any]) -> Any:
        return await super().run(start)
