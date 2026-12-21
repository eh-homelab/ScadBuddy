"""Location labels (#6955), and the labels a PDF draws (#7157)."""

from __future__ import annotations

import logging
from collections.abc import Mapping, Sequence
from datetime import UTC
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

from psycopg import Connection
from psycopg.rows import DictRow

from scadbuddy.bambuddy.trays import EXTERNAL, place_label
from scadbuddy.codes.parse import format_code
from scadbuddy.codes.resolve import NAME_SQL, PREFIXES
from scadbuddy.filament import models as m
from scadbuddy.filament import prints
from scadbuddy.filament.catalog import CatalogRefError
from scadbuddy.filament.label_pdf import CodeLabel, Label, SpoolLabel
from scadbuddy.filament.locations import LocationStore, NoAmsKindError
from scadbuddy.filament.spools import FilamentSpoolStore
from scadbuddy.printers.lan_models import LanReport
from scadbuddy.printers.status import status_from_report
from scadbuddy.printers.store import PrinterStore

logger = logging.getLogger(__name__)


def label_base_url(read: Mapping[str, Any]) -> str | None:
    """The https origin a location label's QR opens: ``filament_label_base_url`` (already
    validated), else ``public_url`` reduced to its origin (``https`` with a host; any path
    dropped), else ``None``. Empty strings count as unset. ``read`` is what
    ``settings_store.read`` gives for both names."""
    return read.get("filament_label_base_url") or _https_origin(read.get("public_url"))


def _https_origin(value: object) -> str | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parts = urlsplit(value)
        host = parts.hostname
        port = parts.port
    except ValueError:
        return None
    if parts.scheme != "https" or not host:
        return None
    shown = f"[{host}]" if ":" in host else host
    return f"https://{shown}" + (f":{port}" if port else "")


def printer_labels(
    store: LocationStore, printer_ids: Sequence[UUID] | None
) -> tuple[list[m.PrinterLabel], list[str]]:
    """The labels of each printer (by name; every printer when ``printer_ids`` is
    ``None``): its own place (depth 0), each AMS unit by ``ams_id`` (1) with its slots by
    ``tray_id`` (2), the external holder (1) last, and the names of the printers with no
    report that lists an AMS unit or an external holder. A printer's place is made if it
    has none (`LocationStore.ensure_printer_on`), and so is the place of each AMS unit,
    slot and external holder its latest report lists (`_ensure_reported`), so a slot that
    never held a spool gets a label too; a printer with no such report gets labels only for
    the places it has. A place a person made beside the printer is left out. Each printer's
    places are made under its place lock (`LocationStore.lock_printer_on`, taken first by
    `ensure_printer_on`), as capture makes them, so the two never deadlock (#7081).
    `CatalogRefError` for an unknown printer, `NoPrinterKindError` for no printer kind."""
    labels: list[m.PrinterLabel] = []
    unreported: list[str] = []
    with store.pool.connection() as conn:
        if printer_ids is None:
            printers = conn.execute("SELECT id FROM printers ORDER BY upper(name), id").fetchall()
            ids = [row["id"] for row in printers]
        else:
            found = {
                row["id"]
                for row in conn.execute(
                    "SELECT id FROM printers WHERE id = ANY(%s)", (list(printer_ids),)
                ).fetchall()
            }
            if not found.issuperset(printer_ids):
                raise CatalogRefError()
            ids = [
                row["id"]
                for row in conn.execute(
                    "SELECT id FROM printers WHERE id = ANY(%s) ORDER BY upper(name), id",
                    (list(printer_ids),),
                ).fetchall()
            ]
        for printer_id in ids:
            with conn.transaction():
                root = LocationStore.ensure_printer_on(conn, printer_id)
                reported = _ensure_reported(conn, printer_id)
            rows = conn.execute(
                "SELECT id, name, number, ams_id, tray_id FROM filament_locations"
                " WHERE printer_id = %s AND archived_at IS NULL AND NOT printer_root"
                " AND ams_id IS NOT NULL ORDER BY ams_id = %s, ams_id, tray_id NULLS FIRST",
                (printer_id, EXTERNAL),
            ).fetchall()
            head = conn.execute(
                "SELECT name, number FROM filament_locations WHERE id = %s", (root,)
            ).fetchone()
            assert head is not None
            if not reported:
                unreported.append(str(head["name"]))
            labels.append(_label(root, head, 0))
            for row in rows:
                depth = 2 if row["tray_id"] is not None and row["ams_id"] != EXTERNAL else 1
                labels.append(_label(row["id"], row, depth))
    return labels, unreported


def _ensure_reported(conn: Connection[DictRow], printer_id: UUID) -> bool:
    """Make the place of each AMS unit, slot and external holder the printer's latest
    report lists (`printer_reports`, read as capture reads it, `status_from_report`), named
    as capture names them (`place_label`). False when there is no report, or it lists no
    unit and no external holder: then nothing is made. With no ``ams`` kind nothing is made
    either, and the places the printer has are listed."""
    row = conn.execute(
        "SELECT report, seen_at FROM printer_reports WHERE printer_id = %s", (printer_id,)
    ).fetchone()
    printer = PrinterStore.read_on(conn, str(printer_id))
    if row is None or printer is None:
        return False
    at = row["seen_at"]
    try:
        status = status_from_report(
            printer,
            LanReport(serial=printer.serial, received_at=at, print=dict(row["report"])),
            now=at,
        )
    except Exception as error:
        # A stored report that cannot be read is one printer's problem, as in `reconcile_all`.
        logger.warning(
            prints.FILAMENT_CAPTURE_FAILED,
            extra={"printer_id": str(printer_id), "what": "labels", "error": type(error).__name__},
        )
        return False
    slots = [(unit.id, tray.id) for unit in status.ams for tray in unit.tray]
    slots += [(EXTERNAL, tray.id - 254) for tray in status.vt_tray]
    if not status.ams and not slots:
        return False
    try:
        for unit in status.ams:
            LocationStore.ensure_ams_unit_on(conn, printer_id, unit.id)
        for ams_id, tray_id in slots:
            LocationStore.ensure_ams_on(
                conn, printer_id, ams_id, tray_id, label=place_label(printer.name, ams_id, tray_id)
            )
    except NoAmsKindError:
        pass
    return True


def _label(location_id: UUID, row: Mapping[str, Any], depth: int) -> m.PrinterLabel:
    return m.PrinterLabel(
        location_id=location_id,
        code=format_code("L", row["number"]),
        name=row["name"],
        depth=depth,
    )


#: A label's address payload at most (`labelSheet.ts` `MAX_PAYLOAD_BYTES`): QR version 5 at
#: level M, a module of at least 0.5 mm in the 19.8 mm box.
MAX_PAYLOAD_BYTES = 84


def spool_payload(base: str | None, spool_id: UUID | str, number: int) -> str:
    """#8648: what a spool label's QR holds, as the browser's sheet writes it
    (`labelSheet.ts` `spoolPayload`): `<base>/x/S-<n>`, which a phone camera opens. With
    no ``base``, or an address over ``MAX_PAYLOAD_BYTES``, the old `scadbuddy:spool:<id>`,
    which needs no host and which every reader still takes. The vectors in
    `test-fixtures/filament/spool-payload-vectors.json` pin both copies."""
    if base:
        address = f"{base.rstrip('/')}/x/{format_code('S', number)}"
        if len(address.encode()) <= MAX_PAYLOAD_BYTES:
            return address
    return f"scadbuddy:spool:{spool_id}"


class LabelNotFoundError(LookupError):
    """A spool, place, spool type, item or item kind a labels file names does not exist."""

    def __init__(self, what: str, row_id: UUID | str) -> None:
        super().__init__(f"no {what} {row_id}")


class NoLabelBaseError(Exception):
    """A code label needs an address, and neither the label address nor the public URL
    gives one (#7157, R-7157-5)."""


class LabelPayloadTooLongError(ValueError):
    def __init__(self, code: str) -> None:
        super().__init__(
            f"The address for {code} is too long for a QR code on a label."
            " Shorten the label address in Settings."
        )


def temps_text(low: int | None, high: int | None) -> str | None:
    """The nozzle temperatures a spool label prints (#7216, R-7216-9): the low and the high
    value with an en dash between them and ` °C` after, one value when only one is set or
    both are equal, else ``None``."""
    if low is None or high is None or low == high:
        one = low if low is not None else high
        return None if one is None else f"{one} °C"
    return f"{low}\N{EN DASH}{high} °C"


def pdf_labels(
    spools: FilamentSpoolStore,
    locations: LocationStore,
    spool_ids: Sequence[UUID],
    location_ids: Sequence[UUID],
    base: str | None,
    *,
    type_ids: Sequence[UUID] = (),
    item_ids: Sequence[UUID] = (),
    kind_ids: Sequence[str] = (),
    unit_ids: Sequence[UUID] = (),
) -> list[Label]:
    """The labels of ``spool_ids``, then ``location_ids``, ``type_ids``, ``item_ids``,
    ``kind_ids`` (#7169) and ``unit_ids`` (#8419), from SB's own rows, with what the
    browser label carries (`frontend/src/components/filament/Label.tsx`): a spool's number,
    material and subtype, colour name and brand, its QR (`spool_payload`), and the values
    of the other fields a spool label can print (#7216, R-7216-9: the effective colour as
    `#RRGGBB`, its place's name, nozzle temperatures, label weight, the note's first line and
    the row's `created_at` day in UTC); a place's, a spool type's, an item's, a kind's and a
    unit's code and name, its QR `<base>/x/<code>`. An archived row still gets its label. A
    spool's unit has the spool's label, so its id is not found as a unit."""
    labels: list[Label] = []
    # One read per kind (at most `MAX_LABELS` ids); the labels keep the request's order.
    found_spools = spools.get_many(spool_ids) if spool_ids else {}
    for spool_id in spool_ids:
        spool = found_spools.get(spool_id)
        if spool is None:
            raise LabelNotFoundError("spool", spool_id)
        material = " ".join(n for n in (spool.names.material, spool.names.subtype) if n)
        effective = spool.effective
        note = (spool.note or "").strip().splitlines()
        labels.append(
            SpoolLabel(
                number=spool.number,
                material=material or None,
                colour=effective.colour_name or spool.colour_name,
                brand=spool.names.brand,
                qr=spool_payload(base, spool_id, spool.number),
                hex=effective.rgba[:7].upper() if effective.rgba else None,
                location=spool.names.location,
                temps=temps_text(effective.nozzle_temp_min, effective.nozzle_temp_max),
                weight=(
                    f"{effective.label_weight_g} g"
                    if effective.label_weight_g is not None
                    else None
                ),
                note=note[0].strip() if note else None,
                added=spool.created_at.astimezone(UTC).date().isoformat(),
            )
        )
    found_places = locations.get_many(location_ids) if location_ids else {}
    for location_id in location_ids:
        place = found_places.get(location_id)
        if place is None:
            raise LabelNotFoundError("location", location_id)
        labels.append(_code_label(format_code("L", place.number), place.name, base))
    if type_ids or item_ids or kind_ids or unit_ids:
        with locations.pool.connection() as conn:
            labels += _code_labels(conn, "T", "spool type", type_ids, base)
            labels += _code_labels(conn, "I", "item", item_ids, base)
            labels += _code_labels(conn, "K", "item kind", kind_ids, base)
            labels += _code_labels(conn, "U", "unit", unit_ids, base)
    return labels


def _code_label(code: str, name: str, base: str | None) -> CodeLabel:
    """A code label with its QR `<base>/x/<code>`."""
    if base is None:
        raise NoLabelBaseError()
    payload = f"{base.rstrip('/')}/x/{code}"
    if len(payload.encode()) > MAX_PAYLOAD_BYTES:
        raise LabelPayloadTooLongError(code)
    return CodeLabel(code=code, name=name, qr=payload)


def _code_labels(
    conn: Connection[DictRow],
    prefix: str,
    what: str,
    ids: Sequence[UUID] | Sequence[str],
    base: str | None,
) -> list[CodeLabel]:
    """The labels of ``ids`` in their order, from one read of the prefix's table."""
    if not ids:
        return []
    table, only = PREFIXES[prefix].table, PREFIXES[prefix].only
    # The table, the name fragment and the condition come from code, never from the request.
    rows = conn.execute(
        f"SELECT id, number, {NAME_SQL[table]} AS name FROM {table} WHERE id = ANY(%s) AND {only}",
        (list(ids),),
    ).fetchall()
    found = {row["id"]: row for row in rows}
    labels: list[CodeLabel] = []
    for row_id in ids:
        row = found.get(row_id)
        if row is None:
            raise LabelNotFoundError(what, row_id)
        labels.append(_code_label(format_code(prefix, row["number"]), row["name"], base))
    return labels
