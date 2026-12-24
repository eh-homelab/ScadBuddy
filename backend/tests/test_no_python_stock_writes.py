"""Python writes no stock (#6949 K1 Task 16, design §6.1a) and no purchasing (#9006 K3
layer 5): Go is the one writer of the kind, item and stock tables and of the suppliers,
offers, price points, invoices, their lines and the lines' links, and of the shopping list
(#9006 K3 layer 7, but for `KEPT`). A scan of
`backend/scadbuddy/**/*.py` (not the migrations) finds no statement that inserts into,
updates or deletes from one of them by name. A statement that names its table at run time
(`f"UPDATE {table}"`) is not seen; the Bambuddy sync's own link columns on `suppliers`
are written so (`filament/bb_sync_results.py`, `filament/bambuddy_pull.py` `_pull_rows`)."""

from __future__ import annotations

import re
from pathlib import Path

PACKAGE = Path(__file__).resolve().parents[1] / "scadbuddy"
TABLES = (
    "items",
    "item_kinds",
    "stock_lots",
    "stock_units",
    "stock_moves",
    "suppliers",
    "supplier_offers",
    "offer_price_points",
    "invoices",
    "invoice_lines",
    "invoice_line_links",
    "shopping_items",
)
#: The one Python writer each table keeps, by file: a spool that runs out adds its type to
#: the shopping list in the spool ledger's transaction until K4 (R-K3-7 of #9006), and the
#: undo of its archive takes that item off again in its own transaction (#11547).
KEPT = {("filament/shopping.py", "shopping_items")}
WRITE = re.compile(
    r"\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:" + "|".join(TABLES) + r")\b",
    re.IGNORECASE,
)


def _hits() -> list[str]:
    found = []
    for path in sorted(PACKAGE.rglob("*.py")):
        if "migrations" in path.relative_to(PACKAGE).parts[:1]:
            continue
        text = path.read_text(encoding="utf-8")
        for match in WRITE.finditer(text):
            table = match.group(0).split()[-1].lower()
            if (path.relative_to(PACKAGE).as_posix(), table) in KEPT:
                continue
            line = text.count("\n", 0, match.start()) + 1
            found.append(f"{path.relative_to(PACKAGE)}:{line}: {match.group(0)}")
    return found


def test_no_python_stock_writes() -> None:
    assert _hits() == []


def test_the_scan_finds_a_write() -> None:
    """The pattern matches each form of write it looks for, and not another table."""
    for sql in (
        "INSERT INTO stock_moves (id) VALUES (1)",
        "UPDATE stock_lots SET on_hand = 0",
        "delete from items where id = 1",
        'f"UPDATE {x}" or "UPDATE item_kinds SET name = 1"',
        "UPDATE\n stock_units SET printer_id = 1",
        "INSERT INTO invoice_lines (id) VALUES (1)",
        "UPDATE suppliers SET name = 'x'",
        "DELETE FROM offer_price_points",
    ):
        assert WRITE.search(sql), sql
    for sql in ("UPDATE order_items SET x = 1", "SELECT * FROM stock_moves"):
        assert not WRITE.search(sql), sql
