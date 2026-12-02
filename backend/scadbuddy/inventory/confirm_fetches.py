"""The profile fetches of an invoice confirm or an amend that ended after its route answered
202 (#9006, plan Decision 12). The route starts them itself when Go answers within the wait
(`api/filament_purchasing.py` `confirm_with_go`, which skips the types `not_fetched_since`
names, so a repeated confirm starts no second fetch). Otherwise the operation's end is seen here:
scadbuddy-core sends ``inventory_operation.changed`` for the ended row, and
`after_operation` reads the operation's answer and starts a fetch for each spool type in
its ``new_type_ids``, then the presets step of its new Bambu types
(`filament/fila_presets.py` `start_fila_presets`, #8774).

Each API process hears the notice, and the route may have started the fetches already, so
a type that has a fetch run started since the confirm or amend began is skipped
(`ProfileFetches.started_since`). Two starts at once meet in `ProfileFetches.open`, under
the type's row lock: the second joins the first's run. A fetch that cannot start is logged
(`start_profile_fetches`); nothing here raises."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from typing import TYPE_CHECKING, Any
from uuid import UUID

from pydantic import BaseModel, Field

from scadbuddy.filament.fila_presets import start_fila_presets
from scadbuddy.filament.profile_fetch import fetches, start_profile_fetches
from scadbuddy.operations.store import Operation

if TYPE_CHECKING:
    from scadbuddy.api.deps import AppState
    from scadbuddy.inventory.component import InventoryComponent

logger = logging.getLogger(__name__)

#: The operation kinds of an invoice confirm and an amend: their activities' names.
CONFIRM_KINDS = ("inventory.InvoiceConfirm", "inventory.InvoiceAmend")


class _Made(BaseModel):
    """What this reads of a confirm's answer: the spool types it made."""

    new_type_ids: list[UUID] = Field(default_factory=list)


def _ended_confirm(inventory: InventoryComponent, operation_id: str) -> dict[str, Any] | None:
    """The operation's row when it is a confirm or an amend that succeeded, else None."""
    with inventory.opened().connection() as conn:
        row: dict[str, Any] | None = conn.execute(
            "SELECT actor, created_at FROM inventory_operations"
            " WHERE id = %s AND kind = ANY(%s) AND status = 'succeeded'",
            (operation_id, list(CONFIRM_KINDS)),
        ).fetchone()
    return row


def _actor(actor: dict[str, Any] | None) -> str:
    """Who the fetch names, as `api/filament.py` `actor` names the route's caller."""
    actor = actor or {}
    if actor.get("kind") == "service":
        return f"service:{actor.get('principal') or ''}"
    return str(actor.get("principal") or actor.get("kind") or "anonymous")


async def not_fetched_since(
    state: AppState, inventory: InventoryComponent, operation_id: str, made: list[UUID]
) -> list[UUID]:
    """The types in ``made`` with no fetch run started since the confirm ``operation_id``
    began; all of them when it has no succeeded row."""
    row = await asyncio.to_thread(_ended_confirm, inventory, operation_id)
    if row is None:
        return list(made)
    return await _not_started(state, made, row["created_at"])


async def _not_started(state: AppState, made: list[UUID], since: datetime) -> list[UUID]:
    begun = await asyncio.to_thread(fetches(state).started_since, made, since)
    return [t for t in made if t not in begun]


async def after_operation(
    state: AppState, inventory: InventoryComponent, operation_id: str
) -> None:
    """Start the fetches and the presets step of a confirm or an amend ``operation_id``
    when it succeeded; a no-op for any other operation."""
    try:
        row = await asyncio.to_thread(_ended_confirm, inventory, operation_id)
        if row is None:
            return
        found = Operation.model_validate(
            await inventory.core.read("/operations/one", params={"id": operation_id})
        )
        if found.status != "succeeded" or found.result is None:
            return
        made = _Made.model_validate(found.result).new_type_ids
        fresh = await _not_started(state, made, row["created_at"])
    except Exception:
        logger.warning(
            "could not read the spool types of invoice confirm %s", operation_id, exc_info=True
        )
        return
    if fresh:
        await start_profile_fetches(state, fresh, actor=_actor(row["actor"]))
    invoice_id = _invoice(found.subject)
    if not made:
        return
    if invoice_id is None:
        logger.warning("invoice confirm %s names no invoice: %s", operation_id, found.subject)
        return
    # The run skips a type that has presets: a start the route made too joins or repeats it.
    await start_fila_presets(state, invoice_id, made, actor=_actor(row["actor"]))


def _invoice(subject: str) -> UUID | None:
    """The invoice of a confirm's subject, ``invoice:<id>``."""
    try:
        return UUID(subject.removeprefix("invoice:"))
    except ValueError:
        return None
