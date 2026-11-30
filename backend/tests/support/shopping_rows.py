"""The shopping list's rows as the spool auto-add tests read and set them (#6868). Go owns
the list (#9006, plan Task 12); these tests check Python's one write of it,
`filament/shopping.py` `add_for_empty_on`, so they read and set the table directly."""

from __future__ import annotations

from uuid import UUID

from scadbuddy.filament.purchasing_models import ShoppingItem, ShoppingStatus
from tests.conftest import PgPool

_COLUMNS = (
    "id, created_at, updated_at, item_id AS type_id, material, subtype, brand, colour_name,"
    " quantity_packs AS quantity_spools, note, status, purchased_at, empty_spool_id"
)


def rows(pool: PgPool) -> list[ShoppingItem]:
    """Every row, pending first, then the newest, as the list orders them."""
    with pool.connection() as conn:
        found = conn.execute(
            f"SELECT {_COLUMNS} FROM shopping_items"
            " ORDER BY (status = 'pending') DESC, created_at DESC, id"
        ).fetchall()
    return [ShoppingItem.model_validate(r) for r in found]


def clear(pool: PgPool) -> None:
    with pool.connection() as conn:
        conn.execute("DELETE FROM shopping_items")


def mark(pool: PgPool, row_id: UUID, status: ShoppingStatus) -> None:
    with pool.connection() as conn:
        conn.execute("UPDATE shopping_items SET status = %s WHERE id = %s", (status, row_id))


def add_type(pool: PgPool, type_id: UUID) -> None:
    """A pending row of a spool type's item, as a person adds one."""
    with pool.connection() as conn:
        conn.execute(
            "INSERT INTO shopping_items (item_id, material)"
            " SELECT t.item_id, m.name FROM filament_spool_types t"
            " JOIN filament_materials m ON m.id = t.material_id WHERE t.id = %s",
            (type_id,),
        )
