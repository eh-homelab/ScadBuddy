"""Spool types (#6261, epic #6260): a type is a product, what a maker sells under one
code. This module holds the store over `filament_spool_types` and its two child tables,
and the rule that gives a spool its values: its own override, else its type's, else its
subtype's, else its material's (`effective`).

A type's ``filament_id`` names the price book row (`filaments`, §5.1) of its identity,
priced or not: a save that makes the type, or changes its cost or identity, looks the row
up and writes only the type. The price book import (`orders/spool_import.py`) adds and
prices a priced type's row and links every unarchived type; this module writes no book row.
"""

from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Any, Literal
from uuid import UUID

from psycopg import Connection, errors
from psycopg.rows import DictRow
from psycopg_pool import ConnectionPool

from scadbuddy.entities.refs import EntityRef
from scadbuddy.entities.required import (
    checks_save,
    hold_for_properties,
    mark_incomplete,
    save_properties_on,
)
from scadbuddy.filament import ledger
from scadbuddy.filament import models as m
from scadbuddy.filament.bambu_system import TypeIdentity
from scadbuddy.filament.bb_sync_models import forget_sync
from scadbuddy.filament.catalog import (
    CatalogExistsError,
    CatalogRefError,
    check_temps,
    lookup_key,
    resolve_or_add,
)
from scadbuddy.filament.catalog import (
    TypeTempError as TypeTempError,
)
from scadbuddy.filament.colour import normalise_rgba
from scadbuddy.orders.models import Actor
from scadbuddy.orders.store import OrderStore

Conn = Connection[DictRow]
Row = Mapping[str, Any]
_Types = list[m.SpoolType]
_Presets = list[m.TypePreset]
_KValues = list[m.TypeKValue]
#: A K row's key: printer, extruder and nozzle (`k_value_key`).
_KKey = tuple[str, int, Decimal | str]
_Kept = tuple[m.TypeKValue, dict[str, Any]]
#: The K rows a fetch did not write, each with the row that kept its key (`merge_k_values`).
_KeptK = list[_Kept]
_Ids = list[int]

#: Where a catalog row a type create names first is sorted: after the seeded ones, as the
#: Bambuddy pull and the CSV import add theirs (`bambuddy_pull._ADDED_SORT`).
_ADDED_SORT = 1000
#: The fields of a type create that name a catalog row instead of giving its id.
_NAMES = frozenset({"brand_name", "material_name", "subtype_name"})
#: What a type create takes and stores nothing of (`models.py` `SpoolTypeCreate`).
_NOT_STORED = frozenset({"bambu_fila_id"})

#: The fields whose change makes a save look up the type's price book row again.
_PRICED = frozenset({"cost_per_kg", "material_id", "subtype_id", "brand_id", "rgba"})
SPOOL_TYPE = "spool_type"
_TYPE_COLUMNS = ", ".join(f for f in m.SpoolType.model_fields if f not in m.COMPLETENESS)
_PRESET_COLUMNS = ", ".join(m.TypePreset.model_fields)
_K_COLUMNS = ", ".join(m.TypeKValue.model_fields)

#: Every field a spool may override, in the order `EffectiveValues` declares them.
OVERRIDABLE: tuple[str, ...] = tuple(m.EffectiveValues.model_fields)

#: The fields a slicer profile fills (#6714, `filament/profile_fill.py`): the only
#: columns `SpoolTypeStore.fill_empty` writes.
PROFILE_FIELDS: frozenset[str] = frozenset(
    {
        "nozzle_temp_min",
        "nozzle_temp_max",
        "bed_temp_min",
        "bed_temp_max",
        "density_g_cm3",
        "diameter_mm",
        "drying_temp_c",
        "drying_hours",
    }
)

#: What a subtype and a material give a spool: their print defaults, nothing else (a
#: subtype's own ``material_id`` names its parent, not the spool's material).
_INHERITED: frozenset[str] = frozenset(
    {
        "density_g_cm3",
        "nozzle_temp_min",
        "nozzle_temp_max",
        "bed_temp_min",
        "bed_temp_max",
        "drying_temp_c",
        "drying_hours",
    }
)


#: A printer row ScadBuddy reaches over its LAN link, as `PrinterRow.lan_linked` says.
LAN_LINKED = (
    "kind = 'physical' AND COALESCE(lan_host, '') <> '' AND COALESCE(lan_cert_sha256, '') <> ''"
    " AND access_code_sealed IS NOT NULL"
)


@dataclass(frozen=True)
class LinkedPrinter:
    """A registry printer ScadBuddy reaches over its LAN link (#7604)."""

    id: UUID
    name: str
    model: str | None


def k_value_key(row: Mapping[str, Any]) -> _KKey:
    """A K value row's key, its nozzle as a number when it is one (``0.40`` is ``0.4``)."""
    nozzle = str(row["nozzle_diameter"]).strip()
    try:
        number: Decimal | str = Decimal(nozzle).normalize()
    except InvalidOperation:
        number = nozzle
    return str(row["printer_id"]), int(row["extruder"]), number


def k_identity(row: Mapping[str, Any]) -> tuple[Any, ...]:
    """A K value row's key and values, without its source: equal when a save left the row
    as it was, or a calibration gives what its key's row holds (``0.40`` is ``0.4``,
    ``0.020`` is ``0.02``). The one comparison for both the fill's preview
    (`TypeFiller._printer_k`) and the writes (`add_k_values`, `set_k_values`)."""
    k = row["k_value"]
    return (
        *k_value_key(row),
        row.get("nozzle_type"),
        None if k is None else Decimal(str(k)).normalize(),
        row.get("name"),
        row.get("cali_idx"),
        row.get("setting_id"),
    )


def _insert_k(conn: Conn, type_id: UUID, row: m.TypeKValue, source: m.KSource) -> None:
    """One K value row of the type, tagged ``source`` (R-6714-19)."""
    conn.execute(
        "INSERT INTO filament_spool_type_k_values (type_id, printer_id, extruder,"
        " nozzle_diameter, nozzle_type, k_value, name, cali_idx, setting_id, source)"
        " VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
        (
            type_id,
            row.printer_id,
            row.extruder,
            row.nozzle_diameter,
            row.nozzle_type,
            row.k_value,
            row.name,
            row.cali_idx,
            row.setting_id,
            source,
        ),
    )


_Printers = list[LinkedPrinter]


class TypeRowsDuplicateError(ValueError):
    """Two rows of one list name the same printer and nozzle."""

    def __init__(self) -> None:
        super().__init__("two rows name the same printer and nozzle")


class PresetUnknownError(ValueError):
    """A preset row names a ScadBuddy preset (``sb-<id>``, #7176) that does not exist."""

    def __init__(self) -> None:
        super().__init__("a preset row names a ScadBuddy preset (sb-<id>) that does not exist")


def names_preset(error: errors.ForeignKeyViolation) -> bool:
    """Whether ``error`` is a preset row's ``preset_id`` foreign key (the migration
    ``20261123T0711Z_filament_presets.sql``), not another of its keys."""
    constraint = error.diag.constraint_name or ""
    return constraint.endswith("_preset_id_fkey")


def effective(
    spool_row: Row | None,
    type_row: Row | None,
    subtype_row: Row | None,
    material_row: Row | None,
) -> m.EffectiveValues:
    """For each overridable field, the first value that is not null of the spool, its
    type, the type's subtype and the type's material. A missing level is ``None``."""
    values: dict[str, Any] = {}
    for field in OVERRIDABLE:
        levels: tuple[Row | None, ...] = (spool_row, type_row)
        if field in _INHERITED:
            levels = (*levels, subtype_row, material_row)
        values[field] = next(
            (row[field] for row in levels if row is not None and row.get(field) is not None),
            None,
        )
    return m.EffectiveValues.model_validate(values)


def overridden(spool_row: Row) -> list[str]:
    """The overridable fields the spool sets itself."""
    return [field for field in OVERRIDABLE if spool_row.get(field) is not None]


class SpoolTypeStore:
    """The type tables over a pool whose connections autocommit and return dict rows
    (the settings store's). Synchronous: callers run it in a thread."""

    def __init__(self, pool: ConnectionPool[Conn], orders: OrderStore | None = None) -> None:
        self._pool = pool
        self._orders = orders or OrderStore(pool)

    def list(self, *, include_archived: bool = False) -> _Types:
        where = "" if include_archived else " WHERE archived_at IS NULL"
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {_TYPE_COLUMNS} FROM filament_spool_types{where} ORDER BY upper(code), id"
            ).fetchall()
            types = [m.SpoolType.model_validate(row) for row in rows]
            mark_incomplete(conn, SPOOL_TYPE, types)
        return types

    def get(self, type_id: UUID) -> m.SpoolType | None:
        with self._pool.connection() as conn:
            row = self._row(conn, type_id)
            return None if row is None else _marked(conn, m.SpoolType.model_validate(row))

    def identities(self, type_ids: Sequence[UUID] | None) -> dict[UUID, TypeIdentity]:
        """Each listed type's brand, material and subtype names (`bambu_system.py`), or
        with ``None`` each type's that is not archived and has a brand. A type that does
        not exist is left out."""
        if type_ids is not None and not type_ids:
            return {}
        where, args = (
            (" WHERE t.archived_at IS NULL AND t.brand_id IS NOT NULL", ())
            if type_ids is None
            else (" WHERE t.id = ANY(%s)", (list(type_ids),))
        )
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT t.id, b.name AS brand, mat.name AS material, sub.name AS subtype"
                " FROM filament_spool_types t"
                " JOIN filament_materials mat ON mat.id = t.material_id"
                " LEFT JOIN filament_subtypes sub ON sub.id = t.subtype_id"
                " LEFT JOIN filament_brands b ON b.id = t.brand_id" + where,
                args,
            ).fetchall()
        return {
            row["id"]: TypeIdentity(row["brand"], row["material"], row["subtype"]) for row in rows
        }

    def presets(self, type_id: UUID) -> _Presets:
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {_PRESET_COLUMNS} FROM filament_spool_type_presets WHERE type_id = %s"
                " ORDER BY printer_model, nozzle_diameter",
                (type_id,),
            ).fetchall()
        return [m.TypePreset.model_validate(row) for row in rows]

    def k_values(self, type_id: UUID) -> _KValues:
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {_K_COLUMNS} FROM filament_spool_type_k_values WHERE type_id = %s"
                " ORDER BY printer_id, extruder, nozzle_diameter",
                (type_id,),
            ).fetchall()
        return [m.TypeKValue.model_validate(row) for row in rows]

    def create(
        self, body: m.SpoolTypeCreate, *, by: Actor | None = None, checked: bool = False
    ) -> m.SpoolType:
        """A new type with its ``properties``, by ``by``; with ``checked`` (the type
        route, #7703 spec 6.3b) an incomplete type is `MissingRequiredProperties` and
        nothing is written."""
        try:
            with self._orders.transaction() as conn:
                hold_for_properties(conn, body.properties, by or Actor(kind="browser"))
                made = self.create_on(conn, body.model_copy(update={"properties": None}))
                if body.properties or checked:
                    save_properties_on(
                        conn,
                        EntityRef(SPOOL_TYPE, str(made.id)),
                        body.properties,
                        by or Actor(kind="browser"),
                        check=checked,
                    )
                return _marked(conn, made)
        except errors.UniqueViolation:
            raise CatalogExistsError() from None
        except errors.ForeignKeyViolation:
            raise CatalogRefError() from None

    def create_on(self, conn: Conn, body: m.SpoolTypeCreate) -> m.SpoolType:
        """`create` on ``conn``, in the caller's transaction (confirming an invoice,
        #6266). A duplicate or a missing catalog row is the driver's `UniqueViolation` or
        `ForeignKeyViolation`; `create` maps them. A name with no key is
        `CatalogKeyEmptyError`, and a name that keeps clashing is
        `CatalogExistsError`. It writes no ``properties`` and checks
        nothing (#7703): `create` does. A ``brand_name``, ``material_name`` or
        ``subtype_name`` is its row, else a new one added on ``conn``, unchecked (spec
        2026-11-21-inventory-and-purchasing-design.md §6.3b, #8228), so a refused type
        takes it back with it. A name may resolve to an archived row (`find_by_key`
        includes archived rows), as the Bambuddy pull and the CSV import do."""
        if body.properties is not None:
            raise ValueError("create_on writes no properties")
        data = body.model_dump(exclude={"properties", *_NAMES, *_NOT_STORED})
        if body.material_name is not None:
            data["material_id"] = resolve_or_add(
                conn, "materials", body.material_name, sort_order=_ADDED_SORT
            )
        if body.brand_name is not None:
            data["brand_id"] = resolve_or_add(
                conn, "brands", body.brand_name, sort_order=_ADDED_SORT
            )
        if body.subtype_name is not None:
            data["subtype_id"] = resolve_or_add(
                conn,
                "subtypes",
                body.subtype_name,
                sort_order=_ADDED_SORT,
                material=data["material_id"],
            )
        check_temps(data)
        names = list(data)
        row = conn.execute(
            f"INSERT INTO filament_spool_types ({', '.join(names)})"
            f" VALUES ({', '.join('%s' for _ in names)}) RETURNING {_TYPE_COLUMNS}",
            [data[name] for name in names],
        ).fetchone()
        assert row is not None
        row = self._link_book(conn, row, changed=True)
        return m.SpoolType.model_validate(row)

    def update(
        self,
        type_id: UUID,
        patch: m.SpoolTypePatch,
        *,
        actor: str,
        by: Actor | None = None,
        checked: bool = False,
    ) -> m.SpoolType | None:
        """The fields ``patch`` sends (``archived`` included); ``None`` for no such type.
        The temperature ranges are checked as they stand after the patch. A changed field
        in `OVERRIDABLE` writes one ``edited`` event, as ``actor``, on each unarchived
        spool of the type that does not override it (`_fan_out`); that event also
        refreshes the spool's grams, which read the label weight. Its ``properties`` are
        written with it, by ``by``; with ``checked`` (the type route, #7703 spec 6.3b) a
        save that leaves the type incomplete is `MissingRequiredProperties`, unless it sends
        only ``archived``."""
        sent = [n for n in type(patch).model_fields if n in patch.model_fields_set]
        columns = [n for n in sent if n not in ("archived", "properties")]
        sets = [f"{name} = %s" for name in columns]
        values: list[Any] = [getattr(patch, name) for name in columns]
        archived = getattr(patch, "archived", None) if "archived" in sent else None
        if archived is not None:
            sets.append(
                "archived_at = COALESCE(archived_at, now())" if archived else "archived_at = NULL"
            )
        sets.append("updated_at = now()")
        try:
            with self._orders.transaction() as conn:
                # The log before the type row (#6949).
                hold_for_properties(conn, patch.properties, by or Actor(kind="browser"))
                current = self._row(conn, type_id, lock=True)
                if current is None:
                    return None
                check_temps(current | {n: getattr(patch, n) for n in columns})
                row = conn.execute(
                    f"UPDATE filament_spool_types SET {', '.join(sets)} WHERE id = %s"
                    f" RETURNING {_TYPE_COLUMNS}",
                    [*values, type_id],
                ).fetchone()
                assert row is not None
                if archived:
                    forget_sync(conn, "filament", type_id)
                row = self._link_book(conn, row, changed=bool(set(columns) & _PRICED))
                changes = {
                    n: [current[n], row[n]]
                    for n in columns
                    if n in OVERRIDABLE and current[n] != row[n]
                }
                _fan_out(conn, type_id, changes, actor)
                check = checked and checks_save(patch.model_fields_set)
                if patch.properties or check:
                    save_properties_on(
                        conn,
                        EntityRef(SPOOL_TYPE, str(type_id)),
                        patch.properties,
                        by or Actor(kind="browser"),
                        check=check,
                    )
                updated = _marked(conn, m.SpoolType.model_validate(row))
        except errors.UniqueViolation:
            raise CatalogExistsError() from None
        except errors.ForeignKeyViolation:
            raise CatalogRefError() from None
        return updated

    def archive(self, type_id: UUID, archived: bool, *, actor: str) -> m.SpoolType | None:
        """Take a type off the lists (``True``), freeing its code, or put it back."""
        return self.update(type_id, m.SpoolTypePatch(archived=archived), actor=actor)

    def set_tdfp_id(self, type_id: UUID, tdfp_id: int) -> bool:
        """Give the type ``tdfp_id`` when it has none (#7025, R-7025-14): one conditional
        UPDATE, so of two sets that race, the second finds the first's id and writes
        nothing. Whether the type holds ``tdfp_id`` after it (true when it already did);
        false for no such type. ``tdfp_id`` is no `OVERRIDABLE` or priced field, so no
        spool event and no price-book link follow, as with `update`."""
        with self._orders.transaction() as conn:
            row = conn.execute(
                "UPDATE filament_spool_types SET tdfp_id = %s, updated_at = now()"
                " WHERE id = %s AND (tdfp_id IS NULL OR tdfp_id = %s) RETURNING id",
                (tdfp_id, type_id, tdfp_id),
            ).fetchone()
        return row is not None

    def set_presets(self, type_id: UUID, rows: _Presets, *, actor: str) -> _Presets | None:
        """The type's presets, replaced by ``rows``; ``None`` for no such type. A change
        writes one ``edited`` event (``changes.presets``), as ``actor``, on each
        unarchived spool of the type that does not set every changed key itself."""
        if self._replace_presets(type_id, rows, actor=actor, only_if_none=False) is None:
            return None
        return self.presets(type_id)

    def set_presets_if_none(self, type_id: UUID, rows: _Presets, *, actor: str) -> bool | None:
        """`set_presets` only while the type has no presets, checked under the type's row
        lock in the write's own transaction, so presets that a person or a profile fetch
        saves first stay. ``True`` when it wrote, or when the type's presets are ``rows``
        already (a try again of the same write, which writes nothing); ``False`` when the
        type has other presets; ``None`` for no such type."""
        return self._replace_presets(type_id, rows, actor=actor, only_if_none=True)

    def system_offers(self, type_ids: Sequence[UUID]) -> dict[tuple[UUID, str, str], str | None]:
        """The keys (type, printer model, nozzle) the system presets sweep has offered a
        preset for (`filament_system_preset_offers`, #10431), each with the system filament
        id it offered (#10641; ``None`` for an offer that names none, which counts for
        every filament)."""
        if not type_ids:
            return {}
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT type_id, printer_model, nozzle_diameter, fila_id"
                " FROM filament_system_preset_offers WHERE type_id = ANY(%s)",
                (list(type_ids),),
            ).fetchall()
        return {
            (r["type_id"], r["printer_model"], r["nozzle_diameter"]): r["fila_id"] for r in rows
        }

    def offer_system_presets(
        self, type_id: UUID, fila_id: str, rows: _Presets, *, actor: str
    ) -> int | None:
        """Each of ``rows``, the presets of the system filament ``fila_id``, whose key was
        never offered for that filament, under the type's row lock in one transaction. A key
        with no preset gets the row. A key that holds the preset an offer of another
        filament wrote gets the row in its place (#10641: the type's material or subtype
        changed). A key that holds any other preset keeps it. Each key is recorded as
        offered for ``fila_id`` either way, with the preset written, so a later sweep
        writes it again only for another filament. An offer that names no filament (made
        before #10641) counts for every one, until its key is found holding the preset of
        ``rows``. Then it is taken as an offer of ``fila_id``: it gets that filament and
        preset, and a later change of filament replaces the preset (#10655). This proves
        nothing: no record says who set a type's preset, so a person's own choice of the same
        preset is taken alike. An old offer whose key holds another preset writes nothing
        and stays as it is (#10676). The number of rows written; ``None`` for no such
        type."""
        with self._orders.transaction() as conn:
            if self._row(conn, type_id, lock=True) is None:
                return None
            held = {
                (r["printer_model"], r["nozzle_diameter"]): r["slicer_filament"]
                for r in conn.execute(
                    "SELECT printer_model, nozzle_diameter, slicer_filament"
                    " FROM filament_spool_type_presets WHERE type_id = %s",
                    (type_id,),
                ).fetchall()
            }
            offers = {
                (r["printer_model"], r["nozzle_diameter"]): r
                for r in conn.execute(
                    "SELECT printer_model, nozzle_diameter, fila_id, slicer_filament"
                    " FROM filament_system_preset_offers WHERE type_id = %s",
                    (type_id,),
                ).fetchall()
            }
            added: _Presets = []
            replaced: _Presets = []
            kept: _Presets = []
            proved: _Presets = []
            for row in rows:
                key = (row.printer_model, row.nozzle_diameter)
                offer = offers.get(key)
                if offer is not None and offer["fila_id"] is None:
                    if held.get(key) == row.slicer_filament:
                        proved.append(row)
                    continue
                if offer is not None and offer["fila_id"] == fila_id:
                    continue
                if key not in held:
                    added.append(row)
                elif offer is not None and held[key] == offer["slicer_filament"]:
                    replaced.append(row)
                else:
                    kept.append(row)
            with list_edit(conn, type_id, "presets", actor):
                for row in added:
                    conn.execute(
                        "INSERT INTO filament_spool_type_presets (type_id, printer_model,"
                        " nozzle_diameter, slicer_filament, slicer_filament_name)"
                        " VALUES (%s, %s, %s, %s, %s)",
                        (
                            type_id,
                            row.printer_model,
                            row.nozzle_diameter,
                            row.slicer_filament,
                            row.slicer_filament_name,
                        ),
                    )
                for row in replaced:
                    conn.execute(
                        "UPDATE filament_spool_type_presets SET slicer_filament = %s,"
                        " slicer_filament_name = %s WHERE type_id = %s AND printer_model = %s"
                        " AND nozzle_diameter = %s",
                        (
                            row.slicer_filament,
                            row.slicer_filament_name,
                            type_id,
                            row.printer_model,
                            row.nozzle_diameter,
                        ),
                    )
            for row, wrote in [(r, True) for r in added + replaced] + [(r, False) for r in kept]:
                conn.execute(
                    "INSERT INTO filament_system_preset_offers (type_id, printer_model,"
                    " nozzle_diameter, fila_id, slicer_filament) VALUES (%s, %s, %s, %s, %s)"
                    " ON CONFLICT (type_id, printer_model, nozzle_diameter) DO UPDATE SET"
                    " fila_id = EXCLUDED.fila_id, slicer_filament = EXCLUDED.slicer_filament,"
                    " offered_at = now()",
                    (
                        type_id,
                        row.printer_model,
                        row.nozzle_diameter,
                        fila_id,
                        row.slicer_filament if wrote else None,
                    ),
                )
            for row in proved:
                conn.execute(
                    "UPDATE filament_system_preset_offers SET fila_id = %s, slicer_filament = %s"
                    " WHERE type_id = %s AND printer_model = %s AND nozzle_diameter = %s"
                    " AND fila_id IS NULL",
                    (
                        fila_id,
                        row.slicer_filament,
                        type_id,
                        row.printer_model,
                        row.nozzle_diameter,
                    ),
                )
            return len(added) + len(replaced)

    def _replace_presets(
        self, type_id: UUID, rows: _Presets, *, actor: str, only_if_none: bool
    ) -> bool | None:
        """The presets write of `set_presets` and `set_presets_if_none`: one transaction
        under the type's row lock. ``None`` for no such type; ``False`` when
        ``only_if_none`` and the type has presets other than ``rows``; else ``True``."""
        try:
            with self._orders.transaction() as conn:
                if self._row(conn, type_id, lock=True) is None:
                    return None
                if only_if_none:
                    held = conn.execute(
                        "SELECT printer_model, nozzle_diameter, slicer_filament,"
                        " slicer_filament_name FROM filament_spool_type_presets"
                        " WHERE type_id = %s",
                        (type_id,),
                    ).fetchall()
                    if held:
                        wanted = {
                            (
                                row.printer_model,
                                row.nozzle_diameter,
                                row.slicer_filament,
                                row.slicer_filament_name,
                            )
                            for row in rows
                        }
                        return {tuple(h.values()) for h in held} == wanted
                with list_edit(conn, type_id, "presets", actor):
                    conn.execute(
                        "DELETE FROM filament_spool_type_presets WHERE type_id = %s", (type_id,)
                    )
                    for row in rows:
                        conn.execute(
                            "INSERT INTO filament_spool_type_presets (type_id, printer_model,"
                            " nozzle_diameter, slicer_filament, slicer_filament_name)"
                            " VALUES (%s, %s, %s, %s, %s)",
                            (
                                type_id,
                                row.printer_model,
                                row.nozzle_diameter,
                                row.slicer_filament,
                                row.slicer_filament_name,
                            ),
                        )
        except errors.UniqueViolation:
            raise TypeRowsDuplicateError() from None
        except errors.ForeignKeyViolation as error:
            if not names_preset(error):
                raise
            raise PresetUnknownError() from None
        return True

    def set_k_values(self, type_id: UUID, rows: _KValues, *, actor: str) -> _KValues | None:
        """The type's pressure-advance values, replaced by ``rows``; ``None`` for no such
        type. `set_presets`'s events, with ``changes.k_values``. A person's save: a row it
        adds or changes says ``person``; a row it leaves as it was keeps its source, so a
        save of other rows does not turn a printer's calibration into a person's (#6856,
        R-6714-19)."""
        return self._replace_k_values(type_id, rows, actor=actor, only_if_none=False)

    def _replace_k_values(
        self,
        type_id: UUID,
        rows: _KValues,
        *,
        actor: str,
        only_if_none: bool,
        source: m.KSource | None = None,
    ) -> _KValues | None:
        """`set_k_values`'s one transaction under the type's row lock; with
        ``only_if_none`` it writes only while the type has no K values (#6714, R-6714-c),
        checked under that same lock, and answers ``None`` when it has some. A change
        fans out as ``actor`` (`list_edit`). Each row is tagged ``source``; with none, a
        person's save (`set_k_values`)."""
        try:
            with self._orders.transaction() as conn:
                if self._row(conn, type_id, lock=True) is None:
                    return None
                if only_if_none:
                    has = conn.execute(
                        "SELECT 1 FROM filament_spool_type_k_values WHERE type_id = %s LIMIT 1",
                        (type_id,),
                    ).fetchone()
                    if has is not None:
                        return None
                was = {
                    k_identity(r): r["source"]
                    for r in conn.execute(
                        f"SELECT {_K_COLUMNS} FROM filament_spool_type_k_values WHERE type_id = %s",
                        (type_id,),
                    ).fetchall()
                }
                with list_edit(conn, type_id, "k_values", actor):
                    conn.execute(
                        "DELETE FROM filament_spool_type_k_values WHERE type_id = %s", (type_id,)
                    )
                    for row in rows:
                        tag = source or was.get(k_identity(row.model_dump()), "person")
                        _insert_k(conn, type_id, row, tag)
        except errors.UniqueViolation:
            raise TypeRowsDuplicateError() from None
        except errors.ForeignKeyViolation:
            raise CatalogRefError() from None
        return self.k_values(type_id)

    def fill_empty(
        self, type_id: UUID, values: Mapping[str, Any], *, actor: str
    ) -> dict[str, Any] | None:
        """Write each of ``values`` (:data:`PROFILE_FIELDS` only) whose column is still
        null, on the locked row, so a value a person set meanwhile stands (#6714). The
        fields written; ``None`` for no such type. `TypeTempError` for a range it would
        leave backwards. The fields written fan out as ``actor``, as `update`'s do."""
        unknown = set(values) - PROFILE_FIELDS
        if unknown:
            raise ValueError(f"not a profile field: {', '.join(sorted(unknown))}")
        with self._orders.transaction() as conn:
            current = self._row(conn, type_id, lock=True)
            if current is None:
                return None
            empty = {name: value for name, value in values.items() if current[name] is None}
            if not empty:
                return {}
            check_temps(current | empty)
            conn.execute(
                f"UPDATE filament_spool_types SET {', '.join(f'{n} = %s' for n in empty)},"
                " updated_at = now() WHERE id = %s",
                [*empty.values(), type_id],
            )
            changes = {n: [None, v] for n, v in empty.items() if n in OVERRIDABLE}
            _fan_out(conn, type_id, changes, actor)
        return empty

    def fill_k_values(self, type_id: UUID, rows: _KValues, *, actor: str) -> _KValues | None:
        """`set_k_values`, only while the type has none (#6714); ``None`` when it has some
        or does not exist. The check and the write are one transaction (R-6714-c)."""
        return self._replace_k_values(
            type_id, rows, actor=actor, only_if_none=True, source="profile"
        )

    def add_k_values(self, type_id: UUID, rows: _KValues, *, actor: str) -> _KValues | None:
        """Each of ``rows`` (a printer's calibrations) whose key (printer, extruder and
        nozzle, ``0.40`` being ``0.4``) the type has no row for, or only a
        ``printer_calibration`` row that differs, which it replaces; checked and written
        under the type's row lock, so a K value a person, the profile fill or the fetch set,
        before or meanwhile, stands (#6720, R-6714-13, R-6714-19). Each written row says
        ``printer_calibration``. The rows written, which fan out as ``actor``
        (`list_edit`); ``None`` for no such type."""
        try:
            with self._orders.transaction() as conn:
                if self._row(conn, type_id, lock=True) is None:
                    return None
                held = {
                    k_value_key(row): row
                    for row in conn.execute(
                        f"SELECT {_K_COLUMNS} FROM filament_spool_type_k_values WHERE type_id = %s",
                        (type_id,),
                    ).fetchall()
                }
                added: _KValues = []
                with list_edit(conn, type_id, "k_values", actor):
                    for row in rows:
                        key = k_value_key(row.model_dump())
                        old = held.get(key)
                        if old is not None and (
                            old["source"] != "printer_calibration"
                            or k_identity(old) == k_identity(row.model_dump())
                        ):
                            continue
                        if old is not None:
                            conn.execute(
                                "DELETE FROM filament_spool_type_k_values WHERE type_id = %s"
                                " AND printer_id = %s AND extruder = %s"
                                " AND nozzle_diameter = %s",
                                (
                                    type_id,
                                    old["printer_id"],
                                    old["extruder"],
                                    old["nozzle_diameter"],
                                ),
                            )
                        _insert_k(conn, type_id, row, "printer_calibration")
                        held[key] = {**row.model_dump(), "source": "printer_calibration"}
                        added.append(
                            row.model_copy(
                                update={"type_id": type_id, "source": "printer_calibration"}
                            )
                        )
        except errors.ForeignKeyViolation:
            raise CatalogRefError() from None
        return added

    def drying_inherited(self, type_id: UUID) -> dict[str, str]:
        """Each drying field (``drying_temp_c``, ``drying_hours``) the type's subtype or
        material sets, with the level that sets it (``subtype`` first): what a spool of the
        type takes while the type leaves it empty (#6856, R-6714-20)."""
        with self._pool.connection() as conn:
            row = conn.execute(
                "SELECT st.drying_temp_c AS s_temp, st.drying_hours AS s_hours,"
                " mt.drying_temp_c AS m_temp, mt.drying_hours AS m_hours"
                " FROM filament_spool_types t"
                " LEFT JOIN filament_subtypes st ON st.id = t.subtype_id"
                " LEFT JOIN filament_materials mt ON mt.id = t.material_id"
                " WHERE t.id = %s",
                (type_id,),
            ).fetchone()
        found: dict[str, str] = {}
        if row is None:
            return found
        for field, column in (("drying_temp_c", "temp"), ("drying_hours", "hours")):
            for level, prefix in (("subtype", "s"), ("material", "m")):
                if row[f"{prefix}_{column}"] is not None:
                    found[field] = level
                    break
        return found

    def linked_printers(self) -> _Printers:
        """Each registry printer linked over the LAN, with its model (#6720, #7604)."""
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"SELECT id, name, model FROM printers WHERE {LAN_LINKED} ORDER BY name, id"
            ).fetchall()
        return [LinkedPrinter(id=row["id"], name=row["name"], model=row["model"]) for row in rows]

    def linked_bb_spools(self, type_id: UUID) -> _Ids:
        """The Bambuddy spool ids the type's spools are linked to, the newest spool's
        first (#6714)."""
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT l.bb_spool_id FROM filament_bb_links l"
                " JOIN filament_spools s ON s.id = l.spool_id WHERE s.type_id = %s"
                " ORDER BY s.created_at DESC, s.id",
                (type_id,),
            ).fetchall()
        return [row["bb_spool_id"] for row in rows]

    def printers_by_bambuddy_id(self) -> dict[int, UUID]:
        """Each registry printer linked to a Bambuddy printer, by that printer's id."""
        with self._pool.connection() as conn:
            rows = conn.execute(
                "SELECT id, bambuddy_printer_id FROM printers WHERE bambuddy_printer_id IS NOT NULL"
            ).fetchall()
        return {row["bambuddy_printer_id"]: row["id"] for row in rows}

    @staticmethod
    def merge_presets(conn: Conn, type_id: UUID, rows: _Presets) -> None:
        """``rows`` replace the type's presets of their own keys (printer model and
        nozzle); its other rows stay. On ``conn``, in the caller's transaction (a profile
        fetch's import, #6625)."""
        for row in rows:
            conn.execute(
                "INSERT INTO filament_spool_type_presets (type_id, printer_model,"
                " nozzle_diameter, slicer_filament, slicer_filament_name)"
                " VALUES (%s, %s, %s, %s, %s)"
                " ON CONFLICT (type_id, printer_model, nozzle_diameter) DO UPDATE SET"
                " slicer_filament = EXCLUDED.slicer_filament,"
                " slicer_filament_name = EXCLUDED.slicer_filament_name",
                (
                    type_id,
                    row.printer_model,
                    row.nozzle_diameter,
                    row.slicer_filament,
                    row.slicer_filament_name,
                ),
            )

    @staticmethod
    def merge_k_values(conn: Conn, type_id: UUID, rows: _KValues) -> tuple[_KValues, _KeptK]:
        """Each of ``rows`` (a 3DFP fetch's K values, #6625) into a key (printer, extruder
        and nozzle, ``0.40`` being ``0.4``) the type has no row for, or over the
        ``profile_fetch`` row of its key; a ``person``, ``profile`` or
        ``printer_calibration`` row stands, value and source (#6857, profile-fetch plan
        Decision 127). The type's other rows stay. Checked and written under the type's
        row lock, on ``conn``, in the caller's transaction. Answers the rows written (one per
        key, the last of a batch's duplicates), each tagged ``profile_fetch`` (R-6714-19),
        and each key not written (one per key, the last of a batch's duplicates) with the
        row that kept it."""
        conn.execute("SELECT 1 FROM filament_spool_types WHERE id = %s FOR UPDATE", (type_id,))
        held = {
            k_value_key(row): row
            for row in conn.execute(
                f"SELECT {_K_COLUMNS} FROM filament_spool_type_k_values WHERE type_id = %s",
                (type_id,),
            ).fetchall()
        }
        written: dict[_KKey, m.TypeKValue] = {}
        kept: dict[_KKey, _Kept] = {}
        for row in rows:
            key = k_value_key(row.model_dump())
            old = held.get(key)
            if old is not None and old["source"] != "profile_fetch":
                kept[key] = (row, old)
                continue
            if old is not None:
                conn.execute(
                    "DELETE FROM filament_spool_type_k_values WHERE type_id = %s"
                    " AND printer_id = %s AND extruder = %s AND nozzle_diameter = %s",
                    (type_id, old["printer_id"], old["extruder"], old["nozzle_diameter"]),
                )
            _insert_k(conn, type_id, row, "profile_fetch")
            held[key] = {**row.model_dump(), "source": "profile_fetch"}
            written[key] = row.model_copy(update={"type_id": type_id, "source": "profile_fetch"})
        return list(written.values()), list(kept.values())

    def match(
        self,
        *,
        code: str | None = None,
        brand: str | None,
        material: str,
        subtype: str | None,
        rgba: str,
        label_weight_g: int,
        conn: Conn | None = None,
    ) -> m.SpoolType | None:
        """The unarchived type a product description names. ``code`` alone decides when
        given (case-insensitive); else brand, material and subtype are catalog names, each
        resolved by key against every name and alias (`catalog.find_by_key`, R-6706-19; a
        subtype is the found material's, else one for every material). None, or a name
        with no letter or digit, matches a type with none; a name no row holds matches no
        type (a caller that holds the ids uses `match_ids`). ``rgba`` is compared with its
        alpha (six digits are opaque) and ``label_weight_g`` exactly. On ``conn`` when
        given (a caller in its own transaction, `filament/bambuddy_pull.py`), else on a
        pooled one."""
        if conn is not None:
            return self._match(conn, code, brand, material, subtype, rgba, label_weight_g)
        with self._pool.connection() as pooled:
            return self._match(pooled, code, brand, material, subtype, rgba, label_weight_g)

    @staticmethod
    def match_ids(
        conn: Conn,
        *,
        code: str | None = None,
        brand_id: UUID | None,
        material_id: UUID,
        subtype_id: UUID | None,
        rgba: str,
        label_weight_g: int,
    ) -> m.SpoolType | None:
        """`match` for a caller that holds the catalog ids (R-6706-22: the type proposals'
        groups): ``code`` alone decides when given; else the type of exactly these ids,
        ``None`` matching a type with none. On ``conn``, in the caller's transaction."""
        if code is not None:
            return _by_code(conn, code)
        return _by_ids(conn, material_id, subtype_id, brand_id, rgba, label_weight_g)

    @staticmethod
    def _match(
        conn: Conn,
        code: str | None,
        brand: str | None,
        material: str,
        subtype: str | None,
        rgba: str,
        label_weight_g: int,
    ) -> m.SpoolType | None:
        if code is not None:
            return _by_code(conn, code)
        material_id = _by_key(conn, "materials", material)
        if material_id is None or material_id is False:
            return None
        subtype_id = _by_key(conn, "subtypes", subtype, material=material_id)
        brand_id = _by_key(conn, "brands", brand)
        if subtype_id is False or brand_id is False:
            return None
        return _by_ids(conn, material_id, subtype_id, brand_id, rgba, label_weight_g)

    @staticmethod
    def match_tray(
        conn: Conn, material: str, rgba: str | None, tray_info_idx: str | None
    ) -> m.SpoolType | None:
        """The unarchived type of a tray's material and colour (#7143): the material is a
        catalog name, resolved by key; ``rgba`` is compared with its alpha. Brand, subtype
        and label weight are not compared, as a tray reports none of them. A type with a
        preset for the tray's ``tray_info_idx`` comes first, then the oldest. ``None`` for
        no ``rgba`` and for a material with no key or no row. On ``conn``, in the caller's
        transaction."""
        if rgba is None:
            return None
        material_id = _by_key(conn, "materials", material)
        if not material_id:
            return None
        row = conn.execute(
            f"SELECT {_TYPE_COLUMNS} FROM filament_spool_types t"
            " WHERE t.archived_at IS NULL AND t.material_id = %(m)s AND t.rgba = %(c)s"
            " ORDER BY (%(i)s::text IS NOT NULL AND EXISTS (SELECT 1"
            " FROM filament_spool_type_presets p WHERE p.type_id = t.id"
            " AND p.slicer_filament = %(i)s::text)) DESC, t.created_at, t.id LIMIT 1",
            {"m": material_id, "c": normalise_rgba(rgba), "i": tray_info_idx},
        ).fetchone()
        return None if row is None else m.SpoolType.model_validate(row)

    # -- internals --------------------------------------------------------------------

    @staticmethod
    def _row(conn: Conn, type_id: UUID, *, lock: bool = False) -> dict[str, Any] | None:
        return conn.execute(
            f"SELECT {_TYPE_COLUMNS} FROM filament_spool_types WHERE id = %s"
            f"{' FOR UPDATE' if lock else ''}",
            (type_id,),
        ).fetchone()

    def _link_book(self, conn: Conn, row: dict[str, Any], *, changed: bool) -> dict[str, Any]:
        """Set ``filament_id`` to the price book row of the type's identity, else ``None``,
        in the same transaction. It writes only the type.

        The identity is the type's material, subtype and brand names, the ``#RRGGBB`` of its
        ``rgba`` and its alpha byte (`OrderStore.existing_filament`), so an opaque and a
        translucent type of one hue name two rows. Nothing is looked up when ``changed`` is
        false (a patch that touched neither cost nor identity, an archive): the type keeps
        its ``filament_id``."""
        if not changed:
            return row
        names = conn.execute(
            "SELECT (SELECT name FROM filament_materials WHERE id = %s) AS material,"
            " (SELECT name FROM filament_subtypes WHERE id = %s) AS subtype,"
            " (SELECT name FROM filament_brands WHERE id = %s) AS brand",
            (row["material_id"], row["subtype_id"], row["brand_id"]),
        ).fetchone()
        assert names is not None
        target = self._orders.existing_filament(
            conn,
            names["material"],
            names["subtype"],
            names["brand"],
            row["rgba"][:7],
            int(row["rgba"][7:9], 16),
        )
        if target == row["filament_id"]:
            return row
        linked = conn.execute(
            "UPDATE filament_spool_types SET filament_id = %s WHERE id = %s"
            f" RETURNING {_TYPE_COLUMNS}",
            (target, row["id"]),
        ).fetchone()
        assert linked is not None
        return linked


#: A type's child list, the spools' own list of it, and its order.
_ChildTable = tuple[str, str, str, str]
_PRESETS: _ChildTable = (
    "filament_spool_type_presets",
    "filament_spool_presets",
    _PRESET_COLUMNS,
    "printer_model, nozzle_diameter",
)
_K_VALUES: _ChildTable = (
    "filament_spool_type_k_values",
    "filament_spool_k_values",
    _K_COLUMNS,
    "printer_id, extruder, nozzle_diameter",
)
#: The spool's own list that stands in for a type's list, row by row (`_fan_out`).
_OWN_LISTS = {"presets": _PRESETS, "k_values": _K_VALUES}


def _child_rows(conn: Conn, table: _ChildTable, type_id: UUID) -> list[dict[str, Any]]:
    """The type's rows of one child list, by key, as the ``edited`` event stores them."""
    name, _, columns, order = table
    return conn.execute(
        f"SELECT {columns} FROM {name} WHERE type_id = %s ORDER BY {order}", (type_id,)
    ).fetchall()


@contextmanager
def list_edit(conn: Conn, type_id: UUID, name: str, actor: str) -> Iterator[None]:
    """Around a write of the type's ``name`` list (``presets`` or ``k_values``) on
    ``conn``: when the list's rows differ after it, `_fan_out` that change as ``actor``,
    in the same transaction. No change writes no event. The Type page's saves and a
    profile fetch's import (R-T9-3) both go through it."""
    table = _OWN_LISTS[name]
    before = _child_rows(conn, table, type_id)
    yield
    after = _child_rows(conn, table, type_id)
    if before != after:
        _fan_out(conn, type_id, {name: [before, after]}, actor)


def _fan_out(conn: Conn, type_id: UUID, changes: dict[str, list[Any]], actor: str) -> None:
    """One ``edited`` event, on the type edit's transaction, on each unarchived spool of
    the type that takes a changed value from it (plan Decision 11): ``data.changes`` the
    changes it does not override, ``data.type_id`` the type. A spool overrides an
    `OVERRIDABLE` field by setting it. Presets and K values merge key by key
    (`presets.py`), so a spool overrides a ``presets`` or ``k_values`` change only when it
    has its own row for every key the change touched. The spools are locked in id order,
    as `ledger.record` locks each."""
    if not changes:
        return
    fields = ", ".join(f"s.{f}" for f in OVERRIDABLE)
    rows = conn.execute(
        f"SELECT s.id, {fields} FROM filament_spools s"
        " WHERE s.type_id = %s AND s.archived_at IS NULL ORDER BY s.id FOR UPDATE OF s",
        (type_id,),
    ).fetchall()
    ids = [row["id"] for row in rows]
    touched = {k: _changed_keys(_OWN_LISTS[k], *changes[k]) for k in _OWN_LISTS if k in changes}
    own = {k: _own_keys(conn, _OWN_LISTS[k], ids) for k in touched}
    for row in rows:
        kept = set(overridden(row)) | {
            k for k, keys in touched.items() if keys <= own[k].get(row["id"], set())
        }
        inherited = {f: pair for f, pair in changes.items() if f not in kept}
        if inherited:
            ledger.record(
                conn,
                row["id"],
                "edited",
                actor=actor,
                data={"changes": inherited, "type_id": str(type_id)},
            )


def _key_columns(table: _ChildTable) -> list[str]:
    """The columns that key one row of a child list: its order."""
    return [c.strip() for c in table[3].split(",")]


def _changed_keys(
    table: _ChildTable, before: list[dict[str, Any]], after: list[dict[str, Any]]
) -> set[tuple[Any, ...]]:
    """The keys whose row a type's list save added, removed or changed."""
    columns = _key_columns(table)
    old = {tuple(r[c] for c in columns): r for r in before}
    new = {tuple(r[c] for c in columns): r for r in after}
    return {k for k in old.keys() | new.keys() if old.get(k) != new.get(k)}


def _own_keys(
    conn: Conn, table: _ChildTable, spool_ids: list[UUID]
) -> dict[UUID, set[tuple[Any, ...]]]:
    """The keys each spool sets in its own list of ``table``."""
    columns = _key_columns(table)
    found: dict[UUID, set[tuple[Any, ...]]] = {}
    for r in conn.execute(
        f"SELECT spool_id, {', '.join(columns)} FROM {table[1]} WHERE spool_id = ANY(%s)",
        (spool_ids,),
    ).fetchall():
        found.setdefault(r["spool_id"], set()).add(tuple(r[c] for c in columns))
    return found


def _marked(conn: Conn, found: m.SpoolType) -> m.SpoolType:
    mark_incomplete(conn, SPOOL_TYPE, [found])
    return found


def _by_code(conn: Conn, code: str) -> m.SpoolType | None:
    """The unarchived type of ``code``, in any case."""
    row = conn.execute(
        f"SELECT {_TYPE_COLUMNS} FROM filament_spool_types"
        " WHERE upper(code) = upper(%s) AND archived_at IS NULL",
        (code,),
    ).fetchone()
    return None if row is None else m.SpoolType.model_validate(row)


def _by_ids(
    conn: Conn,
    material_id: UUID,
    subtype_id: UUID | None,
    brand_id: UUID | None,
    rgba: str,
    label_weight_g: int,
) -> m.SpoolType | None:
    """The oldest unarchived type of these catalog ids, colour and label weight."""
    row = conn.execute(
        f"SELECT {_TYPE_COLUMNS} FROM filament_spool_types"
        " WHERE archived_at IS NULL AND material_id = %s"
        " AND subtype_id IS NOT DISTINCT FROM %s AND brand_id IS NOT DISTINCT FROM %s"
        " AND rgba = %s AND label_weight_g = %s"
        " ORDER BY created_at, id LIMIT 1",
        (material_id, subtype_id, brand_id, normalise_rgba(rgba), label_weight_g),
    ).fetchone()
    return None if row is None else m.SpoolType.model_validate(row)


def _by_key(
    conn: Conn, kind: str, name: str | None, *, material: UUID | None = None
) -> UUID | Literal[False] | None:
    """The catalog row ``name`` names by key (`lookup_key`, one query, R-6706-25);
    ``None`` for no name or one with no letter or digit (it counts as none, R-6706-18),
    ``False`` when no row holds its key."""
    if name is None:
        return None
    keyed, found = lookup_key(conn, kind, name, material=material)
    if not keyed:
        return None
    return False if found is None else found


#: The K value tables and the column of what each value belongs to.
K_VALUE_TABLES = {"filament_spool_type_k_values": "type_id", "filament_spool_k_values": "spool_id"}


def repoint_k_values(conn: Conn, table: str, merged: UUID, into: UUID) -> None:
    """Make printer ``merged``'s K values in ``table`` printer ``into``'s, on ``conn`` and
    in the printer merge's transaction (`printers/store.py` `_merge`). Where both
    printers have a value for one key (owner, extruder, nozzle), ``into``'s stands and
    ``merged``'s is dropped."""
    owner = K_VALUE_TABLES[table]
    conn.execute(
        f"DELETE FROM {table} m USING {table} k WHERE m.printer_id = %s AND k.printer_id = %s"
        f" AND k.{owner} = m.{owner} AND k.extruder = m.extruder"
        " AND k.nozzle_diameter = m.nozzle_diameter",
        (merged, into),
    )
    conn.execute(f"UPDATE {table} SET printer_id = %s WHERE printer_id = %s", (into, merged))
