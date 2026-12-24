"""The shopping list's one Python writer (#6266, epic #6260, spec §5.8; R-K3-7 of #9006).
scadbuddy-core owns the list (`tools/go/core/internal/inventory/store/shopping.go`, the
routes `/inventory/shopping-list` and `/filament/shopping-list`). A row is text, not a join:
it keeps its material, subtype, brand and colour name when its type is archived.

An empty spool adds its type (#6868): `add_for_empty_on` runs in the transaction of the
ledger write that moved the spool into empty (`ledger.record`), so the item is added with
that write or not at all. It orders nothing: spec §2 keeps reorder automation out.
The undo of an archive takes that item off again in its own transaction, for the same reason,
unless the spool is still empty (#11547, `remove_for_undo_on`).
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime
from typing import Final, Literal
from uuid import UUID

from psycopg import Connection
from psycopg.rows import DictRow

from scadbuddy.filament import purchasing_models as pm

Conn = Connection[DictRow]

logger = logging.getLogger(__name__)

#: The model's field names whose column has another name (K3, #9006). A filament item's id
#: is its spool type's id (the K3 migration's step 2), so `item_id` is the `type_id`.
_COLUMN: Final = {"type_id": "item_id", "quantity_spools": "quantity_packs"}
_COLUMNS = ", ".join(
    f"{_COLUMN[n]} AS {n}" if n in _COLUMN else n for n in pm.ShoppingItem.model_fields
)
_TEXT = ("material", "subtype", "brand", "colour_name")
_TYPE_NAMES: Final = (
    "SELECT t.item_id, mat.name AS material, sub.name AS subtype, b.name AS brand,"
    " t.colour_name AS colour_name FROM filament_spool_types t"
    " JOIN filament_materials mat ON mat.id = t.material_id"
    " LEFT JOIN filament_subtypes sub ON sub.id = t.subtype_id"
    " LEFT JOIN filament_brands b ON b.id = t.brand_id WHERE t.id = %s"
)

#: The stored setting (#6868, Settings > Filament): whether an empty spool adds its type.
#: Stored only, on when it has no row; read in the emptying write's transaction.
AUTO_ADD_SETTING: Final = "filament_shopping_auto_add_empty"
#: What moved a spool into empty: its grams reached 0, or it was archived.
EmptyCause = Literal["ran_out", "archived"]
_CAUSE_WORDS: Final[dict[str, str]] = {"ran_out": "ran out", "archived": "was archived"}
#: The transaction-scoped try-lock that one text key is checked and added under.
_LOCK: Final = "scadbuddy:filament:shopping_auto:"
#: The lock of one item: Go's store/shopping.go shoppingLock, so a Go count or retire of the
#: item and an emptied spool of its type add one pending row between them. Go's
#: TestShoppingLockIsPythonsItemLock reads this line and checks that the two keys are equal.
_ITEM_LOCK: Final = "scadbuddy:inventory:shopping_auto:"


def add_for_empty_on(
    conn: Conn, spool_id: UUID, *, cause: EmptyCause, at: datetime
) -> pm.ShoppingItem | None:
    """Add the spool's type to the list for its move into empty at ``at``, on ``conn``'s
    transaction; ``None`` when nothing is added. Nothing is added with `AUTO_ADD_SETTING`
    off, or while a ``pending`` item holds the spool's type. A spool with no type adds a
    text item of its own material, subtype, brand and colour name, and a pending item with
    no type and the same names (case ignored) holds it. The note names the spool and when.

    The check and the insert run under a transaction try-lock of the item's key: a writer
    that holds it is adding that same item, so this one adds none and never waits (the
    caller holds the spool's row lock). It runs in a savepoint: a failure is logged and
    never undoes or fails the write that emptied the spool."""
    try:
        with conn.transaction():
            return _add_for_empty(conn, spool_id, cause, at)
    except Exception:
        logger.exception("the empty spool's shopping item was not added")
        return None


def _add_for_empty(
    conn: Conn, spool_id: UUID, cause: EmptyCause, at: datetime
) -> pm.ShoppingItem | None:
    switch = conn.execute(
        "SELECT value FROM settings WHERE name = %s", (AUTO_ADD_SETTING,)
    ).fetchone()
    # Stored as JSON: no row (the default) is on, and only `false` is off.
    if switch is not None and switch["value"] is False:
        return None
    spool = conn.execute(
        "SELECT s.number, s.type_id, mat.name AS material, sub.name AS subtype,"
        " b.name AS brand, s.colour_name FROM filament_spools s"
        " LEFT JOIN filament_materials mat ON mat.id = s.material_id"
        " LEFT JOIN filament_subtypes sub ON sub.id = s.subtype_id"
        " LEFT JOIN filament_brands b ON b.id = s.brand_id WHERE s.id = %s",
        (spool_id,),
    ).fetchone()
    if spool is None:
        return None
    type_id: UUID | None = spool["type_id"]
    if type_id is not None:
        names = conn.execute(_TYPE_NAMES, (type_id,)).fetchone()
        if names is None:
            return None
        values = {n: names[n] for n in _TEXT}
        item_id: UUID | None = names["item_id"]
        locked = conn.execute(
            "SELECT pg_try_advisory_xact_lock(hashtextextended(%s, 0)) AS ok",
            (_ITEM_LOCK + str(item_id),),
        ).fetchone()
    else:
        values = {n: spool[n] for n in _TEXT}
        item_id = None
        if not values["material"]:
            return None
        # The key folds case with SQL `lower()`, as the pending check below compares.
        locked = conn.execute(
            "SELECT pg_try_advisory_xact_lock(hashtextextended(%s || 'text:' || lower(%s)"
            " || '|' || lower(%s) || '|' || lower(%s) || '|' || lower(%s), 0)) AS ok",
            [_LOCK, *(values[n] or "" for n in _TEXT)],
        ).fetchone()
    if locked is None or not locked["ok"]:
        return None
    if type_id is not None:
        pending = conn.execute(
            "SELECT 1 FROM shopping_items WHERE item_id = %s AND status = 'pending' LIMIT 1",
            (item_id,),
        ).fetchone()
    else:
        pending = conn.execute(
            "SELECT 1 FROM shopping_items WHERE item_id IS NULL"
            " AND status = 'pending' AND lower(material) = lower(%s)"
            " AND lower(coalesce(subtype, '')) = lower(%s)"
            " AND lower(coalesce(brand, '')) = lower(%s)"
            " AND lower(coalesce(colour_name, '')) = lower(%s) LIMIT 1",
            [values[n] or "" for n in _TEXT],
        ).fetchone()
    if pending is not None:
        return None
    when = at.astimezone(UTC).strftime("%Y-%m-%d %H:%M UTC")
    note = f"Spool #{spool['number']} {_CAUSE_WORDS[cause]} on {when}."
    columns = ["item_id", *_TEXT, "note", "empty_spool_id"]
    added = conn.execute(
        f"INSERT INTO shopping_items ({', '.join(columns)})"
        f" VALUES ({', '.join('%s' for _ in columns)}) RETURNING {_COLUMNS}",
        [item_id, *(values[n] for n in _TEXT), note, spool_id],
    ).fetchone()
    assert added is not None
    return pm.ShoppingItem.model_validate(added)


def remove_for_undo_on(conn: Conn, spool_id: UUID, *, since: datetime) -> None:
    """Take off the list the item that the spool's archive at ``since`` added, on ``conn``'s
    transaction (#11547). Only a ``pending`` one: an item someone ordered stays."""
    conn.execute(
        "DELETE FROM shopping_items WHERE empty_spool_id = %s AND status = 'pending'"
        " AND created_at >= %s",
        (spool_id, since),
    )
