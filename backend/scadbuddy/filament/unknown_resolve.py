"""#7143 (G5): resolve an unknown tray, as a Temporal activity on the ``library`` queue.

The Go route ``POST /api/v1/filament/unknown-trays/{id}/resolve`` checks the body and
starts this activity through core's workflow ``LibraryRun``, one attempt with a 30 s
timeout (``tools/go/core/internal/unknowntrays/resolve.go``, #8489). The activity links
a spool to the tray, books the spool's first weight and deletes the tray's row, in one
transaction. The first weight is the scale's reading of the whole spool, ``reading_g``
(#8760), less the spool's effective empty weight (`empty_weight.effective_on`), with the
weighing's rules (#7682); a caller that sends ``net_weight_g`` (the filament left) still
works. The API process serves it: it is the only process with a database secret
(#5295). It publishes no event (G8).

Locks, in this order (G9): the tray's advisory lock, the row ``FOR UPDATE``, then
`FilamentInventory.link_on`'s own (the tag, the spools by id, the place ``FOR SHARE``).
Every failure is a non-retryable `ApplicationError` whose ``type`` is one of the
constants below; the transaction rolls back, so nothing is half-written.

Then the slot is configured from the spool over ScadBuddy's own LAN link, as the print
dialog's tray answer does (`printers/tray_configure.py` `configure_tray`, #11774). The link
is committed before it, and stands whatever comes of it: ``configure`` in the answer says.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from datetime import datetime
from typing import Any, Final
from uuid import UUID

from psycopg import Connection
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool
from pydantic import BaseModel, model_validator
from temporalio import activity
from temporalio.exceptions import ApplicationError

from scadbuddy.bambuddy.trays import place_label
from scadbuddy.codes.parse import format_code, parse_code
from scadbuddy.filament import ledger
from scadbuddy.filament import models as m
from scadbuddy.filament.component import Filament
from scadbuddy.filament.empty_weight import effective_on
from scadbuddy.filament.inventory import (
    SpoolNotFoundError,
    TrayTagClashError,
    _tray_lock,
)
from scadbuddy.filament.locations import LocationStore, NoAmsKindError
from scadbuddy.filament.spools import FilamentSpoolStore, TagKeysClashError
from scadbuddy.filament.unknown_tray_rows import TRAY_CHANGED
from scadbuddy.printers.component import Printers
from scadbuddy.printers.tray_configure import CatalogueFactory, TrayConfigure, configure_tray
from scadbuddy.spools.models import SeenTray

Conn = Connection[DictRow]

RESOLVE_UNKNOWN_TRAY_ACTIVITY: Final = "filament_resolve_unknown_tray"

CODE_UNKNOWN: Final = "code_unknown"
SPOOL_ARCHIVED: Final = "spool_archived"
NO_AMS_KIND: Final = "no_ams_kind"
SPOOL_MISSING: Final = "spool_missing"
TAG_CLASH: Final = "tag_clash"
#: #8760: a reading on a spool with no empty weight known, and one under its empty weight.
NO_EMPTY_WEIGHT: Final = "no_empty_weight"
READING_BELOW_EMPTY: Final = "reading_below_empty"

logger = logging.getLogger(__name__)

#: The events a spool can have and still be new (D4): no reading, use or load yet.
_NEW_KINDS: Final = ("created", "edited", "moved", "tag_bound", "tag_unbound")


class ResolveInput(BaseModel):
    tray_id: UUID
    spool_id: UUID | None = None
    code: str | None = None
    #: The filament left, without the spool. Exactly one of it and ``reading_g``.
    net_weight_g: float | None = None
    #: The scale's reading of the whole spool, as it goes into the AMS (#8760).
    reading_g: float | None = None
    seen_at: datetime
    actor: str

    @model_validator(mode="after")
    def _one_weight(self) -> ResolveInput:
        if (self.net_weight_g is None) == (self.reading_g is None):
            raise ValueError("give exactly one of reading_g and net_weight_g")
        return self


class ResolveOutput(BaseModel):
    """What the Go route answers (G6)."""

    id: UUID
    number: int
    code: str
    location_id: UUID | None
    #: What the slot's configure came to (#11774); ``None`` when the printer has no row.
    configure: TrayConfigure | None = None


def _refused(type_: str, message: str) -> ApplicationError:
    return ApplicationError(message, type=type_, non_retryable=True)


def _spool_id(conn: Conn, body: ResolveInput) -> UUID:
    """The spool the body names, by id or by code. An archived one is refused."""
    if body.spool_id is not None:
        row = conn.execute(
            "SELECT id, archived_at FROM filament_spools WHERE id = %s", (body.spool_id,)
        ).fetchone()
        if row is None:
            raise _refused(SPOOL_MISSING, f"no spool {body.spool_id}")
    else:
        code = parse_code(body.code or "")
        row = None
        if code is not None and code.prefix == "S":
            row = conn.execute(
                "SELECT id, archived_at FROM filament_spools WHERE number = %s", (code.number,)
            ).fetchone()
        if row is None:
            raise _refused(CODE_UNKNOWN, f"no spool has the code {body.code!r}")
    if row["archived_at"] is not None:
        raise _refused(SPOOL_ARCHIVED, "that spool is archived")
    spool_id: UUID = row["id"]
    return spool_id


def _first_weight(
    conn: Conn, spools: FilamentSpoolStore, spool: m.Spool, body: ResolveInput
) -> None:
    """D4: the net weight becomes the spool's own label weight only for a spool with no
    reading, use or load yet and only when it differs from the label weight the spool
    has. The ``weighed`` reading is booked either way. A ``reading_g`` (#8760) is the
    weighing's (#7682): the net weight is the reading less the spool's effective empty
    weight, `NO_EMPTY_WEIGHT` when it has none and `READING_BELOW_EMPTY` when the reading
    is under it, and the event's ``data`` keeps the breakdown."""
    data: dict[str, Any] = {}
    if body.reading_g is None:
        assert body.net_weight_g is not None
        net = body.net_weight_g
    else:
        empty = effective_on(conn, spool.id)
        if empty is None:
            raise _refused(NO_EMPTY_WEIGHT, "the spool has no empty weight to take off the reading")
        net = body.reading_g - empty.grams
        if net < 0:
            raise _refused(READING_BELOW_EMPTY, "the reading is below the spool's empty weight")
        expected = ledger.expected_before(
            ledger.events(conn, spool.id),
            None,
            weight_locked=spool.weight_locked,
            label_weight_g=spool.effective.label_weight_g,
        )
        data = ledger.breakdown(reading_g=body.reading_g, grams=net, empty=empty, expected=expected)
    label = round(net)
    used = conn.execute(
        "SELECT 1 FROM filament_spool_events WHERE spool_id = %s AND kind <> ALL(%s) LIMIT 1",
        (spool.id, list(_NEW_KINDS)),
    ).fetchone()
    if used is None and label > 0 and label != spool.effective.label_weight_g:
        spools.update_on(conn, spool.id, m.SpoolPatch(label_weight_g=label), actor=body.actor)
    ledger.record(
        conn,
        spool.id,
        "weighed",
        source="person",
        absolute_g=net,
        ref_kind="unknown_tray",
        ref_id=str(body.tray_id),
        actor=body.actor,
        data=data,
    )


def resolve_unknown_tray(
    filament: Filament, pool: ConnectionPool[Conn], body: ResolveInput
) -> tuple[ResolveOutput, UUID, SeenTray]:
    """Link the spool to the tray, book its first weight and delete the row, in one
    transaction; the answer, the tray's printer and the tray as linked. Synchronous: the
    activity runs it in a thread."""
    with pool.connection() as conn, conn.transaction():
        cell = conn.execute(
            "SELECT printer_id, ams_id, tray_id FROM filament_unknown_trays WHERE id = %s",
            (body.tray_id,),
        ).fetchone()
        if cell is None:
            raise _refused(TRAY_CHANGED, "the tray changed or was resolved")
        printer_id, ams_id, tray_id = cell["printer_id"], cell["ams_id"], cell["tray_id"]
        _tray_lock(conn, printer_id, ams_id, tray_id)
        row = conn.execute(
            "SELECT u.tray_uuid, u.tag_uid, u.material, u.colour_rgba, u.remain_pct, u.seen_at,"
            " p.name AS printer_name FROM filament_unknown_trays u"
            " JOIN printers p ON p.id = u.printer_id WHERE u.id = %s FOR UPDATE OF u",
            (body.tray_id,),
        ).fetchone()
        if row is None or row["seen_at"] != body.seen_at:
            raise _refused(TRAY_CHANGED, "the tray changed or was resolved")
        spool_id = _spool_id(conn, body)
        seen = SeenTray(
            ams_id=ams_id,
            tray_id=tray_id,
            tray_uuid=row["tray_uuid"],
            tag_uid=row["tag_uid"],
            material=row["material"],
            colour=row["colour_rgba"],
            rgba=row["colour_rgba"],
            remain=row["remain_pct"],
        )
        try:
            place = LocationStore.ensure_ams_on(
                conn,
                printer_id,
                ams_id,
                tray_id,
                label=place_label(row["printer_name"], ams_id, tray_id),
            )
            filament.inventory.link_on(
                conn, place.id, printer_id, ams_id, tray_id, spool_id, seen, actor=body.actor
            )
        except NoAmsKindError as error:
            raise _refused(NO_AMS_KIND, str(error)) from None
        except (TrayTagClashError, TagKeysClashError) as error:
            raise _refused(TAG_CLASH, str(error)) from None
        except SpoolNotFoundError as error:
            raise _refused(SPOOL_MISSING, str(error)) from None
        spool = FilamentSpoolStore.read(conn, spool_id, defaults=filament.spools.defaults())
        assert spool is not None
        _first_weight(conn, filament.spools, spool, body)
        spool = FilamentSpoolStore.read(conn, spool_id, defaults=filament.spools.defaults())
        assert spool is not None
        output = ResolveOutput(
            id=spool.id,
            number=spool.number,
            code=format_code("S", spool.number),
            location_id=spool.location_id,
        )
        return output, printer_id, seen


#: How long the answer waits for the slot's configure. The activity's start-to-close is 30 s
#: (`resolve.go` ``resolveTimeout``), and a link that is committed must not answer
#: ``resolve_pending``.
CONFIGURE_WAIT_S = 15.0

#: The configures still open when their answer returned, kept so the event loop does not
#: drop them before they end.
_configuring: set[asyncio.Task[TrayConfigure]] = set()


async def _configure(
    filament: Filament,
    printers_of: Callable[[], Printers],
    catalogue_of: Callable[[], CatalogueFactory],
    printer_id: UUID,
    seen: SeenTray,
    spool_id: UUID,
    actor: str,
) -> TrayConfigure | None:
    """The slot configured from the spool just linked to it. It never raises: the link is
    committed. ``pending`` when it is still open after `CONFIGURE_WAIT_S`; it then ends in
    the process."""
    slot = {"printer_id": str(printer_id), "ams_id": seen.ams_id, "tray_id": seen.tray_id}
    try:
        printers = printers_of()
        row = await asyncio.to_thread(printers.store.get, str(printer_id))
        if row is None:
            return None
        task = asyncio.create_task(
            configure_tray(
                filament,
                printers.lan_commands,
                printers.reports,
                catalogue_of(),
                row=row,
                ams_id=seen.ams_id,
                tray_id=seen.tray_id,
                spool_id=spool_id,
                seen=seen,
                key=None,
                actor=actor,
            )
        )
        _configuring.add(task)
        task.add_done_callback(_configuring.discard)
        done, _ = await asyncio.wait({task}, timeout=CONFIGURE_WAIT_S)
        if done:
            return task.result()
        # The answer names no run to follow, so the log is what tells a lost configure.
        logger.warning("the linked tray's configure is still open", extra=slot)
        return TrayConfigure(outcome="pending")
    except Exception:
        logger.exception("the linked tray's configure failed", extra=slot)
        return TrayConfigure(
            outcome="skipped",
            code="configure_failed",
            detail="ScadBuddy could not configure the slot. The spool is linked.",
        )


def resolve_unknown_tray_activity(
    filament: Callable[[], Filament],
    pool: Callable[[], ConnectionPool[Conn]],
    printers: Callable[[], Printers],
    catalogue: Callable[[], CatalogueFactory],
) -> Callable[..., Any]:
    """``filament_resolve_unknown_tray`` for the ``library`` worker (`main._run_library_worker`)."""

    @activity.defn(name=RESOLVE_UNKNOWN_TRAY_ACTIVITY)
    async def filament_resolve_unknown_tray(body: ResolveInput) -> ResolveOutput:
        spools = filament()
        output, printer_id, seen = await asyncio.to_thread(
            resolve_unknown_tray, spools, pool(), body
        )
        output.configure = await _configure(
            spools, printers, catalogue, printer_id, seen, output.id, body.actor
        )
        return output

    return filament_resolve_unknown_tray
