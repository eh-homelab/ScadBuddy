"""`codes/resolve.py` (#6955): `K-<n>` is an item kind (#6949)."""

from __future__ import annotations

from uuid import UUID

import pytest

from scadbuddy.codes.parse import Code
from scadbuddy.codes.resolve import Conn, resolve
from tests.conftest import PgPool

pytestmark = pytest.mark.requires_postgres


def test_a_kind_resolves_by_its_number(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO item_kinds (id, name, parent_id, tracking)"
            " VALUES ('fastener', 'Fastener', 'part', 'unit') RETURNING number"
        ).fetchone()
        assert row is not None
        got = resolve(conn, Code("K", row["number"]))
    assert got is not None
    assert got.model_dump() == {
        "kind": "item_kind",
        "id": "fastener",
        "code": f"K-{row['number']}",
        "name": "Fastener",
        "archived": False,
    }


def test_an_archived_kind_still_resolves(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO item_kinds (id, name, parent_id, tracking, archived_at)"
            " VALUES ('gone', 'Gone', 'part', 'unit', now()) RETURNING number"
        ).fetchone()
        assert row is not None
        got = resolve(conn, Code("K", row["number"]))
    assert got is not None and got.archived is True


def test_an_unknown_kind_number_is_none(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        assert resolve(conn, Code("K", 999_999)) is None


def _type(conn: Conn, colour_name: str | None) -> tuple[UUID, int]:
    row = conn.execute(
        "INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name)"
        " SELECT '10101', id, '#FFFFFFFF', 1000, %s FROM filament_materials WHERE name = 'PLA'"
        " RETURNING id, number",
        (colour_name,),
    ).fetchone()
    assert row is not None
    return row["id"], row["number"]


def _item(conn: Conn, archived: bool = False) -> tuple[UUID, int]:
    row = conn.execute(
        "INSERT INTO items (kind_id, name, archived_at)"
        " VALUES ('hardware', 'Grease', CASE WHEN %s THEN now() END) RETURNING id, number",
        (archived,),
    ).fetchone()
    assert row is not None
    return row["id"], row["number"]


def test_a_type_resolves_by_its_number(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        type_id, number = _type(conn, "Charcoal")
        got = resolve(conn, Code("T", number))
    assert got is not None
    assert got.model_dump() == {
        "kind": "spool_type",
        "id": type_id,
        "code": f"T-{number}",
        "name": "10101 Charcoal",
        "archived": False,
        "item_id": type_id,
    }


def test_a_spool_type_resolves_with_its_item(pg_pool: PgPool) -> None:
    """#8778 Ruling 14: a scanned `T-` label gives a line its item; no other kind names one."""
    with pg_pool.connection() as conn:
        type_id, number = _type(conn, None)
        row = conn.execute(
            "SELECT item_id FROM filament_spool_types WHERE id = %s", (type_id,)
        ).fetchone()
        assert row is not None
        got = resolve(conn, Code("T", number))
        _, item_number = _item(conn)
        item = resolve(conn, Code("I", item_number))
    assert got is not None and got.item_id == row["item_id"]
    assert got.model_dump()["item_id"] == row["item_id"]
    assert item is not None and "item_id" not in item.model_dump()


def test_a_type_with_no_colour_name_is_its_code(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        _, number = _type(conn, None)
        got = resolve(conn, Code("T", number))
    assert got is not None and got.name == "10101"


def test_an_item_resolves_by_its_number(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        item_id, number = _item(conn)
        got = resolve(conn, Code("I", number))
    assert got is not None
    assert got.model_dump() == {
        "kind": "item",
        "id": item_id,
        "code": f"I-{number}",
        "name": "Grease",
        "archived": False,
    }


def test_an_archived_item_still_resolves(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        _, number = _item(conn, archived=True)
        got = resolve(conn, Code("I", number))
    assert got is not None and got.archived is True


def test_a_type_number_names_its_own_item(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        type_id, type_number = _type(conn, None)
        _, item_number = _item(conn)
        assert resolve(conn, Code("T", item_number)) is None
        item = resolve(conn, Code("I", type_number))
        assert item is not None and item.kind == "item" and item.id == type_id


def _unit(conn: Conn, item_id: UUID, *, status: str = "in_stock") -> tuple[UUID, int]:
    row = conn.execute(
        "INSERT INTO stock_units (item_id, serial, status, cost_minor, origin, created_by)"
        " VALUES (%s, 'SN7', %s, 0, 'manual', '{}') RETURNING id, number",
        (item_id, status),
    ).fetchone()
    assert row is not None
    return row["id"], row["number"]


def test_a_unit_resolves_by_its_number_with_its_item_name_and_serial(pg_pool: PgPool) -> None:
    """#8419: a unit with no name of its own is named by its item, then its serial."""
    with pg_pool.connection() as conn:
        item_id, _ = _item(conn)
        unit_id, number = _unit(conn, item_id)
        got = resolve(conn, Code("U", number))
    assert got is not None
    assert got.model_dump() == {
        "kind": "unit",
        "id": unit_id,
        "code": f"U-{number}",
        "name": "Grease SN7",
        "archived": False,
    }


def test_a_unit_that_left_stock_is_archived(pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        item_id, _ = _item(conn)
        _, number = _unit(conn, item_id, status="scrapped")
        got = resolve(conn, Code("U", number))
    assert got is not None and got.archived is True


def test_a_unit_whose_service_term_ended_is_archived(pg_pool: PgPool) -> None:
    """#11244: an ended service term is a unit no longer in use."""
    with pg_pool.connection() as conn:
        item_id, _ = _item(conn)
        _, number = _unit(conn, item_id, status="ended")
        got = resolve(conn, Code("U", number))
    assert got is not None and got.archived is True


def test_a_spools_unit_has_no_unit_code(pg_pool: PgPool) -> None:
    """#8419: a spool keeps its `S-` code, so its unit's `U-` code names nothing."""
    with pg_pool.connection() as conn:
        type_id, _ = _type(conn, None)
        spool = conn.execute(
            "INSERT INTO filament_spools (material_id, type_id)"
            " SELECT material_id, id FROM filament_spool_types WHERE id = %s RETURNING id",
            (type_id,),
        ).fetchone()
        assert spool is not None
        row = conn.execute(
            "SELECT u.number FROM filament_spools s JOIN stock_units u ON u.id = s.unit_id"
            " WHERE s.id = %s",
            (spool["id"],),
        ).fetchone()
        assert row is not None
        assert resolve(conn, Code("U", row["number"])) is None
