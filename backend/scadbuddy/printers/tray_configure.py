"""The print dialog's tray answer, configured on the printer over ScadBuddy's own LAN link
(#7641).

A person said which SB spool is in a tray (`api/printing.py` `post_tray_spool`). On a
LAN-linked printer, ScadBuddy then sends the slot the spool's values, as the AMS slot
configure does with a ``spool_id`` (`ams_slots.configure_values` and `configure_commands`,
run by a `LanCommands`): the spool's preset for the printer's model and the slot's nozzle,
its material, colour, temperatures and K value. Bambuddy is not called: its
``POST /inventory/assignments`` configures the tray itself
(https://github.com/maziggy/bambuddy/blob/d3be761f3bd0b6bac78045dc53599331d64c3672/backend/app/api/routes/inventory.py#L2424-L2640),
and no filament write reaches a printer through Bambuddy (the owner's rule of 2026-11-23).

The link is recorded before this runs, so a configure that cannot go out leaves the link
and says why (`TrayConfigure`). Once the printer acknowledged the configure, the spool's
tray fingerprint becomes what was sent (`FilamentInventory.link` again), since the report
then shows the sent material and colour and a link kept at the old values would drop."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Literal
from uuid import UUID

from fastapi import status as http
from pydantic import BaseModel

from scadbuddy.bambuddy.catalogue import Catalogue
from scadbuddy.core.problems import ApiError
from scadbuddy.filament import models as m
from scadbuddy.filament.component import Filament
from scadbuddy.filament.presets import effective_k_values, effective_presets
from scadbuddy.printers import ams_slots as sc
from scadbuddy.printers.lan_command_models import LanCommandPending, LanCommandRun
from scadbuddy.printers.lan_commands import UnsupportedUnitError
from scadbuddy.printers.models import PrinterRow
from scadbuddy.printers.native import LanCommands, is_lan_linked, live_status
from scadbuddy.printers.reports import PrinterReportStore
from scadbuddy.slicing.catalogue import catalogue_for
from scadbuddy.slicing.profiles import Profiles
from scadbuddy.spools.models import SeenTray
from scadbuddy.workflows.lan_command import NOT_LAN_LINKED

logger = logging.getLogger(__name__)

CatalogueFactory = Callable[[], Awaitable[Catalogue | None]]
"""Builds the native catalogue the spool's preset is read on; called only when the spool
has a preset."""


def native_catalogue(profiles: Profiles | None) -> CatalogueFactory:
    """The native catalogue of ``profiles``, with ScadBuddy's own presets
    (`catalogue_for`); ``None`` with no slicer profiles."""

    async def build() -> Catalogue | None:
        return None if profiles is None else await catalogue_for(None, native=profiles)

    return build


class TrayConfigure(BaseModel):
    """What the tray answer sent to the slot over ScadBuddy's LAN link (#7641)."""

    #: ``sent``: the printer acknowledged it. ``unconfirmed``: sent, not acknowledged in
    #: time. ``pending``: the run is still open (follow ``workflow_id`` at
    #: ``GET /printers/{id}/commands/{command_id}``). ``skipped``: nothing was sent;
    #: ``code`` and ``detail`` say why (``not_lan_linked``, ``printer_offline``,
    #: ``printer_busy``, ``ams_busy``, ``unit_drying``, ``no_nozzle``, ``no_preset``,
    #: ``unsupported_unit`` and the configure route's other refusals).
    outcome: Literal["sent", "unconfirmed", "pending", "skipped"]
    code: str | None = None
    detail: str | None = None
    workflow_id: str | None = None


def _skipped(error: ApiError) -> TrayConfigure:
    code = error.extensions.get("code")
    return TrayConfigure(
        outcome="skipped",
        code=code if isinstance(code, str) else None,
        detail=error.detail,
    )


async def configure_tray(
    filament: Filament,
    commands: LanCommands,
    reports: PrinterReportStore,
    catalogue: CatalogueFactory,
    *,
    row: PrinterRow,
    ams_id: int,
    tray_id: int,
    spool_id: UUID,
    seen: SeenTray,
    key: str | None,
    actor: str,
) -> TrayConfigure:
    """Configure ``row``'s slot from the SB spool ``spool_id``, which the caller has just
    linked to it with what ``seen`` showed. A printer not linked over the LAN is
    ``skipped`` with ``not_lan_linked``. The printer's stored report is checked first
    (`ams_slots.guard`), so a printer that prints, has a busy AMS, dries the unit or sent
    no fresh report is ``skipped`` with that refusal's code; so is a spool whose values
    the configure cannot build (`configure_values`' refusals) and a unit the commands
    cannot address. ``key`` (the answer's ``Idempotency-Key``) names the run on the
    configure route's kind, so an answer sent again joins it, or reads its outcome, and the
    printer gets the commands once. A refused or unanswered run (``printer_refused``,
    ``printer_no_answer``, ``printer_unreachable``) is ``skipped`` with its code too: the
    link stands either way."""
    if not is_lan_linked(row):
        return TrayConfigure(
            outcome="skipped",
            code=NOT_LAN_LINKED,
            detail=f"{row.name} is not linked over the LAN, so ScadBuddy did not configure"
            " the tray. Link it in Settings > Printers.",
        )
    try:
        started = None if key is None else await commands.keyed(row.id, "slot-configure", key)
        if started is not None:
            # The key's first answer started this run: join it or read its outcome, with no
            # state check and nothing derived again (as `api/printer_slots.py` `_resent`).
            answer = await commands.run(row.id, started, kind="slot-configure", key=key)
        else:
            spool = await asyncio.to_thread(filament.spools.get, spool_id)
            if spool is None:
                raise ApiError(http.HTTP_404_NOT_FOUND, f"no spool {spool_id}")
            presets, k_values = await asyncio.to_thread(_presets, filament, spool_id)
            native = await catalogue() if presets else None
            status = await live_status(reports, row, now=datetime.now(UTC))
            tray = sc.guard(status, "configure", ams_id, tray_id)
            params, sent = sc.configure_values(
                sc.SlotConfigureBody(),
                status,
                tray,
                ams_id,
                tray_id,
                printer=UUID(row.id),
                printer_model=sc.preset_model(row),
                spool=spool,
                presets=presets,
                k_values=k_values,
                catalogue=native,
            )
            try:
                run = LanCommandRun(
                    commands=sc.configure_commands(
                        params,
                        ams_id,
                        tray_id,
                        external_count=len(status.vt_tray),
                        printer_id=row.id,
                        rack=sc.rack_unit(status, ams_id),
                    ),
                    answer=sent.model_dump(mode="json"),
                )
            except UnsupportedUnitError as error:
                raise ApiError(
                    http.HTTP_422_UNPROCESSABLE_CONTENT, str(error), code="unsupported_unit"
                ) from None
            answer, started = await commands.run_started(
                row.id, run, kind="slot-configure", key=key
            )
    except ApiError as error:
        logger.info(
            "the tray answer did not configure the slot",
            extra={"printer_id": row.id, "ams_id": ams_id, "tray_id": tray_id},
        )
        return _skipped(error)
    if isinstance(answer, LanCommandPending):
        return TrayConfigure(outcome="pending", workflow_id=answer.workflow_id)
    if not all(reply.confirmed for reply in answer.replies):
        return TrayConfigure(outcome="unconfirmed")
    configured = sc.SlotConfigured.model_validate(started.answer)
    shown = seen.model_copy(
        update={
            "material": configured.material,
            "rgba": configured.colour,
            "colour": configured.colour[:7],
        }
    )
    try:
        await asyncio.to_thread(
            filament.inventory.link, UUID(row.id), ams_id, tray_id, spool_id, shown, actor=actor
        )
    except (LookupError, ValueError):
        # The spool or the tray changed since the answer (archived, or its tag now on
        # another spool): the configure went out, and the link keeps what it was.
        logger.warning(
            "the configured tray kept its link's earlier values",
            extra={"printer_id": row.id, "ams_id": ams_id, "tray_id": tray_id},
            exc_info=True,
        )
    return TrayConfigure(outcome="sent")


def _presets(
    filament: Filament, spool_id: UUID
) -> tuple[list[m.EffectivePreset], list[m.EffectiveKValue]]:
    with filament.spools.transaction() as conn:
        return effective_presets(conn, spool_id), effective_k_values(conn, spool_id)
