"""Find the row a typed code names (#6955). An archived row still resolves. Any other text
names the one thing whose property value equals it (#8470, `resolve_value`), as Go's
`tools/go/core/internal/codes/resolve.go` `resolveValue` does."""

from __future__ import annotations

from typing import Literal, NamedTuple
from uuid import UUID

from psycopg import Connection
from psycopg.rows import DictRow
from pydantic import BaseModel

from scadbuddy.codes.parse import Code, format_code

Conn = Connection[DictRow]


Kind = Literal["location", "spool", "item_kind", "spool_type", "item"]


class Lookup(NamedTuple):
    table: str
    kind: Kind


#: One entry per prefix. A new prefix is a new entry; the SQL below is built from `table`
#: only, which is never user input.
PREFIXES: dict[str, Lookup] = {
    "L": Lookup("filament_locations", "location"),
    "S": Lookup("filament_spools", "spool"),
    "K": Lookup("item_kinds", "item_kind"),
    "T": Lookup("filament_spool_types", "spool_type"),
    "I": Lookup("items", "item"),
}

#: The SQL for each table's name. Spools have no name; a type's name is its code and colour.
#: Public because the labels file (`filament/labels.py`) reads it too.
NAME_SQL: dict[str, str] = {
    "filament_locations": "name",
    "filament_spools": "NULL",
    "item_kinds": "name",
    "filament_spool_types": "concat_ws(' ', code, colour_name)",
    "items": "name",
}


class Resolved(BaseModel):
    kind: Kind
    #: A location's, spool's, spool type's and item's id is a uuid; an item kind's is its
    #: text id (`printer`, `k12`).
    id: UUID | str
    code: str
    name: str | None
    archived: bool


def resolve(conn: Conn, code: Code) -> Resolved | None:
    lookup = PREFIXES.get(code.prefix)
    if lookup is None:
        return None
    table, kind = lookup
    row = conn.execute(
        f"SELECT id, {NAME_SQL[table]} AS name, archived_at FROM {table} WHERE number = %s",
        (code.number,),
    ).fetchone()
    if row is None:
        return None
    return Resolved(
        kind=kind,
        id=row["id"],
        code=format_code(code.prefix, code.number),
        name=row["name"],
        archived=row["archived_at"] is not None,
    )


#: The shortest text `resolve_value` compares: a shorter text would equal a short value by
#: chance.
VALUE_MIN = 4

#: The prefixes whose things a property value may name, in the order a shared id prefers: a
#: spool type's own item has the type's id (#9006), and counts once, as the type.
VALUE_ORDER = ("S", "T", "L", "I", "K")


def _normal(sql: str) -> str:
    """A text in the form two equal texts share: 8 to 14 digits as a GTIN-14 (padded with
    leading zeros), any other text in lower case (#8372, frontend `filamentSearch.ts`)."""
    return f"(CASE WHEN {sql} ~ '^[0-9]{{8,14}}$' THEN lpad({sql}, 14, '0') ELSE lower({sql}) END)"


def _value_sql() -> str:
    """The things whose property value equals the text, at most two: the live ones first,
    then in `VALUE_ORDER`. A string value, or one string item of a list, must equal it; a
    number or a yes/no value never does. The table, kind and name come from `PREFIXES` and
    `NAME_SQL`, never from the text; a name's SQL names only its table's columns."""
    same = _normal("%(text)s::text")
    each = " UNION ALL ".join(
        f"SELECT {rank} AS rank, '{PREFIXES[p].kind}' AS kind, t.id::text AS id,"
        f" '{p}-' || t.number AS code, {NAME_SQL[PREFIXES[p].table]}::text AS name,"
        f" t.archived_at IS NOT NULL AS archived"
        f" FROM hit h JOIN {PREFIXES[p].table} t"
        f" ON h.kind = '{PREFIXES[p].kind}' AND t.id::text = h.ref"
        for rank, p in enumerate(VALUE_ORDER)
    )
    kinds = ", ".join(f"'{PREFIXES[p].kind}'" for p in VALUE_ORDER)
    whole = _normal("(p.value #>> '{}')")
    item = _normal("(item.v #>> '{}')")
    return (
        "WITH hit AS ("
        " SELECT DISTINCT e.kind, e.ref FROM entity_properties p"
        " JOIN entities e ON e.id = p.entity_id"
        f" WHERE e.kind IN ({kinds}) AND ("
        f" (jsonb_typeof(p.value) = 'string' AND {whole} = {same})"
        " OR (jsonb_typeof(p.value) = 'array' AND EXISTS ("
        " SELECT 1 FROM jsonb_array_elements(p.value) AS item(v)"
        f" WHERE jsonb_typeof(item.v) = 'string' AND {item} = {same})))"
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
