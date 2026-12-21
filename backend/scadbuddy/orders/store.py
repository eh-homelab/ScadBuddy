"""The orders rows (#4249, spec 2026-10-18 §3): plain CRUD per table over a small
autocommit pool of dict rows, as ``print_library/store.py`` is.

A write that must hold with others runs on the connection :meth:`OrderStore.transaction`
yields; the lifecycle (``lifecycle.py``) opens one, takes :meth:`lock_order` and
writes everything of a transition inside it. A method given no ``conn`` opens its own
short transaction. Rows are keyed by text uuids Postgres makes.
"""

from __future__ import annotations

import base64
import binascii
import contextvars
import logging
from collections.abc import Collection, Iterable, Iterator, Sequence
from contextlib import AbstractContextManager, contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from enum import Enum
from typing import Any, Final, NamedTuple, NoReturn
from uuid import UUID

import psycopg
from psycopg import Connection, errors, sql
from psycopg.rows import DictRow
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool
from pydantic import TypeAdapter, ValidationError

from scadbuddy.bambuddy.print_links import LanArchiveLink, record_lan_start_in
from scadbuddy.bambuddy.runs import PrintRun, lan_started_in
from scadbuddy.bambuddy.subject import PrintSubject
from scadbuddy.entities.refs import EntityRef
from scadbuddy.entities.registry import EntityStore
from scadbuddy.filament.prints import RunUse, run_uses, runs_uses
from scadbuddy.inventory.stock import PartsMoved, parts_moved, parts_moves
from scadbuddy.orders.models import (
    IMPORT_STUCK,
    Actor,
    Address,
    AddressInput,
    AddressSnapshot,
    Approval,
    ArchiveCopyMedia,
    Attachment,
    AttachmentKind,
    AttachmentRole,
    Charge,
    ChargeInput,
    ColourSlot,
    ColourSource,
    Contact,
    ContactInput,
    CostEntry,
    CostEntryInput,
    CostSource,
    Customer,
    Filament,
    FilamentEffect,
    FilamentInput,
    FilamentPatch,
    Fulfilment,
    FulfilmentPurpose,
    ItemKind,
    ItemStatus,
    LibraryFileRef,
    MachineRateBreakdown,
    ModelRequestColours,
    Money,
    Order,
    OrderEvent,
    OrderFilter,
    OrderItem,
    OrderItemSource,
    OrderProject,
    OrderStatus,
    Outcome,
    PartsSettling,
    Payment,
    PaymentDetails,
    PurchaseCostKind,
    PurchaseSource,
    PurchaseStatus,
    Quote,
    QuoteLine,
    QuoteSource,
    Reference,
    RequotePrice,
    Revision,
    RevisionAnswer,
    Shipment,
    ShipmentItem,
    TimeEntry,
    TimeEntryInput,
)
from scadbuddy.orders.numbers import next_number
from scadbuddy.printers.lan_models import LanStarted

Conn = Connection[DictRow]
Pool = ConnectionPool[Conn]

#: Whether the transaction running in this context queued storefront mail (#5283,
#: `orders/storefront/mail.py` `queue_mail`), so its commit kicks the sender. It stays set
#: until the lifecycle's after-commit tell reads it (`Lifecycle._told`), however many
#: order locks the transaction takes; a top-level transaction that rolls back clears it.
MAIL_QUEUED: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "storefront_mail_queued", default=False
)


@dataclass
class CostRows:
    """:meth:`OrderStore.cost_rows`: the orders, and their rows keyed by order id (items,
    entries, charges, the shipments' summed cost) or item id (quotes, attempts)."""

    orders: dict[str, Order]
    items: dict[str, list[OrderItem]] = field(default_factory=dict)
    quotes: dict[str, list[Quote]] = field(default_factory=dict)
    fulfilments: dict[str, list[Fulfilment]] = field(default_factory=dict)
    time_entries: dict[str, list[TimeEntry]] = field(default_factory=dict)
    cost_entries: dict[str, list[CostEntry]] = field(default_factory=dict)
    shipping_minor: dict[str, int] = field(default_factory=dict)
    charges: dict[str, list[Charge]] = field(default_factory=dict)
    #: Each order item's parts (#7067), from its `use` and `return` moves: the known-cost
    #: ones' ``-sum(amount_minor)``, whether a use not given back is of unknown cost, and
    #: whether any use is not given back.
    parts: dict[str, PartsMoved] = field(default_factory=dict)


class UnsetType(Enum):
    UNSET = 0


#: "Not given" for an update, as against ``None`` (clear it).
UNSET = UnsetType.UNSET


class OrderNotFoundError(LookupError):
    def __init__(self, order_id: str) -> None:
        super().__init__(f"no order {order_id}")
        self.order_id = order_id


class RowNotOwnedError(LookupError):
    """A body named a contact or address ``id`` that is not this customer's (Ruling 11):
    the routes answer 422 on it."""

    def __init__(self, table: str, row_id: str, customer_id: str) -> None:
        super().__init__(f"{table} {row_id} is not a row of customer {customer_id}")
        self.table = table
        self.row_id = row_id
        self.customer_id = customer_id


logger = logging.getLogger(__name__)

#: A run's ``result.lan``, as `OrderStore.lan_record` reads it.
_LAN_STARTS = TypeAdapter(list[LanStarted])


@dataclass(frozen=True)
class LanRecord:
    """What ScadBuddy itself recorded of a LAN run (#8282, `OrderStore.lan_record`)."""

    #: Each plate the printer took, in the order the run started them.
    starts: list[LanStarted]
    #: When the run's follow read its print settled; ``None`` until then.
    settled_at: datetime | None
    #: What the starts booked in the filament ledger, one per start and slot.
    uses: list[RunUse]
    #: How the run's follow read the print end (``print_outcomes.outcome``:
    #: ``finished``, ``failed``, ``cancelled`` or ``unknown``); ``None`` until then.
    outcome: str | None = None


class ArchiveCopyExistsError(ValueError):
    """The subject has a copy of that archive's medium under that name already
    (``entity_attachments_archive_copy``, #7231): a race lost to another copy."""


class FilamentExistsError(ValueError):
    """A filament record with the same identity (material, subtype, brand and colour,
    upper-cased, #4250 Ruling 4, and alpha, #6261) is there already: the routes answer 409
    naming it."""

    def __init__(self, existing_id: str) -> None:
        super().__init__("a filament with that material, subtype, brand and colour exists")
        self.existing_id = existing_id


_CUSTOMER = (
    "id, display_name, company, notes, tags, created_at, updated_at, archived_at, merged_into"
)
_FILAMENT = (
    "id, material, subtype, brand, colour_name, colour, cost_per_kg, density_g_cm3,"
    " density_profile, alpha, extra_colours, effect, colour_source, cost_source, archived_at,"
    " created_at,"
    " updated_at, (spool_colour IS NOT NULL OR cardinality(spool_ids) > 0) AS spool_linked"
)
#: What a filament's colour is, as a person or the spool import sets it (#6209).
_LOOK = ("colour", "alpha", "extra_colours", "effect")
_CONTACT = 'id, kind, value, label, "primary", position'
_ADDRESS = (
    "id, label, recipient, lines, locality, region, postal_code, country, phone,"
    " default_shipping, default_billing, position"
)
_ORDER = (
    "id, number, customer_id, status, currency, on_hold, shipping_address_id,"
    " billing_address_id, shipping_address, billing_address, notes, due_at, accepted_at,"
    " closed_at, cancelled_at, created_at, updated_at, created_by, deposit_minor,"
    " deposit_waived_reason, balance_waived_reason, source, submitted_at,"
    " storefront_visitor_id"
)
#: The draft sweep's guard (#5282): ``{order}`` has no time or cost entry, which the
#: cart's delete would cascade away.
_NO_ENTRIES = (
    "NOT EXISTS (SELECT 1 FROM order_time_entries t WHERE t.order_id = {order})"
    " AND NOT EXISTS (SELECT 1 FROM order_cost_entries c WHERE c.order_id = {order})"
)


class QuoteBasis(NamedTuple):
    """What a slice quote was recorded against: the quote that was accepted when a
    settings re-quote (#9091) was recorded (also on the API's `Quote` as
    `requotes_quote_id`), None for any other quote, and a library file item's file when
    the quote was recorded (kept off the API's `Quote`), None for other items."""

    requotes_quote_id: str | None
    library_file_id: int | None


class ArchiveOrigin(NamedTuple):
    """What printed a Bambuddy archive (#4777): an output, or a library file."""

    output_id: str | None
    library_file_id: int | None


_ITEM = (
    "id, order_id, position, status, quantity, title, notes, kind, requires_printing, sku,"
    " slug, commit, inputs, libraries, template_name, render_key, colours, output_id,"
    " delivered_attachment_id, current_revision_id, approval, created_at, updated_at,"
    " revised_after_acceptance, library_file_id, library_filename, library_source,"
    " origin_archive_ids, library_sha256, library_copy_key, parts_workflow_id"
)
_REVISION = (
    "id, item_id, number, slug, commit, inputs, libraries, template_name, render_key, colours,"
    " note, created_at, created_by, sent_at, answer, answer_note, answered_at, answered_by"
)
_QUOTE = (
    "id, order_item_id, created_at, source, accepted, sliced_sha256, sliced_blob_key, plates,"
    " lines, unit_cost_minor, unit_price_minor, quantity, total_minor, created_by, revision_id,"
    " part_settings, printer, machine_rate_breakdown, choices, filament_plan, requotes_quote_id,"
    " price_policy, absorbed_minor"
)
_FULFILMENT = (
    "id, order_item_id, attempt, quantity, outcome, failure_reason, started_at, finished_at,"
    " notes, accepted_at, created_by, created_at, print_run_id, sliced_sha256, sliced_blob_key,"
    " printer, copies, print_request_id, printer_serial, printer_name, bambuddy_printer_id,"
    " archive_ids, actual_seconds, actual_grams, purpose, revision_id, media_checked_at"
)
_SHIPMENT = (
    "id, order_id, carrier, service, tracking, shipped_at, address, cost_minor, notes, created_at"
)
_CHARGE = (
    "id, order_id, kind, label, amount_minor, position, auto, shipping_option_id, purchase_link_id"
)
#: The charge kinds only the lifecycle writes (#6133): a replace of the typed charges
#: keeps their rows and never writes one.
LIFECYCLE_CHARGES: frozenset[str] = frozenset({"purchase", "handling"})
#: How long after a print an archive can still gain a timelapse, and how long after its
#: recording ends the built-in flows may take to start the recording's own (spec
#: 2026-11-05 §4.4, #10626). `archives.FRESH` is this value.
RECORDING_FRESH = timedelta(hours=1)
#: How long a recording that never ended still counts as open (#10640): longer than any
#: print, and shorter than the media sweep's window (`archives.SWEEP_DAYS`), so the sweep
#: reads the attempt again once a recorder that never closed one is past it.
OPEN_RECORDING_MAX = timedelta(days=7)
#: The print recording ``r`` makes the attempt's timelapse (#7331, #10626): one is made,
#: pending or running, or no run has started while the recording is open (started less
#: than `OPEN_RECORDING_MAX` ago) or ended less than `RECORDING_FRESH` ago, the time the
#: built-in flows take to start one. A failed run, no run `RECORDING_FRESH` after the end,
#: a recording open past `OPEN_RECORDING_MAX` and a deleted recording leave it to the
#: archives, unless the attempt holds a copy of the recording's (`recording_copy`); the
#: media sweep reads the attempt again after that.
RECORDING_TIMELAPSE = (
    "r.deleted_at IS NULL AND (r.timelapse_status IN ('pending', 'running', 'done')"
    " OR (r.timelapse_status = 'none'"
    " AND ((r.ended_at IS NULL AND r.started_at > now() - interval"
    f" '{int(OPEN_RECORDING_MAX.total_seconds())} seconds')"
    f" OR r.ended_at > now() - interval '{int(RECORDING_FRESH.total_seconds())} seconds')))"
)


def recording_copy(subject: str) -> str:
    """SQL: the attachment subject ``subject`` (an SQL expression) holds a copy of a print
    recording's timelapse (#10671): `camera/timelapse_attach.py` `attach_on` writes it with
    role ``timelapse``, no archive, and the author `TIMELAPSE_ACTOR`. That attempt has its
    timelapse, also once its recording stops making one, so it takes none from its
    archives."""
    return (
        "EXISTS (SELECT 1 FROM entity_attachments e"
        f" WHERE e.subject = {subject} AND e.role = 'timelapse' AND e.archive_id IS NULL"
        ' AND e.created_by @> \'{"kind": "provider", "principal": "camera_timelapse"}\')'
    )


#: `recording_copy` of the attempt ``f`` of the media sweep's query.
ATTEMPT_COPY = recording_copy("'order_item_fulfilment:' || f.id")
#: The label of the order's one ``handling`` charge (spec 2026-11-13 §10.3).
HANDLING_LABEL = "Handling for bought items"
_PURCHASE = (
    "s.id, s.order_id, s.item_id, s.url, s.note, s.status, s.cost_entry_id, s.charge_id,"
    " s.shop_note, c.amount_minor, e.kind AS cost_kind, s.invoice_line_id::text"
    " FROM order_item_sources s"
    " LEFT JOIN order_charges c ON c.id = s.charge_id"
    " LEFT JOIN order_cost_entries e ON e.id = s.cost_entry_id"
)
#: A request source as the back office reads it (#6133 PR 4); its first parameter is
#: `IMPORT_STUCK`, then the WHERE clause's.
_ITEM_SOURCE = (
    "s.id, s.order_id, s.item_id, s.position, s.kind, s.purpose, s.filename, s.size,"
    " s.media_type, s.url, s.link_type, s.canonical, s.note, s.check_status, s.check_reason,"
    " s.facts, s.sha256, s.preview_key IS NOT NULL AS has_preview,"
    " (u.frozen_key IS NOT NULL) AS staged, s.status, s.status_reason,"
    " coalesce(s.status_reason = %s, false) AS import_stuck, s.library_file_id,"
    " s.result_item_id, s.shop_note, CASE WHEN s.status = 'recorded' THEN c.amount_minor END"
    " AS amount_minor, CASE WHEN s.status = 'recorded' THEN e.kind END AS cost_kind"
    " FROM order_item_sources s"
    " LEFT JOIN storefront_uploads u ON u.id = s.upload_id"
    " LEFT JOIN order_charges c ON c.id = s.charge_id"
    " LEFT JOIN order_cost_entries e ON e.id = s.cost_entry_id"
)
_PAYMENT = (
    "id, order_id, amount_minor, method, reference, received_at, notes, created_at,"
    " provider, payment_request_id, provider_details"
)
_EVENT = "id, order_id, at, by, kind, detail"
_TIME_ENTRY = (
    "id, order_id, order_item_id, kind, minutes, rate_minor_per_hour, note, started_at,"
    " source, created_by, created_at"
)
_COST_ENTRY = (
    "id, order_id, order_item_id, kind, amount_minor, note, source, created_by, created_at"
)
_ATTACHMENT = (
    "id, order_id, subject, kind, role, filename, media_type, size_bytes, sha256, blob_key,"
    " caption, created_at, created_by, attempt_item_id, fulfilment_id, archive_id, archive_media"
)

#: The status timestamps `set_order_status` stamps (§3.2).
_STATUS_STAMPS: dict[str, str] = {
    "accepted": "accepted_at",
    "closed": "closed_at",
    "cancelled": "cancelled_at",
}


#: When an order was placed (#7722): a storefront order when it was submitted, since its
#: row was made when the visitor's cart opened; any other when it was made. The list sorts,
#: pages and filters by it, on the index `orders_placed`.
PLACED: Final = "COALESCE(o.submitted_at, o.created_at)"


def _details_json(details: PaymentDetails | None) -> str | None:
    """A payment's details as the JSON its column merges: only the fields known, so a merge
    never empties one; None when there is nothing to keep."""
    if details is None:
        return None
    found = details.model_dump_json(exclude_none=True)
    return None if found == "{}" else found


def placed_at(order: Order) -> datetime:
    """`PLACED` of ``order``: its list position's time."""
    return order.submitted_at or order.created_at


def encode_cursor(at: datetime, order_id: str) -> str:
    """As ``activity/index.py`` encodes one: the position of the page's last row."""
    return base64.urlsafe_b64encode(f"{at.isoformat()}|{order_id}".encode()).decode()


def decode_cursor(cursor: str) -> tuple[datetime, str]:
    """The position :func:`encode_cursor` wrote; ``ValueError`` for anything else."""
    try:
        raw = base64.urlsafe_b64decode(cursor.encode()).decode()
    except (binascii.Error, UnicodeError) as error:
        raise ValueError("not a cursor") from error
    created, sep, order_id = raw.partition("|")
    if not sep or not order_id or "\x00" in order_id:
        raise ValueError("not a cursor")
    try:
        at = datetime.fromisoformat(created)
    except ValueError as error:
        raise ValueError("not a cursor") from error
    if at.tzinfo is None:
        raise ValueError("not a cursor")
    return at, order_id


def _item_of(row: DictRow) -> OrderItem:
    return OrderItem(
        id=row["id"],
        order_id=row["order_id"],
        position=row["position"],
        status=row["status"],
        quantity=row["quantity"],
        title=row["title"],
        notes=row["notes"],
        kind=row["kind"],
        requires_printing=row["requires_printing"],
        sku=row["sku"],
        # The table's check keeps the reference columns whole or all null (#4954).
        reference=None
        if row["slug"] is None
        else Reference(
            slug=row["slug"],
            commit=row["commit"],
            inputs=row["inputs"],
            libraries=row["libraries"],
            template_name=row["template_name"],
            render_key=row["render_key"],
        ),
        # The table's check keeps these whole on a `library_file` item, null elsewhere.
        library_file=None
        if row["library_file_id"] is None
        else LibraryFileRef(
            id=row["library_file_id"],
            filename=row["library_filename"],
            library=row["library_source"],
            sha256=row["library_sha256"],
            copy_key=row["library_copy_key"],
        ),
        colours=row["colours"],
        output_id=row["output_id"],
        delivered_attachment_id=row["delivered_attachment_id"],
        current_revision_id=row["current_revision_id"],
        approval=row["approval"],
        revised_after_acceptance=row["revised_after_acceptance"],
        origin_archive_ids=row["origin_archive_ids"],
        parts_settling=None
        if row["parts_workflow_id"] is None
        else PartsSettling(workflow_id=row["parts_workflow_id"]),
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


def _revision_of(row: DictRow) -> Revision:
    return Revision(
        id=row["id"],
        item_id=row["item_id"],
        number=row["number"],
        reference=Reference(
            slug=row["slug"],
            commit=row["commit"],
            inputs=row["inputs"],
            libraries=row["libraries"],
            template_name=row["template_name"],
            render_key=row["render_key"],
        ),
        colours=row["colours"],
        note=row["note"],
        created_at=row["created_at"],
        created_by=row["created_by"],
        sent_at=row["sent_at"],
        answer=row["answer"],
        answer_note=row["answer_note"],
        answered_at=row["answered_at"],
        answered_by=row["answered_by"],
    )


#: The ``blob_refs`` holder kind of a storefront line's held copy of its listing's file
#: (#6710 §10.1), by item id.
ORDER_ITEM_HOLDER = "order_item"
#: The ``blob_refs`` holder kind of an attachment's file (§6.2's ``attachment:<id>``),
#: written and removed with the attachment's row, in its transaction.
ATTACHMENT_HOLDER = "attachment"


#: How long a project ensure waits for another one of the same order (§8.1): longer
#: than the creates that one makes may take (``orders/projects.py``).
PROJECT_LOCK_TIMEOUT_MS = 120_000
#: As the row pool's (``orders/component.py`` ``CONNECT_TIMEOUT``).
PROJECT_LOCK_CONNECT_TIMEOUT = 5
#: The advisory lock key of :meth:`OrderStore.restore_lock`.
RESTORE_LOCK_KEY = "storefront_held_restore"


def item_subject(item_id: str) -> str:
    """An item's attachment subject (§6.2)."""
    return f"order_item:{item_id}"


def order_subject(order_id: str) -> str:
    """An order's own attachment subject (§6.2)."""
    return f"order:{order_id}"


def fulfilment_subject(fulfilment_id: str) -> str:
    """A fulfilment attempt's attachment subject (§6.2, #4251)."""
    return f"order_item_fulfilment:{fulfilment_id}"


def revision_subject(revision_id: str) -> str:
    """A design revision's attachment subject (storefront spec §4)."""
    return f"order_item_revision:{revision_id}"


def quote_file_keys(quote: Quote) -> set[str]:
    """The blob keys a quote names: every plate's ``blob_key`` and its
    ``sliced_blob_key`` (what its holds keep, §3.4)."""
    keys = {plate.get("blob_key") for plate in quote.plates} | {quote.sliced_blob_key}
    return {key for key in keys if isinstance(key, str) and key}


def _project_of(row: DictRow) -> OrderProject:
    kind, _, subject_id = str(row["subject"]).partition(":")
    return OrderProject(
        subject=row["subject"],
        project_id=row["project_id"],
        item_id=subject_id if kind == "order_item" else None,
    )


def _attachment_of(row: DictRow) -> tuple[Attachment, str]:
    """The attachment and its blob key, which no wire shape carries."""
    subject: str = row["subject"]
    kind, _, subject_id = subject.partition(":")
    attempt = kind == "order_item_fulfilment"
    revision = kind == "order_item_revision"
    return (
        Attachment(
            id=row["id"],
            order_id=row["order_id"],
            subject=subject,
            item_id=subject_id if kind == "order_item" else row["attempt_item_id"],
            fulfilment_id=subject_id if attempt else row["fulfilment_id"],
            revision_id=subject_id if revision else None,
            kind=row["kind"],
            role=row["role"],
            filename=row["filename"],
            media_type=row["media_type"],
            size_bytes=row["size_bytes"],
            sha256=row["sha256"],
            caption=row["caption"],
            created_at=row["created_at"],
            created_by=row["created_by"],
            archive_id=row["archive_id"],
            archive_media=row["archive_media"],
        ),
        row["blob_key"],
    )


def _decimal_text(value: Decimal | None) -> str | None:
    """A ``numeric`` as the shortest decimal string that is the same number: ``25.5000``
    reads ``25.5``, and ``0E-4`` reads ``0``."""
    if value is None:
        return None
    text = format(value.normalize(), "f")
    return text


def _filament_of(row: DictRow) -> Filament:
    return Filament.model_validate(
        {
            **row,
            "cost_per_kg": _decimal_text(row["cost_per_kg"]),
            "density_g_cm3": _decimal_text(row["density_g_cm3"]),
        }
    )


def _dump(value: Any) -> Any:
    """A model (or list of them) as the JSON its column holds."""
    if value is None:
        return None
    if isinstance(value, list):
        return [_dump(one) for one in value]
    if hasattr(value, "model_dump"):
        return value.model_dump(mode="json")
    return value


@dataclass(frozen=True)
class ImportRecord:
    """A record of the book as the spool import matches it to its spools (#6209)."""

    id: str
    material: str
    subtype: str | None
    brand: str | None
    colour: str
    alpha: int
    extra_colours: list[str]
    effect: FilamentEffect | None
    colour_source: ColourSource
    #: The spools' ``#RRGGBBAA`` (an old ``#RRGGBB`` takes the record's alpha,
    #: `spools.link_rgba`) and SB
    #: numbers at the last import; ``None`` and empty before one.
    spool_colour: str | None
    spool_ids: list[int]
    #: The record's cost, which `spool_import.book_costs` sends Go as the group's ``keep``.
    cost_per_kg: Decimal


@dataclass(frozen=True)
class ImportType:
    """An unarchived spool type as the spool import links and prices it (#9301): its
    identity (material, subtype and brand names, ``#RRGGBBAA``), look and cost, and the
    book row it names. ``effect_keys`` are its effect's name keys, canonical first. ``key``
    is the identity as `existing_filament` compares it: each value through Postgres
    ``upper()``, a missing name as ``''``, never trimmed."""

    id: UUID
    number: int
    material: str
    subtype: str | None
    brand: str | None
    colour_name: str | None
    rgba: str
    extra_colours: list[str]
    effect_keys: list[str]
    cost_per_kg: Decimal | None
    filament_id: str | None
    key: tuple[str, str, str, str]


@dataclass(frozen=True)
class SpoolLink:
    """A record's link to its spools at the last spool import (#6209): their ``#RRGGBBAA``
    (``None`` before one; an old ``#RRGGBB`` takes the record's alpha) and SB spool
    numbers."""

    spool_colour: str | None
    spool_ids: frozenset[int]


class OrderStore:
    def __init__(self, pool: Pool) -> None:
        self._pool = pool
        self._entities = EntityStore(pool)

    # -- connections ------------------------------------------------------------------

    @contextmanager
    def transaction(self, conn: Conn | None = None) -> Iterator[Conn]:
        """A connection inside one transaction: what a transition writes everything on.
        With ``conn``, a savepoint in the caller's transaction on it, which commits only
        with that transaction."""
        if conn is not None:
            with conn.transaction():
                yield conn
            return
        try:
            with self._pool.connection() as own, own.transaction():
                yield own
        except BaseException:
            # The mail it queued is gone with it: nothing to kick.
            MAIL_QUEUED.set(False)
            raise

    @contextmanager
    def _write(self, conn: Conn | None) -> Iterator[Conn]:
        """``conn`` as given (the caller's transaction holds), else a short one."""
        if conn is not None:
            yield conn
            return
        with self.transaction() as own:
            yield own

    @contextmanager
    def _read(self, conn: Conn | None) -> Iterator[Conn]:
        if conn is not None:
            yield conn
            return
        with self._pool.connection() as own:
            yield own

    # -- customers (§3.1) -------------------------------------------------------------

    def _customer_of(self, conn: Conn, row: DictRow) -> Customer:
        contacts = conn.execute(
            f"SELECT {_CONTACT} FROM customer_contacts WHERE customer_id = %s ORDER BY position",
            (row["id"],),
        ).fetchall()
        addresses = conn.execute(
            f"SELECT {_ADDRESS} FROM customer_addresses WHERE customer_id = %s ORDER BY position",
            (row["id"],),
        ).fetchall()
        return Customer(
            **row,
            contacts=[Contact.model_validate(c) for c in contacts],
            addresses=[Address.model_validate(a) for a in addresses],
        )

    def insert_customer(
        self,
        *,
        display_name: str,
        company: str | None,
        notes: str,
        tags: Sequence[str],
        contacts: Sequence[ContactInput],
        addresses: Sequence[AddressInput],
        conn: Conn | None = None,
    ) -> Customer:
        with self._write(conn) as c:
            row = c.execute(
                "INSERT INTO customers (display_name, company, notes, tags)"
                f" VALUES (%s, %s, %s, %s) RETURNING {_CUSTOMER}",
                (display_name, company, notes, list(tags)),
            ).fetchone()
            assert row is not None
            self.replace_contacts(c, row["id"], contacts)
            self.replace_addresses(c, row["id"], addresses)
            return self._customer_of(c, row)

    def update_customer(
        self,
        customer_id: str,
        *,
        display_name: str | UnsetType = UNSET,
        company: str | UnsetType | None = UNSET,
        notes: str | UnsetType = UNSET,
        tags: Sequence[str] | UnsetType = UNSET,
        conn: Conn | None = None,
    ) -> Customer | None:
        fields = {
            "display_name": display_name,
            "company": company,
            "notes": notes,
            "tags": list(tags) if isinstance(tags, Sequence) else tags,
        }
        with self._write(conn) as c:
            row = _update(c, "customers", customer_id, fields, _CUSTOMER)
            return None if row is None else self._customer_of(c, row)

    def archive_customer(self, customer_id: str, *, conn: Conn | None = None) -> Customer | None:
        with self._write(conn) as c:
            row = c.execute(
                "UPDATE customers SET archived_at = COALESCE(archived_at, now()),"
                " updated_at = now()"
                f" WHERE id = %s RETURNING {_CUSTOMER}",
                (customer_id,),
            ).fetchone()
            return None if row is None else self._customer_of(c, row)

    def unarchive_customer(self, customer_id: str, *, conn: Conn | None = None) -> Customer | None:
        """Back in the pickers: ``archived_at`` and ``merged_into`` cleared (a customer
        never archived is returned as is)."""
        with self._write(conn) as c:
            row = c.execute(
                "UPDATE customers SET archived_at = NULL, merged_into = NULL, updated_at = now()"
                f" WHERE id = %s RETURNING {_CUSTOMER}",
                (customer_id,),
            ).fetchone()
            return None if row is None else self._customer_of(c, row)

    def customer(
        self,
        customer_id: str,
        *,
        conn: Conn | None = None,
        share: bool = False,
        lock: bool = False,
    ) -> Customer | None:
        """``share`` takes the row's share lock (``FOR SHARE``, so ``conn`` must be in
        a transaction): a writer that would archive it waits for this transaction.
        ``lock`` takes its update lock (``FOR UPDATE``), which writes nothing."""
        mode = " FOR UPDATE" if lock else " FOR SHARE" if share else ""
        with self._read(conn) as c:
            row = c.execute(
                f"SELECT {_CUSTOMER} FROM customers WHERE id = %s" + mode, (customer_id,)
            ).fetchone()
            return None if row is None else self._customer_of(c, row)

    def customers(
        self, *, q: str | None = None, include_archived: bool = False, limit: int = 100
    ) -> list[Customer]:
        """By name; ``q`` matches the name, the company and any contact's value."""
        where: list[sql.Composable] = []
        params: list[Any] = []
        if not include_archived:
            where.append(sql.SQL("archived_at IS NULL"))
        if q:
            where.append(
                sql.SQL(
                    "(display_name ILIKE %s OR company ILIKE %s OR EXISTS (SELECT 1 FROM"
                    " customer_contacts k WHERE k.customer_id = customers.id AND k.value ILIKE %s))"
                )
            )
            like = f"%{_escape_like(q)}%"
            params += [like, like, like]
        query = sql.SQL("SELECT {} FROM customers{} ORDER BY display_name, id LIMIT %s").format(
            sql.SQL(_CUSTOMER),
            sql.SQL(" WHERE ") + sql.SQL(" AND ").join(where) if where else sql.SQL(""),
        )
        with self._pool.connection() as c:
            rows = c.execute(query, [*params, limit]).fetchall()
            return [self._customer_of(c, row) for row in rows]

    def replace_contacts(
        self, conn: Conn, customer_id: str, contacts: Sequence[ContactInput]
    ) -> list[Contact]:
        """Ruling 11: a row the body names by ``id`` is updated in place, one without is
        inserted, and the rest are deleted. An ``id`` of another customer's row raises
        :class:`RowNotOwnedError`.

        The rows the body drops go first, and every primary is cleared before the body's
        rows are written: `customer_contacts_primary` is a partial unique index checked
        per row as each statement runs, not deferrable (as `accept_quote`), so writing in
        the body's order would refuse a body that replaces the primary email, or that
        lists the new primary before the old one, as a second primary."""
        named = [contact.id for contact in contacts if contact.id is not None]
        conn.execute(
            "DELETE FROM customer_contacts WHERE customer_id = %s AND NOT (id = ANY(%s))",
            (customer_id, named),
        )
        conn.execute(
            'UPDATE customer_contacts SET "primary" = false WHERE customer_id = %s AND "primary"',
            (customer_id,),
        )
        for position, contact in enumerate(contacts):
            if contact.id is None:
                row = conn.execute(
                    "INSERT INTO customer_contacts"
                    ' (customer_id, kind, value, label, "primary", position)'
                    " VALUES (%s, %s, %s, %s, %s, %s) RETURNING id",
                    (
                        customer_id,
                        contact.kind,
                        contact.value,
                        contact.label,
                        contact.primary,
                        position,
                    ),
                ).fetchone()
            else:
                row = conn.execute(
                    "UPDATE customer_contacts SET kind = %s, value = %s, label = %s,"
                    ' "primary" = %s,'
                    " position = %s WHERE id = %s AND customer_id = %s RETURNING id",
                    (
                        contact.kind,
                        contact.value,
                        contact.label,
                        contact.primary,
                        position,
                        contact.id,
                        customer_id,
                    ),
                ).fetchone()
                if row is None:
                    raise RowNotOwnedError("contact", contact.id, customer_id)
            assert row is not None
        conn.execute("UPDATE customers SET updated_at = now() WHERE id = %s", (customer_id,))
        rows = conn.execute(
            f"SELECT {_CONTACT} FROM customer_contacts WHERE customer_id = %s ORDER BY position",
            (customer_id,),
        ).fetchall()
        return [Contact.model_validate(r) for r in rows]

    def replace_addresses(
        self, conn: Conn, customer_id: str, addresses: Sequence[AddressInput]
    ) -> list[Address]:
        """As :meth:`replace_contacts`. An address an open order points at keeps its id
        while the body carries it; one the body drops is deleted and the order's pointer
        clears (``ON DELETE SET NULL``)."""
        kept: list[str] = []
        for position, address in enumerate(addresses):
            values = (
                address.label,
                address.recipient,
                list(address.lines),
                address.locality,
                address.region,
                address.postal_code,
                address.country,
                address.phone,
                address.default_shipping,
                address.default_billing,
                position,
            )
            if address.id is None:
                row = conn.execute(
                    "INSERT INTO customer_addresses (customer_id, label, recipient, lines,"
                    " locality, region, postal_code, country, phone, default_shipping,"
                    " default_billing, position)"
                    " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING id",
                    (customer_id, *values),
                ).fetchone()
            else:
                row = conn.execute(
                    "UPDATE customer_addresses SET label = %s, recipient = %s, lines = %s,"
                    " locality = %s, region = %s, postal_code = %s, country = %s, phone = %s,"
                    " default_shipping = %s, default_billing = %s, position = %s"
                    " WHERE id = %s AND customer_id = %s RETURNING id",
                    (*values, address.id, customer_id),
                ).fetchone()
                if row is None:
                    raise RowNotOwnedError("address", address.id, customer_id)
            assert row is not None
            kept.append(row["id"])
        conn.execute(
            "DELETE FROM customer_addresses WHERE customer_id = %s AND NOT (id = ANY(%s))",
            (customer_id, kept),
        )
        conn.execute("UPDATE customers SET updated_at = now() WHERE id = %s", (customer_id,))
        rows = conn.execute(
            f"SELECT {_ADDRESS} FROM customer_addresses WHERE customer_id = %s ORDER BY position",
            (customer_id,),
        ).fetchall()
        return [Address.model_validate(r) for r in rows]

    def address(self, address_id: str, *, conn: Conn | None = None) -> tuple[str, Address] | None:
        """An address row with its customer's id, for the checks an order's pointer needs."""
        with self._read(conn) as c:
            row = c.execute(
                f"SELECT customer_id, {_ADDRESS} FROM customer_addresses WHERE id = %s",
                (address_id,),
            ).fetchone()
        if row is None:
            return None
        customer_id = row.pop("customer_id")
        return customer_id, Address.model_validate(row)

    def add_address(self, conn: Conn, customer_id: str, address: AddressInput) -> Address:
        """``address`` appended to the customer's addresses, the others kept as they are."""
        row = conn.execute(
            "INSERT INTO customer_addresses (customer_id, label, recipient, lines, locality,"
            " region, postal_code, country, phone, default_shipping, default_billing, position)"
            " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, (SELECT COALESCE(MAX(position)"
            " + 1, 0) FROM customer_addresses WHERE customer_id = %s))"
            f" RETURNING {_ADDRESS}",
            (
                customer_id,
                address.label,
                address.recipient,
                list(address.lines),
                address.locality,
                address.region,
                address.postal_code,
                address.country,
                address.phone,
                address.default_shipping,
                address.default_billing,
                customer_id,
            ),
        ).fetchone()
        assert row is not None
        conn.execute("UPDATE customers SET updated_at = now() WHERE id = %s", (customer_id,))
        return Address.model_validate(row)

    # -- the price book's filaments (§5.1, #4250) -------------------------------------

    def existing_filament(
        self,
        conn: Conn,
        material: str,
        subtype: str | None,
        brand: str | None,
        colour: str,
        alpha: int | None = None,
    ) -> str | None:
        """The record in the book of this identity (#6261: it holds the alpha); with no
        ``alpha``, the most opaque record of the other four."""
        row = conn.execute(
            "SELECT id FROM filaments WHERE upper(material) = upper(%s)"
            " AND upper(coalesce(subtype, '')) = upper(coalesce(%s, ''))"
            " AND upper(coalesce(brand, '')) = upper(coalesce(%s, ''))"
            " AND upper(colour) = upper(%s) AND (%s::smallint IS NULL OR alpha = %s)"
            " AND archived_at IS NULL ORDER BY alpha DESC, id LIMIT 1",
            (material, subtype, brand, colour, alpha, alpha),
        ).fetchone()
        return None if row is None else str(row["id"])

    def insert_filament(
        self,
        body: FilamentInput,
        *,
        conn: Conn | None = None,
        density_profile: str | None = None,
        colour_source: ColourSource = "manual",
        cost_source: CostSource = "manual",
        spool_colour: str | None = None,
        spool_ids: Sequence[int] = (),
    ) -> Filament:
        """A new record; :class:`FilamentExistsError` for an identity a record in the book
        holds (an archived one frees its identity: the index is partial).
        ``density_profile`` names the slicer preset its density was read from (#6136).
        ``colour_source`` says who set its colour and ``cost_source`` who set its cost
        (#9301), and ``spool_colour`` and ``spool_ids`` link a record the import made to
        its spools (#6209)."""
        values = (
            body.material,
            body.subtype,
            body.brand,
            body.colour_name,
            body.colour,
            Decimal(body.cost_per_kg),
            None if body.density_g_cm3 is None else Decimal(body.density_g_cm3),
            None if body.density_g_cm3 is None else density_profile,
            body.alpha,
            body.extra_colours,
            body.effect,
            colour_source,
            cost_source,
            spool_colour,
            list(spool_ids),
        )
        try:
            with self._write(conn) as c:
                row = c.execute(
                    "INSERT INTO filaments (material, subtype, brand, colour_name, colour,"
                    " cost_per_kg, density_g_cm3, density_profile, alpha, extra_colours,"
                    " effect, colour_source, cost_source, spool_colour, spool_ids)"
                    " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)"
                    f" RETURNING {_FILAMENT}",
                    values,
                ).fetchone()
        except errors.UniqueViolation:
            self._raise_exists(body.material, body.subtype, body.brand, body.colour, body.alpha)
        assert row is not None
        return _filament_of(row)

    def _raise_exists(
        self, material: str, subtype: str | None, brand: str | None, colour: str, alpha: int
    ) -> NoReturn:
        with self._pool.connection() as c:
            existing = self.existing_filament(c, material, subtype, brand, colour, alpha)
        raise FilamentExistsError(existing or "")

    def update_filament(
        self,
        filament_id: str,
        patch: FilamentPatch,
        *,
        conn: Conn | None = None,
        density_profile: str | None = None,
    ) -> Filament | None:
        """The fields ``patch`` sends; ``None`` for no such record. A density sent that
        differs from the record's is a person's (``density_profile`` cleared), unless
        ``density_profile`` names the slicer preset it was read from (#6136); the same
        density sent back, as the editor's save does, keeps its preset. In the same way a
        colour, alpha, stops or effect sent that differs from the record's makes its colour
        ``manual`` (#6209), unless ``colour_source`` is sent, and a ``cost_per_kg`` sent
        that differs from the record's makes its cost ``manual`` (#9301), unless
        ``cost_source`` is sent."""
        sent = patch.model_fields_set
        fields: dict[str, Any] = {}
        for name in ("material", "colour", "cost_per_kg", "alpha", "extra_colours"):
            value = getattr(patch, name)
            if name in sent and value is not None:
                fields[name] = Decimal(value) if name == "cost_per_kg" else value
        for name in ("subtype", "brand", "colour_name", "density_g_cm3", "effect"):
            if name in sent:
                value = getattr(patch, name)
                fields[name] = (
                    Decimal(value) if name == "density_g_cm3" and value is not None else value
                )
        if patch.colour_source is not None:
            fields["colour_source"] = patch.colour_source
        if patch.cost_source is not None:
            fields["cost_source"] = patch.cost_source
        try:
            with self._write(conn) as c:
                look = {name: fields[name] for name in _LOOK if name in fields}
                if look and patch.colour_source is None:
                    was = c.execute(
                        "SELECT colour, alpha, extra_colours, effect FROM filaments"
                        " WHERE id = %s FOR UPDATE",
                        (filament_id,),
                    ).fetchone()
                    if was is not None and any(
                        _differs(name, was[name], value) for name, value in look.items()
                    ):
                        fields["colour_source"] = "manual"
                if "cost_per_kg" in fields and patch.cost_source is None:
                    was = c.execute(
                        "SELECT cost_per_kg FROM filaments WHERE id = %s FOR UPDATE",
                        (filament_id,),
                    ).fetchone()
                    if was is not None and was["cost_per_kg"] != fields["cost_per_kg"]:
                        fields["cost_source"] = "manual"
                if "density_g_cm3" in sent:
                    density = fields["density_g_cm3"]
                    fields["density_profile"] = None if density is None else density_profile
                    if density_profile is None and density is not None:
                        # A preset's density sent back unchanged keeps its preset.
                        was = c.execute(
                            "SELECT density_g_cm3, density_profile FROM filaments"
                            " WHERE id = %s FOR UPDATE",
                            (filament_id,),
                        ).fetchone()
                        if was is not None and was["density_g_cm3"] == density:
                            fields["density_profile"] = was["density_profile"]
                row = _update(c, "filaments", filament_id, fields, _FILAMENT)
        except errors.UniqueViolation:
            current = self.filament(filament_id)
            assert current is not None
            merged = current.model_copy(update=fields)
            self._raise_exists(
                merged.material, merged.subtype, merged.brand, merged.colour, merged.alpha
            )
        return None if row is None else _filament_of(row)

    def import_records(self, conn: Conn) -> list[ImportRecord]:
        """Every record of the book, locked until ``conn``'s transaction ends, for the
        spool import to match (#6209)."""
        rows = conn.execute(
            "SELECT id, material, subtype, brand, colour, alpha, extra_colours, effect,"
            " colour_source, spool_colour, spool_ids, cost_per_kg FROM filaments"
            " WHERE archived_at IS NULL ORDER BY id FOR UPDATE"
        ).fetchall()
        return [ImportRecord(**row) for row in rows]

    def park_filaments(self, conn: Conn, filament_ids: Sequence[str]) -> None:
        """Take records out of the identity index (``archived_at`` set) inside ``conn``'s
        transaction, so the spool import can move their colours in any order, a swap
        included (#6211 review). The import puts each back with
        :meth:`set_import_look`'s ``unpark`` before it commits; no other transaction sees
        them parked."""
        if filament_ids:
            conn.execute(
                "UPDATE filaments SET archived_at = now() WHERE id = ANY(%s)"
                " AND archived_at IS NULL",
                (list(filament_ids),),
            )

    def import_types(self, conn: Conn, *, lock: bool = False) -> list[ImportType]:
        """Every unarchived spool type, by number; with ``lock``, locked until ``conn``'s
        transaction ends."""
        rows = conn.execute(
            "SELECT t.id, t.number, m.name AS material, s.name AS subtype, b.name AS brand,"
            " t.colour_name, t.rgba, coalesce(t.extra_colours, '{}') AS extra_colours,"
            " coalesce((SELECT array_agg(n.key ORDER BY NOT n.canonical, upper(n.name), n.name)"
            " FROM filament_effect_names n WHERE n.effect_id = t.effect_id), '{}')"
            " AS effect_keys, t.cost_per_kg, t.filament_id,"
            " ARRAY[upper(m.name), upper(coalesce(s.name, '')), upper(coalesce(b.name, '')),"
            " upper(t.rgba)] AS key"
            " FROM filament_spool_types t JOIN filament_materials m ON m.id = t.material_id"
            " LEFT JOIN filament_subtypes s ON s.id = t.subtype_id"
            " LEFT JOIN filament_brands b ON b.id = t.brand_id"
            f" WHERE t.archived_at IS NULL ORDER BY t.number{' FOR UPDATE OF t' if lock else ''}"
        ).fetchall()
        return [ImportType(**(row | {"key": tuple(row["key"])})) for row in rows]

    def link_type(self, conn: Conn, type_id: UUID, filament_id: str | None) -> None:
        """Make spool type ``type_id`` name book row ``filament_id`` (``None``: none)."""
        conn.execute(
            "UPDATE filament_spool_types SET filament_id = %s WHERE id = %s",
            (filament_id, type_id),
        )

    def spool_links(self, filament_ids: Sequence[str]) -> dict[str, SpoolLink]:
        """Each record's :class:`SpoolLink`, by id; an id with no record is left out."""
        if not filament_ids:
            return {}
        with self._read(None) as c:
            rows = c.execute(
                "SELECT id, spool_colour, spool_ids FROM filaments WHERE id = ANY(%s)",
                (list(filament_ids),),
            ).fetchall()
        return {
            str(row["id"]): SpoolLink(row["spool_colour"], frozenset(row["spool_ids"]))
            for row in rows
        }

    def set_import_look(
        self,
        conn: Conn,
        filament_id: str,
        *,
        look: dict[str, Any],
        spool_colour: str,
        spool_ids: Sequence[int],
        unpark: bool = False,
    ) -> None:
        """The import's colour, alpha, stops and effect in ``look`` (any of them; none
        for a record whose colour a person set) and its link to its spools (#6209);
        ``unpark`` puts a record :meth:`park_filaments` took out back in the book.
        ``updated_at`` moves only when ``look`` changes something."""
        fields: dict[str, Any] = {
            **{name: look[name] for name in _LOOK if name in look},
            "spool_colour": spool_colour,
            "spool_ids": list(spool_ids),
        }
        if unpark:
            fields["archived_at"] = None
        try:
            # A savepoint, so the import's transaction can still read which record holds
            # the colour, a record this run made included.
            with conn.transaction():
                _update(conn, "filaments", filament_id, fields, "id", stamp=bool(look))
        except errors.UniqueViolation:
            # The import checks first (`colour_taken`); a collision past it is a 409.
            current = self.filament(filament_id, conn=conn)
            assert current is not None
            colour = str(look.get("colour", current.colour))
            alpha = int(str(look.get("alpha", current.alpha)))
            existing = self.existing_filament(
                conn, current.material, current.subtype, current.brand, colour, alpha
            )
            raise FilamentExistsError(existing or "") from None

    def archive_filament(self, filament_id: str, *, conn: Conn | None = None) -> Filament | None:
        """Hidden from the book from now on; a quote priced with it keeps its lines."""
        with self._write(conn) as c:
            row = c.execute(
                "UPDATE filaments SET archived_at = COALESCE(archived_at, now()),"
                f" updated_at = now() WHERE id = %s RETURNING {_FILAMENT}",
                (filament_id,),
            ).fetchone()
        return None if row is None else _filament_of(row)

    def unarchive_filament(self, filament_id: str, *, conn: Conn | None = None) -> Filament | None:
        """Back in the book with its id, so its quotes and items still name it (#4977);
        :class:`FilamentExistsError` when a record in the book holds its identity now (a
        record never archived is returned as is)."""
        try:
            with self._write(conn) as c:
                row = c.execute(
                    "UPDATE filaments SET archived_at = NULL, updated_at = now()"
                    f" WHERE id = %s RETURNING {_FILAMENT}",
                    (filament_id,),
                ).fetchone()
        except errors.UniqueViolation:
            current = self.filament(filament_id)
            assert current is not None
            self._raise_exists(
                current.material, current.subtype, current.brand, current.colour, current.alpha
            )
        return None if row is None else _filament_of(row)

    def filament(
        self, filament_id: str, *, conn: Conn | None = None, lock: bool = False
    ) -> Filament | None:
        """``lock`` (in a transaction, ``conn``) holds the row until it ends, so a write
        decided from what was read is not lost to one in between (#6136 review)."""
        with self._read(conn) as c:
            row = c.execute(
                f"SELECT {_FILAMENT} FROM filaments WHERE id = %s{' FOR UPDATE' if lock else ''}",
                (filament_id,),
            ).fetchone()
        return None if row is None else _filament_of(row)

    def filaments(
        self,
        *,
        include_archived: bool = False,
        conn: Conn | None = None,
        lock: bool = False,
        no_density: bool = False,
    ) -> list[Filament]:
        """By material, brand and colour name; ``lock`` as :meth:`filament`'s;
        ``no_density`` only the records with no density, so a lock takes no other row."""
        conditions = ([] if include_archived else ["archived_at IS NULL"]) + (
            ["density_g_cm3 IS NULL"] if no_density else []
        )
        where = f" WHERE {' AND '.join(conditions)}" if conditions else ""
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_FILAMENT} FROM filaments{where}"
                " ORDER BY upper(material), upper(coalesce(subtype, '')),"
                " upper(coalesce(brand, '')), upper(coalesce(colour_name, colour)), id"
                + (" FOR UPDATE" if lock else "")
            ).fetchall()
        return [_filament_of(row) for row in rows]

    # -- orders (§3.2) ----------------------------------------------------------------

    def insert_order(
        self,
        conn: Conn,
        *,
        customer_id: str,
        currency: str,
        created_by: Actor,
        notes: str = "",
        due_at: datetime | None = None,
        shipping_address_id: str | None = None,
        billing_address_id: str | None = None,
    ) -> Order:
        """A draft order with the year's next number (Ruling 5), in the caller's
        transaction so a failed insert gives the number back."""
        number = next_number(conn, datetime.now(UTC).year)
        row = conn.execute(
            "INSERT INTO orders (number, customer_id, currency, notes, due_at,"
            " shipping_address_id, billing_address_id, created_by)"
            f" VALUES (%s, %s, %s, %s, %s, %s, %s, %s) RETURNING {_ORDER}",
            (
                number,
                customer_id,
                currency,
                notes,
                due_at,
                shipping_address_id,
                billing_address_id,
                Jsonb(created_by.model_dump(mode="json")),
            ),
        ).fetchone()
        assert row is not None
        return Order.model_validate(row)

    def insert_storefront_draft(
        self, conn: Conn, *, visitor_id: str, currency: str, created_by: Actor
    ) -> Order:
        """The visitor's cart (#5282): a `draft` with no number and no customer, so it
        takes no number from the year's counter. The unique index
        ``orders_one_draft_per_visitor`` refuses a second one (``UniqueViolation``)."""
        row = conn.execute(
            "INSERT INTO orders (source, storefront_visitor_id, currency, created_by)"
            f" VALUES ('storefront', %s, %s, %s) RETURNING {_ORDER}",
            (visitor_id, currency, Jsonb(created_by.model_dump(mode="json"))),
        ).fetchone()
        assert row is not None
        return Order.model_validate(row)

    def draft_of(self, visitor_id: str, *, conn: Conn | None = None) -> Order | None:
        """The visitor's unsubmitted cart, if it has one."""
        with self._read(conn) as c:
            row = c.execute(
                f"SELECT {_ORDER} FROM orders WHERE storefront_visitor_id = %s"
                " AND source = 'storefront' AND submitted_at IS NULL",
                (visitor_id,),
            ).fetchone()
        return None if row is None else Order.model_validate(row)

    def idle_drafts(self, conn: Conn, *, before: datetime, limit: int) -> list[str]:
        """Up to ``limit`` unsubmitted storefront carts that neither changed nor had
        their visitor seen since ``before`` (#5282), locked for the caller's
        transaction. A cart a visitor's write holds is skipped, not waited for. A cart
        with a time or cost entry is never listed (`_NO_ENTRIES`). Only the order is
        locked: `claim_idle_draft` checks each one again before it goes."""
        rows = conn.execute(
            "SELECT o.id FROM orders o"
            " LEFT JOIN storefront_visitors v ON v.id = o.storefront_visitor_id"
            " WHERE o.source = 'storefront' AND o.submitted_at IS NULL"
            " AND GREATEST(o.updated_at, v.last_seen_at) < %s"
            f" AND {_NO_ENTRIES.format(order='o.id')}"
            " ORDER BY o.updated_at, o.id LIMIT %s FOR UPDATE OF o SKIP LOCKED",
            (before, limit),
        ).fetchall()
        return [row["id"] for row in rows]

    def claim_idle_draft(self, conn: Conn, order_id: str, *, before: datetime) -> bool:
        """Whether ``order_id`` is still an unsubmitted storefront cart idle since
        ``before``, read under locks held to the end of the caller's transaction: the
        order's (skipped, not waited for, while a visitor's write holds it) and its
        visitor's (``FOR SHARE``: a touch waits for the commit, and one committed before
        is read). A touch or a change after the listing keeps the cart, and so does a time
        or cost entry (`_NO_ENTRIES`): the lifecycle refuses them on a cart, and one there
        anyway is never dropped with it."""
        order = conn.execute(
            "SELECT storefront_visitor_id, updated_at FROM orders WHERE id = %s"
            " AND source = 'storefront' AND submitted_at IS NULL"
            f" AND {_NO_ENTRIES.format(order='orders.id')} FOR UPDATE SKIP LOCKED",
            (order_id,),
        ).fetchone()
        if order is None:
            return False
        last = order["updated_at"]
        if order["storefront_visitor_id"] is not None:
            visitor = conn.execute(
                "SELECT last_seen_at FROM storefront_visitors WHERE id = %s FOR SHARE",
                (order["storefront_visitor_id"],),
            ).fetchone()
            if visitor is not None:
                last = max(last, visitor["last_seen_at"])
        return bool(last < before)

    def delete_draft(self, conn: Conn, order_id: str) -> bool:
        """The unsubmitted storefront cart's row; its items, revisions and audit rows
        cascade. Its attachments must be gone first (`delete_attachment`): their foreign
        key refuses the delete otherwise. Never a submitted or back office order. Its
        items' holds on held copies (#6710) go with it."""
        conn.execute(
            "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id IN (SELECT i.id"
            " FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.id = %s"
            " AND o.source = 'storefront' AND o.submitted_at IS NULL)",
            (ORDER_ITEM_HOLDER, order_id),
        )
        row = conn.execute(
            "DELETE FROM orders WHERE id = %s AND source = 'storefront'"
            " AND submitted_at IS NULL RETURNING id",
            (order_id,),
        ).fetchone()
        return row is not None

    def claim_draft(
        self,
        conn: Conn,
        order_id: str,
        *,
        customer_id: str,
        shipping_address_id: str | None,
        currency: str,
    ) -> Order:
        """The cart's customer, shipping address, currency and the year's next number
        (#5283), in the submit's transaction: a rolled-back submit gives the number back
        (`next_number`). ``submitted_at`` stays unset until `stamp_submitted`."""
        number = next_number(conn, datetime.now(UTC).year)
        row = conn.execute(
            "UPDATE orders SET customer_id = %s, number = %s, shipping_address_id = %s,"
            " currency = %s, updated_at = now() WHERE id = %s AND source = 'storefront'"
            f" AND submitted_at IS NULL RETURNING {_ORDER}",
            (customer_id, number, shipping_address_id, currency, order_id),
        ).fetchone()
        if row is None:
            raise OrderNotFoundError(order_id)
        return Order.model_validate(row)

    def stamp_submitted(self, conn: Conn, order_id: str) -> Order:
        """``submitted_at``: the cart is an order in the shop's queue (#5283, spec §5.5)."""
        row = conn.execute(
            "UPDATE orders SET submitted_at = clock_timestamp(), updated_at = now()"
            f" WHERE id = %s AND submitted_at IS NULL RETURNING {_ORDER}",
            (order_id,),
        ).fetchone()
        if row is None:
            raise OrderNotFoundError(order_id)
        return Order.model_validate(row)

    def order(self, order_id: str, *, conn: Conn | None = None) -> Order | None:
        with self._read(conn) as c:
            row = c.execute(f"SELECT {_ORDER} FROM orders WHERE id = %s", (order_id,)).fetchone()
        return None if row is None else Order.model_validate(row)

    def lock_order(self, conn: Conn, order_id: str) -> Order:
        """The order's row, locked for the transaction (§3.5's close rule runs under it)."""
        row = conn.execute(
            f"SELECT {_ORDER} FROM orders WHERE id = %s FOR UPDATE", (order_id,)
        ).fetchone()
        if row is None:
            raise OrderNotFoundError(order_id)
        return Order.model_validate(row)

    def orders(
        self, filters: OrderFilter, cursor: str | None, limit: int
    ) -> tuple[list[Order], str | None]:
        """Newest placed first (`PLACED`), and the cursor of the next page (``None`` on the
        last)."""
        where: list[sql.Composable] = []
        params: list[Any] = []

        def add(clause: str, *values: Any) -> None:
            where.append(sql.SQL(clause))
            params.extend(values)

        # The storefront's unsubmitted carts (#5282) are left out unless asked for.
        if filters.unsubmitted:
            add("o.source = 'storefront' AND o.submitted_at IS NULL")
        else:
            add("NOT (o.source = 'storefront' AND o.submitted_at IS NULL)")
        if filters.source is not None:
            add("o.source = %s", filters.source)
        if filters.own_model:
            add(
                "EXISTS (SELECT 1 FROM order_item_model_requests m"
                " JOIN order_items i ON i.id = m.item_id WHERE i.order_id = o.id)"
            )
        if filters.purchase_pending:
            # Index `order_item_sources_pending_purchase`.
            add(
                "EXISTS (SELECT 1 FROM order_item_sources s WHERE s.order_id = o.id"
                " AND s.purpose = 'purchase' AND s.status = 'pending')"
            )
        if filters.import_stuck:
            add(
                "EXISTS (SELECT 1 FROM order_item_sources s WHERE s.order_id = o.id"
                " AND s.status_reason = %s)",
                IMPORT_STUCK,
            )
        if filters.ended_since is not None:
            add(
                "NOT (o.status IN ('closed', 'cancelled')"
                " AND COALESCE(o.closed_at, o.cancelled_at, o.updated_at) < %s)",
                filters.ended_since,
            )
        if filters.owing:
            # Index `payment_requests_order`.
            add(
                "EXISTS (SELECT 1 FROM payment_requests r WHERE r.order_id = o.id"
                " AND r.status IN ('open', 'pending', 'failed'))"
            )
        if filters.status:
            add("o.status = ANY(%s)", list(filters.status))
        if filters.customer_id is not None:
            add("o.customer_id = %s", filters.customer_id)
        if filters.q:
            like = f"%{_escape_like(filters.q)}%"
            add(
                "(o.number ILIKE %s OR o.notes ILIKE %s OR EXISTS (SELECT 1 FROM customers c"
                " WHERE c.id = o.customer_id AND (c.display_name ILIKE %s OR c.company ILIKE %s)))",
                like,
                like,
                like,
                like,
            )
        if filters.since is not None:
            add(f"{PLACED} >= %s", filters.since)
        if filters.until is not None:
            add(f"{PLACED} <= %s", filters.until)
        if filters.accepted_since is not None:
            add("o.accepted_at >= %s", filters.accepted_since)
        if filters.accepted_until is not None:
            add("o.accepted_at < %s", filters.accepted_until)
        if filters.currency is not None:
            add("o.currency = %s", filters.currency)
        if filters.product is not None:
            # The profit report's grouping (job cost spec §6.4): a slug first, then a SKU.
            product = filters.product
            item = "EXISTS (SELECT 1 FROM order_items i WHERE i.order_id = o.id AND {})"
            if product.kind == "model":
                add(item.format("i.slug = %s"), product.key)
            elif product.kind == "sku":
                add(item.format("i.slug IS NULL AND i.sku = %s"), product.key)
            else:
                # An empty SKU is no SKU, as ``report.py`` ``product_of`` reads it.
                add(item.format("i.slug IS NULL AND (i.sku IS NULL OR i.sku = '')"))
        if cursor is not None:
            add(f"({PLACED}, o.id) < (%s, %s)", *decode_cursor(cursor))
        query = sql.SQL(
            "SELECT {} FROM orders o{} ORDER BY " + PLACED + " DESC, o.id DESC LIMIT %s"
        ).format(
            sql.SQL(", ".join(f"o.{column}" for column in _ORDER.replace(" ", "").split(","))),
            sql.SQL(" WHERE ") + sql.SQL(" AND ").join(where) if where else sql.SQL(""),
        )
        with self._pool.connection() as c:
            found = c.execute(query, [*params, limit + 1]).fetchall()
        rows = [Order.model_validate(r) for r in found[:limit]]
        more = len(found) > limit
        return rows, encode_cursor(placed_at(rows[-1]), rows[-1].id) if more else None

    def accepted_orders(
        self,
        since: datetime,
        until: datetime,
        after: tuple[datetime, str] | None,
        limit: int,
    ) -> list[Order]:
        """Orders accepted at or after ``since`` and before ``until``, cancelled ones too,
        newest accepted first, the ``limit`` after the position ``after`` (an order's
        ``accepted_at`` and id): the profit report's batches (job cost spec §6.4, #5329)."""
        with self._pool.connection() as c:
            found = c.execute(
                f"SELECT {_ORDER} FROM orders WHERE accepted_at >= %s AND accepted_at < %s"
                " AND (%s::timestamptz IS NULL OR (accepted_at, id) < (%s::timestamptz, %s))"
                " ORDER BY accepted_at DESC, id DESC LIMIT %s",
                (
                    since,
                    until,
                    None if after is None else after[0],
                    None if after is None else after[0],
                    None if after is None else after[1],
                    limit,
                ),
            ).fetchall()
        return [Order.model_validate(row) for row in found]

    def update_order_fields(
        self,
        conn: Conn,
        order_id: str,
        *,
        notes: str | UnsetType = UNSET,
        due_at: datetime | UnsetType | None = UNSET,
        shipping_address_id: str | UnsetType | None = UNSET,
        billing_address_id: str | UnsetType | None = UNSET,
        shipping_address: AddressSnapshot | UnsetType | None = UNSET,
        billing_address: AddressSnapshot | UnsetType | None = UNSET,
        on_hold: bool | UnsetType = UNSET,
    ) -> Order:
        fields = {
            "notes": notes,
            "due_at": due_at,
            "shipping_address_id": shipping_address_id,
            "billing_address_id": billing_address_id,
            "shipping_address": _jsonb(shipping_address),
            "billing_address": _jsonb(billing_address),
            "on_hold": on_hold,
        }
        row = _update(conn, "orders", order_id, fields, _ORDER)
        if row is None:
            raise OrderNotFoundError(order_id)
        return Order.model_validate(row)

    def set_deposit_fields(
        self,
        conn: Conn,
        order_id: str,
        *,
        deposit_minor: Money | UnsetType | None = UNSET,
        deposit_waived_reason: str | UnsetType | None = UNSET,
        balance_waived_reason: str | UnsetType | None = UNSET,
    ) -> Order:
        """The deposit and the two waivers (#5281): each one given is set, None clears it."""
        fields = {
            "deposit_minor": deposit_minor,
            "deposit_waived_reason": deposit_waived_reason,
            "balance_waived_reason": balance_waived_reason,
        }
        row = _update(conn, "orders", order_id, fields, _ORDER)
        if row is None:
            raise OrderNotFoundError(order_id)
        return Order.model_validate(row)

    def accepted_before(self, conn: Conn, customer_id: str, order_id: str) -> bool:
        """Whether the customer has another order that was accepted (#5281's
        ``first_order`` deposit rule reads it)."""
        row = conn.execute(
            "SELECT EXISTS (SELECT 1 FROM orders WHERE customer_id = %s AND id <> %s"
            " AND accepted_at IS NOT NULL) AS has",
            (customer_id, order_id),
        ).fetchone()
        assert row is not None
        return bool(row["has"])

    def set_order_status(
        self, conn: Conn, order_id: str, status: OrderStatus, at: datetime | None = None
    ) -> Order:
        """The status, and the timestamp it stamps (`accepted_at`, `closed_at`,
        `cancelled_at`) set to ``at`` (now) the first time."""
        at = at or datetime.now(UTC)
        stamp = _STATUS_STAMPS.get(status)
        query = sql.SQL(
            "UPDATE orders SET status = %s, updated_at = now(){} WHERE id = %s RETURNING {}"
        ).format(
            sql.SQL(", {} = COALESCE({}, %s)").format(sql.Identifier(stamp), sql.Identifier(stamp))
            if stamp
            else sql.SQL(""),
            sql.SQL(_ORDER),
        )
        params: list[Any] = [status, *([at] if stamp else []), order_id]
        row = conn.execute(query, params).fetchone()
        if row is None:
            raise OrderNotFoundError(order_id)
        return Order.model_validate(row)

    def hold_quote_files(self, conn: Conn, holder_kind: str, quotes: Sequence[Quote]) -> None:
        """Hold each quote's sliced files (every plate's ``blob_key`` and its
        ``sliced_blob_key``) under ``(holder_kind, <quote id>)``, in the caller's
        transaction: a rollback leaves no hold, and a commit leaves every one. A row a
        failed release left behind is taken over with a fresh ``created_at`` (and locked
        until commit), so the reaper's grace counts from this hold, never the old one.
        One statement for every quote (#4725), so a large order's reopen is one round
        trip; each ``(key, quote)`` pair once, since ``ON CONFLICT DO UPDATE`` refuses to
        touch a row twice in one statement. The rows are fed sorted (`ORDER BY` the
        arrays' ordinality), which in practice locks overlapping keys in one order."""
        pairs: set[tuple[str, str]] = set()
        for quote in quotes:
            pairs |= {(key, quote.id) for key in quote_file_keys(quote)}
        if not pairs:
            return
        ordered = sorted(pairs)
        conn.execute(
            "INSERT INTO blob_refs (key, holder_kind, holder_id)"
            " SELECT key, %s::text, holder_id"
            " FROM unnest(%s::text[], %s::text[]) WITH ORDINALITY AS t(key, holder_id, n)"
            " ORDER BY n"
            " ON CONFLICT (key, holder_kind, holder_id) DO UPDATE SET created_at = now()",
            (holder_kind, [key for key, _ in ordered], [quote_id for _, quote_id in ordered]),
        )

    def reopen_order_row(self, conn: Conn, order_id: str, status: OrderStatus) -> Order:
        """A closed or cancelled order back to ``status``, its ``closed_at`` and
        ``cancelled_at`` cleared, and ``accepted_at`` too when ``status`` is one before
        acceptance (an accepted order that falls back to ``draft``)."""
        row = conn.execute(
            "UPDATE orders SET status = %s, closed_at = NULL, cancelled_at = NULL,"
            " accepted_at = CASE WHEN %s IN ('draft', 'quoted') THEN NULL ELSE accepted_at END,"
            " updated_at = now()"
            f" WHERE id = %s RETURNING {_ORDER}",
            (status, status, order_id),
        ).fetchone()
        if row is None:
            raise OrderNotFoundError(order_id)
        return Order.model_validate(row)

    # -- items (§3.3) -----------------------------------------------------------------

    def insert_item(
        self,
        conn: Conn,
        order_id: str,
        *,
        kind: ItemKind = "model",
        reference: Reference | None,
        colours: Sequence[ColourSlot],
        output_id: str | None,
        quantity: int,
        title: str | None = None,
        notes: str = "",
        sku: str | None = None,
        approval: Approval | None = None,
        origin_archive_ids: Sequence[int] = (),
        storefront_offered: Sequence[str] | None = None,
    ) -> OrderItem:
        """Appended after the order's items; ``title`` defaults to the template's name
        and is required for a ``request`` item, which has no reference yet. ``approval``
        None picks the kind's default: a request is approved design first.
        ``storefront_offered`` names the parameters a storefront listing offered (#5282)."""
        name = title or (reference.template_name if reference is not None else None)
        if name is None:
            raise ValueError("an item without a reference needs a title")
        row = conn.execute(
            "INSERT INTO order_items (order_id, position, kind, quantity, title, notes, sku,"
            " approval, slug, commit, inputs, libraries, template_name, render_key, colours,"
            " output_id, origin_archive_ids, storefront_offered)"
            " VALUES (%s, (SELECT COALESCE(MAX(position) + 1, 0)"
            " FROM order_items WHERE order_id = %s),"
            f" %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING {_ITEM}",
            (
                order_id,
                order_id,
                kind,
                quantity,
                name,
                notes,
                sku,
                approval or ("design_first" if kind == "request" else "together"),
                None if reference is None else reference.slug,
                None if reference is None else reference.commit,
                None if reference is None else Jsonb(reference.inputs),
                Jsonb(_dump(reference.libraries if reference is not None else [])),
                None if reference is None else reference.template_name,
                None if reference is None else reference.render_key,
                Jsonb(_dump(list(colours))),
                output_id,
                list(origin_archive_ids),
                None if storefront_offered is None else list(storefront_offered),
            ),
        ).fetchone()
        assert row is not None
        return _item_of(row)

    def storefront_offered(
        self, order_id: str, *, conn: Conn | None = None
    ) -> dict[str, list[str] | None]:
        """Each item of the order, by id, and the parameter names a storefront listing
        offered when it was added (None for an item not added from a listing)."""
        with self._read(conn) as c:
            rows = c.execute(
                "SELECT id, storefront_offered FROM order_items WHERE order_id = %s",
                (order_id,),
            ).fetchall()
        return {row["id"]: row["storefront_offered"] for row in rows}

    def insert_custom_item(
        self,
        conn: Conn,
        order_id: str,
        *,
        title: str,
        quantity: int,
        notes: str = "",
        sku: str | None = None,
        requires_printing: bool = False,
    ) -> OrderItem:
        """A custom item (#4954), appended after the order's items: no reference, no
        colours, no output."""
        row = conn.execute(
            "INSERT INTO order_items (order_id, position, kind, quantity, title, notes, sku,"
            " requires_printing) VALUES (%s, (SELECT COALESCE(MAX(position) + 1, 0)"
            " FROM order_items WHERE order_id = %s), 'custom', %s, %s, %s, %s, %s)"
            f" RETURNING {_ITEM}",
            (order_id, order_id, quantity, title, notes, sku, requires_printing),
        ).fetchone()
        assert row is not None
        return _item_of(row)

    def insert_library_item(
        self,
        conn: Conn,
        order_id: str,
        *,
        file: LibraryFileRef,
        quantity: int,
        title: str | None = None,
        notes: str = "",
        sku: str | None = None,
        origin_archive_ids: Sequence[int] = (),
        colours: Sequence[ColourSlot] = (),
    ) -> OrderItem:
        """A library file item (#5544), appended after the order's items: the file's
        reference, no template reference, no output, and no colours until its first slice
        quote unless ``colours`` gives them (a storefront line's, #6710). ``title``
        defaults to the file's name. A file with a ``copy_key`` (a storefront line) holds
        that copy under (`ORDER_ITEM_HOLDER`, item id) in the caller's transaction, so the
        order keeps the bytes it prints whatever becomes of its listing (§10.1)."""
        row = conn.execute(
            "INSERT INTO order_items (order_id, position, kind, quantity, title, notes, sku,"
            " library_file_id, library_filename, library_source, origin_archive_ids,"
            " library_sha256, library_copy_key, colours) VALUES"
            " (%s, (SELECT COALESCE(MAX(position) + 1, 0) FROM order_items WHERE order_id = %s),"
            f" 'library_file', %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) RETURNING {_ITEM}",
            (
                order_id,
                order_id,
                quantity,
                title or file.filename,
                notes,
                sku,
                file.id,
                file.filename,
                file.library,
                list(origin_archive_ids),
                file.sha256,
                file.copy_key,
                Jsonb(_dump(list(colours))),
            ),
        ).fetchone()
        assert row is not None
        if file.copy_key is not None:
            conn.execute(
                "INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES (%s, %s, %s)"
                " ON CONFLICT DO NOTHING",
                (file.copy_key, ORDER_ITEM_HOLDER, row["id"]),
            )
        return _item_of(row)

    def item(self, item_id: str, *, conn: Conn | None = None) -> OrderItem | None:
        with self._read(conn) as c:
            row = c.execute(f"SELECT {_ITEM} FROM order_items WHERE id = %s", (item_id,)).fetchone()
        return None if row is None else _item_of(row)

    def items(self, order_id: str, *, conn: Conn | None = None) -> list[OrderItem]:
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_ITEM} FROM order_items WHERE order_id = %s ORDER BY position, id",
                (order_id,),
            ).fetchall()
        return [_item_of(r) for r in rows]

    def update_item(
        self,
        conn: Conn,
        item_id: str,
        *,
        output_id: str | UnsetType | None = UNSET,
        quantity: int | UnsetType = UNSET,
        title: str | UnsetType = UNSET,
        notes: str | UnsetType = UNSET,
        status: ItemStatus | UnsetType = UNSET,
        sku: str | UnsetType | None = UNSET,
        requires_printing: bool | UnsetType = UNSET,
        approval: Approval | UnsetType = UNSET,
        revised_after_acceptance: bool | UnsetType = UNSET,
    ) -> OrderItem:
        """The item's own fields; its design (reference and colours) is `set_design`'s
        alone (spec 2026-11-02 §4.1), or a library file item's `set_library_colours`."""
        fields: dict[str, Any] = {
            "output_id": output_id,
            "quantity": quantity,
            "title": title,
            "notes": notes,
            "status": status,
            "sku": sku,
            "requires_printing": requires_printing,
            "approval": approval,
            "revised_after_acceptance": revised_after_acceptance,
        }
        row = _update(conn, "order_items", item_id, fields, _ITEM)
        if row is None:
            raise LookupError(f"no order item {item_id}")
        return _item_of(row)

    def insert_revision(
        self,
        conn: Conn,
        item_id: str,
        *,
        reference: Reference,
        colours: Sequence[ColourSlot],
        note: str,
        created_by: Actor,
    ) -> Revision:
        """The item's next revision, numbered under the order's lock, which every writer
        of an item holds."""
        row = conn.execute(
            "INSERT INTO order_item_revisions (item_id, number, slug, commit, inputs,"
            " libraries, template_name, render_key, colours, note, created_by)"
            " VALUES (%s, (SELECT COALESCE(MAX(number) + 1, 1) FROM order_item_revisions"
            " WHERE item_id = %s), %s, %s, %s, %s, %s, %s, %s, %s, %s)"
            f" RETURNING {_REVISION}",
            (
                item_id,
                item_id,
                reference.slug,
                reference.commit,
                Jsonb(reference.inputs),
                Jsonb(_dump(reference.libraries)),
                reference.template_name,
                reference.render_key,
                Jsonb(_dump(list(colours))),
                note,
                Jsonb(created_by.model_dump(mode="json")),
            ),
        ).fetchone()
        assert row is not None
        return _revision_of(row)

    def set_library_colours(
        self, conn: Conn, item_id: str, colours: Sequence[ColourSlot]
    ) -> OrderItem:
        """A library file item's colour slots and their filaments (#5544): it has no
        revisions, so its slots are its own. Only a ``library_file`` item's: any other
        item's design is `set_design`'s."""
        row = conn.execute(
            "UPDATE order_items SET colours = %s, updated_at = now()"
            f" WHERE id = %s AND kind = 'library_file' RETURNING {_ITEM}",
            (Jsonb(_dump(list(colours))), item_id),
        ).fetchone()
        if row is None:
            raise LookupError(f"no library file item {item_id}")
        return _item_of(row)

    def move_library_file(
        self, conn: Conn, item_id: str, from_id: int, to_id: int, filename: str, library: str
    ) -> OrderItem | None:
        """A storefront item pointed at ``to_id`` of ``library``, named ``filename`` there
        (#6710 §10.2), its held copy put back there; only while it still names
        ``from_id``, else None."""
        row = conn.execute(
            "UPDATE order_items SET library_file_id = %s, library_filename = %s,"
            " library_source = %s, updated_at = now() WHERE id = %s"
            f" AND kind = 'library_file' AND library_file_id = %s RETURNING {_ITEM}",
            (to_id, filename, library, item_id, from_id),
        ).fetchone()
        return None if row is None else _item_of(row)

    def set_design(
        self, conn: Conn, item_id: str, revision: Revision, *, output_id: str | None
    ) -> OrderItem:
        """The item's reference, colours and output as a copy of ``revision``, which it
        then names as current. A ``custom`` item becomes a ``model`` item (#4954)."""
        reference = revision.reference
        row = conn.execute(
            "UPDATE order_items SET slug = %s, commit = %s, inputs = %s, libraries = %s,"
            " template_name = %s, render_key = %s, colours = %s, output_id = %s,"
            " current_revision_id = %s,"
            " kind = CASE WHEN kind = 'custom' THEN 'model' ELSE kind END,"
            " requires_printing = CASE WHEN kind = 'custom' THEN true ELSE requires_printing END,"
            f" updated_at = now() WHERE id = %s RETURNING {_ITEM}",
            (
                reference.slug,
                reference.commit,
                Jsonb(reference.inputs),
                Jsonb(_dump(reference.libraries)),
                reference.template_name,
                reference.render_key,
                Jsonb(_dump(revision.colours)),
                output_id,
                revision.id,
                item_id,
            ),
        ).fetchone()
        if row is None:
            raise LookupError(f"no order item {item_id}")
        return _item_of(row)

    def amend_revision_colours(
        self, conn: Conn, revision_id: str, colours: Sequence[ColourSlot]
    ) -> Revision:
        """The revision's colour slots replaced in place: the colours' fill of an item
        made by hand, which changes no design (``Lifecycle._revise`` with ``amend``)."""
        row = conn.execute(
            f"UPDATE order_item_revisions SET colours = %s WHERE id = %s RETURNING {_REVISION}",
            (Jsonb(_dump(list(colours))), revision_id),
        ).fetchone()
        if row is None:
            raise LookupError(f"no revision {revision_id}")
        return _revision_of(row)

    def revision(self, revision_id: str, *, conn: Conn | None = None) -> Revision | None:
        with self._read(conn) as c:
            row = c.execute(
                f"SELECT {_REVISION} FROM order_item_revisions WHERE id = %s", (revision_id,)
            ).fetchone()
        return None if row is None else _revision_of(row)

    def revisions(self, item_id: str, *, conn: Conn | None = None) -> list[Revision]:
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_REVISION} FROM order_item_revisions WHERE item_id = %s ORDER BY number",
                (item_id,),
            ).fetchall()
        return [_revision_of(r) for r in rows]

    def stamp_revision(
        self,
        conn: Conn,
        revision_id: str,
        *,
        sent_at: datetime | UnsetType = UNSET,
        answer: RevisionAnswer | UnsetType = UNSET,
        answer_note: str | UnsetType | None = UNSET,
        answered_at: datetime | UnsetType = UNSET,
        answered_by: Actor | UnsetType = UNSET,
    ) -> Revision:
        """The revision with the fields given set; a field left out stays."""
        fields: dict[str, Any] = {
            "sent_at": sent_at,
            "answer": answer,
            "answer_note": answer_note,
            "answered_at": answered_at,
            "answered_by": answered_by
            if isinstance(answered_by, UnsetType)
            else Jsonb(answered_by.model_dump(mode="json")),
        }
        row = _update(conn, "order_item_revisions", revision_id, fields, _REVISION, stamp=False)
        if row is None:
            raise LookupError(f"no revision {revision_id}")
        return _revision_of(row)

    def delete_draft_item(self, conn: Conn, item_id: str) -> bool:
        """Deletes the item while it is `draft` (Ruling 6, 10), with its hold on a held
        copy (#6710); False when it is not."""
        deleted = conn.execute(
            "DELETE FROM order_items WHERE id = %s AND status = 'draft' RETURNING id", (item_id,)
        ).fetchone()
        if deleted is not None:
            conn.execute(
                "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id = %s",
                (ORDER_ITEM_HOLDER, item_id),
            )
        return deleted is not None

    def item_inputs(self) -> Iterator[dict[str, Any]]:
        """Every item's and every revision's ``inputs``, for the asset scan (§3.3): the
        uploads they name stay."""
        with self._pool.connection() as c:
            # A custom item (#4954) names no inputs, and so no upload.
            for row in c.execute(
                "SELECT inputs FROM order_items WHERE inputs IS NOT NULL ORDER BY created_at, id"
            ):
                yield row["inputs"]
            for row in c.execute("SELECT inputs FROM order_item_revisions ORDER BY created_at, id"):
                yield row["inputs"]

    # -- quotes (§3.4) ----------------------------------------------------------------

    def insert_quote(
        self,
        conn: Conn,
        item_id: str,
        *,
        source: QuoteSource,
        lines: Sequence[QuoteLine],
        unit_cost_minor: int,
        unit_price_minor: int,
        quantity: int,
        created_by: Actor,
        plates: Sequence[dict[str, Any]] = (),
        sliced_sha256: str | None = None,
        sliced_blob_key: str | None = None,
        quote_id: str | None = None,
        revision_id: str | None = None,
        part_settings: dict[str, dict[str, Any]] | None = None,
        printer: str | None = None,
        machine_rate_breakdown: MachineRateBreakdown | None = None,
        choices: dict[str, Any] | None = None,
        filament_plan: dict[str, Any] | None = None,
        basis: QuoteBasis | None = None,
    ) -> Quote:
        """``quote_id`` when the caller made it first: a slice quote's ref is taken
        under it before the row exists (#4250 Ruling 3). ``part_settings`` are a slice
        quote's settings per slot (#5571), as ``part_settings.dumped`` gives them;
        ``choices`` and ``filament_plan`` its print setup (#4673, ``quote.print_setup``).
        ``printer`` and ``machine_rate_breakdown`` are the registry printer a slice
        quote was priced for and its machine rate's parts (#4625). ``basis`` is what a
        slice quote re-quotes and the library file it priced (:meth:`quote_basis`)."""
        basis = basis or QuoteBasis(None, None)
        row = conn.execute(
            "INSERT INTO order_item_quotes (id, order_item_id, source, sliced_sha256,"
            " sliced_blob_key, plates, lines, unit_cost_minor, unit_price_minor, quantity,"
            " total_minor, created_by, revision_id, part_settings, printer,"
            " machine_rate_breakdown, choices, filament_plan, requotes_quote_id,"
            " library_file_id)"
            " VALUES (COALESCE(%s, gen_random_uuid()::text),"
            " %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)"
            f" RETURNING {_QUOTE}",
            (
                quote_id,
                item_id,
                source,
                sliced_sha256,
                sliced_blob_key,
                Jsonb(list(plates)),
                Jsonb(_dump(list(lines))),
                unit_cost_minor,
                unit_price_minor,
                quantity,
                unit_price_minor * quantity,
                Jsonb(created_by.model_dump(mode="json")),
                revision_id,
                None if part_settings is None else Jsonb(part_settings),
                printer,
                None
                if machine_rate_breakdown is None
                else Jsonb(machine_rate_breakdown.model_dump(mode="json")),
                None if choices is None else Jsonb(choices),
                None if filament_plan is None else Jsonb(filament_plan),
                basis.requotes_quote_id,
                basis.library_file_id,
            ),
        ).fetchone()
        assert row is not None
        return Quote.model_validate(row)

    def quote_basis(self, quote_id: str, *, conn: Conn | None = None) -> QuoteBasis | None:
        """What a slice quote was recorded against (:class:`QuoteBasis`); None for no
        quote ``quote_id``."""
        with self._read(conn) as c:
            row = c.execute(
                "SELECT requotes_quote_id, library_file_id FROM order_item_quotes WHERE id = %s",
                (quote_id,),
            ).fetchone()
        return None if row is None else QuoteBasis(row["requotes_quote_id"], row["library_file_id"])

    def quote(self, quote_id: str, *, conn: Conn | None = None) -> Quote | None:
        with self._read(conn) as c:
            row = c.execute(
                f"SELECT {_QUOTE} FROM order_item_quotes WHERE id = %s", (quote_id,)
            ).fetchone()
        return None if row is None else Quote.model_validate(row)

    def quotes(self, item_id: str, *, conn: Conn | None = None) -> list[Quote]:
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_QUOTE} FROM order_item_quotes WHERE order_item_id = %s"
                " ORDER BY created_at, id",
                (item_id,),
            ).fetchall()
        return [Quote.model_validate(r) for r in rows]

    def accept_quote(self, conn: Conn, item_id: str, quote_id: str) -> Quote:
        """Marks ``quote_id`` accepted and the item's others not, in the caller's
        transaction: the others first, since the partial unique index is checked per
        row as a statement runs (not at its end: `order_item_quotes_accepted` is not
        deferrable, https://www.postgresql.org/docs/17/sql-createindex.html), so one
        statement setting both would trip it between the two rows."""
        conn.execute(
            "UPDATE order_item_quotes SET accepted = false"
            " WHERE order_item_id = %s AND accepted AND id <> %s",
            (item_id, quote_id),
        )
        row = conn.execute(
            "UPDATE order_item_quotes SET accepted = true"
            f" WHERE id = %s AND order_item_id = %s RETURNING {_QUOTE}",
            (quote_id, item_id),
        ).fetchone()
        if row is None:
            raise LookupError(f"no quote {quote_id} of item {item_id}")
        return Quote.model_validate(row)

    def price_requote(
        self,
        conn: Conn,
        quote_id: str,
        policy: RequotePrice,
        agreed: Quote | None,
    ) -> Quote:
        """Records how an accepted settings re-quote prices its item (#9090), in the
        caller's transaction: with `absorb` its price becomes ``agreed``'s and
        ``absorbed_minor`` keeps what its slice priced over that; with `update_charge` its
        own price stands. `absorb` with no ``agreed`` quote keeps its own price."""
        if policy == "absorb" and agreed is not None:
            row = conn.execute(
                "UPDATE order_item_quotes SET price_policy = 'absorb',"
                " absorbed_minor = total_minor - %s, unit_price_minor = %s, total_minor = %s"
                f" WHERE id = %s RETURNING {_QUOTE}",
                (agreed.total_minor, agreed.unit_price_minor, agreed.total_minor, quote_id),
            ).fetchone()
        else:
            row = conn.execute(
                "UPDATE order_item_quotes SET price_policy = %s, absorbed_minor = NULL"
                f" WHERE id = %s RETURNING {_QUOTE}",
                (policy, quote_id),
            ).fetchone()
        if row is None:
            raise LookupError(f"no quote {quote_id}")
        return Quote.model_validate(row)

    def drop_released_holds(self, holder_kind: str, quote_ids: Sequence[str]) -> list[str]:
        """Drop the ``holder_kind`` holds of those of ``quote_ids`` whose item is still
        cancelled or whose order is still closed or cancelled (what a cancel or a close
        released, after its commit), and return their ids. The orders' rows are locked
        first, as every transition locks its order, so a reopen either committed before
        the check (its quotes are left out) or waits for this commit and holds them again:
        never a hold dropped after a reopen took it."""
        if not quote_ids:
            return []
        ids = list(quote_ids)
        with self.transaction() as c:
            c.execute(
                "SELECT o.id FROM orders o WHERE o.id IN (SELECT i.order_id"
                " FROM order_item_quotes q JOIN order_items i ON i.id = q.order_item_id"
                " WHERE q.id = ANY(%s)) ORDER BY o.id FOR SHARE",
                (ids,),
            )
            rows = c.execute(
                "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id IN ("
                "SELECT q.id FROM order_item_quotes q"
                " JOIN order_items i ON i.id = q.order_item_id"
                " JOIN orders o ON o.id = i.order_id"
                " WHERE q.id = ANY(%s)"
                " AND (i.status = 'cancelled' OR o.status IN ('closed', 'cancelled')))"
                " RETURNING holder_id",
                (holder_kind, ids),
            ).fetchall()
        dropped = {row["holder_id"] for row in rows}
        return [quote_id for quote_id in ids if quote_id in dropped]

    def standing_quote_ids(self) -> set[str]:
        """The quotes whose sliced file §3.4 keeps (#4250 Ruling 3): each item's accepted
        quote and its newest unaccepted one, while the item is not cancelled and its
        order neither closed nor cancelled. A fulfilled item's accepted quote stands
        until its order closes."""
        with self._pool.connection() as c:
            rows = c.execute(
                "SELECT q.id FROM order_item_quotes q"
                " JOIN order_items i ON i.id = q.order_item_id"
                " JOIN orders o ON o.id = i.order_id"
                " WHERE i.status <> 'cancelled' AND o.status NOT IN ('closed', 'cancelled')"
                " AND (q.accepted OR q.id = (SELECT n.id FROM order_item_quotes n"
                " WHERE n.order_item_id = q.order_item_id AND NOT n.accepted"
                " ORDER BY n.created_at DESC, n.id DESC LIMIT 1))"
            ).fetchall()
        return {row["id"] for row in rows}

    def unaccept_quotes(self, conn: Conn, item_id: str) -> None:
        """A reference or quantity change drops the accepted quote (Ruling 1); the row
        stays, unaccepted (Ruling 6)."""
        conn.execute(
            "UPDATE order_item_quotes SET accepted = false WHERE order_item_id = %s AND accepted",
            (item_id,),
        )

    # -- fulfilment attempts (§6.1 by hand) -------------------------------------------

    def insert_fulfilment(
        self,
        conn: Conn,
        item_id: str,
        *,
        quantity: int,
        outcome: Outcome,
        created_by: Actor,
        failure_reason: str | None = None,
        started_at: datetime | None = None,
        finished_at: datetime | None = None,
        notes: str = "",
        print_request_id: str | None = None,
        copies: int | None = None,
        sliced_sha256: str | None = None,
        sliced_blob_key: str | None = None,
        archive_ids: Sequence[int] = (),
        purpose: FulfilmentPurpose = "production",
        revision_id: str | None = None,
    ) -> Fulfilment:
        """The item's next attempt; numbered under the order's lock, which every writer
        of an item holds. ``print_request_id`` and the rest are the print path's claim
        (#4719), made before its print starts; ``archive_ids`` the archive a person
        named (#4251). A ``test`` attempt names the ``revision_id`` it printed; a production
        attempt names the item's current revision, the design it prints (#5704)."""
        row = conn.execute(
            "INSERT INTO order_item_fulfilments (order_item_id, attempt, quantity, outcome,"
            " failure_reason, started_at, finished_at, notes, created_by, print_request_id,"
            " copies, sliced_sha256, sliced_blob_key, archive_ids, purpose, revision_id)"
            " VALUES (%s, (SELECT COALESCE(MAX(attempt) + 1, 1) FROM order_item_fulfilments"
            " WHERE order_item_id = %s), %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,"
            " COALESCE(%s, (SELECT current_revision_id FROM order_items WHERE id = %s)))"
            f" RETURNING {_FULFILMENT}",
            (
                item_id,
                item_id,
                quantity,
                outcome,
                failure_reason,
                started_at,
                finished_at,
                notes,
                Jsonb(created_by.model_dump(mode="json")),
                print_request_id,
                copies,
                sliced_sha256,
                sliced_blob_key,
                list(archive_ids),
                purpose,
                revision_id,
                item_id,
            ),
        ).fetchone()
        assert row is not None
        return Fulfilment.model_validate(row)

    def hold_attempt_file(self, conn: Conn, holder_kind: str, key: str, attempt_id: str) -> None:
        """Hold a print attempt's sliced file (§6.1) under ``(holder_kind, attempt_id)``,
        in the caller's transaction: the attempt and its hold commit together."""
        conn.execute(
            "INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES (%s, %s, %s)"
            " ON CONFLICT (key, holder_kind, holder_id) DO NOTHING",
            (key, holder_kind, attempt_id),
        )

    def print_claim(self, request_id: str, *, conn: Conn | None = None) -> Fulfilment | None:
        """The attempt an ``order_item_print`` claimed under ``request_id``, if any."""
        with self._read(conn) as c:
            row = c.execute(
                f"SELECT {_FULFILMENT} FROM order_item_fulfilments WHERE print_request_id = %s",
                (request_id,),
            ).fetchone()
        return None if row is None else Fulfilment.model_validate(row)

    def set_claim_project(self, conn: Conn, attempt_id: str, project_id: int | None) -> None:
        """The Bambuddy project a print claim's run is keyed with (#5263)."""
        conn.execute(
            "UPDATE order_item_fulfilments SET print_project_id = %s, print_project_keyed = true"
            " WHERE id = %s",
            (project_id, attempt_id),
        )

    def claim_project(self, request_id: str) -> tuple[bool, int | None] | None:
        """``(keyed, project_id)`` of the print claim under ``request_id``; ``keyed`` is
        false for a claim from before #5263, which recorded none. None with no claim."""
        with self._read(None) as c:
            row = c.execute(
                "SELECT print_project_keyed, print_project_id FROM order_item_fulfilments"
                " WHERE print_request_id = %s",
                (request_id,),
            ).fetchone()
        if row is None:
            return None
        return bool(row["print_project_keyed"]), row["print_project_id"]

    def attach_print_run(
        self, conn: Conn, attempt_id: str, run_id: str, printer: str | None
    ) -> Fulfilment | None:
        """The run a claimed attempt's print started, once it started; None when the
        attempt is gone or names another run already (one claim, one run)."""
        # The registry row as it is now (§8.4): the attempt keeps it past a rename or delete.
        row = conn.execute(
            "WITH p AS (SELECT serial, name, bambuddy_printer_id FROM printers"
            # The run's `printer` is the registry row's uuid (`print_runs.printer`).
            "  WHERE id = %(printer)s::uuid)"
            " UPDATE order_item_fulfilments SET print_run_id = %(run)s, printer = %(printer)s,"
            " printer_serial = (SELECT serial FROM p), printer_name = (SELECT name FROM p),"
            " bambuddy_printer_id = (SELECT bambuddy_printer_id FROM p)"
            " WHERE id = %(id)s AND (print_run_id IS NULL OR print_run_id = %(run)s)"
            f" RETURNING {_FULFILMENT}",
            {"run": run_id, "printer": printer, "id": attempt_id},
        ).fetchone()
        return None if row is None else Fulfilment.model_validate(row)

    def archive_claimed(self, conn: Conn, archive_id: int) -> bool:
        """Whether an attempt already has Bambuddy archive ``archive_id``: one that named
        it, or one whose print run made it (:meth:`run_archives`'s two links: a queue
        item's send, or a LAN start's record). Asked under a transaction-scoped lock on the
        archive, so two records naming it at once cannot both see it free."""
        conn.execute("SELECT pg_advisory_xact_lock(hashtext('order_archive'), %s)", (archive_id,))
        row = conn.execute(
            "SELECT EXISTS (SELECT 1 FROM order_item_fulfilments WHERE %(a)s = ANY(archive_ids))"
            " OR EXISTS (SELECT 1 FROM print_links l JOIN print_sends s"
            " ON s.subject = l.subject AND s.queue_item_id = l.queue_item_id"
            " JOIN order_item_fulfilments f ON f.print_run_id = s.run_id"
            " WHERE l.archive_id = %(a)s)"
            " OR EXISTS (SELECT 1 FROM lan_print_archives a"
            " JOIN order_item_fulfilments f ON f.print_run_id = a.run_id"
            " WHERE a.archive_id = %(a)s) AS claimed",
            {"a": archive_id},
        ).fetchone()
        return bool(row and row["claimed"])

    def run_archives(self, run_id: str, *, conn: Conn | None = None) -> list[int]:
        """The Bambuddy archives a print run made (§8.2), oldest first. A queue item's
        archive is found by ``print_sends`` of the run, then ``print_links`` by queue item.
        A LAN start has no queue item (#8124), so its archive is found by the start's
        record, ``lan_print_archives`` by run: the API writes that row only when exactly
        one start of the run has the job name the archive's file carries
        (`lan_files.start_by_file`, from the print read, the prints list's scan and the
        orders read), and one archive per start (`lan_files.starts_by_files`,
        `record_lan_start_in`), so two prints of one file never mix. One an
        attempt not of this run names is that attempt's (#5273: named by hand before
        Bambuddy linked it), and left out."""
        with self._read(conn) as c:
            rows = c.execute(
                "WITH found AS (SELECT l.archive_id, l.first_seen FROM print_sends s"
                "  JOIN print_links l"
                "  ON l.subject = s.subject AND l.queue_item_id = s.queue_item_id"
                "  WHERE s.run_id = %(run)s"
                " UNION ALL SELECT a.archive_id, a.first_seen FROM lan_print_archives a"
                "  WHERE a.run_id = %(run)s)"
                " SELECT x.archive_id, min(x.first_seen) AS seen FROM found x"
                " WHERE NOT EXISTS (SELECT 1 FROM order_item_fulfilments f"
                "  WHERE x.archive_id = ANY(f.archive_ids)"
                "  AND f.print_run_id IS DISTINCT FROM %(run)s)"
                " GROUP BY x.archive_id ORDER BY seen, x.archive_id",
                {"run": run_id},
            ).fetchall()
        return [int(row["archive_id"]) for row in rows]

    def lan_candidates(
        self, run_id: str, limit: int, within: timedelta
    ) -> tuple[str, list[int]] | None:
        """For a run with a LAN start that no archive names yet (#8281): the run's subject
        (``print_runs.output_id``), and the archives that a link by content hash gives that
        subject and that name no start yet, at most ``limit``, oldest link first. Such a
        link names no queue item, as Bambuddy's hash found it (`linking.link_lan_starts`,
        `linking.link_archive`). Only the links made from the run's making to ``within``
        after the newest of those starts are taken (#8306): the run's archive is made when
        its print starts, and linked after that. So an archive that never matches (a
        foreign file, a name two runs share) is not read again once that window ends.
        These are candidates only; :meth:`lan_runs` and the file name decide. None for a
        run with no such start."""
        with self._read(None) as c:
            run = c.execute(
                "SELECT r.output_id, r.created_at,"
                " max((e->>'started_at')::timestamptz) AS last_start"
                " FROM print_runs r CROSS JOIN LATERAL jsonb_array_elements("
                "  CASE WHEN jsonb_typeof(r.result->'lan') = 'array' THEN r.result->'lan' END) e"
                " WHERE r.id = %s AND NOT EXISTS (SELECT 1 FROM lan_print_archives a"
                "  WHERE a.run_id = r.id AND a.subtask_name = e->>'subtask_name')"
                " GROUP BY r.output_id, r.created_at",
                (run_id,),
            ).fetchone()
            if run is None:
                return None
            if run["last_start"] is None:
                # No unnamed start has a time, so there is no window to read in. Every
                # writer of `result.lan` sets `started_at` (`LanStarted.started_at` is
                # required), so this holds only for a row written by hand (#8316).
                return str(run["output_id"]), []
            subject = PrintSubject.from_run_subject(run["output_id"]).key
            rows = c.execute(
                "SELECT l.archive_id FROM print_links l WHERE l.subject = %s"
                " AND l.matched_by = 'content_hash' AND l.queue_item_id IS NULL"
                " AND l.first_seen >= %s AND l.first_seen <= %s"
                " AND NOT EXISTS (SELECT 1 FROM lan_print_archives a"
                "  WHERE a.archive_id = l.archive_id)"
                " ORDER BY l.first_seen, l.archive_id LIMIT %s",
                (subject, run["created_at"], run["last_start"] + within, limit),
            ).fetchall()
        return str(run["output_id"]), [int(row["archive_id"]) for row in rows]

    def lan_record(self, run_id: str) -> LanRecord | None:
        """ScadBuddy's own record of a LAN run (#8282): the starts its result lists
        (``print_runs.result.lan``), when its follow read the print settled
        (``print_outcomes.settled_at``) and how it ended (``print_outcomes.outcome``), and
        what its starts booked in the filament ledger (`filament/prints.py` `run_uses`).
        None for a run with no LAN start (Bambuddy's queue), or whose row is pruned. None
        also for a ``result.lan`` that does not parse (#8330): the error is logged, and the
        attempt takes its facts from its archives."""
        with self._read(None) as c:
            row = c.execute(
                "SELECT r.result -> 'lan' AS lan, o.settled_at, o.outcome FROM print_runs r"
                " LEFT JOIN print_outcomes o ON o.run_id = r.id WHERE r.id = %s",
                (run_id,),
            ).fetchone()
            if row is None or not isinstance(row["lan"], list) or not row["lan"]:
                return None
            try:
                starts = _LAN_STARTS.validate_python(row["lan"])
            except ValidationError as error:
                # Only the error count and the first location: never the payload.
                first = error.errors(include_input=False)[0]
                logger.warning(
                    "the LAN starts of print run %s do not parse (%d errors; first at %s: %s)",
                    run_id,
                    error.error_count(),
                    first["loc"],
                    first["msg"],
                )
                return None
            uses = run_uses(c, run_id)
        return LanRecord(
            starts=starts, settled_at=row["settled_at"], uses=uses, outcome=row["outcome"]
        )

    def run_uses(self, run_ids: Iterable[str]) -> dict[str, list[RunUse]]:
        """Each run's uses as the ledger booked them (`filament/prints.py` `runs_uses`), by
        run id, in one query: what the costs read prices an attempt's spools from."""
        with self._read(None) as c:
            return runs_uses(c, set(run_ids))

    def lan_runs(self, run_subject: str, subtask_names: list[str]) -> list[PrintRun]:
        """The subject's runs with a LAN start under one of ``subtask_names``, as
        `PrintRunStore.lan_started` reads them (#8281)."""
        with self._read(None) as c:
            return lan_started_in(c, run_subject, subtask_names)

    def record_lan_start(self, link: LanArchiveLink) -> bool:
        """Record the LAN start an archive became, as `PrintLinkStore.record_lan_start`
        does (#8281). The first record of the archive and of the start is kept (#8306);
        False when the archive's record is not this start."""
        with self._write(None) as c:
            return record_lan_start_in(c, link)

    def archive_origin(self, archive_id: int, *, conn: Conn | None = None) -> ArchiveOrigin | None:
        """What printed Bambuddy archive ``archive_id`` (#4777): the output or library file
        whose link owns it, an output's before a library file's, both before an import's,
        as every owner lookup orders (``bambuddy/print_links.py`` ``_OWNER_ORDER``); None
        when ScadBuddy printed neither, an import's included (#6394: onto a library file
        too)."""
        with self._read(conn) as c:
            row = c.execute(
                "SELECT subject, matched_by FROM print_links WHERE archive_id = %s"
                " ORDER BY (matched_by = 'import'), (subject LIKE 'library:%%'), first_seen,"
                " subject, queue_item_id"
                " LIMIT 1",
                (archive_id,),
            ).fetchone()
        if row is None:
            return None
        kind, _, key = str(row["subject"]).partition(":")
        if row["matched_by"] == "import":
            # A print a person imported onto a model (#4698) or a library file (#6394):
            # ScadBuddy did not print it, so its file is copied as any other archive's.
            return None
        if kind == "library":
            return ArchiveOrigin(output_id=None, library_file_id=int(key))
        return ArchiveOrigin(output_id=key, library_file_id=None)

    def archive_run_plates(
        self, archive_id: int, *, conn: Conn | None = None
    ) -> list[tuple[int | None, int | None]]:
        """Every plate of the print run that made ``archive_id`` (#4777): each queue item
        the run sent for the archive's owner, as ``(plate_id, archive_id)``, the archive
        None for a plate Bambuddy has reported none for, by plate. Empty when the archive
        is no run's (a print ScadBuddy never sent, or a send recorded before runs were).

        A LAN run sends no queue item (#8283): its plates are its LAN starts
        (``print_runs.result -> 'lan'``), each with the archive ``lan_print_archives``
        records for that start, then, unless the run has stopped (``lan_stopped``), each
        plate still in ``lan_waiting``, with None. When the run's row was pruned, the
        starts recorded there are what is left."""
        with self._read(conn) as c:
            rows = c.execute(
                "WITH owner AS (SELECT subject, queue_item_id FROM print_links"
                "  WHERE archive_id = %(a)s"
                "  ORDER BY (matched_by = 'import'), (subject LIKE 'library:%%'), first_seen,"
                "  subject, queue_item_id"
                "  LIMIT 1),"
                " run AS (SELECT s.subject, s.run_id FROM print_sends s JOIN owner o"
                "  ON s.subject = o.subject AND s.queue_item_id = o.queue_item_id"
                "  WHERE s.run_id IS NOT NULL)"
                " SELECT s.plate_id, (SELECT min(l.archive_id) FROM print_links l"
                "  WHERE l.subject = s.subject AND l.queue_item_id = s.queue_item_id) AS archive_id"
                " FROM print_sends s JOIN run r ON s.subject = r.subject AND s.run_id = r.run_id"
                " ORDER BY s.plate_id NULLS LAST, s.queue_item_id",
                {"a": archive_id},
            ).fetchall()
            lan = not rows and not self._owned_by_import(c, archive_id)
            if lan:
                rows = c.execute(
                    "WITH run AS (SELECT run_id FROM lan_print_archives WHERE archive_id = %(a)s),"
                    " runs AS (SELECT r.run_id, p.result FROM run r"
                    "  JOIN print_runs p ON p.id = r.run_id),"
                    # A plate only as `print_links._LAN_JOBS` reads one (#8078, #8083): a
                    # start's bad `plate_id` (2.0, 10**12, 0) is no plate, never an error.
                    " starts AS (SELECT r.run_id, e->>'subtask_name' AS subtask,"
                    # Ordered as text (#8336): a bad `started_at` must not fail the read.
                    # The text order is the time order only while every writer stores UTC
                    # in pydantic's `Z` form (`LanStarted.started_at`, from the reports'
                    # `received_at`); a writer that keeps another offset changes it.
                    "  e->>'started_at' AS started_at,"
                    "  CASE WHEN jsonb_typeof(e->'plate_id') = 'number'"
                    "   AND e->>'plate_id' ~ '^[1-9][0-9]{0,8}$'"
                    "   THEN (e->>'plate_id')::int END AS plate"
                    "  FROM runs r,"
                    "  jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'lan') = 'array'"
                    "   THEN r.result->'lan' END) AS e),"
                    # The plates still to start (#4541, `lan_waiting`), as the queue path's
                    # sends list a plate not yet archived; none once the run stopped.
                    " waiting AS (SELECT CASE WHEN jsonb_typeof(w) = 'number'"
                    "   AND w::text ~ '^[1-9][0-9]{0,8}$' THEN w::text::int END AS plate, n"
                    "  FROM runs r, jsonb_array_elements("
                    "   CASE WHEN jsonb_typeof(r.result->'lan_waiting') = 'array'"
                    "   AND jsonb_typeof(r.result->'lan_stopped') IS DISTINCT FROM 'object'"
                    "   THEN r.result->'lan_waiting' END) WITH ORDINALITY AS x(w, n))"
                    # A start from before #4541 has no plate: the recorded archive's, if any.
                    " SELECT plate_id, archive_id FROM ("
                    "  SELECT COALESCE(s.plate, a.plate_id) AS plate_id, a.archive_id,"
                    "   0 AS later, s.started_at, 0::bigint AS n"
                    "  FROM starts s LEFT JOIN LATERAL (SELECT min(l.archive_id) AS archive_id,"
                    "   min(l.plate_id) AS plate_id FROM lan_print_archives l"
                    "   WHERE l.run_id = s.run_id AND l.subtask_name = s.subtask) a ON true"
                    "  UNION ALL SELECT plate, NULL, 1, NULL, n FROM waiting) AS plates"
                    " ORDER BY plate_id NULLS LAST, later, started_at, n",
                    {"a": archive_id},
                ).fetchall()
            if lan and not rows:
                rows = c.execute(
                    "SELECT l.plate_id, l.archive_id FROM lan_print_archives l"
                    " JOIN lan_print_archives a ON a.run_id = l.run_id AND a.archive_id = %(a)s"
                    " ORDER BY l.plate_id NULLS LAST, l.archive_id",
                    {"a": archive_id},
                ).fetchall()
        return [(row["plate_id"], row["archive_id"]) for row in rows]

    @staticmethod
    def _owned_by_import(c: Conn, archive_id: int) -> bool:
        """Whether an `import` link owns ``archive_id`` (#4698, #6394), in the order
        ``archive_origin`` reads owners: ScadBuddy did not print it, so no run's."""
        row = c.execute(
            "SELECT matched_by FROM print_links WHERE archive_id = %s"
            " ORDER BY (matched_by = 'import'), (subject LIKE 'library:%%'), first_seen,"
            " subject, queue_item_id LIMIT 1",
            (archive_id,),
        ).fetchone()
        return row is not None and row["matched_by"] == "import"

    def archive_copy(self, archive_id: int) -> int | None:
        """The native library file archive ``archive_id`` was copied to (#4777), if any."""
        with self._read(None) as c:
            row = c.execute(
                "SELECT library_file_id FROM archive_library_copies WHERE archive_id = %s",
                (archive_id,),
            ).fetchone()
        return None if row is None else int(row["library_file_id"])

    def record_archive_copy(
        self, archive_id: int, library_file_id: int, *, replace: int | None
    ) -> int:
        """Records the copy of ``archive_id``; the copy that stands after it. A copy recorded
        meanwhile by another pick wins, unless it is ``replace`` (the copy found gone)."""
        with self.transaction() as conn:
            row = conn.execute(
                "INSERT INTO archive_library_copies (archive_id, library_file_id)"
                " VALUES (%(a)s, %(f)s) ON CONFLICT (archive_id) DO UPDATE"
                " SET library_file_id = EXCLUDED.library_file_id, copied_at = clock_timestamp()"
                " WHERE archive_library_copies.library_file_id = %(old)s"
                " RETURNING library_file_id",
                {"a": archive_id, "f": library_file_id, "old": replace},
            ).fetchone()
            if row is None:
                row = conn.execute(
                    "SELECT library_file_id FROM archive_library_copies WHERE archive_id = %s",
                    (archive_id,),
                ).fetchone()
        assert row is not None
        return int(row["library_file_id"])

    def archives_named_elsewhere(
        self, conn: Conn, attempt_id: str, archive_ids: Sequence[int]
    ) -> list[int]:
        """Of ``archive_ids``, those an attempt other than ``attempt_id`` names, asked
        under :meth:`archive_claimed`'s lock on each, so a hand attempt naming one cannot
        commit between this and the caller's write (#5273)."""
        for archive_id in sorted(set(archive_ids)):
            conn.execute(
                "SELECT pg_advisory_xact_lock(hashtext('order_archive'), %s)", (archive_id,)
            )
        rows = conn.execute(
            "SELECT DISTINCT a FROM order_item_fulfilments f, unnest(f.archive_ids) a"
            " WHERE f.id <> %s AND a = ANY(%s) ORDER BY a",
            (attempt_id, list(archive_ids)),
        ).fetchall()
        return [int(row["a"]) for row in rows]

    def archive_copied(self, attempt_id: str) -> bool:
        """Whether the attempt's archive facts were copied once (``archive_copied``): a
        later `set_archive_facts` keeps its times (#5273)."""
        with self._read(None) as c:
            row = c.execute(
                "SELECT archive_copied FROM order_item_fulfilments WHERE id = %s", (attempt_id,)
            ).fetchone()
        return row is not None and bool(row["archive_copied"])

    def set_archive_facts(
        self,
        attempt_id: str,
        archive_ids: Sequence[int],
        *,
        started_at: datetime | None,
        finished_at: datetime | None,
        actual_seconds: int | None,
        actual_grams: float | None,
        conn: Conn,
    ) -> Fulfilment | None:
        """What the attempt's archives say (§8.2), in the caller's transaction, which holds
        the order's lock (``Lifecycle.record_archive_facts``). The times are written by the first
        copy only, and one the archives do not give stays as the print path recorded it,
        so a time a person corrected since (``PATCH``) is never put back. An attempt
        recorded naming its archive (#4251) has its ids before its first copy, so the
        first is told by ``archive_copied`` (#5273), never by the facts copied."""
        first = "NOT archive_copied"
        row = conn.execute(
            "UPDATE order_item_fulfilments SET archive_ids = %s, archive_copied = true,"
            # The times only on the first copy: one a person corrected since stands.
            f" started_at = CASE WHEN {first} THEN coalesce(%s, started_at)"
            "  ELSE started_at END,"
            f" finished_at = CASE WHEN {first} THEN coalesce(%s, finished_at)"
            "  ELSE finished_at END,"
            " actual_seconds = %s, actual_grams = %s"
            f" WHERE id = %s RETURNING {_FULFILMENT}",
            (
                list(archive_ids),
                started_at,
                finished_at,
                actual_seconds,
                actual_grams,
                attempt_id,
            ),
        ).fetchone()
        return None if row is None else Fulfilment.model_validate(row)

    def print_starting(self, item_id: str, *, conn: Conn | None = None) -> bool:
        """Whether an ``order_item_print`` operation of the item is still running: its
        claim's print may yet start."""
        with self._read(conn) as c:
            row = c.execute(
                "SELECT 1 FROM operations WHERE kind = 'order_item_print' AND subject = %s"
                " AND status = 'running' LIMIT 1",
                (f"order_item:{item_id}",),
            ).fetchone()
        return row is not None

    def print_in_flight(self, item_id: str, *, conn: Conn | None = None) -> Fulfilment | None:
        """The item's print attempt still open, of either purpose, if any: claimed for a
        print (its run attached or not yet), its outcome not yet known and no end
        recorded, as ``following`` reads an open attempt."""
        with self._read(conn) as c:
            row = c.execute(
                f"SELECT {_FULFILMENT} FROM order_item_fulfilments WHERE order_item_id = %s"
                " AND print_request_id IS NOT NULL AND outcome = 'unknown'"
                " AND finished_at IS NULL ORDER BY attempt LIMIT 1",
                (item_id,),
            ).fetchone()
        return None if row is None else Fulfilment.model_validate(row)

    def release_print_claim(self, conn: Conn, holder_kind: str, attempt_id: str) -> None:
        """A claim whose print was refused before it started: its row and its hold go,
        in the caller's transaction, as if it was never made. A file attached to it in
        between becomes its item's, so none names an attempt that is gone."""
        conn.execute(
            "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id = %s",
            (holder_kind, attempt_id),
        )
        moved = conn.execute(
            "SELECT DISTINCT attempt_item_id FROM entity_attachments WHERE subject = %s",
            (fulfilment_subject(attempt_id),),
        ).fetchall()
        for moving in moved:
            item_id = moving["attempt_item_id"]
            entity_id = self._entities.ensure(conn, EntityRef("order_item", item_id))
            conn.execute(
                "UPDATE entity_attachments SET subject = %s, entity_id = %s,"
                " attempt_item_id = NULL WHERE subject = %s AND attempt_item_id = %s",
                (
                    f"order_item:{item_id}",
                    entity_id,
                    fulfilment_subject(attempt_id),
                    item_id,
                ),
            )
        # A test print's photo stays its revision's, naming no attempt.
        conn.execute(
            "UPDATE entity_attachments SET fulfilment_id = NULL WHERE fulfilment_id = %s",
            (attempt_id,),
        )
        conn.execute("DELETE FROM order_item_fulfilments WHERE id = %s", (attempt_id,))

    def runs_newest(self, run_id: str) -> bool:
        """Whether ``run_id`` is its subject's newest succeeded run, the one a print's
        progress and outcome are read against (``bambuddy/outcomes.py``)."""
        with self._read(None) as c:
            row = c.execute(
                "SELECT n.id FROM print_runs r JOIN LATERAL ("
                " SELECT id FROM print_runs WHERE output_id = r.output_id"
                " AND status = 'succeeded' ORDER BY created_at DESC LIMIT 1) n ON true"
                " WHERE r.id = %s",
                (run_id,),
            ).fetchone()
        return row is not None and row["id"] == run_id

    def print_attempt(self, run_id: str, *, conn: Conn | None = None) -> Fulfilment | None:
        """The attempt a print run started (#4719), if any."""
        with self._read(conn) as c:
            row = c.execute(
                f"SELECT {_FULFILMENT} FROM order_item_fulfilments WHERE print_run_id = %s",
                (run_id,),
            ).fetchone()
        return None if row is None else Fulfilment.model_validate(row)

    def following(self, subject: str | None = None) -> list[tuple[str, str, str]]:
        """The print attempts the print follow still settles, ``(order id, item id, run
        id)``: an outcome not yet known and no end recorded, by hand or by the follow.
        With ``subject`` (a run subject, an output's id), only its runs'."""
        with self._read(None) as c:
            if subject is None:
                rows = c.execute(
                    "SELECT i.order_id, f.order_item_id, f.print_run_id"
                    " FROM order_item_fulfilments f JOIN order_items i ON i.id = f.order_item_id"
                    " WHERE f.print_run_id IS NOT NULL AND f.outcome = 'unknown'"
                    " AND f.finished_at IS NULL ORDER BY f.created_at"
                ).fetchall()
            else:
                rows = c.execute(
                    "SELECT i.order_id, f.order_item_id, f.print_run_id"
                    " FROM order_item_fulfilments f JOIN order_items i ON i.id = f.order_item_id"
                    " JOIN print_runs r ON r.id = f.print_run_id"
                    " WHERE f.outcome = 'unknown' AND f.finished_at IS NULL"
                    " AND r.output_id = %s ORDER BY f.created_at",
                    (subject,),
                ).fetchall()
        return [(row["order_id"], row["order_item_id"], row["print_run_id"]) for row in rows]

    def print_state(
        self, run_id: str, *, conn: Conn | None = None
    ) -> tuple[str | None, str | None, str | None]:
        """What the print path recorded of ``run_id``: the run's status (``running``,
        ``succeeded``, ``failed``; None once its row is pruned), its refusal's detail, and
        its print's outcome (``print_outcomes``, #2665; None until it settled)."""
        with self._read(conn) as c:
            row = c.execute(
                "SELECT r.status, r.error ->> 'detail' AS detail, o.outcome"
                " FROM (SELECT %s::text AS id) k"
                " LEFT JOIN print_runs r ON r.id = k.id"
                " LEFT JOIN print_outcomes o ON o.run_id = k.id",
                (run_id,),
            ).fetchone()
        assert row is not None
        return row["status"], row["detail"], row["outcome"]

    def update_fulfilment(
        self,
        conn: Conn,
        fulfilment_id: str,
        *,
        quantity: int | UnsetType = UNSET,
        outcome: Outcome | UnsetType = UNSET,
        failure_reason: str | UnsetType | None = UNSET,
        started_at: datetime | UnsetType | None = UNSET,
        finished_at: datetime | UnsetType | None = UNSET,
        notes: str | UnsetType = UNSET,
    ) -> Fulfilment:
        fields = {
            "quantity": quantity,
            "outcome": outcome,
            "failure_reason": failure_reason,
            "started_at": started_at,
            "finished_at": finished_at,
            "notes": notes,
        }
        row = _update(
            conn, "order_item_fulfilments", fulfilment_id, fields, _FULFILMENT, stamp=False
        )
        if row is None:
            raise LookupError(f"no fulfilment {fulfilment_id}")
        return Fulfilment.model_validate(row)

    def accept_fulfilment(self, conn: Conn, fulfilment_id: str, at: datetime) -> Fulfilment:
        row = conn.execute(
            "UPDATE order_item_fulfilments SET accepted_at = COALESCE(accepted_at, %s)"
            f" WHERE id = %s RETURNING {_FULFILMENT}",
            (at, fulfilment_id),
        ).fetchone()
        if row is None:
            raise LookupError(f"no fulfilment {fulfilment_id}")
        return Fulfilment.model_validate(row)

    def stamp_media_checked(self, fulfilment_id: str, at: datetime) -> None:
        """The media import read the attempt's archives at ``at`` (spec 2026-11-05 §4.6)."""
        with self._write(None) as c:
            c.execute(
                "UPDATE order_item_fulfilments SET media_checked_at = %s WHERE id = %s",
                (at, fulfilment_id),
            )

    def attempts_missing_media(
        self, created_after: datetime, checked_before: datetime, limit: int, *, batch: int
    ) -> list[str]:
        """The attempts made after ``created_after`` and not read for media since
        ``checked_before`` that still lack a medium (spec 2026-11-05 §4.6): one of their
        archives has no finish photo or no timelapse copy on the attempt or on its item (a
        copy from before #5268), and the import did not refuse it as too large at ``limit``
        bytes (the upload limit) or more (#7281 review), and the last step did not find
        it not offered by an archive past ``FRESH`` (#7453). An attempt whose print
        recording makes a timelapse, or that holds a copy of a recording's timelapse, lacks
        no timelapse (#7331, #10626: ``RECORDING_TIMELAPSE``; #10671: `recording_copy`). A
        settled run's attempt with
        no archive copied yet counts too, as its outcome may have been missed. At most
        ``batch`` of them, least lately read first (#7453)."""
        with self._read(None) as c:
            rows = c.execute(
                "SELECT f.id FROM order_item_fulfilments f"
                " WHERE f.created_at > %(after)s"
                # The predicate of the partial index order_item_fulfilments_media_sweep.
                " AND (f.archive_ids <> '{}' OR f.print_run_id IS NOT NULL)"
                " AND (f.media_checked_at IS NULL OR f.media_checked_at <= %(before)s)"
                " AND ((f.archive_ids = '{}'"
                "  AND f.print_run_id IS NOT NULL AND f.finished_at IS NOT NULL)"
                "  OR EXISTS (SELECT 1 FROM unnest(f.archive_ids) a(id)"
                "   CROSS JOIN (VALUES ('finished_photo'), ('timelapse')) m(media)"
                "   WHERE NOT EXISTS (SELECT 1 FROM entity_attachments e"
                "    WHERE e.subject IN ('order_item_fulfilment:' || f.id,"
                "     'order_item:' || f.order_item_id)"
                "    AND e.archive_id = a.id AND e.archive_media = m.media)"
                "   AND NOT EXISTS (SELECT 1 FROM order_attempt_media_refusals r"
                "    WHERE r.fulfilment_id = f.id AND r.archive_id = a.id"
                "    AND r.archive_media = m.media AND r.limit_bytes >= %(limit)s)"
                "   AND NOT EXISTS (SELECT 1 FROM order_attempt_media_not_offered n"
                "    WHERE n.fulfilment_id = f.id AND n.archive_id = a.id"
                "    AND n.archive_media = m.media)"
                "   AND NOT (m.media = 'timelapse' AND (EXISTS (SELECT 1"
                "    FROM print_recording_links l JOIN print_recordings r ON r.id = l.recording_id"
                "    WHERE l.kind = 'order_attempt' AND l.ref = f.id::text"
                f"    AND {RECORDING_TIMELAPSE})"
                f"    OR {ATTEMPT_COPY}))))"
                " ORDER BY f.media_checked_at NULLS FIRST, f.created_at, f.id"
                " LIMIT %(batch)s",
                {
                    "after": created_after,
                    "before": checked_before,
                    "limit": limit,
                    "batch": batch,
                },
            ).fetchall()
        return [row["id"] for row in rows]

    def unaccept_fulfilment(self, conn: Conn, fulfilment_id: str) -> Fulfilment:
        """An unfulfil (#4952): the attempt stays, no longer counted as made."""
        row = conn.execute(
            "UPDATE order_item_fulfilments SET accepted_at = NULL"
            f" WHERE id = %s RETURNING {_FULFILMENT}",
            (fulfilment_id,),
        ).fetchone()
        if row is None:
            raise LookupError(f"no fulfilment {fulfilment_id}")
        return Fulfilment.model_validate(row)

    def fulfilment(self, fulfilment_id: str, *, conn: Conn | None = None) -> Fulfilment | None:
        with self._read(conn) as c:
            row = c.execute(
                f"SELECT {_FULFILMENT} FROM order_item_fulfilments WHERE id = %s", (fulfilment_id,)
            ).fetchone()
        return None if row is None else Fulfilment.model_validate(row)

    def fulfilments(
        self,
        item_id: str,
        *,
        conn: Conn | None = None,
        purpose: FulfilmentPurpose | None = "production",
    ) -> list[Fulfilment]:
        """The item's attempts; ``purpose`` None is every one, test prints too."""
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_FULFILMENT} FROM order_item_fulfilments WHERE order_item_id = %s"
                " AND (%s::text IS NULL OR purpose = %s) ORDER BY attempt",
                (item_id, purpose, purpose),
            ).fetchall()
        return [Fulfilment.model_validate(r) for r in rows]

    # -- the costs read's rows (job cost spec §5, §8; #5326, #5327) ----------------------

    def fulfilled_items(
        self, slug: str, currency: str, since: datetime, limit: int
    ) -> list[tuple[Order, str]]:
        """The newest ``limit`` items of ``slug`` that are ``fulfilled`` on an order in
        ``currency`` that is not cancelled, each with its order, newest first. An item's
        time is its last accepted attempt's ``accepted_at``, which must be at or after
        ``since`` (job cost spec §6.3, #5328). An item with no accepted attempt is left
        out. That excludes nothing today: ``Lifecycle.accept_fulfilment`` is the only
        write that makes an item ``fulfilled``, and it sets ``accepted_at``. No update time
        stands in for it, since any later edit moves ``updated_at``."""
        with self._pool.connection() as c:
            rows = c.execute(
                "SELECT i.id AS item_id, i.order_id FROM order_items i"
                " JOIN orders o ON o.id = i.order_id"
                " JOIN LATERAL (SELECT max(f.accepted_at) AS done FROM order_item_fulfilments f"
                "  WHERE f.order_item_id = i.id AND f.accepted_at IS NOT NULL) a ON true"
                " WHERE i.slug = %s AND i.status = 'fulfilled' AND o.status <> 'cancelled'"
                " AND o.currency = %s AND a.done >= %s"
                " ORDER BY a.done DESC, i.id DESC LIMIT %s",
                (slug, currency, since, limit),
            ).fetchall()
            ids = sorted({row["order_id"] for row in rows})
            orders = {
                row["id"]: Order.model_validate(row)
                for row in c.execute(
                    f"SELECT {_ORDER} FROM orders WHERE id = ANY(%s)", (ids,)
                ).fetchall()
            }
        return [(orders[row["order_id"]], row["item_id"]) for row in rows]

    def cost_rows(self, orders: Sequence[Order]) -> CostRows:
        """Every row the costs read needs of ``orders``, in one query per table on one
        connection, whatever their number: the order page reads one order, the list a page."""
        ids = [order.id for order in orders]
        rows = CostRows(orders={order.id: order for order in orders})
        if not ids:
            return rows
        with self._pool.connection() as c:
            for row in c.execute(
                f"SELECT {_ITEM} FROM order_items WHERE order_id = ANY(%s) ORDER BY position, id",
                (ids,),
            ).fetchall():
                item = _item_of(row)
                rows.items.setdefault(item.order_id, []).append(item)
            for row in c.execute(
                f"SELECT {_QUOTE} FROM order_item_quotes WHERE order_item_id IN"
                " (SELECT id FROM order_items WHERE order_id = ANY(%s)) ORDER BY created_at, id",
                (ids,),
            ).fetchall():
                quote = Quote.model_validate(row)
                rows.quotes.setdefault(quote.order_item_id, []).append(quote)
            # Every attempt, test prints too (#5280): no purpose filter.
            for row in c.execute(
                f"SELECT {_FULFILMENT} FROM order_item_fulfilments WHERE order_item_id IN"
                " (SELECT id FROM order_items WHERE order_id = ANY(%s)) ORDER BY attempt",
                (ids,),
            ).fetchall():
                attempt = Fulfilment.model_validate(row)
                rows.fulfilments.setdefault(attempt.order_item_id, []).append(attempt)
            for row in c.execute(
                f"SELECT {_TIME_ENTRY} FROM order_time_entries WHERE order_id = ANY(%s)"
                " ORDER BY created_at, id",
                (ids,),
            ).fetchall():
                time = TimeEntry.model_validate(row)
                rows.time_entries.setdefault(time.order_id, []).append(time)
            for row in c.execute(
                f"SELECT {_COST_ENTRY} FROM order_cost_entries WHERE order_id = ANY(%s)"
                " ORDER BY created_at, id",
                (ids,),
            ).fetchall():
                cost = CostEntry.model_validate(row)
                rows.cost_entries.setdefault(cost.order_id, []).append(cost)
            for row in c.execute(
                "SELECT order_id, cost_minor FROM order_shipments WHERE order_id = ANY(%s)",
                (ids,),
            ).fetchall():
                shipped = rows.shipping_minor.get(row["order_id"], 0)
                rows.shipping_minor[row["order_id"]] = shipped + (row["cost_minor"] or 0)
            for row in c.execute(
                f"SELECT {_CHARGE} FROM order_charges WHERE order_id = ANY(%s)"
                " ORDER BY position, id",
                (ids,),
            ).fetchall():
                charge = Charge.model_validate(row)
                rows.charges.setdefault(charge.order_id, []).append(charge)
            # One reading with a re-cost's (`parts_moved`, R-P2-31).
            items = [
                r["id"]
                for r in c.execute(
                    "SELECT id FROM order_items WHERE order_id = ANY(%s)", (ids,)
                ).fetchall()
            ]
            rows.parts.update(parts_moved(parts_moves(c, items)))
        return rows

    # -- shipments (§6.3) -------------------------------------------------------------

    def _shipment_of(self, conn: Conn, row: DictRow) -> Shipment:
        items = conn.execute(
            "SELECT order_item_id, quantity FROM order_shipment_items WHERE shipment_id = %s"
            " ORDER BY order_item_id",
            (row["id"],),
        ).fetchall()
        return Shipment(**row, items=[ShipmentItem.model_validate(i) for i in items])

    def _set_shipment_items(
        self, conn: Conn, shipment_id: str, items: Sequence[tuple[str, int]]
    ) -> None:
        conn.execute("DELETE FROM order_shipment_items WHERE shipment_id = %s", (shipment_id,))
        for item_id, quantity in items:
            conn.execute(
                "INSERT INTO order_shipment_items (shipment_id, order_item_id, quantity)"
                " VALUES (%s, %s, %s)",
                (shipment_id, item_id, quantity),
            )

    def insert_shipment(
        self,
        conn: Conn,
        order_id: str,
        *,
        carrier: str | None,
        service: str | None,
        tracking: str | None,
        shipped_at: datetime | None,
        address: AddressSnapshot | None,
        cost_minor: int | None,
        notes: str,
        items: Sequence[tuple[str, int]],
    ) -> Shipment:
        row = conn.execute(
            "INSERT INTO order_shipments (order_id, carrier, service, tracking, shipped_at,"
            " address, cost_minor, notes) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)"
            f" RETURNING {_SHIPMENT}",
            (order_id, carrier, service, tracking, shipped_at, _jsonb(address), cost_minor, notes),
        ).fetchone()
        assert row is not None
        self._set_shipment_items(conn, row["id"], items)
        return self._shipment_of(conn, row)

    def update_shipment(
        self,
        conn: Conn,
        shipment_id: str,
        *,
        carrier: str | UnsetType | None = UNSET,
        service: str | UnsetType | None = UNSET,
        tracking: str | UnsetType | None = UNSET,
        shipped_at: datetime | UnsetType | None = UNSET,
        address: AddressSnapshot | UnsetType | None = UNSET,
        cost_minor: int | UnsetType | None = UNSET,
        notes: str | UnsetType = UNSET,
        items: Sequence[tuple[str, int]] | UnsetType = UNSET,
    ) -> Shipment:
        fields = {
            "carrier": carrier,
            "service": service,
            "tracking": tracking,
            "shipped_at": shipped_at,
            "address": _jsonb(address),
            "cost_minor": cost_minor,
            "notes": notes,
        }
        row = _update(conn, "order_shipments", shipment_id, fields, _SHIPMENT, stamp=False)
        if row is None:
            raise LookupError(f"no shipment {shipment_id}")
        if not isinstance(items, UnsetType):
            self._set_shipment_items(conn, shipment_id, items)
        return self._shipment_of(conn, row)

    def shipment(self, shipment_id: str, *, conn: Conn | None = None) -> Shipment | None:
        with self._read(conn) as c:
            row = c.execute(
                f"SELECT {_SHIPMENT} FROM order_shipments WHERE id = %s", (shipment_id,)
            ).fetchone()
            return None if row is None else self._shipment_of(c, row)

    def shipments(self, order_id: str, *, conn: Conn | None = None) -> list[Shipment]:
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_SHIPMENT} FROM order_shipments WHERE order_id = %s"
                " ORDER BY created_at, id",
                (order_id,),
            ).fetchall()
            return [self._shipment_of(c, r) for r in rows]

    # -- charges and payments (§3.2) --------------------------------------------------

    def charges(self, order_id: str, *, conn: Conn | None = None) -> list[Charge]:
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_CHARGE} FROM order_charges WHERE order_id = %s"
                # The typed charges, then the purchases, the handling fee and the auto tax.
                " ORDER BY auto, kind = 'handling', kind = 'purchase', position, id",
                (order_id,),
            ).fetchall()
        return [Charge.model_validate(r) for r in rows]

    def replace_charges(
        self, conn: Conn, order_id: str, charges: Sequence[ChargeInput]
    ) -> list[Charge]:
        """The typed charges, replaced whole (§4's `PATCH` row). The auto tax row
        (#5281) and the `LIFECYCLE_CHARGES` rows (#6133) are not among them: they stay, and
        the typed rows come before them. A charge of a `LIFECYCLE_CHARGES` kind in
        ``charges`` is not written."""
        conn.execute(
            "DELETE FROM order_charges WHERE order_id = %s AND NOT auto AND kind <> ALL(%s)",
            (order_id, sorted(LIFECYCLE_CHARGES)),
        )
        typed = [charge for charge in charges if charge.kind not in LIFECYCLE_CHARGES]
        for position, charge in enumerate(typed):
            conn.execute(
                "INSERT INTO order_charges"
                " (order_id, kind, label, amount_minor, position, shipping_option_id)"
                " VALUES (%s, %s, %s, %s, %s, %s)",
                (
                    order_id,
                    charge.kind,
                    charge.label,
                    charge.amount_minor,
                    position,
                    charge.shipping_option_id,
                ),
            )
        conn.execute("UPDATE orders SET updated_at = now() WHERE id = %s", (order_id,))
        return self.charges(order_id, conn=conn)

    def set_auto_tax(
        self, conn: Conn, order_id: str, *, label: str, amount_minor: Money | None
    ) -> None:
        """The order's auto tax row (#5281) set to ``amount_minor``, or deleted with
        None. One row at most (``order_charges_auto_tax``)."""
        if amount_minor is None:
            conn.execute("DELETE FROM order_charges WHERE order_id = %s AND auto", (order_id,))
            return
        conn.execute(
            "INSERT INTO order_charges (order_id, kind, label, amount_minor, position, auto)"
            " VALUES (%s, 'tax', %s, %s, 0, true)"
            " ON CONFLICT (order_id) WHERE auto"
            " DO UPDATE SET label = EXCLUDED.label, amount_minor = EXCLUDED.amount_minor",
            (order_id, label, amount_minor),
        )

    def payments(self, order_id: str, *, conn: Conn | None = None) -> list[Payment]:
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_PAYMENT} FROM order_payments WHERE order_id = %s"
                " ORDER BY created_at, id",
                (order_id,),
            ).fetchall()
        return [Payment.model_validate(r) for r in rows]

    def insert_payment(
        self,
        conn: Conn,
        order_id: str,
        *,
        amount_minor: int,
        method: str | None,
        reference: str | None,
        received_at: datetime | None,
        notes: str,
        provider: str | None = None,
        payment_request_id: str | None = None,
        details: PaymentDetails | None = None,
        request_details: bool = False,
    ) -> Payment:
        """#8685: a provider payment keeps its event's ``details``; with ``request_details``
        (a payment that pays its request) they start from what the request keeps, its
        capture answer's, with the event's own fields over them."""
        row = conn.execute(
            "INSERT INTO order_payments"
            " (order_id, amount_minor, method, reference, received_at, notes, provider,"
            " payment_request_id, provider_details)"
            " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, nullif(coalesce((SELECT"
            " provider_details FROM payment_requests WHERE %s AND id = %s), '{}'::jsonb)"
            " || coalesce(%s::jsonb, '{}'::jsonb), '{}'::jsonb))"
            f" RETURNING {_PAYMENT}",
            (
                order_id,
                amount_minor,
                method,
                reference,
                received_at,
                notes,
                provider,
                payment_request_id,
                request_details and provider is not None,
                payment_request_id,
                _details_json(details),
            ),
        ).fetchone()
        assert row is not None
        conn.execute("UPDATE orders SET updated_at = now() WHERE id = %s", (order_id,))
        return Payment.model_validate(row)

    def add_details(self, conn: Conn, payment_id: str, details: PaymentDetails | None) -> None:
        """#8685: a later answer's details over a payment's own: a field it names replaces
        the kept one, and one it leaves out is kept."""
        if (found := _details_json(details)) is None:
            return
        conn.execute(
            "UPDATE order_payments SET provider_details ="
            " coalesce(provider_details, '{}'::jsonb) || %s::jsonb WHERE id = %s",
            (found, payment_id),
        )

    # -- time and cost entries (job cost spec §4.3, §4.4, #5326) ------------------------

    def time_entries(self, order_id: str, *, conn: Conn | None = None) -> list[TimeEntry]:
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_TIME_ENTRY} FROM order_time_entries WHERE order_id = %s"
                " ORDER BY created_at, id",
                (order_id,),
            ).fetchall()
        return [TimeEntry.model_validate(r) for r in rows]

    def insert_time_entry(
        self,
        conn: Conn,
        order_id: str,
        body: TimeEntryInput,
        *,
        rate_minor_per_hour: int | None,
        created_by: Actor,
    ) -> tuple[TimeEntry, bool]:
        """The entry, and whether this call wrote it: an entry with the same order and
        ``source`` already there is returned as it is, whatever its kind."""
        row = conn.execute(
            "INSERT INTO order_time_entries (order_id, order_item_id, kind, minutes,"
            " rate_minor_per_hour, note, started_at, source, created_by)"
            " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)"
            " ON CONFLICT (order_id, source) WHERE source IS NOT NULL DO NOTHING"
            f" RETURNING {_TIME_ENTRY}",
            (
                order_id,
                body.order_item_id,
                body.kind,
                body.minutes,
                rate_minor_per_hour,
                body.note,
                body.started_at,
                body.source,
                Jsonb(created_by.model_dump(mode="json")),
            ),
        ).fetchone()
        if row is None:
            existing = conn.execute(
                f"SELECT {_TIME_ENTRY} FROM order_time_entries WHERE order_id = %s AND source = %s",
                (order_id, body.source),
            ).fetchone()
            assert existing is not None
            return TimeEntry.model_validate(existing), False
        conn.execute("UPDATE orders SET updated_at = now() WHERE id = %s", (order_id,))
        return TimeEntry.model_validate(row), True

    def item_has_entries(self, conn: Conn, item_id: str) -> bool:
        """Whether a time or cost entry names the item."""
        row = conn.execute(
            "SELECT EXISTS (SELECT 1 FROM order_time_entries WHERE order_item_id = %s)"
            " OR EXISTS (SELECT 1 FROM order_cost_entries WHERE order_item_id = %s) AS has",
            (item_id, item_id),
        ).fetchone()
        assert row is not None
        return bool(row["has"])

    def delete_time_entry(self, conn: Conn, order_id: str, entry_id: str) -> TimeEntry | None:
        row = conn.execute(
            "DELETE FROM order_time_entries WHERE id = %s AND order_id = %s"
            f" RETURNING {_TIME_ENTRY}",
            (entry_id, order_id),
        ).fetchone()
        if row is None:
            return None
        conn.execute("UPDATE orders SET updated_at = now() WHERE id = %s", (order_id,))
        return TimeEntry.model_validate(row)

    def cost_entries(self, order_id: str, *, conn: Conn | None = None) -> list[CostEntry]:
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_COST_ENTRY} FROM order_cost_entries WHERE order_id = %s"
                " ORDER BY created_at, id",
                (order_id,),
            ).fetchall()
        return [CostEntry.model_validate(r) for r in rows]

    def insert_cost_entry(
        self, conn: Conn, order_id: str, body: CostEntryInput, *, created_by: Actor
    ) -> tuple[CostEntry, bool]:
        """The entry, and whether this call wrote it: an entry with the same order, kind
        and ``source`` already there is returned as it is (§4.4's unique index)."""
        row = conn.execute(
            "INSERT INTO order_cost_entries (order_id, order_item_id, kind, amount_minor, note,"
            " source, created_by) VALUES (%s, %s, %s, %s, %s, %s, %s)"
            " ON CONFLICT (order_id, kind, source) WHERE source IS NOT NULL DO NOTHING"
            f" RETURNING {_COST_ENTRY}",
            (
                order_id,
                body.order_item_id,
                body.kind,
                body.amount_minor,
                body.note,
                body.source,
                Jsonb(created_by.model_dump(mode="json")),
            ),
        ).fetchone()
        if row is None:
            assert body.source is not None
            existing = self.cost_entry_of_source(conn, order_id, body.kind, body.source)
            assert existing is not None
            return existing, False
        conn.execute("UPDATE orders SET updated_at = now() WHERE id = %s", (order_id,))
        return CostEntry.model_validate(row), True

    def cost_entry_of_source(
        self, conn: Conn, order_id: str, kind: str, source: str
    ) -> CostEntry | None:
        """The order's entry of ``kind`` that ``source`` wrote, if there is one."""
        row = conn.execute(
            f"SELECT {_COST_ENTRY} FROM order_cost_entries"
            " WHERE order_id = %s AND kind = %s AND source = %s",
            (order_id, kind, source),
        ).fetchone()
        return None if row is None else CostEntry.model_validate(row)

    def delete_cost_entry(self, conn: Conn, order_id: str, entry_id: str) -> CostEntry | None:
        row = conn.execute(
            "DELETE FROM order_cost_entries WHERE id = %s AND order_id = %s"
            f" RETURNING {_COST_ENTRY}",
            (entry_id, order_id),
        ).fetchone()
        if row is None:
            return None
        conn.execute("UPDATE orders SET updated_at = now() WHERE id = %s", (order_id,))
        return CostEntry.model_validate(row)

    def update_cost_entry(
        self, conn: Conn, entry_id: str, *, amount_minor: Money, kind: PurchaseCostKind, note: str
    ) -> CostEntry:
        """A cost entry's amount, kind and note changed. Only a recorded purchase's entry
        changes (``Lifecycle.update_purchase``, #6133); every other entry is fixed."""
        row = conn.execute(
            "UPDATE order_cost_entries SET amount_minor = %s, kind = %s, note = %s"
            f" WHERE id = %s RETURNING {_COST_ENTRY}",
            (amount_minor, kind, note, entry_id),
        ).fetchone()
        assert row is not None
        return CostEntry.model_validate(row)

    # -- purchases (#6133, spec 2026-11-13 §10) ----------------------------------------

    def purchase_sources(self, order_id: str, *, conn: Conn | None = None) -> list[PurchaseSource]:
        """The order's purchase links, by item and position."""
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_PURCHASE} WHERE s.order_id = %s AND s.purpose = 'purchase'"
                " ORDER BY s.item_id, s.position",
                (order_id,),
            ).fetchall()
        return [PurchaseSource.model_validate(r) for r in rows]

    def item_sources(
        self, order_id: str, *, conn: Conn | None = None, source_id: str | None = None
    ) -> list[OrderItemSource]:
        """The order's request sources, files and links of both purposes, by item and
        position (#6133, spec 2026-11-13 §11); with ``source_id``, that one only."""
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_ITEM_SOURCE} WHERE s.order_id = %s"
                + (" AND s.id = %s" if source_id is not None else "")
                + " ORDER BY s.item_id, s.position",
                (IMPORT_STUCK, order_id, *((source_id,) if source_id is not None else ())),
            ).fetchall()
        return [OrderItemSource.model_validate(r) for r in rows]

    def lock_item_source(self, conn: Conn, order_id: str, source_id: str) -> OrderItemSource | None:
        """The order's source ``source_id``, its row locked; None when it is not one."""
        row = conn.execute(
            f"SELECT {_ITEM_SOURCE} WHERE s.order_id = %s AND s.id = %s FOR UPDATE OF s",
            (IMPORT_STUCK, order_id, source_id),
        ).fetchone()
        return None if row is None else OrderItemSource.model_validate(row)

    def staged_key(self, source_id: str) -> tuple[str | None, str | None]:
        """A file source's staged upload id and frozen copy key, (None, None) when none."""
        with self._read(None) as c:
            row = c.execute(
                "SELECT u.id, u.frozen_key FROM order_item_sources s"
                " JOIN storefront_uploads u ON u.id = s.upload_id WHERE s.id = %s",
                (source_id,),
            ).fetchone()
        return (None, None) if row is None else (row["id"], row["frozen_key"])

    def model_request_colours(
        self, order_id: str, *, conn: Conn | None = None
    ) -> list[ModelRequestColours]:
        """The colours each own-model request item of the order asked for."""
        with self._read(conn) as c:
            rows = c.execute(
                "SELECT m.item_id, m.colour_preferences FROM order_item_model_requests m"
                " JOIN order_items i ON i.id = m.item_id WHERE i.order_id = %s"
                " ORDER BY i.position, i.id",
                (order_id,),
            ).fetchall()
        return [
            ModelRequestColours(
                item_id=r["item_id"],
                shop_choice=bool(r["colour_preferences"].get("shop_choice")),
                filaments=list(r["colour_preferences"].get("filaments", [])),
            )
            for r in rows
        ]

    def set_source_status(
        self, conn: Conn, source_id: str, *, status: str, reason: str | None
    ) -> None:
        """A print source's status and its reason (the shop's)."""
        conn.execute(
            "UPDATE order_item_sources SET status = %s, status_reason = %s, updated_at = now()"
            " WHERE id = %s",
            (status, reason, source_id),
        )

    def set_source_checking(self, conn: Conn, source_id: str) -> None:
        """A failed file's check started again: ``checking``, its reason cleared."""
        conn.execute(
            "UPDATE order_item_sources SET check_status = 'checking', check_reason = NULL,"
            " updated_at = now() WHERE id = %s",
            (source_id,),
        )

    def lock_purchase_source(
        self, conn: Conn, order_id: str, source_id: str
    ) -> PurchaseSource | None:
        """The order's purchase link ``source_id``, its row locked; None when it is not
        one."""
        row = conn.execute(
            f"SELECT {_PURCHASE} WHERE s.order_id = %s AND s.id = %s AND s.purpose = 'purchase'"
            " FOR UPDATE OF s",
            (order_id, source_id),
        ).fetchone()
        return None if row is None else PurchaseSource.model_validate(row)

    def pending_purchases(self, conn: Conn, order_id: str) -> list[tuple[str, str]]:
        """The order's purchase links still ``pending``, as (source id, item id), by item
        and position (index ``order_item_sources_pending_purchase``). A link of a
        cancelled item is left out: nothing is bought for it while it stays cancelled."""
        rows = conn.execute(
            "SELECT s.id, s.item_id FROM order_item_sources s"
            " JOIN order_items i ON i.id = s.item_id"
            " WHERE s.order_id = %s AND s.purpose = 'purchase' AND s.status = 'pending'"
            " AND i.status <> 'cancelled'"
            " ORDER BY s.item_id, s.position",
            (order_id,),
        ).fetchall()
        return [(row["id"], row["item_id"]) for row in rows]

    def insert_purchase_charge(
        self, conn: Conn, order_id: str, source_id: str, *, label: str, amount_minor: Money
    ) -> Charge:
        """The ``purchase`` charge of the purchase link ``source_id``, after the order's
        other purchases."""
        row = conn.execute(
            "INSERT INTO order_charges"
            " (order_id, kind, label, amount_minor, position, purchase_link_id)"
            " SELECT %s, 'purchase', %s, %s,"
            " coalesce(max(position) + 1, 0), %s FROM order_charges"
            " WHERE order_id = %s AND kind = 'purchase'"
            f" RETURNING {_CHARGE}",
            (order_id, label, amount_minor, source_id, order_id),
        ).fetchone()
        assert row is not None
        conn.execute("UPDATE orders SET updated_at = now() WHERE id = %s", (order_id,))
        return Charge.model_validate(row)

    def set_charge_amount(self, conn: Conn, charge_id: str, amount_minor: Money) -> None:
        conn.execute(
            "UPDATE order_charges SET amount_minor = %s WHERE id = %s", (amount_minor, charge_id)
        )

    def delete_charge(self, conn: Conn, charge_id: str) -> None:
        conn.execute("DELETE FROM order_charges WHERE id = %s", (charge_id,))

    def set_purchase(
        self,
        conn: Conn,
        source_id: str,
        *,
        status: PurchaseStatus,
        cost_entry_id: str | None,
        charge_id: str | None,
        shop_note: str | None = None,
        invoice_line_id: str | None = None,
    ) -> None:
        """A purchase link's state, the ids of its cost entry and charge, and the invoice
        line it was bought on; ``shop_note`` replaces the shop's note when given."""
        conn.execute(
            "UPDATE order_item_sources SET status = %s, cost_entry_id = %s, charge_id = %s,"
            " shop_note = coalesce(%s, shop_note), invoice_line_id = %s::uuid,"
            " updated_at = now() WHERE id = %s",
            (status, cost_entry_id, charge_id, shop_note, invoice_line_id, source_id),
        )

    def purchase_of_entry(self, conn: Conn, entry_id: str) -> str | None:
        """The purchase link that names the cost entry ``entry_id``, if one does."""
        row = conn.execute(
            "SELECT id FROM order_item_sources WHERE cost_entry_id = %s", (entry_id,)
        ).fetchone()
        return None if row is None else str(row["id"])

    def set_handling(self, conn: Conn, order_id: str, amount_minor: Money | None) -> None:
        """The order's one ``handling`` charge set to ``amount_minor``, or deleted with
        None (``order_charges_handling``)."""
        if amount_minor is None:
            conn.execute(
                "DELETE FROM order_charges WHERE order_id = %s AND kind = 'handling'", (order_id,)
            )
            return
        conn.execute(
            "INSERT INTO order_charges (order_id, kind, label, amount_minor, position)"
            " VALUES (%s, 'handling', %s, %s, 0)"
            " ON CONFLICT (order_id) WHERE kind = 'handling'"
            " DO UPDATE SET amount_minor = EXCLUDED.amount_minor",
            (order_id, HANDLING_LABEL, amount_minor),
        )

    # -- attachments (§6.2, #4251) ------------------------------------------------------

    def insert_attachment(
        self,
        conn: Conn,
        *,
        attachment_id: str,
        order_id: str,
        subject: str,
        kind: AttachmentKind,
        role: AttachmentRole,
        filename: str,
        media_type: str,
        size_bytes: int,
        sha256: str,
        blob_key: str,
        caption: str,
        created_by: Actor,
        subject_item_id: str | None = None,
        fulfilment_id: str | None = None,
        archive_id: int | None = None,
        archive_media: ArchiveCopyMedia | None = None,
    ) -> Attachment:
        """The row and its hold on ``blob_key`` (Ruling 8), in one transaction: the
        blob was written and touched just before, so the blob sweep's grace keeps it
        until both are committed, and neither is ever there without the other.
        ``subject_item_id`` is the item of an attempt's or a revision's file (the
        ``attempt_item_id`` column); ``fulfilment_id`` the attempt a revision's test print
        file belongs to. ``archive_id`` and ``archive_media`` name the Bambuddy archive
        copy it is (#7231): a second copy of one archive file on one subject is
        :class:`ArchiveCopyExistsError`, and its savepoint takes back the row and the hold."""
        try:
            with conn.transaction():
                conn.execute(
                    "INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES (%s, %s, %s)"
                    " ON CONFLICT DO NOTHING",
                    (blob_key, ATTACHMENT_HOLDER, attachment_id),
                )
                entity_id = self._entities.ensure(conn, EntityRef.parse(subject))
                row = conn.execute(
                    "INSERT INTO entity_attachments (id, order_id, subject, entity_id, kind,"
                    " role, filename, media_type, size_bytes, sha256, blob_key, caption,"
                    " created_by, attempt_item_id, fulfilment_id, archive_id, archive_media)"
                    " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,"
                    f" %s) RETURNING {_ATTACHMENT}",
                    (
                        attachment_id,
                        order_id,
                        subject,
                        entity_id,
                        kind,
                        role,
                        filename,
                        media_type,
                        size_bytes,
                        sha256,
                        blob_key,
                        caption,
                        Jsonb(created_by.model_dump(mode="json")),
                        subject_item_id,
                        fulfilment_id,
                        archive_id,
                        archive_media,
                    ),
                ).fetchone()
        except errors.UniqueViolation as error:
            if error.diag.constraint_name != "entity_attachments_archive_copy":
                raise
            raise ArchiveCopyExistsError(
                f"{subject} has a copy of archive {archive_id}'s {archive_media} {filename!r}"
            ) from None
        assert row is not None
        return _attachment_of(row)[0]

    def attachment(
        self, attachment_id: str, *, conn: Conn | None = None
    ) -> tuple[Attachment, str] | None:
        """The order's attachment and its blob key, or None (also for another entity's
        file, which has no ``order_id``)."""
        with self._read(conn) as c:
            row = c.execute(
                f"SELECT {_ATTACHMENT} FROM entity_attachments"
                " WHERE id = %s AND order_id IS NOT NULL",
                (attachment_id,),
            ).fetchone()
        return None if row is None else _attachment_of(row)

    def attachments(self, order_id: str, *, conn: Conn | None = None) -> list[Attachment]:
        """Every attachment of the order and of its items, oldest first."""
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_ATTACHMENT} FROM entity_attachments WHERE order_id = %s"
                " ORDER BY created_at, id",
                (order_id,),
            ).fetchall()
        return [_attachment_of(r)[0] for r in rows]

    def subject_attachments(self, subject: str, *, conn: Conn | None = None) -> list[Attachment]:
        """Every attachment of one subject (``order:<id>`` or ``order_item:<id>``),
        oldest first."""
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_ATTACHMENT} FROM entity_attachments WHERE subject = %s"
                " ORDER BY created_at, id",
                (subject,),
            ).fetchall()
        return [_attachment_of(r)[0] for r in rows]

    def recording_timelapse(self, fulfilment_id: str, *, conn: Conn | None = None) -> bool:
        """Whether a print recording linked to the attempt makes its timelapse (#7331,
        #10626: ``RECORDING_TIMELAPSE``): one made, pending or running, or no run yet while
        the recording is open (started less than ``OPEN_RECORDING_MAX`` ago) or ended less
        than ``RECORDING_FRESH`` ago; or the attempt holds a copy of a recording's
        timelapse (#10671: `recording_copy`)."""
        with self._read(conn) as c:
            row = c.execute(
                "SELECT EXISTS (SELECT 1 FROM print_recording_links l"
                " JOIN print_recordings r ON r.id = l.recording_id"
                f" WHERE l.kind = 'order_attempt' AND l.ref = %s AND {RECORDING_TIMELAPSE})"
                f" OR {recording_copy('%s')} AS recorded",
                (str(fulfilment_id), fulfilment_subject(fulfilment_id)),
            ).fetchone()
        return bool(row and row["recorded"])

    def archive_media_present(
        self, fulfilment_id: str, item_id: str, *, conn: Conn | None = None
    ) -> set[tuple[int, ArchiveCopyMedia]]:
        """Each ``(archive_id, archive_media)`` the attempt has a copy of, or its item has
        (a copy from before #5268), whatever the file's name (spec 2026-11-05 §4.2)."""
        return set(self.archive_media_attachments(fulfilment_id, item_id, conn=conn))

    def archive_media_attachments(
        self, fulfilment_id: str, item_id: str, *, conn: Conn | None = None
    ) -> dict[tuple[int, ArchiveCopyMedia], str]:
        """The id of the oldest attachment of each ``(archive_id, archive_media)`` the
        attempt, or its item, has a copy of (spec 2026-11-05 §4.4)."""
        with self._read(conn) as c:
            rows = c.execute(
                "SELECT DISTINCT ON (archive_id, archive_media) archive_id, archive_media, id"
                " FROM entity_attachments"
                " WHERE subject IN (%s, %s) AND archive_id IS NOT NULL"
                " ORDER BY archive_id, archive_media, created_at, id",
                (fulfilment_subject(fulfilment_id), item_subject(item_id)),
            ).fetchall()
        return {(r["archive_id"], r["archive_media"]): str(r["id"]) for r in rows}

    def record_media_refusal(
        self,
        fulfilment_id: str,
        archive_id: int,
        what: ArchiveCopyMedia,
        limit: int,
        at: datetime,
    ) -> None:
        """The import refused the attempt's ``what`` of ``archive_id`` at ``limit`` bytes
        (#7281 review): it skips it while the limit is no higher."""
        with self._write(None) as c:
            c.execute(
                "INSERT INTO order_attempt_media_refusals"
                " (fulfilment_id, archive_id, archive_media, limit_bytes, refused_at)"
                " VALUES (%s, %s, %s, %s, %s)"
                " ON CONFLICT (fulfilment_id, archive_id, archive_media)"
                " DO UPDATE SET limit_bytes = EXCLUDED.limit_bytes,"
                " refused_at = EXCLUDED.refused_at",
                (fulfilment_id, archive_id, what, limit, at),
            )

    def record_media_not_offered(
        self, fulfilment_id: str, media: set[tuple[int, ArchiveCopyMedia]], at: datetime
    ) -> None:
        """The attempt's media that its archives did not offer once ``FRESH`` had passed,
        as the last step read them (#7453). They replace the attempt's earlier rows, so a
        medium offered since is swept again."""
        with self._write(None) as c:
            c.execute(
                "DELETE FROM order_attempt_media_not_offered WHERE fulfilment_id = %s",
                (fulfilment_id,),
            )
            if media:
                with c.cursor() as cur:
                    cur.executemany(
                        "INSERT INTO order_attempt_media_not_offered"
                        " (fulfilment_id, archive_id, archive_media, seen_at)"
                        " VALUES (%s, %s, %s, %s)",
                        [(fulfilment_id, a, what, at) for a, what in sorted(media)],
                    )

    def media_refused(
        self, fulfilment_id: str, limit: int, *, conn: Conn | None = None
    ) -> set[tuple[int, ArchiveCopyMedia]]:
        """Each ``(archive_id, archive_media)`` of the attempt the import refused at a
        limit of ``limit`` bytes or more: still too large at ``limit``."""
        with self._read(conn) as c:
            rows = c.execute(
                "SELECT archive_id, archive_media FROM order_attempt_media_refusals"
                " WHERE fulfilment_id = %s AND limit_bytes >= %s",
                (fulfilment_id, limit),
            ).fetchall()
        return {(r["archive_id"], r["archive_media"]) for r in rows}

    def update_attachment(
        self,
        conn: Conn,
        attachment_id: str,
        *,
        caption: str | UnsetType = UNSET,
        role: AttachmentRole | UnsetType = UNSET,
    ) -> Attachment:
        row = _update(
            conn,
            "entity_attachments",
            attachment_id,
            {"caption": caption, "role": role},
            _ATTACHMENT,
            stamp=False,
        )
        assert row is not None
        return _attachment_of(row)[0]

    def drop_holds(
        self, conn: Conn, holder_kind: str, holder_id: str, *, keep: Collection[str] = ()
    ) -> None:
        """Every hold of ``(holder_kind, holder_id)`` but those on ``keep``'s keys, in
        the caller's transaction."""
        conn.execute(
            "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id = %s"
            " AND NOT (key = ANY(%s::text[]))",
            (holder_kind, holder_id, sorted(keep)),
        )

    def hold_with_attachment(self, conn: Conn, key: str, attachment_id: str) -> None:
        """One more blob the attachment holds, under its own holder, in the caller's
        transaction (a storefront file's raw copy, #5282): `delete_attachment` drops it
        with the row's own hold."""
        conn.execute(
            "INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES (%s, %s, %s)"
            " ON CONFLICT DO NOTHING",
            (key, ATTACHMENT_HOLDER, attachment_id),
        )

    def held_by_attachment(self, key: str, attachment_id: str, *, conn: Conn | None = None) -> bool:
        """Whether the attachment already holds ``key`` (`hold_with_attachment`)."""
        with self._read(conn) as c:
            return (
                c.execute(
                    "SELECT 1 FROM blob_refs WHERE key = %s AND holder_kind = %s"
                    " AND holder_id = %s",
                    (key, ATTACHMENT_HOLDER, attachment_id),
                ).fetchone()
                is not None
            )

    def delete_attachment(self, conn: Conn, attachment_id: str) -> None:
        """The row and its hold on the file, together; the blob sweep takes the bytes
        once nothing else holds them. The one way an attachment goes: nothing cascades
        the holds, so an order's delete (only a storefront cart's, `delete_draft`) must
        run this for each of its attachments first, which the foreign key (``ON DELETE
        RESTRICT``, #4678) enforces."""
        conn.execute(
            "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id = %s",
            (ATTACHMENT_HOLDER, attachment_id),
        )
        conn.execute("DELETE FROM entity_attachments WHERE id = %s", (attachment_id,))

    def set_delivered(self, conn: Conn, item_id: str, attachment_id: str | None) -> OrderItem:
        row = _update(
            conn, "order_items", item_id, {"delivered_attachment_id": attachment_id}, _ITEM
        )
        assert row is not None
        return _item_of(row)

    # -- Bambuddy projects (§8.1, #4253) ------------------------------------------------

    def project_lock(self, order_id: str) -> AbstractContextManager[None]:
        """The order's project ensures, one at a time across replicas: a session advisory
        lock held while Bambuddy is asked, so an accept's and a print's ensure never make
        two projects for one subject. Waited for and held on a connection of its own,
        never the row pool's: ensures queued on the lock would otherwise take every
        pooled connection, and the holder's reads and writes, and every other orders
        request, would find none. Closing that connection ends the lock with it."""
        return self._session_lock("order_projects:" + order_id)

    def restore_lock(self) -> AbstractContextManager[None]:
        """Storefront items' held-copy restores (#6710 §10.2), one at a time across
        replicas, as :meth:`project_lock` holds its lock: two prints racing to restore
        never make two "Storefront" folders, or upload the same bytes twice."""
        return self._session_lock(RESTORE_LOCK_KEY)

    @contextmanager
    def _session_lock(self, key: str) -> Iterator[None]:
        conninfo = self._pool.conninfo
        with psycopg.connect(
            conninfo() if callable(conninfo) else conninfo,
            autocommit=True,
            connect_timeout=PROJECT_LOCK_CONNECT_TIMEOUT,
            options=f"-c lock_timeout={PROJECT_LOCK_TIMEOUT_MS}",
        ) as conn:
            conn.execute("SELECT pg_advisory_lock(hashtextextended(%s, 0))", (key,))
            try:
                yield
            finally:
                conn.execute("SELECT pg_advisory_unlock(hashtextextended(%s, 0))", (key,))

    def projects(self, order_id: str, *, conn: Conn | None = None) -> list[OrderProject]:
        """The order's project and its items', the order's first."""
        with self._read(conn) as c:
            rows = c.execute(
                "SELECT subject, project_id FROM order_projects WHERE order_id = %s"
                " ORDER BY subject NOT LIKE 'order:%%', created_at, subject",
                (order_id,),
            ).fetchall()
        return [_project_of(row) for row in rows]

    def projects_seen(self, order_id: str, within_seconds: float) -> dict[str, tuple[int, bool]]:
        """Each subject's project, and whether it was made or found in Bambuddy within
        the last ``within_seconds`` (#5276), told by the database's clock, which every
        replica shares."""
        with self._read(None) as c:
            rows = c.execute(
                "SELECT subject, project_id,"
                " coalesce(seen_at > now() - make_interval(secs => %s), false) AS fresh"
                " FROM order_projects WHERE order_id = %s",
                (within_seconds, order_id),
            ).fetchall()
        return {row["subject"]: (row["project_id"], row["fresh"]) for row in rows}

    def project_seen(self, subject: str, project_id: int) -> None:
        """The subject's project was found in Bambuddy just now."""
        with self.transaction() as conn:
            conn.execute(
                "UPDATE order_projects SET seen_at = now() WHERE subject = %s AND project_id = %s",
                (subject, project_id),
            )

    def forget_projects_seen(self, order_id: str, *, conn: Conn | None = None) -> None:
        """The next ensure asks Bambuddy for each of the order's projects again: a print
        of the order failed, perhaps because one was deleted there (#5276)."""
        with self._write(conn) as c:
            c.execute("UPDATE order_projects SET seen_at = NULL WHERE order_id = %s", (order_id,))

    def set_project(
        self, order_id: str, subject: str, project_id: int, replace: bool = False
    ) -> int:
        """Record a subject's project, made in Bambuddy just now; one already recorded
        stands, and is the answer, unless ``replace`` (the recorded one was deleted in
        Bambuddy, #5263; asked under :meth:`project_lock`)."""
        with self.transaction() as conn:
            conn.execute(
                "INSERT INTO order_projects (subject, order_id, project_id, seen_at)"
                " VALUES (%s, %s, %s, now())"
                + (
                    " ON CONFLICT (subject) DO UPDATE SET project_id = EXCLUDED.project_id,"
                    " seen_at = EXCLUDED.seen_at"
                    if replace
                    else " ON CONFLICT (subject) DO NOTHING"
                ),
                (subject, order_id, project_id),
            )
            row = conn.execute(
                "SELECT project_id FROM order_projects WHERE subject = %s", (subject,)
            ).fetchone()
        assert row is not None
        found: int = row["project_id"]
        return found

    # -- the audit line (§3.2, Ruling 12) ---------------------------------------------

    def insert_event(
        self, conn: Conn, order_id: str, by: Actor, kind: str, detail: dict[str, Any]
    ) -> OrderEvent:
        row = conn.execute(
            "INSERT INTO order_events (order_id, by, kind, detail)"
            f" VALUES (%s, %s, %s, %s) RETURNING {_EVENT}",
            (order_id, Jsonb(by.model_dump(mode="json")), kind, Jsonb(detail)),
        ).fetchone()
        assert row is not None
        return OrderEvent.model_validate(row)

    # -- the stock workflows' marks (#6949 K1 Task 16) -----------------------------------

    def parts_cycle(self, conn: Conn, order_id: str, item_id: str) -> tuple[int, bool]:
        """How many `parts.returned` events the item has (each unfulfil writes one), and
        whether an unfulfil holds it (its `parts_workflow_id` names an ``:return`` run).
        One statement, so one snapshot: an unfulfil's record writes its event and clears
        the hold in one commit, and the pair never sees one without the other."""
        row = conn.execute(
            "SELECT (SELECT count(*) FROM order_events WHERE order_id = %s"
            " AND kind = 'parts.returned' AND detail ->> 'item_id' = %s) AS n,"
            " COALESCE((SELECT parts_workflow_id LIKE '%%:return' FROM order_items"
            " WHERE id = %s), false) AS returning",
            (order_id, item_id, item_id),
        ).fetchone()
        assert row is not None
        return int(row["n"]), bool(row["returning"])

    def workflow_commit(
        self, conn: Conn, order_id: str, workflow_id: str
    ) -> tuple[list[dict[str, Any]], list[str]] | None:
        """What the stock workflow's first step committed, from its audit rows (the ones
        whose detail names the ``workflow`` and carries its ``stock`` calls): the calls,
        and the attempts it accepted, in the rows' order. None before it committed."""
        rows = conn.execute(
            "SELECT kind, detail FROM order_events WHERE order_id = %s"
            " AND detail ->> 'workflow' = %s AND detail ? 'stock' ORDER BY id",
            (order_id, workflow_id),
        ).fetchall()
        if not rows:
            return None
        calls = [call for row in rows for call in row["detail"]["stock"]]
        attempts = [
            row["detail"]["fulfilment_id"] for row in rows if row["kind"] == "fulfilment.accepted"
        ]
        return sorted(calls, key=lambda c: (c["item_id"], c["order_item_id"])), attempts

    def workflow_holds(
        self, conn: Conn, order_id: str, workflow_id: str
    ) -> tuple[list[str], dict[str, Any] | None]:
        """The order's items whose open stock workflow is ``workflow_id``, in id order, and
        who started it (the ``by`` of its first audit row that names it); None when none
        names it."""
        items = conn.execute(
            "SELECT id FROM order_items WHERE order_id = %s AND parts_workflow_id = %s ORDER BY id",
            (order_id, workflow_id),
        ).fetchall()
        actor = conn.execute(
            "SELECT by FROM order_events WHERE order_id = %s AND detail ->> 'workflow' = %s"
            " ORDER BY id LIMIT 1",
            (order_id, workflow_id),
        ).fetchone()
        return [str(row["id"]) for row in items], None if actor is None else dict(actor["by"])

    def set_parts_workflow(
        self, conn: Conn, item_ids: Sequence[str], workflow_id: str | None
    ) -> None:
        """The items' open stock workflow (`order_items.parts_workflow_id`); None clears it."""
        conn.execute(
            "UPDATE order_items SET parts_workflow_id = %s WHERE id = ANY(%s)",
            (workflow_id, list(item_ids)),
        )

    def workflow_wrote(self, conn: Conn, order_ids: Sequence[str], workflow_id: str) -> bool:
        """Whether an event of one of the orders names the workflow (a re-cost's record)."""
        row = conn.execute(
            "SELECT EXISTS (SELECT 1 FROM order_events WHERE order_id = ANY(%s)"
            " AND detail ->> 'workflow' = %s) AS wrote",
            (list(order_ids), workflow_id),
        ).fetchone()
        assert row is not None
        return bool(row["wrote"])

    def events(self, order_id: str, *, conn: Conn | None = None) -> list[OrderEvent]:
        with self._read(conn) as c:
            rows = c.execute(
                f"SELECT {_EVENT} FROM order_events WHERE order_id = %s ORDER BY id", (order_id,)
            ).fetchall()
        return [OrderEvent.model_validate(r) for r in rows]


def _jsonb(value: Any) -> Any:
    """A model (or list) for a jsonb column: ``None`` stays null, UNSET stays unset."""
    if value is None or isinstance(value, UnsetType):
        return value
    return Jsonb(_dump(value))


def _escape_like(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _differs(name: str, was: Any, value: Any) -> bool:
    """Whether a filament's look field ``name`` sent as ``value`` changes ``was``; a
    colour in another case is the same colour."""
    if name == "colour":
        return bool(str(was).upper() != str(value).upper())
    return bool(was != value)


def _update(
    conn: Conn,
    table: str,
    row_id: str,
    fields: dict[str, Any],
    columns: str,
    *,
    stamp: bool = True,
) -> DictRow | None:
    """``UPDATE table SET <the fields not UNSET> [, updated_at = now()] WHERE id``,
    returning the row, or ``None`` when there is none. With nothing to set, a read."""
    given = {name: value for name, value in fields.items() if not isinstance(value, UnsetType)}
    assignments: list[sql.Composable] = [
        sql.SQL("{} = %s").format(sql.Identifier(name)) for name in given
    ]
    if stamp:
        assignments.append(sql.SQL("updated_at = now()"))
    if not assignments:
        return conn.execute(
            sql.SQL("SELECT {} FROM {} WHERE id = %s").format(
                sql.SQL(columns), sql.Identifier(table)
            ),
            (row_id,),
        ).fetchone()
    query = sql.SQL("UPDATE {} SET {} WHERE id = %s RETURNING {}").format(
        sql.Identifier(table), sql.SQL(", ").join(assignments), sql.SQL(columns)
    )
    return conn.execute(query, [*given.values(), row_id]).fetchone()
