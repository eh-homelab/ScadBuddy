"""What each printer is doing now, whoever started it (#977).

ScadBuddy is an overlay on Bambuddy, so ``/prints`` shows every active printer's live
state from ``GET /printers/{id}/status``, not only the archives ScadBuddy linked: a job
started from Bambuddy, or one paused on an HMS error, is as visible as one ScadBuddy
queued. Each working job has a picture where one is known (#3742, `bambuddy/pictures.py`).
A job whose archive ScadBuddy linked points at its print; any other at its
archive in Bambuddy: that archive's page, ``/archives/{id}``, on a Bambuddy that has one,
else the archives page (#3743, `with_archive_pages`). A job ScadBuddy queued or
started carries ``scadbuddy`` (#3741, `with_scadbuddy_jobs`): the printing queue item
ScadBuddy recorded, or a run's LAN start on that printer. A linked archive alone does not
mark a job.

Since the printer registry (#3823) a card is a registry printer's. A LAN-linked one
with a fresh report (`is_fresh`) shows that report, whether or not it is also in
Bambuddy, and costs no Bambuddy call (hot-path plan 2026-10-18 D4); otherwise a
Bambuddy-linked one shows Bambuddy's status. A Bambuddy that is configured but does not
answer costs only the cards only it could fill: each of those says so (#4186 review I1).
The serial stays off the card (I6): the registry's own ``GET /printers`` carries it.
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Mapping
from collections.abc import Set as AbstractSet
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Literal

from packaging.version import InvalidVersion, Version
from pydantic import BaseModel, Field, ValidationError

from scadbuddy.bambuddy.client import BambuddyClient
from scadbuddy.bambuddy.models import HmsError, Printer, PrinterStatus, QueueItem
from scadbuddy.bambuddy.pictures import bambuddy_item_picture, printer_cover, scadbuddy_picture
from scadbuddy.bambuddy.print_links import JobMatches, PrintLinkStore, ScadBuddyJob
from scadbuddy.bambuddy.progress import LanRunControl
from scadbuddy.core.problems import ApiError
from scadbuddy.printers.hms_text import HmsTexts, module_of, severity_word
from scadbuddy.printers.lan_models import BUSY_STATES, LanReport, busy_with
from scadbuddy.printers.models import PrinterRow
from scadbuddy.printers.reports import PrinterReportStore
from scadbuddy.printers.status import is_fresh, status_from_report
from scadbuddy.printers.store import BAMBUDDY_ACTOR, PrinterStore

logger = logging.getLogger(__name__)

#: Bambuddy's archives page, where a job ScadBuddy did not link is found. A Bambuddy
#: that has a page per archive gets the link to that page, ``/archives/{id}``
#: (`with_archive_pages`, #3743); any other gets this one, with the archive's number
#: beside it.
ARCHIVES_PAGE = "/archives"
#: The first Bambuddy version with ``archives/:id``. Measured on maziggy/bambuddy with
#: `gh api` (2026-11-09), `APP_VERSION` in ``backend/app/core/config.py``, which
#: ``GET /updates/version`` answers: f9080d1 (2026-10-02) set 1.2.6b1, ed72611
#: (2026-10-21) 1.3.0b1, 2be2b26 (2026-10-28) 1.3.1b1; d43bf57 (2026-10-31) added
#: the route (``frontend/src/App.tsx`` line 237 at 2ce0d93); 666f78f (2026-11-06), after
#: it, set 1.3.0.
FIRST_ARCHIVE_PAGE = Version("1.3.0")
#: Versions reported both before and after the route came (1.3.1b1, from 2be2b26 until
#: 666f78f): the archives page is the link that works on both.
ARCHIVE_PAGE_UNKNOWN = frozenset({Version("1.3.1b1")})
#: A daily build's tag (``v1.3.1b1-daily.20261108``) names the version it builds.
_DAILY = re.compile(r"-daily\.\d+$")

Activity = Literal["printing", "paused", "idle", "finished", "failed", "offline", "unknown"]

#: Bambu's ``gcode_state`` values, as Bambuddy passes them through as ``state``.
_ACTIVITY: dict[str, Activity] = {
    "RUNNING": "printing",
    "PREPARE": "printing",
    "SLICING": "printing",
    "PAUSE": "paused",
    "IDLE": "idle",
    "FINISH": "finished",
    "FAILED": "failed",
}


class HmsNote(BaseModel):
    code: str
    #: Bambuddy's text for the code, else Bambu Studio's (#9457, `description_source`),
    #: or ``None`` when neither has one.
    description: str | None = None
    description_source: Literal["bambuddy", "bambu_studio"] | None = None
    #: Bambu Studio's table for the printer's type lists the code, with or without text.
    listed: bool = False
    #: Bambu Studio has a table for the printer's type, so ``listed`` false means the
    #: table does not list the code; with no table, nothing says whether the code is known.
    table: bool = False
    severity: int | None = None
    #: The severity in words (`printers/hms_text.py` `SEVERITIES`), when it has one.
    severity_label: str | None = None
    #: The module a 16-digit code names, in words (`hms_text.MODULES`), when it is known.
    module: str | None = None


#: What a print sent over the LAN does on a printer now (#10314, `with_lan_print`).
LanPrintNow = Literal["starts", "queues", "queues_for_plate", "refused", "unreachable"]

#: Which link answered for a card: Bambuddy's status, the printer's own LAN report, or
#: neither (a LAN printer never yet heard from).
CardPath = Literal["bambuddy", "native", "none"]


class PrinterNow(BaseModel):
    #: The registry printer (#3823): what a card is keyed by.
    id: str
    path: CardPath
    #: The Bambuddy printer's id, when the row links one: its camera and its archives.
    printer_id: int | None
    name: str
    activity: Activity
    #: Bambu's own word (``RUNNING``, ``PAUSE`` …), for anything ``activity`` folds.
    state: str | None = None
    job_name: str | None = None
    #: Percent, 0-100.
    progress: float | None = None
    layer: int | None = None
    total_layers: int | None = None
    remaining_minutes: int | None = None
    hms: list[HmsNote] = Field(default_factory=list)
    #: The finished plate must be cleared before the next job starts. ``None`` when
    #: that is not known (#3632): the status read failed, or Bambuddy's flag was not a
    #: bool. The card then asks for the plate to be checked.
    awaiting_plate_clear: bool | None = False
    archive_id: int | None = None
    #: ScadBuddy linked ``archive_id``: its print is ``/prints/{archive_id}``.
    linked: bool = False
    #: Where Bambuddy shows the archive, when ScadBuddy did not link it: its own page
    #: (``/archives/{id}``) on a Bambuddy that has one (`has_archive_page`), else the
    #: archives page.
    bambuddy_url: str | None = None
    #: ``bambuddy_url`` is the archive's own page, not the archives page (#5840): the
    #: card then names no archive number beside the link.
    bambuddy_archive_page: bool = False
    #: The status read failed; the rest is unknown.
    error: str | None = None
    #: A native run on this printer with prints still to start (#4942), and its
    #: controls: stop the rest, and, while it waits for one (#4939), say the plate is
    #: clear. ``None`` when no run waits on it.
    lan_run: LanRunControl | None = None
    #: The output or library file ScadBuddy queued or started this job for (#3741),
    #: matched only while it prints or is paused (`with_scadbuddy_jobs`). On a
    #: Bambuddy-linked card, when Bambuddy's queue has a printing item on this printer,
    #: only ScadBuddy's record of the item the card takes matches; when the queue cannot
    #: be read, nothing matches. Otherwise (the queue read names no item on this printer,
    #: a printer not linked to Bambuddy, or Bambuddy not asked), the LAN start a run on
    #: this printer recorded under ``job_name`` and has not seen end matches (a run's
    #: last start never records an end). A linked ``archive_id`` alone is not a match:
    #: Bambuddy's reprint of it prints the same archive. ``None`` for a job queued from
    #: Bambuddy, and when ScadBuddy's records cannot be read. A job started on the
    #: printer itself is ``None`` too, unless it has the name of such a LAN start: then
    #: it matches that run.
    scadbuddy: ScadBuddyJob | None = None
    #: The working job's picture (#3742), a URL on ScadBuddy's own origin. For its own
    #: job (`scadbuddy`), the sliced file it prints (#8618): Bambuddy's image of its
    #: queue item's file, else the sliced file its LAN start recorded, else the output's
    #: thumbnail. Else, on a card Bambuddy's status filled, its cover of the job (the
    #: status's ``cover_url``). Bambuddy's come through the farm proxy
    #: (`bambuddy/pictures.py`). ``None`` when there is none: a LAN card asks Bambuddy
    #: nothing, so only ScadBuddy's own job there has one.
    picture: str | None = None
    #: The Printers page shows the live view (#7330): the printer is recorded and the
    #: live edge is set up (`api/camera.py` `PrinterCamera.live`).
    camera_live: bool = False
    #: What a print sent to this printer over the LAN does now (#10314,
    #: :func:`with_lan_print`), which the print dialog and the agent's ``print_output``
    #: say before a print. ``None`` when the card's state says nothing (its status
    #: could not be read, or ScadBuddy does not know the state). A print that goes
    #: through Bambuddy waits in Bambuddy's queue whatever this says.
    lan_print: LanPrintNow | None = None


class PrintersNow(BaseModel):
    printers: list[PrinterNow] = Field(default_factory=list)


def with_lan_print(now: PrintersNow, *, queue_when_busy: bool, plate_clear: bool) -> PrintersNow:
    """``now`` with each card's ``lan_print``: what a run planned now with the stored
    settings ``lan_queue_when_busy`` and ``lan_require_plate_clear`` does on that
    printer, by the card's ``state``. It is the rule of the run's own check before its
    first upload (`printers/lan_models.py` `busy_with`, read by
    `printers/print_activities.py` `lan_check`) and of the printer itself:

    - ``queues``: the printer runs a print (`BUSY_STATES`) and the run waits in
      ScadBuddy's queue (#6871) until that print has ended and someone says the plate
      is clear.
    - ``refused``: it runs a print and ``lan_queue_when_busy`` is off, so the print is
      sent at once and the printer refuses it (``ERROR STATE``).
    - ``queues_for_plate``: it holds an ended print (`ENDED_STATES`) and both settings
      are on, so the run waits in ScadBuddy's queue until someone says the plate is clear.
    - ``unreachable``: ScadBuddy has no fresh report of it (the card is ``offline``), so
      a start cannot reach it.
    - ``starts``: anything else of a known state.

    The run reads the printer again when it starts, so this is what the card's state
    says, not a promise."""

    def does(card: PrinterNow) -> LanPrintNow | None:
        if card.error is not None:
            return None
        if card.activity == "offline":
            return "unreachable"
        if card.state is None or card.state not in _ACTIVITY:
            return None
        if not queue_when_busy:
            return "refused" if card.state in BUSY_STATES else "starts"
        queued = busy_with({"gcode_state": card.state}, datetime.now(UTC), plate_clear=plate_clear)
        if queued is None:
            return "starts"
        return "queues" if queued.job is not None else "queues_for_plate"

    return PrintersNow(
        printers=[card.model_copy(update={"lan_print": does(card)}) for card in now.printers]
    )


def _working(printer: PrinterNow) -> bool:
    return printer.activity in ("printing", "paused")


@dataclass(frozen=True)
class PrintingItems:
    """What Bambuddy's printing queue says of the working cards (#3741), by registry id:
    `printing_items`' answer."""

    #: The one queue item each card prints: exactly one printing item names its printer
    #: and, when both are known, the item's archive is the card's.
    items: dict[str, QueueItem] = field(default_factory=dict)
    #: The cards that a LAN start may not match: each Bambuddy-linked card that has a
    #: printing item on its printer (one it takes or not), and every working
    #: Bambuddy-linked card when the queue could not be read. A LAN start has no queue
    #: item, so such a card's job may be Bambuddy's own (its reprint of that print, for
    #: one). Its badge comes from its item's record or not at all.
    queue_decides: frozenset[str] = frozenset()


#: Bambuddy not asked (no Bambuddy, or every printer printed to natively, D4): every
#: card may be matched by a LAN start.
NOT_ASKED = PrintingItems()


async def printing_items(client: BambuddyClient, now: PrintersNow) -> PrintingItems:
    """What Bambuddy's ``printing`` items say of each working Bambuddy-linked card
    (#3741), from one read. Bambuddy not asked when no such card works. Its queue
    unreadable costs only the marks: no card takes an item, and no Bambuddy-linked card
    is matched by a LAN start."""
    working = [(p, p.printer_id) for p in now.printers if _working(p) and p.printer_id is not None]
    if not working:
        return NOT_ASKED
    try:
        items = await client.queue(status="printing")
    except (ApiError, ValidationError, ValueError):
        logger.info("Bambuddy's printing queue unreadable; the strip shows no queue marks")
        return PrintingItems(queue_decides=frozenset(printer.id for printer, _ in working))
    on: dict[int, list[QueueItem]] = {}
    for item in items:
        if item.printer_id is not None:
            on.setdefault(item.printer_id, []).append(item)
    found: dict[str, QueueItem] = {}
    decides: set[str] = set()
    for printer, bambuddy_id in working:
        mine = on.get(bambuddy_id, [])
        if not mine:
            continue
        decides.add(printer.id)
        if len(mine) != 1:
            continue
        (item,) = mine
        if (
            None not in (item.archive_id, printer.archive_id)
            and item.archive_id != printer.archive_id
        ):
            continue
        found[printer.id] = item
    return PrintingItems(items=found, queue_decides=frozenset(decides))


def job_keys(now: PrintersNow, printing: PrintingItems) -> tuple[list[int], list[tuple[str, str]]]:
    """What `PrintLinkStore.jobs` is asked for the working cards (#3741): the queue item
    each one prints (`printing_items`), and, for a card whose job Bambuddy's queue does
    not decide, its registry id with its job name (a LAN start's ``subtask_name``)."""
    working = [printer for printer in now.printers if _working(printer)]
    queue_items = [printing.items[p.id].id for p in working if p.id in printing.items]
    starts = [
        (p.id, p.job_name)
        for p in working
        if p.id not in printing.queue_decides and p.job_name is not None
    ]
    return queue_items, starts


def with_scadbuddy_jobs(
    now: PrintersNow, matches: JobMatches, printing: PrintingItems
) -> PrintersNow:
    """``now`` with each working card's ScadBuddy job (#3741). A card whose job
    Bambuddy's queue decides (`PrintingItems.queue_decides`) is matched by its item's
    record alone, or not at all: a LAN start has no queue item, so Bambuddy's item is
    another job (its reprint of that print, for one) even under the same name. Any other
    card is matched by a run's LAN start of its job name on this printer."""

    def card(printer: PrinterNow) -> PrinterNow:
        if not _working(printer):
            return printer
        job: ScadBuddyJob | None = None
        item: QueueItem | None = None
        if printer.id in printing.queue_decides:
            item = printing.items.get(printer.id)
            if item is not None:
                job = matches.queue_items.get(item.id)
        elif printer.job_name is not None:
            job = matches.lan_starts.get((printer.id, printer.job_name))
        if job is None:
            return printer
        update: dict[str, Any] = {"scadbuddy": job}
        # #3742: the running plate's image (#8031) of the file the job prints, over
        # Bambuddy's cover: Bambuddy's image of its item's sliced file, else the sliced
        # file its LAN start recorded, else the output's (#8618).
        picture = bambuddy_item_picture(item, job.plate) if item is not None else None
        if (picture := picture or scadbuddy_picture(job, job.plate)) is not None:
            update["picture"] = picture
        return printer.model_copy(update=update)

    return PrintersNow(printers=[card(printer) for printer in now.printers])


def with_lan_runs(now: PrintersNow, runs: Mapping[str, LanRunControl]) -> PrintersNow:
    """``now`` with each printer's waiting native run (by registry id). A run waiting
    for a cleared plate (#4939) is the card's ``awaiting_plate_clear``, as Bambuddy's own
    flag is on its path, so the card says to clear it."""

    def card(printer: PrinterNow) -> PrinterNow:
        control = runs.get(printer.id)
        if control is None:
            return printer
        update: dict[str, Any] = {"lan_run": control}
        if control.awaiting_clear:
            update["awaiting_plate_clear"] = True
        return printer.model_copy(update=update)

    return PrintersNow(printers=[card(printer) for printer in now.printers])


def with_camera_live(now: PrintersNow, live: AbstractSet[str]) -> PrintersNow:
    """``now`` with ``camera_live`` set on each printer in ``live`` (by registry id)."""
    return PrintersNow(
        printers=[
            printer.model_copy(update={"camera_live": True}) if printer.id in live else printer
            for printer in now.printers
        ]
    )


def has_archive_page(version: str | None) -> bool:
    """Whether a Bambuddy reporting ``version`` has a page per archive,
    ``archives/:id`` (#3743). A version that does not parse, or none, has not: the
    archives page works on every Bambuddy."""
    if not version:
        return False
    try:
        parsed = Version(_DAILY.sub("", version.strip()))
    except InvalidVersion:
        return False
    return parsed >= FIRST_ARCHIVE_PAGE and parsed not in ARCHIVE_PAGE_UNKNOWN


def needs_archive_pages(now: PrintersNow) -> bool:
    """Whether any card links an archive in Bambuddy: only then is its version asked."""
    return any(printer.bambuddy_url and printer.archive_id for printer in now.printers)


def with_archive_pages(
    now: PrintersNow, client: BambuddyClient, version: str | None
) -> PrintersNow:
    """``now`` with each Bambuddy archive link moved to that archive's own page, when
    the Bambuddy reporting ``version`` has one (`has_archive_page`); else unchanged."""
    if not has_archive_page(version):
        return now

    def card(printer: PrinterNow) -> PrinterNow:
        if printer.bambuddy_url is None or printer.archive_id is None:
            return printer
        page = client.config.web_url(f"{ARCHIVES_PAGE}/{printer.archive_id}")
        return printer.model_copy(update={"bambuddy_url": page, "bambuddy_archive_page": True})

    return PrintersNow(printers=[card(printer) for printer in now.printers])


def _activity(status: PrinterStatus) -> Activity:
    if not status.connected:
        return "offline"
    return _ACTIVITY.get((status.state or "").upper(), "unknown")


def _hms(errors: list[HmsError]) -> list[HmsNote]:
    return [
        HmsNote(
            code=error.full_code or error.code,
            description=error.description,
            description_source="bambuddy" if error.description else None,
            severity=error.severity,
            severity_label=severity_word(error.severity),
            module=module_of(error.full_code or error.code),
        )
        for error in errors
    ]


def _with_texts(note: HmsNote, serial: str, texts: HmsTexts) -> HmsNote:
    if not texts.has_table(serial):
        return note
    entry = texts.lookup(serial, note.code)
    if entry is None:
        return note.model_copy(update={"table": True})
    if note.description or entry.text is None:
        return note.model_copy(update={"listed": True, "table": True})
    return note.model_copy(
        update={
            "listed": True,
            "table": True,
            "description": entry.text,
            "description_source": "bambu_studio",
        }
    )


def with_hms_texts(now: PrintersNow, serials: Mapping[str, str], texts: HmsTexts) -> PrintersNow:
    """#9457: each card's HMS codes with Bambu Studio's text for the printer's type where
    Bambuddy gave none. ``serials`` is each card's registry row's serial, by row id."""
    cards = []
    for card in now.printers:
        serial = serials.get(card.id)
        if serial is None or not card.hms:
            cards.append(card)
            continue
        hms = [_with_texts(note, serial, texts) for note in card.hms]
        cards.append(card.model_copy(update={"hms": hms}))
    return now.model_copy(update={"printers": cards})


def _card(row: PrinterRow, path: CardPath, status: PrinterStatus) -> PrinterNow:
    activity = _activity(status)
    working = activity in ("printing", "paused")
    return PrinterNow(
        id=row.id,
        path=path,
        printer_id=row.bambuddy_printer_id,
        name=status.name or row.name,
        activity=activity,
        state=status.state,
        job_name=(status.subtask_name or status.current_print) if working else None,
        progress=status.progress if working else None,
        layer=status.layer_num if working else None,
        total_layers=status.total_layers if working else None,
        remaining_minutes=status.remaining_time if working else None,
        hms=_hms(status.hms_errors),
        awaiting_plate_clear=status.awaiting_plate_clear,
    )


async def printer_now(
    client: BambuddyClient, links: PrintLinkStore, printer: Printer, row: PrinterRow
) -> PrinterNow:
    """One Bambuddy-linked printer's card; a failed status read is a card that says so,
    never a failed page."""
    try:
        status = await client.printer_status(printer.id)
    except ApiError as error:
        logger.info("printer status unreadable", extra={"printer_id": printer.id})
        return PrinterNow(
            id=row.id,
            path="bambuddy",
            printer_id=printer.id,
            name=printer.name,
            activity="unknown",
            awaiting_plate_clear=None,
            error=error.detail,
        )
    except (ValidationError, ValueError):
        # A shape the model cannot take, or a body that is not JSON at all
        # (``JSONDecodeError`` is a ``ValueError``), is this printer's card, not the
        # strip's 500.
        logger.warning("printer status malformed", extra={"printer_id": printer.id})
        return PrinterNow(
            id=row.id,
            path="bambuddy",
            printer_id=printer.id,
            name=printer.name,
            activity="unknown",
            awaiting_plate_clear=None,
            error="Bambuddy's status for this printer is in a shape ScadBuddy can't read.",
        )
    card = _card(row, "bambuddy", status.model_copy(update={"name": status.name or printer.name}))
    working = card.activity in ("printing", "paused")
    archive_id = status.current_archive_id if working else None
    linked = archive_id is not None and await links.linked(archive_id) is not None
    return card.model_copy(
        update={
            "archive_id": archive_id,
            "linked": linked,
            "picture": (
                printer_cover(printer.id, archive_id, card.job_name)
                if working and status.cover_url
                else None
            ),
            "bambuddy_url": (
                client.config.web_url(ARCHIVES_PAGE)
                if archive_id is not None and not linked
                else None
            ),
        }
    )


def lan_card(
    row: PrinterRow, report: tuple[dict[str, Any], datetime] | None, *, now: datetime
) -> PrinterNow:
    """A card from the printer's own LAN report (Task 6); offline when it has none."""
    if report is None:
        return PrinterNow(
            id=row.id,
            path="none",
            printer_id=row.bambuddy_printer_id,
            name=row.name,
            activity="offline",
        )
    data, seen_at = report
    status = status_from_report(
        row, LanReport(serial=row.serial, received_at=seen_at, print=data), now=now
    )
    return _card(row, "native", status)


Reports = dict[str, tuple[dict[str, Any], datetime]]


def _fresh(row: PrinterRow, latest: Reports, now: datetime) -> bool:
    """Whether the row's own LAN report answers for it (D4)."""
    report = latest.get(row.id)
    return row.lan_host is not None and report is not None and is_fresh(report[1], now)


def _unreachable(row: PrinterRow, error: str) -> PrinterNow:
    return PrinterNow(
        id=row.id,
        path="bambuddy",
        printer_id=row.bambuddy_printer_id,
        name=row.name,
        activity="unknown",
        awaiting_plate_clear=None,
        error=error,
    )


async def printers_now(
    client: BambuddyClient | None,
    links: PrintLinkStore,
    printers: PrinterStore,
    reports: PrinterReportStore,
    *,
    now: datetime,
    native: frozenset[str] = frozenset(),
    texts: HmsTexts | None = None,
) -> PrintersNow:
    """One card per registry printer (#3823). Every active Bambuddy printer first, in
    Bambuddy's order, each with its registry row (`ensure_bambuddy` makes one for a
    printer it has never seen, so the strip never loses one); then every other
    LAN-linked row, by name. Each card from the row's fresh LAN report, else Bambuddy's
    status, else offline. ``client`` is ``None`` when no Bambuddy is configured; a
    Bambuddy that fails to list its printers leaves every row it last listed as active
    a card that says so, or its LAN report (`PrinterRow.bambuddy_active`, recorded on
    each answer), so the outage hides what Bambuddy hid (#4186 re-review N4).

    ``native`` is the rows a run reaches over the LAN (`print_run.lan_printers`): each
    is its LAN report's card, never Bambuddy's status, even while that report is not
    fresh (#4551, plan 2026-10-18 D4). Only the Bambuddy-path printers ask Bambuddy:
    their status, and the listing, which is also how a printer the registry has not
    seen yet reaches the strip.

    With ``texts``, each card's HMS codes take Bambu Studio's text where Bambuddy gave
    none (`with_hms_texts`, #9457)."""
    active: list[Printer] = []
    unreachable: str | None = None
    if client is not None:
        try:
            active = [printer for printer in await client.printers() if printer.is_active]
        except ApiError as error:
            logger.info("Bambuddy's printers unreadable; the registry answers")
            unreachable = error.detail
    listed = frozenset(printer.id for printer in active)
    if unreachable is None and client is not None:
        await asyncio.to_thread(printers.mark_bambuddy_active, listed)
    rows = [
        await asyncio.to_thread(
            printers.ensure_bambuddy,
            printer.id,
            serial=printer.serial_number,
            name=printer.name,
            model=printer.model,
            listed=listed,
            by=BAMBUDDY_ACTOR,
        )
        for printer in active
    ]
    latest: Reports = await asyncio.to_thread(reports.all)

    async def card(printer: Printer, row: PrinterRow) -> PrinterNow:
        if row.id in native or _fresh(row, latest, now) or client is None:
            return lan_card(row, latest.get(row.id), now=now)
        return await printer_now(client, links, printer, row)

    cards = list(await asyncio.gather(*(card(p, r) for p, r in zip(active, rows, strict=True))))
    shown = {row.id for row in rows}
    serials = {row.id: row.serial for row in rows}
    for row in await asyncio.to_thread(printers.list):
        serials.setdefault(row.id, row.serial)
        if row.id in shown or row.kind != "physical":  # a VP is not hardware (#4747)
            continue
        bambuddy_down = (
            unreachable is not None and row.bambuddy_printer_id is not None and row.bambuddy_active
        )
        if bambuddy_down and row.id not in native and not _fresh(row, latest, now):
            cards.append(_unreachable(row, unreachable or ""))
        elif row.lan_host is not None:
            cards.append(lan_card(row, latest.get(row.id), now=now))
    if texts is None:
        return PrintersNow(printers=cards)
    return await asyncio.to_thread(with_hms_texts, PrintersNow(printers=cards), serials, texts)
