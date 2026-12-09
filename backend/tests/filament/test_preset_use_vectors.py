"""The remembered print choices and open order quotes that hold a preset, as the delete
counts them (`preset_writes.py` `used_by_on`, #10123), written for Go core's preset detail
to count the same rows (#10158): its ``used_by_choices`` and ``used_by_quotes``.

Each case's rows are seeded in Postgres for a preset of its own; ``"$ref"`` in a case
stands for that preset's ``sb-<id>``. ``used_by_choices`` is how many remembered choices
`used_by_on` lists, and ``used_by_quotes`` how many quotes, each once whichever of its
fields names the preset.

`UPDATE_PRESET_USE_VECTORS=1 uv run --frozen pytest tests/filament/test_preset_use_vectors.py`
writes the file again. Without the variable, the test checks that the file is what
`used_by_on` counts."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

import pytest
from psycopg.types.json import Jsonb

from scadbuddy.filament.preset_writes import ITEM_DONE, ORDER_DONE, used_by_on
from scadbuddy.filament.sb_presets import Conn
from scadbuddy.store.local import LocalBlobStore
from tests.conftest import PgPool
from tests.filament.test_preset_writes import _make

pytestmark = pytest.mark.requires_postgres

FILE = Path(__file__).parents[1] / "fixtures" / "preset-use-vectors.json"
REF = "$ref"
OTHER = "0.20mm Standard @BBL H2C"


def _quote(accepted: bool, setup: Any) -> dict[str, Any]:
    """A quote whose stored ``choices`` is ``setup`` as `orders/quote.py` keeps it."""
    return {"accepted": accepted, "choices": {"printer_id": 1, "choices": setup}}


def _order(status: str, *items: dict[str, Any]) -> dict[str, Any]:
    return {"status": status, "items": list(items)}


def _item(status: str, *quotes: dict[str, Any]) -> dict[str, Any]:
    return {"status": status, "quotes": list(quotes)}


PROCESS = {"nozzles": [{"size": "0.4"}], "process_name": REF}
OVERRIDE = {
    "nozzles": [{"size": "0.4"}],
    "filament_overrides": {"2": {"source": "local", "id": REF}},
}
BOTH = {"process_name": REF, "filament_overrides": {"1": {"source": "local", "id": REF}}}

CASES: list[dict[str, Any]] = [
    {"name": "nothing names it", "choices": [], "orders": []},
    {
        "name": "a template's and a library file's remembered choices",
        "choices": [
            {"subject": "my-model", "choices": {"process_name": REF, "tier": "fine"}},
            {"subject": "library:12", "choices": {"process_name": REF}},
            {"subject": "other-model", "choices": {"process_name": OTHER}},
        ],
        "orders": [],
    },
    {
        "name": "a remembered choice names it elsewhere than its process_name",
        "choices": [
            {"subject": "nested", "choices": {"process_name": {"id": REF}}},
            {"subject": "listed", "choices": [REF]},
            {"subject": "filament", "choices": {"filament_overrides": {"1": {"id": REF}}}},
        ],
        "orders": [],
    },
    {
        "name": "an open item's accepted quote names it as its process",
        "choices": [],
        "orders": [_order("accepted", _item("approved", _quote(True, PROCESS)))],
    },
    {
        "name": "an open item's accepted quote names it as a slot's filament",
        "choices": [],
        "orders": [_order("in_production", _item("printing", _quote(True, OVERRIDE)))],
    },
    {
        "name": "a quote that names it twice counts once",
        "choices": [],
        "orders": [_order("accepted", _item("queued", _quote(True, BOTH)))],
    },
    {
        "name": "every quote of an item that accepted none",
        "choices": [],
        "orders": [
            _order("quoted", _item("quoted", _quote(False, PROCESS), _quote(False, OVERRIDE)))
        ],
    },
    {
        "name": "a quote the item did not accept, beside one it did",
        "choices": [],
        "orders": [
            _order(
                "accepted",
                _item("approved", _quote(False, PROCESS), {"accepted": True, "choices": None}),
            )
        ],
    },
    {
        "name": "a fulfilled or a cancelled item",
        "choices": [],
        "orders": [
            _order("accepted", _item("fulfilled", _quote(True, PROCESS))),
            _order("accepted", _item("cancelled", _quote(True, PROCESS))),
        ],
    },
    {
        "name": "a closed or a cancelled order",
        "choices": [],
        "orders": [
            _order("closed", _item("approved", _quote(True, PROCESS))),
            _order("cancelled", _item("approved", _quote(True, PROCESS))),
        ],
    },
    {
        "name": "a quote with no recorded setup, or one that names it as no field",
        "choices": [],
        "orders": [
            _order("accepted", _item("approved", {"accepted": True, "choices": None})),
            _order("accepted", _item("approved", _quote(True, {"filament_overrides": [REF]}))),
            _order("accepted", _item("approved", _quote(True, {"filament_overrides": {"1": REF}}))),
            _order("accepted", _item("approved", _quote(True, {"process_name": OTHER}))),
            _order("accepted", _item("approved", {"accepted": True, "choices": [REF]})),
        ],
    },
    {
        "name": "choices and quotes together",
        "choices": [{"subject": "my-other-model", "choices": {"process_name": REF}}],
        "orders": [
            _order(
                "accepted",
                _item("approved", _quote(True, PROCESS)),
                _item("printed", _quote(True, OVERRIDE)),
            )
        ],
    },
]


def _named(value: Any, ref: str) -> Any:
    """``value`` with each ``"$ref"`` in it replaced by ``ref``."""
    if value == REF:
        return ref
    if isinstance(value, dict):
        return {k: _named(v, ref) for k, v in value.items()}
    if isinstance(value, list):
        return [_named(v, ref) for v in value]
    return value


def _seed(conn: Conn, case: dict[str, Any], ref: str) -> None:
    """A case's rows; each subject is in one case only."""
    for choice in case["choices"]:
        conn.execute(
            "INSERT INTO model_print_choices (model_id, choices) VALUES (%s, %s)",
            (choice["subject"], Jsonb(_named(choice["choices"], ref))),
        )
    for order in case["orders"]:
        customer = conn.execute(
            "INSERT INTO customers (display_name) VALUES ('C') RETURNING id"
        ).fetchone()
        assert customer is not None
        row = conn.execute(
            "INSERT INTO orders (number, customer_id, currency, created_by, status)"
            " VALUES ('O-' || gen_random_uuid(), %s, 'USD', '{}', %s) RETURNING id",
            (customer["id"], order["status"]),
        ).fetchone()
        assert row is not None
        for position, item in enumerate(order["items"]):
            made = conn.execute(
                "INSERT INTO order_items (order_id, position, quantity, title, kind, status)"
                " VALUES (%s, %s, 1, 'T', 'custom', %s) RETURNING id",
                (row["id"], position, item["status"]),
            ).fetchone()
            assert made is not None
            for quote in item["quotes"]:
                choices = quote["choices"]
                conn.execute(
                    "INSERT INTO order_item_quotes (order_item_id, source, unit_cost_minor,"
                    " unit_price_minor, quantity, total_minor, created_by, accepted, choices)"
                    " VALUES (%s, %s, 1, 1, 1, 1, '{}', %s, %s)",
                    (
                        made["id"],
                        "manual" if choices is None else "slice",
                        quote["accepted"],
                        None if choices is None else Jsonb(_named(choices, ref)),
                    ),
                )


async def _counted(
    pool: PgPool, blobs: LocalBlobStore, case: dict[str, Any], index: int
) -> dict[str, Any]:
    made = await _make(pool, blobs, {"name": f"Use {index}"})
    with pool.connection() as conn, conn.transaction():
        _seed(conn, case, f"sb-{made}")
    with pool.connection() as conn:
        used = used_by_on(conn, made)
    return case | {
        "used_by_choices": len(used.choices),
        "used_by_quotes": len({quote["quote_id"] for quote in used.quotes}),
    }


async def _text(pool: PgPool, blobs: LocalBlobStore) -> str:
    built = {
        "item_done": list(ITEM_DONE),
        "order_done": list(ORDER_DONE),
        "cases": [await _counted(pool, blobs, case, i) for i, case in enumerate(CASES)],
    }
    return json.dumps(built, indent=2, ensure_ascii=False) + "\n"


async def test_the_vectors_are_pythons(pg_pool: PgPool, tmp_path: Path) -> None:
    text = await _text(pg_pool, LocalBlobStore(tmp_path / "blobs"))
    if os.environ.get("UPDATE_PRESET_USE_VECTORS"):
        FILE.write_text(text, encoding="utf-8")
    assert FILE.read_text(encoding="utf-8") == text
