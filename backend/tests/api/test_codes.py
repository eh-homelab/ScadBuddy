"""`GET /api/v1/codes/{code}` (#6955)."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from tests.api.test_filament import LOCATIONS, _location, _spool
from tests.conftest import PgPool

pytestmark = pytest.mark.requires_postgres

CODES = "/api/v1/codes"


def test_a_location_resolves(client: TestClient) -> None:
    place = _location(client, "Shelf 9")
    got = client.get(f"{CODES}/L-{place['number']}")
    assert got.status_code == 200, got.text
    assert got.json() == {
        "kind": "location",
        "id": place["id"],
        "code": f"L-{place['number']}",
        "name": "Shelf 9",
        "archived": False,
    }
    assert client.get(f"{CODES}/l{place['number']}").json()["id"] == place["id"]


def test_a_spool_resolves_with_no_name(client: TestClient) -> None:
    spool = _spool(client)
    got = client.get(f"{CODES}/S-{spool['number']}")
    assert got.status_code == 200, got.text
    assert got.json() == {
        "kind": "spool",
        "id": spool["id"],
        "code": f"S-{spool['number']}",
        "name": None,
        "archived": False,
    }


def test_a_seeded_kind_resolves_by_its_k_code(client: TestClient, pg_pool: PgPool) -> None:
    # The kinds route reads through scadbuddy-core since #6949 K1, which these tests do
    # not run; the seeded rows are read here instead.
    with pg_pool.connection() as conn:
        ids = {str(row["id"]) for row in conn.execute("SELECT id FROM item_kinds").fetchall()}
    got = client.get(f"{CODES}/K-1")
    assert got.status_code == 200, got.text
    body = got.json()
    assert body["kind"] == "item_kind" and body["code"] == "K-1"
    assert body["id"] in ids
    assert client.get(f"{CODES}/k1").json()["id"] == body["id"]


def test_an_archived_location_still_resolves(client: TestClient) -> None:
    place = _location(client, "Old")
    client.patch(f"{LOCATIONS}/{place['id']}", json={"archived": True})
    got = client.get(f"{CODES}/L-{place['number']}")
    assert got.status_code == 200, got.text
    assert got.json()["archived"] is True


@pytest.mark.parametrize(
    "code", ["Q-1", "L-999999", "nonsense", "L-0", "L-99999999999", "L-" + "1" * 5000]
)
def test_an_unknown_code_is_404_code_unknown(client: TestClient, code: str) -> None:
    got = client.get(f"{CODES}/{code}")
    assert got.status_code == 404, got.text
    assert got.json()["code"] == "code_unknown"


def _set(client: TestClient, entity: str, values: dict[str, object]) -> None:
    got = client.patch(f"/api/v1/entities/{entity}/properties", json={"set": values})
    assert got.status_code == 200, got.text


def _archive(pg_pool: PgPool, spool_id: object) -> None:
    with pg_pool.connection() as conn:
        conn.execute("UPDATE filament_spools SET archived_at = now() WHERE id = %s", (spool_id,))


def test_a_property_value_names_its_one_spool(client: TestClient) -> None:
    """#8470: a text that is no typed code names the one thing whose property value equals
    it, in any case."""
    spool = _spool(client)
    _set(client, f"spool:{spool['id']}", {"lot_number": "01560625Z", "weight": 25000})
    got = client.get(f"{CODES}/01560625z")
    assert got.status_code == 200, got.text
    assert got.json() == {
        "kind": "spool",
        "id": spool["id"],
        "code": f"S-{spool['number']}",
        "name": None,
        "archived": False,
    }
    for text in ["0156062", "25000", "abc"]:
        assert client.get(f"{CODES}/{text}").status_code == 404, text


@pytest.mark.parametrize("shape", ["S-00", "S12345678901"])
def test_a_typed_code_shape_is_never_a_property_value(client: TestClient, shape: str) -> None:
    """A typed code's shape that `parse_code` refuses (number 0, or past 10 digits), long
    enough to compare, reaches `api/codes.py` `_TYPED_SHAPE`, which keeps it from the
    property values."""
    spool = _spool(client)
    _set(client, f"spool:{spool['id']}", {"alias": shape})
    assert client.get(f"{CODES}/{shape}").status_code == 404


def test_a_gtin_list_item_matches_as_a_gtin_14(client: TestClient, pg_pool: PgPool) -> None:
    with pg_pool.connection() as conn:
        row = conn.execute(
            "INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g)"
            " SELECT 'GT-1', id, '#FFFFFFFF', 1000 FROM filament_materials WHERE name = 'PLA'"
            " RETURNING id, number"
        ).fetchone()
    assert row is not None
    _set(client, f"spool_type:{row['id']}", {"gtin": ["06975337041234"]})
    got = client.get(f"{CODES}/6975337041234")
    assert got.status_code == 200, got.text
    assert got.json()["kind"] == "spool_type"
    assert got.json()["code"] == f"T-{row['number']}"


def test_a_lot_names_only_its_one_live_spool(client: TestClient, pg_pool: PgPool) -> None:
    """#8470: an archived spool counts only when no live spool has the value."""
    old = _spool(client)
    _set(client, f"spool:{old['id']}", {"lot_number": "LOT-77"})
    _archive(pg_pool, old["id"])
    got = client.get(f"{CODES}/LOT-77")
    assert got.status_code == 200, got.text
    assert got.json()["id"] == old["id"] and got.json()["archived"] is True
    live = _spool(client)
    _set(client, f"spool:{live['id']}", {"lot_number": "LOT-77"})
    assert client.get(f"{CODES}/lot-77").json()["id"] == live["id"]
    other = _spool(client)
    _set(client, f"spool:{other['id']}", {"lot_number": "LOT-77"})
    assert client.get(f"{CODES}/LOT-77").status_code == 404
