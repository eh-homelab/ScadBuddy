"""Find the row a typed code names (#6955). An archived row still resolves. Any other text
names the one thing whose property value equals it (#8470, `resolve_value`), as Go's
`tools/go/core/internal/codes/resolve.go` `resolveValue` does."""

from __future__ import annotations

from typing import Literal, NamedTuple
from uuid import UUID

from psycopg import Connection
from psycopg.rows import DictRow
from pydantic import BaseModel, Field

from scadbuddy.codes.parse import Code, format_code

Conn = Connection[DictRow]


Kind = Literal["location", "spool", "item_kind", "spool_type", "item", "unit"]


class Lookup(NamedTuple):
    table: str
    kind: Kind
    #: The SQL of "archived"; most tables keep `archived_at`.
    archived: str = "archived_at IS NOT NULL"
    #: A condition the row must meet to answer the code, `TRUE` for none.
    only: str = "TRUE"


#: One entry per prefix. A new prefix is a new entry; the SQL below is built from `table`
#: only, which is never user input.
PREFIXES: dict[str, Lookup] = {
    "L": Lookup("filament_locations", "location"),
    "S": Lookup("filament_spools", "spool"),
    "K": Lookup("item_kinds", "item_kind"),
    "T": Lookup("filament_spool_types", "spool_type"),
    "I": Lookup("items", "item"),
    # A unit has no `archived_at`: one that left stock, or whose service term ended, is
    # archived. A spool's unit has the spool's code, so U-<number> names it not (#8419).
    # Go's copy is `tools/go/core/internal/codes/resolve.go` `prefixes`.
    "U": Lookup(
        "stock_units",
        "unit",
        archived="status IN ('retired', 'scrapped', 'sold', 'ended')",
        only="NOT EXISTS (SELECT 1 FROM filament_spools s WHERE s.unit_id = stock_units.id)",
    ),
}

#: The SQL for each table's name. Spools have no name; a type's name is its code and colour.
#: Public because the labels file (`filament/labels.py`) reads it too.
NAME_SQL: dict[str, str] = {
    "filament_locations": "name",
    "filament_spools": "NULL",
    "item_kinds": "name",
    "filament_spool_types": "concat_ws(' ', code, colour_name)",
    "items": "name",
    # A unit's name, else its item's, with its serial.
    "stock_units": (
        "concat_ws(' ', coalesce(nullif(stock_units.name, ''),"
        " (SELECT i.name FROM items i WHERE i.id = stock_units.item_id)), stock_units.serial)"
    ),
}


class Resolved(BaseModel):
    kind: Kind
    #: A location's, spool's, spool type's and item's id is a uuid; an item kind's is its
    #: text id (`printer`, `k12`).
    id: UUID | str
    code: str
    name: str | None
    archived: bool
    #: A spool type's item (`filament_spool_types.item_id`, #8778), from its typed code; left
    #: out for every other thing, as Go's `codes.Resolved.ItemID`.
    item_id: UUID | None = Field(default=None, exclude_if=lambda value: value is None)


def resolve(conn: Conn, code: Code) -> Resolved | None:
    lookup = PREFIXES.get(code.prefix)
    if lookup is None:
        return None
    table, kind, archived, only = lookup
    item = "item_id" if kind == "spool_type" else "NULL::uuid"
    row = conn.execute(
        f"SELECT id, {NAME_SQL[table]} AS name, {archived} AS archived, {item} AS item_id"
        f" FROM {table} WHERE number = %s AND {only}",
        (code.number,),
    ).fetchone()
    if row is None:
        return None
    return Resolved(
        kind=kind,
        id=row["id"],
        code=format_code(code.prefix, code.number),
        name=row["name"],
        archived=row["archived"],
        item_id=row["item_id"],
    )


#: The shortest text `resolve_value` compares: a shorter text would equal a short value by
#: chance.
VALUE_MIN = 4

#: The prefixes whose things a property value may name, in the order a shared id prefers: a
#: spool type's own item has the type's id (#9006), and counts once, as the type.
VALUE_ORDER = ("S", "T", "L", "I", "K")


#: The values whose texts hold the text's own, compared in the form two equal texts share
#: (#8372: 8 to 14 digits as a GTIN-14, any other text in lower case). The expression is the
#: one the index `entity_properties_value_texts` holds (migration
#: `20261203T2049Z_property_value_texts.sql`, #9517); Go's `codes/resolve.go` `valueMatch`
#: is the same text.
_VALUE_MATCH = "property_value_texts(p.value) @> property_value_texts(to_jsonb(%(text)s::text))"


def _value_sql() -> str:
    """The things whose property value equals the text, at most two: the live ones first,
    then in `VALUE_ORDER`. A string value, or one string item of a list, must equal it; a
    number or a yes/no value never does. The table, kind and name come from `PREFIXES` and
    `NAME_SQL`, never from the text; a name's SQL names only its table's columns."""
    each = " UNION ALL ".join(
        f"SELECT {rank} AS rank, '{PREFIXES[p].kind}' AS kind, t.id::text AS id,"
        f" '{p}-' || t.number AS code, {NAME_SQL[PREFIXES[p].table]}::text AS name,"
        f" t.archived_at IS NOT NULL AS archived"
        f" FROM hit h JOIN {PREFIXES[p].table} t"
        f" ON h.kind = '{PREFIXES[p].kind}' AND t.id::text = h.ref"
        for rank, p in enumerate(VALUE_ORDER)
    )
    kinds = ", ".join(f"'{PREFIXES[p].kind}'" for p in VALUE_ORDER)
    return (
        "WITH hit AS ("
        " SELECT DISTINCT e.kind, e.ref FROM entity_properties p"
        " JOIN entities e ON e.id = p.entity_id"
        f" WHERE e.kind IN ({kinds}) AND {_VALUE_MATCH}"
        "), found AS ("
        f" SELECT DISTINCT ON (id) * FROM ({each}) AS one ORDER BY id, rank"
        ")"
        " SELECT kind, id, code, name, archived FROM found"
        " ORDER BY archived, rank, code LIMIT 2"
    )


_VALUE_SQL = _value_sql()


def resolve_value(conn: Conn, text: str) -> Resolved | None:
    """The one thing whose property value equals `text` (#8470), None when none or several
    do. One live thing resolves. An archived thing counts only when no live thing matches,
    so the one open spool of a lot resolves while the lot's used spools are archived."""
    text = text.strip()
    if len(text) < VALUE_MIN:
        return None
    rows = conn.execute(_VALUE_SQL, {"text": text}).fetchall()
    if len(rows) == 1 or (len(rows) == 2 and not rows[0]["archived"] and rows[1]["archived"]):
        row = rows[0]
        return Resolved(
            kind=row["kind"],
            id=row["id"],
            code=row["code"],
            name=row["name"],
            archived=row["archived"],
        )
    return None
