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
and says why (`TrayConfigure`). Once the configure went out and no command of it was
refused, the spool's tray fingerprint becomes what was sent (`FilamentInventory.relink_held`
links it again), since the report then shows the sent material and colour and a link kept at the old
values would drop. That holds for a run the printer acknowledged, for one sent but not
acknowledged (``unconfirmed``), and for one still open when the answer returns
(``pending``): that run is followed in the process (`_follow`) and the link moves when it
ends unrefused. A refused or failed run leaves the fingerprint as it was, unless its
``ams_filament_setting`` went out before the command that failed (`_setting_went_out`):
the slot then shows the sent material and colour, so the link moves too. The link moves
only while the tray is still the one the answer linked: once the person linked another
spool to it, or took the spool out, the run's end leaves their choice."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal
from uuid import UUID

from fastapi import status as http
from pydantic import BaseModel
from temporalio.service import RPCError

from scadbuddy.bambuddy.catalogue import Catalogue
from scadbuddy.core.problems import ApiError
from scadbuddy.filament import models as m
from scadbuddy.filament.capture import BACKSTOP_ACTOR, WATCH_ACTOR
from scadbuddy.filament.component import Filament
from scadbuddy.filament.inventory import RECONCILE_ACTOR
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

#: The follows of runs still open when their answer returned (`_follow`), kept so the event
#: loop does not drop them before they end.
_following: set[asyncio.Task[None]] = set()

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
    #: time. ``pending``: the run is still open (follow ``workflow_id``, when
    #: there is one, at ``GET /printers/{printer_id}/commands/{workflow_id}``). ``skipped``:
    #: nothing was sent, or the run was refused or failed; ``code`` and ``detail`` say why
    #: (``not_lan_linked``, ``printer_offline``, ``printer_busy``, ``ams_busy``, ``unit_drying``,
    #: ``no_nozzle``, ``no_preset``, ``unsupported_unit``, ``printer_refused``,
    #: ``temporal_unavailable``, ``configure_failed`` and the configure route's other refusals).
    outcome: Literal["sent", "unconfirmed", "pending", "skipped"]
    code: str | None = None
    detail: str | None = None
    workflow_id: str | None = None
    #: With ``pending``: the ScadBuddy printer's id, which the follow's path names (the
    #: tray answer's own path names the Bambuddy printer).
    printer_id: str | None = None


#: Moves of a configured spool that `_Relink` still re-links after: the report capture's
#: (`filament/capture.py`), which unloads the spool once the tray shows the sent values,
#: and the tray reconcile's (`FilamentInventory.reconcile_trays`).
CAPTURE_ACTORS = (WATCH_ACTOR, BACKSTOP_ACTOR, RECONCILE_ACTOR)


#: The command that writes the slot's material and colour, which a link's fingerprint holds.
SETTING = "ams_filament_setting"


def _setting_went_out(error: ApiError) -> bool:
    """Whether a failed run sent `SETTING` before the command that failed: confirmed, or
    sent and not acknowledged, which may have applied (`lan_command._with_earlier`)."""
    earlier = error.extensions.get("earlier_commands")
    return isinstance(earlier, list) and SETTING in earlier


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
    cannot address. ``key`` (the answer's ``Idempotency-Key``) names the run on the kind
    ``tray-configure``, so an answer sent again joins it, or reads its outcome, and the
    printer gets the commands once; the same key on the slot configure route is another
    run. A refused or unanswered run (``printer_refused``,
    ``printer_no_answer``, ``printer_unreachable``) is ``skipped`` with its code too, and so
    is a run Temporal did not take (``temporal_unavailable``) or any other failure
    (``configure_failed``): the link stands either way, and moves to the sent values when
    the run's ``ams_filament_setting`` went out before the failure (`_setting_went_out`)."""
    if not is_lan_linked(row):
        return TrayConfigure(
            outcome="skipped",
            code=NOT_LAN_LINKED,
            detail=f"{row.name} is not linked over the LAN, so ScadBuddy did not configure"
            " the tray. Link it in Settings > Printers.",
        )
    run: LanCommandRun | None = None
    started: LanCommandRun | None = None
    try:
        # The spool's moves after the answer's link are read from here (`_Relink`).
        mark = await asyncio.to_thread(filament.inventory.event_mark, spool_id)
        started = None if key is None else await commands.keyed(row.id, "tray-configure", key)
        if started is not None:
            # The key's first answer started this run: join it or read its outcome, with no
            # state check and nothing derived again (as `api/printer_slots.py` `_resent`).
            answer = await commands.run(row.id, started, kind="tray-configure", key=key)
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
                row.id, run, kind="tray-configure", key=key
            )
    except ApiError as error:
        logger.info(
            "the tray answer did not configure the slot",
            extra={"printer_id": row.id, "ams_id": ams_id, "tray_id": tray_id},
        )
        # A run under the key carries the same spool's values as this one (P63).
        sent_run = started or run
        if sent_run is not None and _setting_went_out(error):
            await _Relink(
                filament, row.id, ams_id, tray_id, spool_id, seen, sent_run, mark, actor
            )()
        return _skipped(error)
    except RPCError as error:
        logger.warning(
            "Temporal did not run the tray answer's configure",
            extra={"printer_id": row.id, "ams_id": ams_id, "tray_id": tray_id},
            exc_info=True,
        )
        return TrayConfigure(
            outcome="skipped",
            code="temporal_unavailable",
            detail=f"Temporal did not run the configure of {row.name}'s slot: {error.message}",
        )
    except Exception:
        logger.exception(
            "the tray answer's configure failed",
            extra={"printer_id": row.id, "ams_id": ams_id, "tray_id": tray_id},
        )
        return TrayConfigure(
            outcome="skipped",
            code="configure_failed",
            detail=f"ScadBuddy could not configure {row.name}'s slot. The spool is linked.",
        )
    relink = _Relink(filament, row.id, ams_id, tray_id, spool_id, seen, started, mark, actor)
    if isinstance(answer, LanCommandPending):
        _follow(commands, answer.workflow_id, relink)
        return TrayConfigure(outcome="pending", workflow_id=answer.workflow_id, printer_id=row.id)
    await relink()
    if not all(reply.confirmed for reply in answer.replies):
        return TrayConfigure(outcome="unconfirmed")
    return TrayConfigure(outcome="sent")


@dataclass(frozen=True)
class _Relink:
    """The link moved to the values ``started`` sent (`SlotConfigured`), which the report
    shows once the printer applied them, while the tray is still the one the answer linked
    (`FilamentInventory.relink_held`, from the spool's ledger event ``mark``). It never
    raises: a failure is logged, and the link keeps what it was."""

    filament: Filament
    printer_id: str
    ams_id: int
    tray_id: int
    spool_id: UUID
    seen: SeenTray
    started: LanCommandRun
    mark: int
    actor: str

    def where(self) -> dict[str, object]:
        return {"printer_id": self.printer_id, "ams_id": self.ams_id, "tray_id": self.tray_id}

    async def __call__(self) -> None:
        configured = sc.SlotConfigured.model_validate(self.started.answer)
        shown = self.seen.model_copy(
            update={
                "material": configured.material,
                "rgba": configured.colour,
                "colour": configured.colour[:7],
            }
        )
        try:
            moved = await asyncio.to_thread(
                self.filament.inventory.relink_held,
                UUID(self.printer_id),
                self.ams_id,
                self.tray_id,
                self.spool_id,
                self.seen,
                shown,
                mark=self.mark,
                moved_by=CAPTURE_ACTORS,
                actor=self.actor,
            )
        except (LookupError, ValueError):
            # The spool or the tray changed since the answer (archived, or its tag now on
            # another spool): the configure went out, and the link keeps what it was.
            logger.warning(
                "the configured tray kept its link's earlier values",
                extra=self.where(),
                exc_info=True,
            )
            return
        except Exception:
            logger.exception("could not move the configured tray's link", extra=self.where())
            return
        if not moved:
            logger.info(
                "the configured tray was linked again or emptied since the answer; its link stays",
                extra=self.where(),
            )


def _follow(commands: LanCommands, command_id: str, relink: _Relink) -> None:
    """Wait in the process for the open run ``command_id`` to end, then move the link
    unless a command of it was refused or the run failed (`LanCommands.run_end`) before its
    ``ams_filament_setting`` went out (`_setting_went_out`). A process that stops first
    leaves the link at what the person's answer showed."""

    async def follow() -> None:
        try:
            answer = await commands.run_end(command_id, relink.started)
        except ApiError as error:
            if _setting_went_out(error):
                logger.info(
                    "the tray answer's configure set the slot, then failed", extra=relink.where()
                )
                await relink()
            else:
                logger.info("the tray answer's configure did not apply", extra=relink.where())
            return
        except Exception:
            logger.warning(
                "could not follow the tray answer's configure",
                extra=relink.where(),
                exc_info=True,
            )
            return
        if isinstance(answer, LanCommandPending):
            logger.warning("the tray answer's configure did not end in time", extra=relink.where())
            return
        await relink()

    task = asyncio.create_task(follow())
    _following.add(task)
    task.add_done_callback(_following.discard)


def _presets(
    filament: Filament, spool_id: UUID
) -> tuple[list[m.EffectivePreset], list[m.EffectiveKValue]]:
    with filament.spools.transaction() as conn:
        return effective_presets(conn, spool_id), effective_k_values(conn, spool_id)
