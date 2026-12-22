"""`printers`: the registry's rows (#3823, plan 2026-10-16-printer-identity-native-path,
Task 2).

The access code is sealed under the KEK (`core/secrets.py` `seal_secret`) with the AAD
``printer:<id>:<serial>``, so a sealed value copied onto another row does not open there.
`open_access_code` is the only read of the sealed columns; nothing else selects them,
and no exception here carries the code.

Every write that changes which row holds a serial or a Bambuddy id runs under one
transaction-scoped advisory lock, so two concurrent `ensure_bambuddy` calls (two
``/printers/now`` reads) never race into a unique violation.

A row's id is the printer's identity on every surface (spec §6.1), so a row is never
just deleted when another row turns out to be the same printer (a synthetic row whose
serial is learned, a Bambuddy link taken over): `_merge` moves everything that names the
gone row onto the kept one in the same transaction. Its list is `PRINTER_REFERENCES`;
a table that names a printer adds itself there (`tests/printers/test_store.py` checks
that every foreign key to ``printers`` is listed), in one of two forms:

- a `PrinterReference` (table, column), for a plain column or one row per printer;
- a `PrinterReference` with ``repoint``, a `RepointHook` ``hook(conn, merged, into, by)``,
  for a table whose key holds more than the printer and whose conflicts only it can
  settle. It runs on the merge's connection, inside its transaction, while both rows
  still exist; raising undoes the merge. The filament inventory's AMS tray places and K
  values (#6261) are registered this way, with hooks in `filament/locations.py` and
  `filament/types.py`. A bare hook is accepted too, for a reference with no column to
  name: Task 8's print-run activity facet is one (`_repoint_run_activity`).

A table that names a printer also carries ``REFERENCES printers (id) ON DELETE
CASCADE``, so a delete takes its rows with it and the test above sees it;
``print_runs.printer`` is ``ON DELETE SET NULL`` instead (20261020T0327Z), since a run's
history outlives its printer. The retired spool overlay's tray links (#6262 Task 12) are
not repointed: nothing reads them, the merge's delete of the gone row cascades to its
own, and the test leaves that table out until the PR that drops it."""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from functools import partial
from typing import Any, Literal

from psycopg import Connection, errors
from psycopg.rows import DictRow
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

from scadbuddy.core.events import EventBus, PrinterEvent, emit
from scadbuddy.core.secrets import Envelope, Kek, open_secret, seal_secret
from scadbuddy.core.settings_cache import settings_written
from scadbuddy.entities.actor import set_actor
from scadbuddy.entities.registry import repoint_entity
from scadbuddy.inventory.core_client import Done, unavailable
from scadbuddy.orders.models import Actor
from scadbuddy.orders.stock_start import (
    MERGE_PRINTER,
    WAIT,
    StockStarter,
    WorkflowAccepted,
    WorkflowRefused,
)
from scadbuddy.printers.models import (
    BambuddyView,
    LanLink,
    PrinterCreate,
    PrinterPatch,
    PrinterRow,
    is_synthetic_serial,
    model_from_serial,
    synthetic_serial,
    synthetic_vp_serial,
)

logger = logging.getLogger(__name__)

Pool = ConnectionPool[Connection[DictRow]]

_COLUMNS = (
    "id, serial, name, model, bambuddy_printer_id, bambuddy_unlinked_id, lan_host, lan_cert_sha256,"
    " access_code_sealed IS NOT NULL AS has_access_code, preferred_path, bambuddy_active,"
    " kind, bambuddy_vp_id, forwards_to, vp_mode, bambuddy_view, lan_sync_error,"
    " lan_move_pending, camera_recording, created_at, updated_at"
)
_LOCK = "SELECT pg_advisory_xact_lock(hashtextextended('scadbuddy:printers', 0))"


class PrinterNotFoundError(LookupError):
    def __init__(self, printer_id: str) -> None:
        super().__init__(f"no printer {printer_id}")
        self.printer_id = printer_id


class PrinterPlacesReferencedError(Exception):
    """Rows with no move path that writes an event point at one of the printer's places,
    which go with its row (#8177). Each reference is ``(kind, id)``; the kind names the
    table and its column, such as ``stock_lots.location_id``."""

    def __init__(self, printer_id: str, references: list[tuple[str, uuid.UUID]]) -> None:
        named = ", ".join(f"{kind} {ref}" for kind, ref in references)
        super().__init__(
            f"printer {printer_id} has places that other rows still point at: {named};"
            " move them out first"
        )
        self.printer_id = printer_id
        self.references = references


class PrinterPlaceNameClashError(Exception):
    """A place under one of the printer's places cannot move to the place above the
    printer (#8177): an unarchived place of that name is there already, or ``other_id``,
    another place under the printer's places, has that name and moves there too."""

    def __init__(
        self, printer_id: str, place_id: uuid.UUID, name: str, other_id: uuid.UUID | None = None
    ) -> None:
        if other_id is None:
            why = (
                f"place {place_id} ({name!r}) is under printer {printer_id}'s places and"
                " cannot move to the place above the printer: a place of that name is there"
                " already; rename one first"
            )
        else:
            why = (
                f"places {other_id} and {place_id} ({name!r}) are under printer"
                f" {printer_id}'s places and both move to the place above the printer, where"
                " two places cannot have one name; rename one first"
            )
        super().__init__(why)
        self.printer_id = printer_id
        self.place_id = place_id
        self.name = name
        self.other_id = other_id


class PrinterDeleteConflictError(Exception):
    """Another write changed the printer's places while its delete ran (#8177): Postgres
    stopped the delete on a deadlock, or a row still pointed at one of its places when
    the cascade ran. The delete wrote nothing; it can be tried again."""

    def __init__(self, printer_id: str) -> None:
        super().__init__(
            f"printer {printer_id} changed while it was being deleted; nothing was deleted,"
            " try again"
        )
        self.printer_id = printer_id


class SerialTakenError(Exception):
    """Another row already holds the serial."""

    def __init__(self, existing_id: str) -> None:
        super().__init__(f"printer {existing_id} already has this serial")
        self.existing_id = existing_id


class BambuddyLinkTakenError(Exception):
    """Another row (or this one, to another Bambuddy printer) already holds the link."""

    def __init__(self, existing_id: str, bambuddy_printer_id: int) -> None:
        super().__init__(
            f"printer {existing_id} is already linked to Bambuddy printer {bambuddy_printer_id}"
        )
        self.existing_id = existing_id
        self.bambuddy_printer_id = bambuddy_printer_id


class VirtualPrinterRowError(Exception):
    """A Bambuddy virtual printer's row takes no Bambuddy printer link (#4747)."""

    def __init__(self, printer_id: str) -> None:
        super().__init__(f"printer {printer_id} is a Bambuddy virtual printer")
        self.printer_id = printer_id


class StockNamesPrinterError(Exception):
    """A merge found stock rows that still name the printer it deletes (#6949 K1 Task 16):
    Go writes them, so its `inventory.Repoint` moves them first (`MergePrinter`)."""

    def __init__(self, gone: str, kept: str) -> None:
        super().__init__(f"stock rows still name printer {gone}")
        self.gone = gone
        self.kept = kept


class MergeChangedError(Exception):
    """A merge's workflow found that the caller would now merge another pair of rows."""

    def __init__(self, gone: str, kept: str) -> None:
        super().__init__(f"the merge of printer {gone} into {kept} is no longer the one to make")
        self.gone = gone
        self.kept = kept


class MergeRunningError(Exception):
    """A merge's workflow still runs after the wait (`MergePrinter`); it ends by itself and
    publishes ``printer.changed``. ``accepted`` names it."""

    def __init__(self, accepted: WorkflowAccepted) -> None:
        super().__init__(f"the printer merge {accepted.workflow_id} still runs")
        self.accepted = accepted


class LanLinkChangedError(Exception):
    """The row's LAN link changed while the Bambuddy sync probed: the user's own
    link wins (#4747 item 2, "never overwrites a LAN link that already exists")."""

    def __init__(self, printer_id: str) -> None:
        super().__init__(f"printer {printer_id}'s LAN link changed meanwhile")
        self.printer_id = printer_id


#: `link_lan`'s ``expect_host`` when any current link may be replaced (the user's own
#: link through ``PUT /printers/{id}/lan``).
ANY_HOST = object()


class KekMissingError(Exception):
    def __init__(self, message: str = "LAN printing needs SCADBUDDY_SECRET_KEY_FILE") -> None:
        super().__init__(message)


class NoAccessCodeError(LookupError):
    def __init__(self, printer_id: str) -> None:
        super().__init__(f"printer {printer_id} has no LAN access code")
        self.printer_id = printer_id


class SerialUnknownError(ValueError):
    """A LAN link needs the printer's real serial: its MQTT topics are named by it."""

    def __init__(self, printer_id: str) -> None:
        super().__init__(f"printer {printer_id}'s serial is not known, so it cannot be linked")
        self.printer_id = printer_id


#: The actor of a printer merge that Bambuddy's own listing causes (#6949): the periodic
#: sync, a strip read or a run that finds the serial of a row it made without one.
BAMBUDDY_ACTOR = Actor(kind="provider", principal="bambuddy")


#: ``hook(conn, merged, into, by)``: repoint one table's references from ``merged`` to
#: ``into`` inside the merge's transaction (module docstring); ``by`` is who merged, the
#: actor of the history a hook's writes publish (#6949).
RepointHook = Callable[[Connection[DictRow], str, str, Actor], None]


@dataclass(frozen=True)
class PrinterReference:
    """A column naming a printer by its registry id. ``unique``: one row per printer
    (the gone row's is dropped when the kept row has one). ``repoint``: the table's own
    hook, called instead of the generic update."""

    table: str
    column: str
    unique: bool = False
    repoint: RepointHook | None = None


def _repoint_filament_locations(
    conn: Connection[DictRow], merged: str, into: str, by: Actor
) -> None:
    # Imported here: the filament inventory is a feature of its own, and the registry
    # needs it only while merging.
    from scadbuddy.filament.locations import repoint_printer_locations

    repoint_printer_locations(conn, uuid.UUID(merged), uuid.UUID(into))


def _repoint_ams_drying(conn: Connection[DictRow], merged: str, into: str, by: Actor) -> None:
    """#9261: each unit's last drying time moves; for a unit both printers have, the later
    one stands."""
    conn.execute(
        "INSERT INTO ams_unit_drying (printer_id, ams_id, last_drying_at)"
        " SELECT %(into)s, ams_id, last_drying_at FROM ams_unit_drying"
        " WHERE printer_id = %(merged)s"
        " ON CONFLICT (printer_id, ams_id) DO UPDATE"
        " SET last_drying_at = GREATEST(ams_unit_drying.last_drying_at, EXCLUDED.last_drying_at)",
        {"into": into, "merged": merged},
    )
    conn.execute("DELETE FROM ams_unit_drying WHERE printer_id = %s", (merged,))


def _repoint_filament_sensors(conn: Connection[DictRow], merged: str, into: str, by: Actor) -> None:
    from scadbuddy.filament.sensors import repoint_printer_sensors

    repoint_printer_sensors(conn, uuid.UUID(merged), uuid.UUID(into))


def _drop_override_slots(conn: Connection[DictRow], merged: str, into: str, by: Actor) -> None:
    """#6264: the merged printer's override-slot rows are dropped, not moved: a row is only
    the attempt guard of a slot the AMS may have reset, and the kept printer's next
    reconcile reads its report and configures what differs."""
    conn.execute("DELETE FROM filament_override_slots WHERE printer_id = %s", (merged,))


#: The actor of the spool moves a printer's delete books (`PrinterStore.delete`).
PRINTER_DELETE_ACTOR = "system:printer-delete"


def _drop_unknown_trays(conn: Connection[DictRow], merged: str, into: str, by: Actor) -> None:
    """#7143: the merged printer's unknown-tray rows are dropped, not moved. The kept
    printer's next report records what it shows."""
    conn.execute("DELETE FROM filament_unknown_trays WHERE printer_id = %s", (merged,))


def _repoint_k_values(table: str) -> RepointHook:
    def repoint(conn: Connection[DictRow], merged: str, into: str, by: Actor) -> None:
        from scadbuddy.filament.types import repoint_k_values

        repoint_k_values(conn, table, uuid.UUID(merged), uuid.UUID(into))

    return repoint


def _repoint_run_activity(conn: Connection[DictRow], merged: str, into: str, by: Actor) -> None:
    # A print run's activity row names its printer in the ``printer`` facet (#3823 Task
    # 8), a JSON value rather than a column, so no foreign key keeps it.
    conn.execute(
        "UPDATE activity SET facets = jsonb_set(facets, '{printer}', to_jsonb(%s::text))"
        " WHERE kind = 'print_run' AND facets->>'printer' = %s",
        (into, merged),
    )


def _repoint_keyed(table: str, keys: tuple[str, ...]) -> RepointHook:
    """#7276: a printer's notes or slot presets move to the kept printer, except a row
    whose ``keys`` the kept printer already has: the kept printer's stands."""
    same = " AND ".join(f"kept.{key} = gone.{key}" for key in keys)

    def repoint(conn: Connection[DictRow], merged: str, into: str, by: Actor) -> None:
        conn.execute(
            f"DELETE FROM {table} AS gone WHERE gone.printer_id = %(merged)s::uuid"
            f" AND EXISTS (SELECT 1 FROM {table} AS kept"
            f" WHERE kept.printer_id = %(into)s::uuid AND {same})",
            {"merged": merged, "into": into},
        )
        conn.execute(f"UPDATE {table} SET printer_id = %s WHERE printer_id = %s", (into, merged))

    return repoint


def _repoint_recordings(conn: Connection[DictRow], merged: str, into: str, by: Actor) -> None:
    """#7329: the gone printer's print recordings move to the kept printer, except one that
    starts when one of the kept printer's does (the kept one stands). The gone printer's open
    recording is closed ``MERGED`` first when the kept printer has one open, as a printer has
    at most one."""
    conn.execute(
        "UPDATE print_recordings AS gone"
        " SET ended_at = GREATEST(now(), gone.started_at), end_state = 'MERGED'"
        " WHERE gone.printer_id = %(merged)s::uuid AND gone.ended_at IS NULL"
        " AND EXISTS (SELECT 1 FROM print_recordings AS kept"
        " WHERE kept.printer_id = %(into)s::uuid AND kept.ended_at IS NULL)",
        {"merged": merged, "into": into},
    )
    _repoint_keyed("print_recordings", ("started_at",))(conn, merged, into, by)


def _forget_run_activity(conn: Connection[DictRow], printer_id: str) -> None:
    conn.execute(
        "UPDATE activity SET facets = facets - 'printer'"
        " WHERE kind = 'print_run' AND facets->>'printer' = %s",
        (printer_id,),
    )


def _repoint_lan_imports(conn: Connection[DictRow], merged: str, into: str, by: Actor) -> None:
    # #6045: a LAN-only printer's print record (#4699 phase 4) is found by
    # ``printer_key``, so the key follows the row to the kept printer, and a job recorded
    # again after the merge (under the kept id) finds its row. A job the kept printer
    # recorded too keeps its old key (the unique index takes each key and job once), and
    # of two gone rows of one job only one moves: the one keyed by the gone printer, else
    # the first.
    conn.execute(
        "UPDATE print_lan_imports SET printer_key = %(into)s WHERE id IN ("
        " SELECT DISTINCT ON (subtask_name, started_at) id FROM print_lan_imports AS gone"
        " WHERE gone.printer = %(merged)s::uuid AND NOT EXISTS ("
        "  SELECT 1 FROM print_lan_imports AS kept WHERE kept.printer_key = %(into)s"
        "  AND kept.subtask_name = gone.subtask_name AND kept.started_at = gone.started_at)"
        " ORDER BY subtask_name, started_at, (printer_key = %(merged_key)s) DESC, id)",
        # One parameter per type: the ``::uuid`` cast types ``merged`` for every use.
        {"into": into, "merged": merged, "merged_key": merged},
    )
    conn.execute("UPDATE print_lan_imports SET printer = %s WHERE printer = %s", (into, merged))


#: A printer's machine rate inputs (#4625), one profile with its wear parts and tasks.
MACHINE_RATE_TABLES = ("printer_cost_profiles", "printer_wear_parts", "printer_maintenance_costs")


def _repoint_machine_rate(conn: Connection[DictRow], merged: str, into: str, by: Actor) -> None:
    # The three tables are one set of inputs: when the kept printer has a profile, all of
    # the gone printer's rows go; otherwise all of them move. Never a mix of the two.
    kept = conn.execute(
        "SELECT 1 FROM printer_cost_profiles WHERE printer = %s", (into,)
    ).fetchone()
    for table in MACHINE_RATE_TABLES:
        if kept is not None:
            conn.execute(f"DELETE FROM {table} WHERE printer = %s", (merged,))
        else:
            conn.execute(f"UPDATE {table} SET printer = %s WHERE printer = %s", (into, merged))


def _repoint_rate_events(table: str) -> RepointHook:
    """#5774: a printer's logged maintenance events or replaced parts are facts, so a
    merge moves them all onto the kept printer, except one whose writer key (``source``)
    or Bambuddy history id the kept printer already has: that one is dropped. A
    ``source`` names one event across both tables, so it is looked up in both."""
    history = table == "printer_maintenance_events"

    def repoint(conn: Connection[DictRow], merged: str, into: str, by: Actor) -> None:
        same_history = (
            " OR EXISTS (SELECT 1 FROM printer_maintenance_events AS kept"
            " WHERE kept.printer = %(into)s"
            " AND kept.bambuddy_history_id = gone.bambuddy_history_id)"
            if history
            else ""
        )
        conn.execute(
            f"DELETE FROM {table} AS gone WHERE gone.printer = %(merged)s AND (EXISTS"
            " (SELECT 1 FROM printer_maintenance_events AS kept"
            " WHERE kept.printer = %(into)s AND kept.source = gone.source"
            " UNION ALL SELECT 1 FROM printer_wear_replacements AS kept"
            f" WHERE kept.printer = %(into)s AND kept.source = gone.source){same_history})",
            {"merged": merged, "into": into},
        )
        conn.execute(f"UPDATE {table} SET printer = %s WHERE printer = %s", (into, merged))

    return repoint


#: The per-printer settings maps, keyed by the registry id (#4971, #5167).
PRINTER_KEYED_SETTINGS = (
    "printer_rack_algorithms",
    "printer_rack_algorithm_versions",
    "printer_print_options",
)


#: The settings lists that may hold a registry id (#4699 phase 4): the LAN-only printers
#: the print watcher skips. A JSON array of ids, not a map.
PRINTER_LISTED_SETTINGS = ("print_auto_import_skip_lan_printers",)


def _repoint_settings(conn: Connection[DictRow], merged: str, into: str, by: Actor) -> None:
    # The default printer, the registry-keyed map entries and each subject's
    # remembered printer are JSON values (#4971, #5167), so no foreign key keeps them. A
    # map entry ``into`` has of its own wins.
    conn.execute(
        "UPDATE settings SET value = to_jsonb(%s::text), updated_at = now()"
        " WHERE name = 'default_printer' AND value = to_jsonb(%s::text)",
        (into, merged),
    )
    conn.execute(
        "UPDATE settings SET value = CASE WHEN value ? %(into)s THEN value - %(merged)s"
        " ELSE (value - %(merged)s) || jsonb_build_object(%(into)s::text, value -> %(merged)s)"
        " END, updated_at = now() WHERE name = ANY(%(names)s) AND value ? %(merged)s",
        {"into": into, "merged": merged, "names": list(PRINTER_KEYED_SETTINGS)},
    )
    # A merge dates the row now (#9924): a batch step saved before it may name the merged
    # row, and Queue all writing that step's choices over this row would put the gone id
    # back (`_put_choices` `older_than`).
    conn.execute(
        "UPDATE model_print_choices"
        " SET choices = jsonb_set(choices, '{printer}', to_jsonb(%s::text)), updated_at = now()"
        " WHERE choices ->> 'printer' = %s",
        (into, merged),
    )
    # A listed id follows its row; listed once when ``into`` was listed too.
    conn.execute(
        "UPDATE settings SET value = CASE WHEN value ? %(into)s THEN value - %(merged)s"
        " ELSE (value - %(merged)s) || jsonb_build_array(%(into)s::text) END,"
        " updated_at = now() WHERE name = ANY(%(names)s) AND value ? %(merged)s",
        {"into": into, "merged": merged, "names": list(PRINTER_LISTED_SETTINGS)},
    )


#: The columns that point at a place and have no move path that writes an event
#: (#8177): a lot's or a unit's patch sets its place with no stock move, and nothing
#: writes `location_ref_id` yet. A printer's delete is refused while one points at one of
#: its places, rather than changed behind the inventory's back.
_PLACE_REFERENCES = (
    ("stock_lots", "location_id"),
    ("stock_units", "location_id"),
    ("stock_units", "location_ref_id"),
)


def _place_references(
    conn: Connection[DictRow], printer_id: uuid.UUID
) -> list[tuple[str, uuid.UUID]]:
    """Each ``(table.column, id)`` of `_PLACE_REFERENCES` that points at one of the
    printer's places, by kind then id. Read after the places are locked
    (`lock_printer_places_on`): a lot or unit that would point at one of them waits on its
    foreign key check, and one that passed it has committed, so no row can appear between
    this read and the cascade. The rows themselves are not locked: a row found refuses the
    delete, which then writes nothing, and a lock here would deadlock with a stock patch
    that holds its lot and waits on one of the printer's places (`inventory/stock.py`
    locks the lot, then its new place's key)."""
    found: list[tuple[str, uuid.UUID]] = []
    for table, column in _PLACE_REFERENCES:
        rows = conn.execute(
            f"SELECT r.id FROM {table} r JOIN filament_locations l ON l.id = r.{column}"
            " WHERE l.printer_id = %s ORDER BY r.id",
            (printer_id,),
        ).fetchall()
        found.extend((f"{table}.{column}", row["id"]) for row in rows)
    return found


def _forget_settings(conn: Connection[DictRow], printer_id: str) -> None:
    # A deleted printer is no default: `_named_printer` would refuse every run that
    # names no printer (#4971).
    conn.execute(
        "DELETE FROM settings WHERE name = 'default_printer' AND value = to_jsonb(%s::text)",
        (printer_id,),
    )
    conn.execute(
        "UPDATE settings SET value = value - %s, updated_at = now()"
        " WHERE name = ANY(%s) AND value ? %s",
        (printer_id, [*PRINTER_KEYED_SETTINGS, *PRINTER_LISTED_SETTINGS], printer_id),
    )
    # A subject's remembered printer goes too (#6106): the dialog does not offer a gone
    # printer. `updated_at` stays: it dates a person's choice, and a removal is none, so
    # a batch step saved before it still writes its choices at Queue all (#9924).
    conn.execute(
        "UPDATE model_print_choices SET choices = choices - 'printer'"
        " WHERE choices ->> 'printer' = %s",
        (printer_id,),
    )


def _repoint_entity(conn: Connection[DictRow], gone: str, into: str, by: Actor) -> None:
    repoint_entity(conn, "printer", gone, into, by)


def _no_stock_names(conn: Connection[DictRow], gone: str, kept: str) -> None:
    """The merge's check before it writes (#6949 K1 Task 16): the gone printer locked `FOR
    UPDATE`, and both printers' entity rows (in id order, as `repoint_entity` locks them),
    so no stock write can name it until the merge commits; then `StockNamesPrinterError`
    when a stock row still names it (`stock_units.printer_id`, or a `stock_moves.entity_id`
    of ``printer:<gone>``). Go is the one writer of those rows: its `inventory.Repoint`
    moves them (`MergePrinter`), and the stock tables are not in `PRINTER_REFERENCES`."""
    conn.execute("SELECT 1 FROM printers WHERE id = %s FOR UPDATE", (gone,))
    conn.execute(
        "SELECT id FROM entities WHERE kind = 'printer' AND ref = ANY(%s) ORDER BY id FOR UPDATE",
        ([gone, kept],),
    )
    row = conn.execute(
        "SELECT EXISTS (SELECT 1 FROM stock_units WHERE printer_id = %s)"
        " OR EXISTS (SELECT 1 FROM stock_moves m JOIN entities e ON e.id = m.entity_id"
        "  WHERE e.kind = 'printer' AND e.ref = %s) AS named",
        (gone, gone),
    ).fetchone()
    if row is not None and row["named"]:
        raise StockNamesPrinterError(gone, kept)


def printer_problem(error: Exception) -> dict[str, Any] | None:
    """A refusal of a merge's own checks as `MergePrinter` fails with it (R-K1-32); None for
    any other error. `printer_error` reads it back."""
    if isinstance(error, PrinterNotFoundError):
        return {"code": "printer_not_found", "status": 404, "printer_id": error.printer_id}
    if isinstance(error, SerialTakenError):
        return {"code": "serial_taken", "status": 409, "existing_id": error.existing_id}
    if isinstance(error, BambuddyLinkTakenError):
        return {
            "code": "bambuddy_link_taken",
            "status": 409,
            "existing_id": error.existing_id,
            "bambuddy_printer_id": error.bambuddy_printer_id,
        }
    if isinstance(error, VirtualPrinterRowError):
        return {"code": "virtual_printer_row", "status": 409, "printer_id": error.printer_id}
    if isinstance(error, MergeChangedError):
        return {"code": "merge_changed", "status": 409, "gone": error.gone, "kept": error.kept}
    return None


def _merged(done: Done | WorkflowAccepted) -> tuple[PrinterRow, bool]:
    """A `MergePrinter`'s answer: the caller's row and whether it wrote."""
    if isinstance(done, WorkflowAccepted):
        raise MergeRunningError(done)
    return PrinterRow.model_validate(done.body["row"]), bool(done.body.get("wrote"))


def _ensure_args(
    bambuddy_printer_id: int,
    serial: str | None,
    name: str,
    model: str | None,
    listed: set[int] | frozenset[int] | None,
) -> dict[str, Any]:
    """`ensure_bambuddy_written`'s arguments, as `MergePrinter` runs it again."""
    return {
        "bambuddy_printer_id": bambuddy_printer_id,
        "serial": serial,
        "name": name,
        "model": model,
        "listed": None if listed is None else sorted(listed),
    }


def printer_error(problem: dict[str, Any]) -> Exception:
    code = problem.get("code")
    if code == "printer_not_found":
        return PrinterNotFoundError(str(problem["printer_id"]))
    if code == "serial_taken":
        return SerialTakenError(str(problem["existing_id"]))
    if code == "bambuddy_link_taken":
        return BambuddyLinkTakenError(
            str(problem["existing_id"]), int(problem["bambuddy_printer_id"])
        )
    if code == "virtual_printer_row":
        return VirtualPrinterRowError(str(problem["printer_id"]))
    return MergeChangedError(str(problem.get("gone")), str(problem.get("kept")))


#: Everything a merge repoints (I7 of the #4186 review). The extension point for every
#: later table keyed by ``printers.id``.
PRINTER_REFERENCES: tuple[PrinterReference | RepointHook, ...] = (
    # #6950: the printer's files and links (`entities`), or the sweep would take them.
    _repoint_entity,
    PrinterReference("printer_reports", "printer_id", unique=True),
    # Camera recording: the segment index moves whole; a lease and a feed report stay the
    # kept printer's own.
    PrinterReference("camera_segments", "printer_id"),
    PrinterReference("camera_leases", "printer_id", unique=True),
    PrinterReference("camera_feeds", "printer_id", unique=True),
    # #9925: the stills move with the segments they were taken from.
    PrinterReference("camera_stills", "printer_id"),
    # #7329: the print recordings, by their start (`_repoint_recordings`).
    PrinterReference("print_recordings", "printer_id", repoint=_repoint_recordings),
    # #9261: when each AMS unit last dried (`_repoint_ams_drying`).
    PrinterReference("ams_unit_drying", "printer_id", repoint=_repoint_ams_drying),
    # #5774: ScadBuddy's hour counter; the kept printer's row stays, the gone one's
    # moves only when the kept printer has none.
    PrinterReference("printer_run_hours", "printer", unique=True),
    # #3823 Task 8: the printer a run printed on, and its activity row's facet.
    PrinterReference("print_runs", "printer"),
    # #4747: the printer a Bambuddy virtual printer forwards to.
    PrinterReference("printers", "forwards_to"),
    # #4971: the plate remembered on a printer; the kept printer's own wins.
    PrinterReference("printer_bed_types", "printer", unique=True),
    # #4971: the LAN-only printer a Bambuddy project last printed on.
    PrinterReference("project_print_targets", "printer"),
    # #4971: the printer a rack hotend was last seen on, and a pick's.
    PrinterReference("rack_nozzle_seen", "printer"),
    PrinterReference("rack_nozzle_picks", "printer"),
    # #4625: the machine rate's inputs, judged together by one hook (each entry calls it;
    # after the first, the gone printer has no rows left to move or drop).
    PrinterReference("printer_cost_profiles", "printer", repoint=_repoint_machine_rate),
    PrinterReference("printer_wear_parts", "printer", repoint=_repoint_machine_rate),
    PrinterReference("printer_maintenance_costs", "printer", repoint=_repoint_machine_rate),
    # #5774: the machine rate's logged events, moved whole but for the kept printer's own.
    PrinterReference(
        "printer_maintenance_events",
        "printer",
        repoint=_repoint_rate_events("printer_maintenance_events"),
    ),
    PrinterReference(
        "printer_wear_replacements",
        "printer",
        repoint=_repoint_rate_events("printer_wear_replacements"),
    ),
    # #5774 PR 3: when the printer's Bambuddy log was last read; the kept printer's stays.
    PrinterReference("printer_maintenance_reads", "printer", unique=True),
    # #4699 phase 4: the LAN-only printer a print the watcher recorded ran on, and its
    # job key (#6045).
    PrinterReference("print_lan_imports", "printer", repoint=_repoint_lan_imports),
    # #6261: a printer's AMS tray places (``into``'s wins a tray both have; the gone
    # one's spools move there) and its K values (``into``'s wins a key both have).
    PrinterReference("filament_locations", "printer_id", repoint=_repoint_filament_locations),
    # #6268: an AMS unit's sensors (``into``'s wins a unit and kind both have).
    PrinterReference("filament_location_sensors", "printer_id", repoint=_repoint_filament_sensors),
    PrinterReference(
        "filament_spool_type_k_values",
        "printer_id",
        repoint=_repoint_k_values("filament_spool_type_k_values"),
    ),
    PrinterReference(
        "filament_spool_k_values",
        "printer_id",
        repoint=_repoint_k_values("filament_spool_k_values"),
    ),
    # #6264: the slots of override tags (dropped; the kept printer's reconcile redoes them).
    PrinterReference("filament_override_slots", "printer_id", repoint=_drop_override_slots),
    # #7143: the unknown trays a printer reported (dropped; the kept printer's report
    # records them again).
    PrinterReference("filament_unknown_trays", "printer_id", repoint=_drop_unknown_trays),
    # #7276: ScadBuddy's K-profile notes and slot presets (``into``'s wins a key both have).
    PrinterReference(
        "printer_kprofile_notes",
        "printer_id",
        repoint=_repoint_keyed("printer_kprofile_notes", ("note_key",)),
    ),
    PrinterReference(
        "printer_slot_presets",
        "printer_id",
        repoint=_repoint_keyed("printer_slot_presets", ("ams_id", "tray_id")),
    ),
    _repoint_run_activity,
    # #4971: the default printer and the registry-keyed settings map entries; #4699: the
    # registry ids in the print watcher's skip list.
    _repoint_settings,
)


def access_code_aad(printer_id: str, serial: str) -> str:
    return f"printer:{printer_id}:{serial}"


def _forget_read_intervals(conn: Connection[DictRow], printer_id: str) -> None:
    """The machine rate's maintenance intervals read from the Bambuddy printer a row
    linked (#4625) kept as typed ones: none counts as read, so a link made since counts
    none until Bambuddy is read again. Called where a row's Bambuddy link is taken off or
    replaced."""
    conn.execute(
        "UPDATE printer_maintenance_costs SET interval_read_at = NULL"
        " WHERE printer = %s AND interval_read_at IS NOT NULL",
        (printer_uuid(printer_id),),
    )


def printer_uuid(printer_id: str) -> uuid.UUID | None:
    """``printer_id`` as the column's uuid; ``None`` for anything that is not one, which
    then names no printer."""
    try:
        return uuid.UUID(printer_id)
    except (ValueError, TypeError, AttributeError):
        return None


#: What `PrinterStore.upsert_virtual` did.
VirtualOutcome = Literal["already_linked", "linked", "created", "conflict"]


def adopts_for_virtual(holder: PrinterRow, *, may_adopt: bool) -> bool:
    """Whether a virtual printer takes over ``holder``, the row holding its serial
    (#4747, security review of the sync): only a physical row with no Bambuddy link
    now or before (a LAN-only or hand-made row), and only when the caller allows it
    (``may_adopt``: the VP is not in ``proxy`` mode, whose serial is its target's, and
    no Bambuddy printer reports that serial). Anything else keeps its identity."""
    return (
        may_adopt
        and holder.kind == "physical"
        and holder.bambuddy_printer_id is None
        and holder.bambuddy_unlinked_id is None
    )


def _same_view(old: BambuddyView | None, new: BambuddyView) -> bool:
    """Whether Bambuddy reports what it did at the last sync (``seen_at`` aside)."""
    if old is None:
        return False
    return old.model_dump(exclude={"seen_at"}) == new.model_dump(exclude={"seen_at"})


def _row(data: dict[str, Any]) -> PrinterRow:
    fields = {key: value for key, value in data.items() if key != "declined"}
    forwards_to = data.get("forwards_to")
    return PrinterRow.model_validate(
        {
            **fields,
            "id": str(data["id"]),
            "forwards_to": None if forwards_to is None else str(forwards_to),
        }
    )


class PrinterStore:
    def __init__(
        self,
        pool: Pool,
        kek: Kek | None,
        *,
        events: EventBus | None = None,
        previous_kek: Kek | None = None,
    ) -> None:
        self._pool = pool
        self.kek = kek
        #: The KEK before a rotation (`SCADBUDDY_SECRET_KEY_PREVIOUS_FILE`), tried after
        #: ``kek`` where a value sealed before the rotation may still be opened (#4888).
        self.previous_kek = previous_kek
        #: Where a merge announces the two rows it touched (``printer.changed``).
        self.events = events
        #: What starts `MergePrinter` (#6949 K1 Task 16) for a merge whose gone printer
        #: stock rows name. Set by the printers component; None answers 503 for one.
        self.merges: StockStarter | None = None

    @property
    def pool(self) -> Pool:
        """The pool, for a CRUD route that writes in one transaction with its ledger row
        (`api/crud_print.py`)."""
        return self._pool

    # ── reads ─────────────────────────────────────────────────────────────────────

    def _one(self, conn: Connection[DictRow], where: str, value: object) -> PrinterRow | None:
        if where == "id":
            value = printer_uuid(str(value))
            if value is None:
                return None
        found = conn.execute(f"SELECT {_COLUMNS} FROM printers WHERE {where} = %s", (value,))
        data = found.fetchone()
        return None if data is None else _row(data)

    @staticmethod
    def read_on(conn: Connection[DictRow], printer_id: str) -> PrinterRow | None:
        """The printer's row on ``conn``, in the caller's transaction (`filament/capture.py`)."""
        key = printer_uuid(printer_id)
        if key is None:
            return None
        data = conn.execute(f"SELECT {_COLUMNS} FROM printers WHERE id = %s", (key,)).fetchone()
        return None if data is None else _row(data)

    def get(self, printer_id: str, timeout: float | None = None) -> PrinterRow | None:
        """``timeout``, in seconds, is one deadline for a slow or locked read (#6037): the
        pool wait (`PoolTimeout`) and then the statement, which gets what the wait left
        (`QueryCanceled`, a ``statement_timeout`` local to this read's transaction), on
        the store's own pool. ``statement_timeout`` is enforced by the server, so a dead
        server or a dropped TCP link still blocks the client (that is the pool's
        keepalives, `core/pg_keepalive.py`). With a timeout the read costs a ``BEGIN``,
        a ``SET LOCAL`` and a ``COMMIT`` more than without one. None waits as long as it
        takes."""
        if timeout is None:
            with self.pool.connection() as conn:
                return self._one(conn, "id", printer_id)
        deadline = time.monotonic() + timeout
        with self.pool.connection(timeout=timeout) as conn, conn.transaction():
            # 0 would be no bound at all; 1 ms is the least.
            left_ms = max(1, int((deadline - time.monotonic()) * 1000))
            conn.execute(f"SET LOCAL statement_timeout = {left_ms}")
            return self._one(conn, "id", printer_id)

    def by_serial(self, serial: str) -> PrinterRow | None:
        with self.pool.connection() as conn:
            return self._one(conn, "serial", serial)

    def by_bambuddy_id(self, bambuddy_printer_id: int) -> PrinterRow | None:
        with self.pool.connection() as conn:
            return self._one(conn, "bambuddy_printer_id", bambuddy_printer_id)

    def list(self) -> list[PrinterRow]:
        with self.pool.connection() as conn:
            rows = conn.execute(f"SELECT {_COLUMNS} FROM printers ORDER BY name, id").fetchall()
        return [_row(data) for data in rows]

    def require(self, printer_id: str) -> PrinterRow:
        row = self.get(printer_id)
        if row is None:
            raise PrinterNotFoundError(printer_id)
        return row

    # ── writes ────────────────────────────────────────────────────────────────────

    def create(self, body: PrinterCreate) -> PrinterRow:
        with self.pool.connection() as conn, conn.transaction():
            conn.execute(_LOCK)
            return self._insert(
                conn,
                serial=body.serial,
                name=body.name,
                model=body.model,
                preferred_path=body.preferred_path,
                bambuddy_printer_id=None,
            )

    def _insert(
        self,
        conn: Connection[DictRow],
        *,
        serial: str,
        name: str,
        model: str | None,
        preferred_path: str,
        bambuddy_printer_id: int | None,
    ) -> PrinterRow:
        existing = self._one(conn, "serial", serial)
        if existing is not None:
            raise SerialTakenError(existing.id)
        model = model or model_from_serial(serial)
        data = conn.execute(
            f"INSERT INTO printers (id, serial, name, model, preferred_path, bambuddy_printer_id)"
            f" VALUES (%s, %s, %s, %s, %s, %s) RETURNING {_COLUMNS}",
            (str(uuid.uuid4()), serial, name, model, preferred_path, bambuddy_printer_id),
        ).fetchone()
        assert data is not None
        return _row(data)

    def _update(
        self, conn: Connection[DictRow], printer_id: str, sets: str, args: tuple[Any, ...]
    ) -> PrinterRow:
        key = printer_uuid(printer_id)
        if key is None:
            raise PrinterNotFoundError(printer_id)
        data = conn.execute(
            f"UPDATE printers SET {sets}, updated_at = now() WHERE id = %s RETURNING {_COLUMNS}",
            (*args, key),
        ).fetchone()
        if data is None:
            raise PrinterNotFoundError(printer_id)
        return _row(data)

    def _merge(
        self,
        conn: Connection[DictRow],
        gone: str,
        kept: str,
        by: Actor,
        expect: tuple[str, str] | None = None,
    ) -> None:
        """Make ``kept`` the printer ``gone`` was: every `PRINTER_REFERENCES` row naming
        ``gone`` names ``kept`` (a unique one is dropped when ``kept`` has its own), then
        ``gone`` is deleted. In the caller's transaction, under its lock. ``by`` is who
        merged: `set_actor` names it, and takes the event log's lock, before any hook
        locks a row (the entities' rows, `entities/actor.py`). `StockNamesPrinterError`
        before anything is written when stock rows still name ``gone``
        (`_no_stock_names`): the caller rolls back and starts `MergePrinter`. ``expect``
        is the pair a `MergePrinter` run merges: another pair is `MergeChangedError`,
        checked before the stock."""
        set_actor(conn, by)
        # The pair first: a run whose pair changed must answer `merge_changed`, not
        # ``again`` for stock its own Repoint never moves (fix round 1).
        if expect is not None and expect != (gone, kept):
            raise MergeChangedError(*expect)
        _no_stock_names(conn, gone, kept)
        for ref in PRINTER_REFERENCES:
            if not isinstance(ref, PrinterReference):
                ref(conn, gone, kept, by)
                continue
            if ref.repoint is not None:
                ref.repoint(conn, gone, kept, by)
                continue
            if ref.unique:
                conn.execute(
                    f"DELETE FROM {ref.table} WHERE {ref.column} = %s AND EXISTS"
                    f" (SELECT 1 FROM {ref.table} WHERE {ref.column} = %s)",
                    (gone, kept),
                )
            conn.execute(
                f"UPDATE {ref.table} SET {ref.column} = %s WHERE {ref.column} = %s", (kept, gone)
            )
        conn.execute("DELETE FROM printers WHERE id = %s", (gone,))

    def _announce(self, *printer_ids: str) -> None:
        for printer_id in printer_ids:
            emit(self.events, PrinterEvent(kind="printer.changed", printer_id=printer_id))

    def patch(self, printer_id: str, body: PrinterPatch) -> PrinterRow:
        with self.pool.connection() as conn:
            current = self._one(conn, "id", printer_id)
            if current is None:
                raise PrinterNotFoundError(printer_id)
            return self._update(
                conn,
                printer_id,
                "name = %s, preferred_path = %s, camera_recording = %s",
                (
                    body.name or current.name,
                    body.preferred_path or current.preferred_path,
                    current.camera_recording
                    if body.camera_recording is None
                    else body.camera_recording,
                ),
            )

    def link_bambuddy(
        self, printer_id: str, bambuddy_printer_id: int, by: Actor, *, wait: float | None = WAIT
    ) -> PrinterRow:
        """Link ``printer_id`` to a Bambuddy printer. A row `ensure_bambuddy` made for
        that Bambuddy printer while its serial was withheld (a synthetic serial, no LAN
        link) is merged into this one (`_merge`, by ``by``); any other holder refuses.

        A merge whose gone row stock rows name is `MergePrinter` (#6949 K1 Task 16): this
        transaction rolls back before it writes, and the workflow repoints the stock, then
        runs it again. `MergeRunningError` when it takes longer than ``wait`` seconds (None:
        no cap); it ends by itself. It waits in the caller's thread; `alink_bambuddy` waits
        on the event loop (#8795)."""
        try:
            return self._link(printer_id, bambuddy_printer_id, by)
        except StockNamesPrinterError as named:
            args = {"printer_id": printer_id, "bambuddy_printer_id": bambuddy_printer_id}
            row, _ = self._merge_through(named, "link", args, by, wait)
            return row

    async def alink_bambuddy(
        self, printer_id: str, bambuddy_printer_id: int, by: Actor, *, wait: float | None = WAIT
    ) -> PrinterRow:
        """`link_bambuddy` for the API's async callers (#8795): its transaction runs in a
        worker thread, and the wait for a merge's workflow on the event loop."""
        try:
            return await asyncio.to_thread(self._link, printer_id, bambuddy_printer_id, by)
        except StockNamesPrinterError as named:
            args = {"printer_id": printer_id, "bambuddy_printer_id": bambuddy_printer_id}
            row, _ = await self._amerge_through(named, "link", args, by, wait)
            return row

    def _link(
        self,
        printer_id: str,
        bambuddy_printer_id: int,
        by: Actor,
        expect: tuple[str, str] | None = None,
    ) -> PrinterRow:
        merged: str | None = None
        with self.pool.connection() as conn, conn.transaction():
            conn.execute(_LOCK)
            row = self._one(conn, "id", printer_id)
            if row is None:
                raise PrinterNotFoundError(printer_id)
            if row.bambuddy_printer_id == bambuddy_printer_id:
                return row
            if row.kind != "physical":
                raise VirtualPrinterRowError(row.id)
            if row.bambuddy_printer_id is not None:
                raise BambuddyLinkTakenError(row.id, row.bambuddy_printer_id)
            holder = self._one(conn, "bambuddy_printer_id", bambuddy_printer_id)
            if holder is not None:
                if not (is_synthetic_serial(holder.serial) and holder.lan_host is None):
                    raise BambuddyLinkTakenError(holder.id, bambuddy_printer_id)
                self._merge(conn, holder.id, row.id, by, expect)
                merged = holder.id
            linked = self._update(
                conn,
                row.id,
                "bambuddy_printer_id = %s, bambuddy_unlinked_id = NULL",
                (bambuddy_printer_id,),
            )
        if merged is not None:
            # The merge repointed settings rows (#7384). Drop this process's cache after
            # the commit: a read between a drop and the commit would keep the old rows.
            # The trigger's NOTIFY drops every other replica's.
            settings_written()
            self._announce(merged, linked.id)
        return linked

    def _merge_through(
        self,
        named: StockNamesPrinterError,
        then: Literal["link", "ensure"],
        args: dict[str, Any],
        by: Actor,
        wait: float | None,
    ) -> tuple[PrinterRow, bool]:
        """`MergePrinter` for the merge ``named`` found, waited for up to ``wait`` seconds
        in this thread: the caller's row and whether it wrote. Its refusal is the caller's
        own error."""
        merges, arg, workflow_id = self._merge_start(named, then, args, by)
        try:
            done = merges.start_and_wait(MERGE_PRINTER, arg, id=workflow_id, wait=wait)
        except WorkflowRefused as refused:
            raise printer_error(refused.problem) from None
        return _merged(done)

    async def _amerge_through(
        self,
        named: StockNamesPrinterError,
        then: Literal["link", "ensure"],
        args: dict[str, Any],
        by: Actor,
        wait: float | None,
    ) -> tuple[PrinterRow, bool]:
        """`_merge_through`, waited for on the event loop (#8795)."""
        merges, arg, workflow_id = self._merge_start(named, then, args, by)
        try:
            done = await merges.astart_and_wait(MERGE_PRINTER, arg, id=workflow_id, wait=wait)
        except WorkflowRefused as refused:
            raise printer_error(refused.problem) from None
        return _merged(done)

    def _merge_start(
        self,
        named: StockNamesPrinterError,
        then: Literal["link", "ensure"],
        args: dict[str, Any],
        by: Actor,
    ) -> tuple[StockStarter, dict[str, Any], str]:
        """The starter, the input and the id of the `MergePrinter` for ``named``."""
        if self.merges is None:
            raise unavailable("ScadBuddy's background service is not set up here.")
        arg = {
            "gone": named.gone,
            "kept": named.kept,
            "then": then,
            "args": args,
            "actor": by.model_dump(mode="json"),
        }
        return self.merges, arg, f"entity_merge:printer:{named.gone}:{named.kept}"

    def merge_commit(
        self,
        gone: str,
        kept: str,
        then: Literal["link", "ensure"],
        args: dict[str, Any],
        by: Actor,
    ) -> dict[str, Any]:
        """`MergePrinter`'s second step (`printers_merge_commit`): the caller's whole
        transaction as it runs without a workflow (`link_bambuddy`'s, or
        `ensure_bambuddy_written`'s), which merges ``gone`` into ``kept``. ``{row, wrote}``;
        ``{again: true}`` when a stock row named ``gone`` again meanwhile (it rolled back).
        The caller's own refusals are raised."""
        try:
            if then == "link":
                row = self._link(
                    args["printer_id"], int(args["bambuddy_printer_id"]), by, (gone, kept)
                )
                return {"row": row.model_dump(mode="json"), "wrote": True}
            listed = args.get("listed")
            row, wrote = self._ensure_tx(
                int(args["bambuddy_printer_id"]),
                serial=args.get("serial"),
                name=args["name"],
                model=args.get("model"),
                listed=None if listed is None else frozenset(listed),
                by=by,
                expect=(gone, kept),
            )
            return {"row": row.model_dump(mode="json"), "wrote": wrote}
        except StockNamesPrinterError:
            return {"again": True}

    def mark_bambuddy_active(self, active: Iterable[int]) -> None:
        """Record which linked Bambuddy printers Bambuddy lists as active now, so a strip
        read while it is down shows the same ones. Writes only the rows that change."""
        ids = sorted(set(active))
        with self.pool.connection() as conn:
            conn.execute(
                "UPDATE printers SET bambuddy_active = (bambuddy_printer_id = ANY(%s)),"
                " updated_at = now() WHERE kind = 'physical'"
                " AND bambuddy_printer_id IS NOT NULL"
                " AND bambuddy_active IS DISTINCT FROM (bambuddy_printer_id = ANY(%s))",
                (ids, ids),
            )

    def mark_virtual_listed(self, listed: Iterable[int]) -> tuple[str, ...]:
        """Record which virtual printers Bambuddy lists now on their rows' ``bambuddy_active``
        (#4889): a VP's row is kept when Bambuddy drops the VP, marked no longer listed.
        Writes only the rows that change, and returns their ids. Each of this and
        `mark_bambuddy_active` writes ``bambuddy_active`` on its own kind of row only
        (#4921), so neither can overwrite the other's whatever links a row holds."""
        with self.pool.connection() as conn:
            return self.mark_virtual_listed_in(conn, listed)

    @staticmethod
    def mark_virtual_listed_in(conn: Connection[DictRow], listed: Iterable[int]) -> tuple[str, ...]:
        """`mark_virtual_listed` on ``conn``, in the caller's transaction."""
        ids = sorted(set(listed))
        changed = conn.execute(
            "UPDATE printers SET bambuddy_active = (bambuddy_vp_id = ANY(%s)),"
            " updated_at = now() WHERE kind = 'bambuddy_virtual'"
            " AND bambuddy_vp_id IS NOT NULL"
            " AND bambuddy_active IS DISTINCT FROM (bambuddy_vp_id = ANY(%s))"
            " RETURNING id",
            (ids, ids),
        ).fetchall()
        return tuple(str(row["id"]) for row in changed)

    def unlink_bambuddy(self, printer_id: str) -> PrinterRow:
        """Take the Bambuddy link off, and remember which it was, so the next strip read
        (`ensure_bambuddy`) gives that Bambuddy printer its own synthetic row rather than
        link this one again by its serial. Under the lock `ensure_bambuddy` takes.

        The machine rate's maintenance intervals read from that Bambuddy printer (#4625)
        stay as typed ones: none counts as read, so a link made later counts none until
        Bambuddy is read again."""
        with self.pool.connection() as conn, conn.transaction():
            conn.execute(_LOCK)
            was = self._one(conn, "id", printer_id)
            row = self._update(
                conn,
                printer_id,
                "bambuddy_unlinked_id = COALESCE(bambuddy_printer_id, bambuddy_unlinked_id),"
                " bambuddy_printer_id = NULL",
                (),
            )
            if was is not None and was.bambuddy_printer_id is not None:
                _forget_read_intervals(conn, row.id)
            return row

    def link_lan(
        self,
        printer_id: str,
        body: LanLink,
        *,
        cert_sha256: str,
        expect_host: object = ANY_HOST,
    ) -> PrinterRow:
        """Store the LAN link. ``expect_host`` (the Bambuddy sync's): the ``lan_host``
        the row must still have, ``None`` for none, read under the row's lock; another
        is `LanLinkChangedError` and nothing is written."""
        if self.kek is None:
            raise KekMissingError()
        with self.pool.connection() as conn, conn.transaction():
            key = printer_uuid(printer_id)
            if key is not None:
                conn.execute("SELECT 1 FROM printers WHERE id = %s FOR UPDATE", (key,))
            row = self._one(conn, "id", printer_id)
            if row is None:
                raise PrinterNotFoundError(printer_id)
            if expect_host is not ANY_HOST and row.lan_host != expect_host:
                raise LanLinkChangedError(printer_id)
            if is_synthetic_serial(row.serial):
                raise SerialUnknownError(printer_id)
            sealed = seal_secret(self.kek, body.access_code, access_code_aad(row.id, row.serial))
            return self._update(
                conn,
                printer_id,
                "lan_host = %s, lan_cert_sha256 = %s, access_code_sealed = %s,"
                " access_code_dek_sealed = %s, access_code_kek_id = %s, lan_sync_error = NULL,"
                " lan_move_pending = false, model = CASE WHEN kind = 'physical'"
                " THEN COALESCE(nullif(btrim(model), ''), %s) ELSE model END",
                (
                    body.host,
                    cert_sha256,
                    sealed.secret_sealed,
                    sealed.dek_sealed,
                    sealed.kek_id,
                    model_from_serial(row.serial),
                ),
            )

    def fill_models(self) -> tuple[str, ...]:
        """Give each physical printer with no model the one its serial names
        (`model_from_serial`, #10308), and announce it; a model already set is kept.
        Returns the ids it filled."""
        filled: list[str] = []
        with self.pool.connection() as conn, conn.transaction():
            rows = conn.execute(
                "SELECT id, serial FROM printers"
                " WHERE kind = 'physical' AND nullif(btrim(model), '') IS NULL FOR UPDATE"
            ).fetchall()
            for data in rows:
                model = model_from_serial(data["serial"])
                if model is None:
                    continue
                conn.execute(
                    "UPDATE printers SET model = %s, updated_at = now() WHERE id = %s",
                    (model, data["id"]),
                )
                filled.append(str(data["id"]))
        self._announce(*filled)
        return tuple(filled)

    def unlink_lan(self, printer_id: str) -> PrinterRow:
        with self.pool.connection() as conn, conn.transaction():
            row = self._one(conn, "id", printer_id)
            if row is None:
                raise PrinterNotFoundError(printer_id)
            conn.execute("DELETE FROM printer_reports WHERE printer_id = %s", (row.id,))
            # #5774: the hours stay (a fact about the printer); no gap spans the unlink.
            conn.execute("UPDATE printer_run_hours SET state = NULL WHERE printer = %s", (row.id,))
            return self._update(
                conn,
                printer_id,
                "lan_host = NULL, lan_cert_sha256 = NULL, access_code_sealed = NULL,"
                " access_code_dek_sealed = NULL, access_code_kek_id = NULL,"
                " lan_move_pending = false",
                (),
            )

    def open_access_code(self, printer_id: str) -> str:
        """The LAN access code, opened under the KEK. Raises `SealError` when the
        sealed value is not this row's (or another key sealed it)."""
        if self.kek is None:
            raise KekMissingError()
        key = printer_uuid(printer_id)
        if key is None:
            raise PrinterNotFoundError(printer_id)
        with self.pool.connection() as conn:
            data = conn.execute(
                "SELECT id, serial, access_code_sealed, access_code_dek_sealed,"
                " access_code_kek_id FROM printers WHERE id = %s",
                (key,),
            ).fetchone()
        if data is None:
            raise PrinterNotFoundError(printer_id)
        if data["access_code_sealed"] is None:
            raise NoAccessCodeError(printer_id)
        envelope = Envelope(
            secret_sealed=bytes(data["access_code_sealed"]),
            dek_sealed=bytes(data["access_code_dek_sealed"]),
            kek_id=data["access_code_kek_id"],
        )
        return open_secret(self.kek, envelope, access_code_aad(str(data["id"]), data["serial"]))

    def opens_access_codes(self) -> bool:
        """Whether this store can open an access code: it holds the KEK. The LAN path
        needs it (`bambuddy/print_run.py` `_registry_path`)."""
        return self.kek is not None

    def open_virtual_access_code(self, sealed: str, context: str) -> str:
        """A virtual printer's sealed access code (`bambuddy/virtual_printers.py`
        `access_code_request`), opened under the KEK or, during a rotation, the previous
        one. Raises `KekMissingError` with no KEK and `SealError` when ``sealed`` does not
        open for ``context``."""
        # Imported here: `virtual_printers` imports this module.
        from scadbuddy.bambuddy.virtual_printers import open_access_code

        if self.kek is None:
            raise KekMissingError()
        return open_access_code(self.kek, sealed, context, previous=self.previous_kek)

    def ensure_bambuddy(
        self,
        bambuddy_printer_id: int,
        *,
        serial: str | None,
        name: str,
        model: str | None,
        listed: set[int] | frozenset[int] | None = None,
        by: Actor,
    ) -> PrinterRow:
        """`ensure_bambuddy_written`'s row, for the callers that need only the row. While a
        merge's workflow still runs after the wait, the row linking the Bambuddy printer as
        it is now."""
        try:
            row, _ = self.ensure_bambuddy_written(
                bambuddy_printer_id, serial=serial, name=name, model=model, listed=listed, by=by
            )
        except MergeRunningError:
            found = self.by_bambuddy_id(bambuddy_printer_id)
            if found is None:
                raise
            return found
        return row

    def ensure_bambuddy_written(
        self,
        bambuddy_printer_id: int,
        *,
        serial: str | None,
        name: str,
        model: str | None,
        listed: set[int] | frozenset[int] | None = None,
        by: Actor,
        wait: float | None = WAIT,
    ) -> tuple[PrinterRow, bool]:
        """The row for a Bambuddy printer, and whether this call wrote anything, decided
        under the lock (#4861: an adoption another caller made meanwhile is not this
        one's). The row is made when there is none: the row linking that
        id; else the row holding ``serial`` (which it links, if that row has no Bambuddy
        link, or links to one Bambuddy no longer lists: a re-added printer); else a new
        row, ``preferred_path`` ``bambuddy``. Without a serial (Bambuddy withheld it) the
        new row's serial is `synthetic_serial`, so an unlinked Bambuddy printer still
        gets exactly one row; once the serial is known a synthetic row adopts it, or is
        merged into the row that already holds it (`_merge`, by ``by``).

        ``listed`` is every id Bambuddy lists now; ``None`` treats every link as live.
        The known case (a row links this id and has nothing to adopt) is read without
        the lock, so a strip read waits on no writer.

        A merge whose gone row stock rows name is `MergePrinter` (#6949 K1 Task 16), as in
        `link_bambuddy`: `MergeRunningError` when it takes longer than ``wait`` seconds
        (None: no cap, the print worker's CRUD route). It waits in the caller's thread;
        `aensure_bambuddy_written` waits on the event loop (#8795)."""
        try:
            return self._ensure_written(
                bambuddy_printer_id, serial=serial, name=name, model=model, listed=listed, by=by
            )
        except StockNamesPrinterError as named:
            args = _ensure_args(bambuddy_printer_id, serial, name, model, listed)
            return self._merge_through(named, "ensure", args, by, wait)

    async def aensure_bambuddy_written(
        self,
        bambuddy_printer_id: int,
        *,
        serial: str | None,
        name: str,
        model: str | None,
        listed: set[int] | frozenset[int] | None = None,
        by: Actor,
        wait: float | None = WAIT,
    ) -> tuple[PrinterRow, bool]:
        """`ensure_bambuddy_written` for the API's async callers (#8795): its reads and its
        transaction run in a worker thread, and the wait for a merge's workflow on the
        event loop."""
        try:
            return await asyncio.to_thread(
                partial(
                    self._ensure_written,
                    bambuddy_printer_id,
                    serial=serial,
                    name=name,
                    model=model,
                    listed=listed,
                    by=by,
                )
            )
        except StockNamesPrinterError as named:
            args = _ensure_args(bambuddy_printer_id, serial, name, model, listed)
            return await self._amerge_through(named, "ensure", args, by, wait)

    def _ensure_written(
        self,
        bambuddy_printer_id: int,
        *,
        serial: str | None,
        name: str,
        model: str | None,
        listed: set[int] | frozenset[int] | None,
        by: Actor,
    ) -> tuple[PrinterRow, bool]:
        """`ensure_bambuddy_written` with no merge workflow: `StockNamesPrinterError` when
        its merge needs one."""
        with self.pool.connection() as conn:
            # One read: the linking row, and whether the serial's row is one the user
            # unlinked from this Bambuddy printer (then there is nothing to adopt).
            data = conn.execute(
                f"SELECT {_COLUMNS}, EXISTS (SELECT 1 FROM printers AS h WHERE h.serial = %s"
                " AND h.bambuddy_unlinked_id = printers.bambuddy_printer_id) AS declined"
                " FROM printers WHERE bambuddy_printer_id = %s",
                (serial, bambuddy_printer_id),
            ).fetchone()
        linked = None if data is None else _row(data)
        if linked is not None and (data is not None and data["declined"]):
            return linked, False
        if linked is not None and not self._adopts(linked, serial):
            return linked, False
        return self._ensure_tx(
            bambuddy_printer_id, serial=serial, name=name, model=model, listed=listed, by=by
        )

    def _ensure_tx(
        self,
        bambuddy_printer_id: int,
        *,
        serial: str | None,
        name: str,
        model: str | None,
        listed: set[int] | frozenset[int] | None,
        by: Actor,
        expect: tuple[str, str] | None = None,
    ) -> tuple[PrinterRow, bool]:
        """`ensure_bambuddy_written`'s transaction under the lock."""
        merged: tuple[str, str] | None = None
        with self.pool.connection() as conn, conn.transaction():
            conn.execute(_LOCK)
            # The event log's lock before any row a merge writes, `_forget_read_intervals`'
            # too (`entities/actor.py`).
            set_actor(conn, by)
            row, merged, wrote = self._ensure_locked(
                conn,
                bambuddy_printer_id,
                serial=serial,
                name=name,
                model=model,
                listed=listed,
                by=by,
                expect=expect,
            )
        if merged is not None:
            settings_written()  # after the commit, as in `link_bambuddy`
            self._announce(*merged)
        return row, wrote

    @staticmethod
    def _adopts(linked: PrinterRow, serial: str | None) -> bool:
        """Whether the row linking a Bambuddy printer has its serial still to learn."""
        return serial is not None and linked.serial != serial and is_synthetic_serial(linked.serial)

    def _ensure_locked(
        self,
        conn: Connection[DictRow],
        bambuddy_printer_id: int,
        *,
        serial: str | None,
        name: str,
        model: str | None,
        listed: set[int] | frozenset[int] | None,
        by: Actor,
        expect: tuple[str, str] | None = None,
    ) -> tuple[PrinterRow, tuple[str, str] | None, bool]:
        """The row, the merge it made (gone, kept), and whether it wrote."""

        def live(other: int | None) -> bool:
            return other is not None and (listed is None or other in listed)

        linked = self._one(conn, "bambuddy_printer_id", bambuddy_printer_id)
        if linked is not None and not self._adopts(linked, serial):
            return linked, None, False
        if serial is not None:
            holder = self._one(conn, "serial", serial)
            if holder is not None and holder.bambuddy_unlinked_id == bambuddy_printer_id:
                # The user unlinked this Bambuddy printer from the serial's row: it is
                # never linked again by serial. The Bambuddy printer keeps (or gets) its
                # synthetic row, as one whose serial is withheld does.
                if linked is not None:
                    return linked, None, False
                serial = None
        if serial is not None:
            holder = self._one(conn, "serial", serial)
            if holder is None and linked is not None:  # the synthetic row learns its serial
                return self._update(conn, linked.id, "serial = %s", (serial,)), None, True
            if (
                holder is not None
                and holder.kind == "physical"
                and not live(holder.bambuddy_printer_id)
            ):
                if holder.bambuddy_printer_id not in (None, bambuddy_printer_id):
                    # Its old link's intervals are not this Bambuddy printer's (#4625).
                    # Before the merge: the synthetic row's were read from this one.
                    _forget_read_intervals(conn, holder.id)
                merged = None
                if linked is not None:  # the synthetic row made meanwhile is this printer
                    self._merge(conn, linked.id, holder.id, by, expect)
                    merged = (linked.id, holder.id)
                row = self._update(
                    conn, holder.id, "bambuddy_printer_id = %s", (bambuddy_printer_id,)
                )
                return row, merged, True
            if linked is not None:  # the serial's row is another live Bambuddy printer's
                return linked, None, False
            if holder is None:
                return (
                    self._insert(
                        conn,
                        serial=serial,
                        name=name,
                        model=model,
                        preferred_path="bambuddy",
                        bambuddy_printer_id=bambuddy_printer_id,
                    ),
                    None,
                    True,
                )
            # Two live Bambuddy printers report one serial: this one gets a row of its
            # own, as one with no serial would (`link_bambuddy` refuses the pair, 409).
        own = self._one(conn, "serial", synthetic_serial(bambuddy_printer_id))
        if own is not None:  # its link was taken off; it is still this printer's
            return (
                self._update(conn, own.id, "bambuddy_printer_id = %s", (bambuddy_printer_id,)),
                None,
                True,
            )
        return (
            self._insert(
                conn,
                serial=synthetic_serial(bambuddy_printer_id),
                name=name,
                model=model,
                preferred_path="bambuddy",
                bambuddy_printer_id=bambuddy_printer_id,
            ),
            None,
            True,
        )

    # ── the Bambuddy sync (#4439, #4747) ──────────────────────────────────────────

    def create_linked(
        self, *, serial: str, name: str, model: str | None, bambuddy_printer_id: int
    ) -> PrinterRow:
        """A new row for a Bambuddy printer by its serial, linked, ``preferred_path``
        ``auto`` (#4439). Refuses (`SerialTakenError`, `BambuddyLinkTakenError`) when
        the strip's `ensure_bambuddy` or another sync made one meanwhile."""
        with self.pool.connection() as conn, conn.transaction():
            conn.execute(_LOCK)
            holder = self._one(conn, "bambuddy_printer_id", bambuddy_printer_id)
            if holder is not None:
                raise BambuddyLinkTakenError(holder.id, bambuddy_printer_id)
            return self._insert(
                conn,
                serial=serial,
                name=name,
                model=model,
                preferred_path="auto",
                bambuddy_printer_id=bambuddy_printer_id,
            )

    def record_bambuddy_view(
        self, printer_id: str, view: BambuddyView, *, model: str | None = None
    ) -> tuple[PrinterRow, bool]:
        """Store what Bambuddy reports for the row, and say whether that wrote anything
        (judged under the row's lock, so a change by someone else is not this one). Its
        name follows Bambuddy's only while it is still the name Bambuddy last gave (the
        user has not renamed it); its model is filled only when it has none (#4439
        "Refresh model/name only if the user hasn't renamed it")."""
        with self.pool.connection() as conn, conn.transaction():
            # Under the row's lock, as `link_lan`: a rename landing between the read and
            # the write would otherwise be reverted.
            key = printer_uuid(printer_id)
            if key is not None:
                conn.execute("SELECT 1 FROM printers WHERE id = %s FOR UPDATE", (key,))
            row = self._one(conn, "id", printer_id)
            if row is None:
                raise PrinterNotFoundError(printer_id)
            name = row.name
            if row.bambuddy_view is not None and row.name == row.bambuddy_view.name:
                name = view.name
            if (
                _same_view(row.bambuddy_view, view)
                and name == row.name
                and (row.model is not None or model is None)
            ):
                return row, False  # a sync that changes nothing writes nothing
            return (
                self._update(
                    conn,
                    printer_id,
                    "bambuddy_view = %s, name = %s, model = COALESCE(model, %s)",
                    (Jsonb(view.model_dump(mode="json")), name, model),
                ),
                True,
            )

    def set_lan_sync_error(
        self, printer_id: str, error: str | None, *, move_pending: bool | None = None
    ) -> PrinterRow:
        """Record why the sync could not fill or move the LAN link; ``move_pending``
        (`PrinterRow.lan_move_pending`) is left as it is when ``None``."""
        with self.pool.connection() as conn:
            if move_pending is None:
                return self._update(conn, printer_id, "lan_sync_error = %s", (error,))
            return self._update(
                conn,
                printer_id,
                "lan_sync_error = %s, lan_move_pending = %s",
                (error, move_pending),
            )

    def upsert_virtual(
        self,
        vp_id: int,
        *,
        serial: str | None,
        name: str,
        model: str | None,
        mode: str,
        forwards_to: str | None,
        view: BambuddyView,
        may_adopt: bool = True,
    ) -> tuple[PrinterRow, VirtualOutcome, bool]:
        """The row for Bambuddy virtual printer ``vp_id``, what happened to it, and
        whether anything was written:
        ``already_linked`` (the row with that VP id, its mode, target and view brought
        up to date, its name only if the user has not renamed it), ``linked`` (a
        physical row holding the VP's serial, with no Bambuddy link of either kind,
        adopted when `adopts_for_virtual` allows; its LAN link stays), ``created`` (a
        new row) or ``conflict`` (another row holds the serial and keeps it: a new row
        under `synthetic_vp_serial`, never an overwrite)."""
        with self.pool.connection() as conn, conn.transaction():
            return self.upsert_virtual_in(
                conn,
                vp_id,
                serial=serial,
                name=name,
                model=model,
                mode=mode,
                forwards_to=forwards_to,
                view=view,
                may_adopt=may_adopt,
            )

    def upsert_virtual_in(
        self,
        conn: Connection[DictRow],
        vp_id: int,
        *,
        serial: str | None,
        name: str,
        model: str | None,
        mode: str,
        forwards_to: str | None,
        view: BambuddyView,
        may_adopt: bool = True,
    ) -> tuple[PrinterRow, VirtualOutcome, bool]:
        """`upsert_virtual` on ``conn``, in the caller's transaction, under the registry's
        lock, which it takes."""
        conn.execute(_LOCK)
        fields = "vp_mode = %s, forwards_to = %s, bambuddy_view = %s"
        args: tuple[Any, ...] = (
            mode,
            None if forwards_to is None else uuid.UUID(forwards_to),
            Jsonb(view.model_dump(mode="json")),
        )
        row = self._one(conn, "bambuddy_vp_id", vp_id)
        if row is not None:
            renamed = row.bambuddy_view is None or row.name != row.bambuddy_view.name
            new_name = row.name if renamed else name
            new_model = model or row.model
            if (
                _same_view(row.bambuddy_view, view)
                and row.vp_mode == mode
                and row.forwards_to == forwards_to
                and row.name == new_name
                and row.model == new_model
            ):
                return row, "already_linked", False
            return (
                self._update(
                    conn,
                    row.id,
                    f"{fields}, name = %s, model = %s",
                    (*args, new_name, new_model),
                ),
                "already_linked",
                True,
            )
        holder = None if serial is None else self._one(conn, "serial", serial)
        if holder is not None and adopts_for_virtual(holder, may_adopt=may_adopt):
            return (
                self._update(
                    conn,
                    holder.id,
                    f"{fields}, kind = 'bambuddy_virtual', bambuddy_vp_id = %s,"
                    " model = COALESCE(model, %s)",
                    (*args, vp_id, model),
                ),
                "linked",
                True,
            )
        if serial is None or holder is not None:
            serial = synthetic_vp_serial(vp_id)
            if self._one(conn, "serial", serial) is not None:
                raise SerialTakenError(serial)
        data = conn.execute(
            "INSERT INTO printers (id, serial, name, model, preferred_path, kind,"
            " bambuddy_vp_id, vp_mode, forwards_to, bambuddy_view)"
            " VALUES (%s, %s, %s, %s, 'bambuddy', 'bambuddy_virtual', %s, %s, %s, %s)"
            f" RETURNING {_COLUMNS}",
            (str(uuid.uuid4()), serial, name, model, vp_id, *args),
        ).fetchone()
        assert data is not None
        return _row(data), "created" if holder is None else "conflict", True

    def delete(self, printer_id: str) -> None:
        """Delete the printer's row; its places go with it (ON DELETE CASCADE). One
        transaction: a refusal writes nothing.

        Lock order (#8177), the order a report write and the capture backstop take:

        1. The printer's report lock and its report row (`reports.lock_report_on`), which
           a report write (`PrinterReportStore.advance_in`), `capture.reconcile_all` and
           `capture.sync_ams_weights` take before any spool or place. So none of them
           waits on a lock below while it holds the report that the cascade must delete.
        2. The printer's place lock (`LocationStore.lock_printer_on`), which every
           `ensure_*` takes before it makes or changes one of the printer's places. No new
           place of the printer appears after this. A tray resolve
           (`filament/unknown_resolve.py`) takes it before its spools, so it is taken
           before the spools here too. A capture takes it after its spools, but under the
           report row of step 1.
        3. The spools in the printer's places, in id order, each moved to no place
           (`release_printer_spools_on`), as `LocationStore.move` locks a spool before
           its place.
        4. The tree lock, then the printer's places in id order
           (`lock_printer_places_on`), as a parent change (`LocationStore.update_on`)
           takes the tree lock before its place.
        5. The spools again: one that moved in between 3 and 4 has committed by now, and
           no other can move in.
        6. The stock rows that point at a place (`_place_references`): any refuses with
           `PrinterPlacesReferencedError`.
        7. The places under the printer's places, and the place they move to
           (`release_printer_child_places_on`); a name clash refuses with
           `PrinterPlaceNameClashError`.
        8. The printer's row, and the cascade.

        A deadlock, or a row that still points at a place when the cascade runs, is
        `PrinterDeleteConflictError`: the transaction rolled back, and it can be tried
        again."""
        key = printer_uuid(printer_id)
        if key is None:
            raise PrinterNotFoundError(printer_id)
        from scadbuddy.filament.locations import (
            ChildPlaceClashError,
            LocationStore,
            lock_printer_places_on,
            release_printer_child_places_on,
            release_printer_spools_on,
        )
        from scadbuddy.printers.reports import lock_report_on

        try:
            with self.pool.connection() as conn, conn.transaction():
                lock_report_on(conn, str(key))
                LocationStore.lock_printer_on(conn, key)
                release_printer_spools_on(conn, key, actor=PRINTER_DELETE_ACTOR)
                lock_printer_places_on(conn, key)
                release_printer_spools_on(conn, key, actor=PRINTER_DELETE_ACTOR)
                refs = _place_references(conn, key)
                if refs:
                    raise PrinterPlacesReferencedError(str(key), refs)
                try:
                    release_printer_child_places_on(conn, key)
                except ChildPlaceClashError as clash:
                    raise PrinterPlaceNameClashError(
                        str(key), clash.place_id, clash.name, clash.other_id
                    ) from None
                try:
                    gone = conn.execute("DELETE FROM printers WHERE id = %s", (key,))
                except errors.ForeignKeyViolation as fk:
                    # A row reached one of the printer's places after the checks above: the
                    # cascade meets it. Only this statement maps a foreign key error; one
                    # from any other step is a bug and stays a database error.
                    logger.warning(
                        "printer %s: its delete met a new reference to its places (%s on %s);"
                        " the caller may try again",
                        key,
                        fk.diag.constraint_name,
                        fk.diag.table_name,
                    )
                    raise PrinterDeleteConflictError(str(key)) from None
                if gone.rowcount == 0:
                    raise PrinterNotFoundError(printer_id)
                # `print_runs.printer` goes null with the row (ON DELETE SET NULL); its runs'
                # activity facets follow in the same transaction, so the Printer filter never
                # offers a printer that is gone (#4442 M3).
                _forget_run_activity(conn, str(key))
                _forget_settings(conn, str(key))
        except errors.DeadlockDetected:
            logger.warning("printer %s: its delete hit a deadlock; the caller may try again", key)
            raise PrinterDeleteConflictError(str(key)) from None
        # After the commit (#7384), as in `link_bambuddy`.
        settings_written()
