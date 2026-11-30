"""`/api/v1/filament` purchasing (#6266) over scadbuddy-core (#9006, K3 layer 5): each route
keeps the filament contract and forwards to Go. Go and Temporal are fakes here (R-K1-21):
a read answers Go's recorded answer, a write's start is checked and answered. The Go tests
hold the purchasing rules; these hold the forward and the filament projection. The spool
tables are Python's, so the spools and types here are real rows."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from httpx import Response

from tests.api.test_settings_runtime import _state
from tests.support.inventory_core import HANG, Go, install_go
from tests.support.operations import press

pytestmark = pytest.mark.requires_postgres

URL = "/api/v1/filament"
MISSING = "00000000-0000-4000-8000-000000000001"
PROBLEMS = "https://scadbuddy.dev/problems/inventory/"
ANSWERS = (
    Path(__file__).resolve().parents[3]
    / "tools/go/core/internal/inventory/activities/testdata/answers/purchasing"
)


def answer(name: str) -> Any:
    """Go's recorded purchasing answer `name`."""
    return json.loads((ANSWERS / f"{name}.json").read_text(encoding="utf-8"))


def done(status: int, body: Any) -> dict[str, Any]:
    return {"status": status, "body": body}


def refusal(status: int, code: str, **extra: Any) -> dict[str, Any]:
    """Go's refusal of a write, as its activity answers it."""
    body = {"type": PROBLEMS + code, "title": "x", "status": status, "detail": code, "code": code}
    return done(status, body | extra)


@pytest.fixture
def go(client: TestClient) -> Go:
    return install_go(client)


def _type(client: TestClient, code: str = "PLA-WHT", rgba: str = "#FFFFFF") -> str:
    """A spool type (Python's still), which a trigger gives an item of the same id."""
    material = next(
        m["id"] for m in client.get(f"{URL}/catalog/materials").json() if m["name"] == "PLA"
    )
    made = client.post(
        f"{URL}/types",
        json={"code": code, "material_id": material, "rgba": rgba, "label_weight_g": 1000},
    )
    assert made.status_code == 201, made.text
    return str(made.json()["id"])


def _spool(client: TestClient, type_id: str) -> dict[str, Any]:
    made = client.post(f"{URL}/spools", json={"type_id": type_id})
    assert made.status_code == 201, made.text
    body: dict[str, Any] = made.json()
    return body


def _unit_of(client: TestClient, spool_id: str) -> str:
    with _state(client).refs.pool.connection() as conn:
        row = conn.execute(
            "SELECT unit_id FROM filament_spools WHERE id = %s", (spool_id,)
        ).fetchone()
    assert row is not None
    return str(row["unit_id"])


# -- suppliers ----------------------------------------------------------------------------


def test_suppliers_are_read_and_written_through_go(client: TestClient, go: Go) -> None:
    supplier = answer("Supplier")
    go.reads["/suppliers"] = (200, answer("SupplierList"))
    go.reads[f"/suppliers/{supplier['id']}"] = (200, supplier)
    go.temporal.answers += [done(201, answer("SupplierCreate")), done(200, supplier)]

    listed = client.get(f"{URL}/suppliers", params={"include_archived": True})
    one = client.get(f"{URL}/suppliers/{supplier['id']}")
    made = client.post(f"{URL}/suppliers", json={"name": "Bambu Lab"}, headers=press())
    patched = client.patch(
        f"{URL}/suppliers/{supplier['id']}", json={"archived": True}, headers=press()
    )

    assert listed.json() == answer("SupplierList")["suppliers"]
    assert dict(go.seen[0].url.params) == {"archived": "true"}
    assert one.json() == supplier
    assert (made.status_code, made.json()) == (201, answer("SupplierCreate"))
    assert patched.status_code == 200, patched.text
    create, update = go.temporal.starts
    assert (create.name, create.arg["body"]) == ("inventory.SupplierCreate", {"name": "Bambu Lab"})
    assert update.name == "inventory.SupplierUpdate"
    assert (update.arg["params"], update.arg["body"]) == (
        {"supplier_id": supplier["id"]},
        {"archived": True},
    )


def test_a_script_url_is_refused_before_go(client: TestClient, go: Go) -> None:
    bad = client.post(f"{URL}/suppliers", json={"name": "X", "website": "javascript:alert(1)"})
    product = client.post(
        f"{URL}/suppliers/{MISSING}/products",
        json={"type_id": MISSING, "sku": "S", "product_url": "data:text/html,x"},
    )
    null = client.patch(f"{URL}/suppliers/{MISSING}", json={"name": None})
    assert (bad.status_code, product.status_code, null.status_code) == (422, 422, 422)
    assert go.temporal.starts == []


def test_gos_refusal_passes_through_with_its_code(client: TestClient, go: Go) -> None:
    go.temporal.answers.append(refusal(409, "supplier_exists"))
    refused = client.post(f"{URL}/suppliers", json={"name": "acme"}, headers=press())
    assert refused.status_code == 409, refused.text
    assert refused.json()["code"] == "supplier_exists"
    missing = client.get(f"{URL}/suppliers/{MISSING}")
    assert missing.status_code == 404


def test_stats_keep_four_places_and_leave_out_the_kinds(client: TestClient, go: Go) -> None:
    go.reads["/suppliers/stats"] = (200, answer("SupplierStatsList"))
    [row] = client.get(f"{URL}/suppliers/stats").json()
    assert row["spend"] == "42.5000"
    assert "received" not in row
    assert (row["spool_count"], row["remaining_g"], row["consumed_g"]) == (1, 800, 50)


def test_a_write_that_takes_long_is_a_202(client: TestClient, go: Go) -> None:
    go.temporal.answers.append(HANG)
    accepted = client.post(f"{URL}/suppliers", json={"name": "Slow"}, headers=press())
    assert accepted.status_code == 202, accepted.text
    assert accepted.json()["kind"] == "inventory.SupplierCreate"


# -- products and prices ------------------------------------------------------------------


def test_a_supplier_lists_its_filament_offers_as_products(client: TestClient, go: Go) -> None:
    offer = answer("Offer")
    hardware = {**offer, "id": str(uuid4()), "type_id": None, "sku": "M3"}
    supplier = offer["supplier_id"]
    go.reads[f"/suppliers/{supplier}/offers"] = (200, {"offers": [offer, hardware]})

    [product] = client.get(f"{URL}/suppliers/{supplier}/products").json()

    assert product == {
        "id": offer["id"],
        "created_at": offer["created_at"],
        "updated_at": offer["updated_at"],
        "supplier_id": supplier,
        "type_id": offer["type_id"],
        "sku": "10101",
        "product_url": offer["url"],
        "pack_size": 2,
        "note": None,
        "archived_at": None,
        "newest_price": {
            "id": offer["latest_price"]["id"],
            "created_at": offer["latest_price"]["created_at"],
            "updated_at": offer["latest_price"]["created_at"],
            "product_id": offer["id"],
            "price": "50.0000",
            "currency": "USD",
            "on_date": "2026-11-20",
            "source": "manual",
            "invoice_line_id": None,
            "invoice_id": None,
            "price_per_kg": "25.0000",
        },
    }


def test_a_product_is_an_offer_of_its_types_item(client: TestClient, go: Go) -> None:
    go.temporal.answers.append(done(201, answer("Offer")))
    supplier = str(uuid4())
    body = {"type_id": MISSING, "sku": "S1", "product_url": "https://x.example/p", "pack_size": 2}

    made = client.post(f"{URL}/suppliers/{supplier}/products", json=body, headers=press())

    assert made.status_code == 201, made.text
    assert made.json()["type_id"] == answer("Offer")["type_id"]
    assert go.start.name == "inventory.OfferCreate"
    assert go.start.arg["body"] == {
        "supplier_id": supplier,
        "item_id": MISSING,
        "sku": "S1",
        "url": "https://x.example/p",
        "pack_size": "2",
    }


def test_a_product_patch_archives_in_the_same_write(client: TestClient, go: Go) -> None:
    offer = answer("Offer")
    archived = {**offer, "archived_at": offer["created_at"]}
    go.temporal.answers += [done(200, archived), done(200, offer)]

    patched = client.patch(
        f"{URL}/products/{offer['id']}",
        json={"product_url": None, "archived": True},
        headers=press(),
    )

    assert patched.status_code == 200, patched.text
    [update] = go.temporal.starts
    assert (update.name, update.arg["body"]) == (
        "inventory.OfferUpdate",
        {"url": None, "archived": True},
    )
    restore = client.patch(f"{URL}/products/{offer['id']}", json={"archived": False})
    assert restore.status_code in (200, 202), restore.text
    assert go.temporal.starts[-1].name == "inventory.OfferRestore"
    assert go.temporal.starts[-1].arg["body"] is None


def test_a_product_edit_that_answers_202_still_archives(client: TestClient, go: Go) -> None:
    """R-K3-16: the edit is one write, so its 202 leaves no archive step unsent."""
    go.temporal.answers.append(HANG)

    accepted = client.patch(
        f"{URL}/products/{MISSING}", json={"sku": "S2", "archived": True}, headers=press()
    )

    assert accepted.status_code == 202, accepted.text
    [update] = go.temporal.starts
    assert (update.name, update.arg["body"]) == (
        "inventory.OfferUpdate",
        {"sku": "S2", "archived": True},
    )


def test_a_null_type_is_a_bad_field(client: TestClient, go: Go) -> None:
    cleared = client.patch(f"{URL}/products/{MISSING}", json={"type_id": None})
    assert cleared.status_code == 422, cleared.text
    assert cleared.json().get("code") != "offer_item_fixed"
    assert go.temporal.starts == []


def test_a_product_keeps_its_type(client: TestClient, go: Go) -> None:
    offer = answer("Offer")
    go.reads[f"/offers/{offer['id']}"] = (200, offer)

    moved = client.patch(f"{URL}/products/{offer['id']}", json={"type_id": MISSING})
    same = client.patch(f"{URL}/products/{offer['id']}", json={"type_id": offer["type_id"]})

    assert moved.status_code == 422, moved.text
    assert moved.json()["code"] == "offer_item_fixed"
    assert same.status_code == 200, same.text
    assert same.json()["id"] == offer["id"]
    assert go.temporal.starts == []


def test_prices_are_four_places_and_name_their_product(client: TestClient, go: Go) -> None:
    offer_id = answer("PriceList")["prices"][0]["offer_id"]
    go.reads[f"/offers/{offer_id}/prices"] = (200, answer("PriceList"))
    go.temporal.answers += [done(201, answer("PriceAdd")), done(200, answer("PriceDelete"))]

    [listed] = client.get(f"{URL}/products/{offer_id}/prices").json()
    made = client.post(
        f"{URL}/products/{offer_id}/prices", json={"price": "21.40"}, headers=press()
    )
    gone = client.delete(f"{URL}/prices/{answer('PriceDelete')['id']}", headers=press())

    assert (listed["product_id"], listed["price"], listed["price_per_kg"]) == (
        offer_id,
        "50.0000",
        "25.0000",
    )
    assert made.status_code == 201, made.text
    assert isinstance(made.json()["price"], str)
    add, delete = go.temporal.starts
    assert (add.name, add.arg["params"], add.arg["body"]) == (
        "inventory.PriceAdd",
        {"offer_id": offer_id},
        {"price": "21.40"},
    )
    assert gone.status_code == 204
    assert delete.name == "inventory.PriceDelete"


def test_a_price_from_an_invoice_is_a_409(client: TestClient, go: Go) -> None:
    go.temporal.answers.append(refusal(409, "price_from_invoice"))
    refused = client.delete(f"{URL}/prices/{MISSING}", headers=press())
    assert refused.status_code == 409
    assert refused.json()["code"] == "price_from_invoice"


def test_the_type_history_reads_its_items_prices(client: TestClient, go: Go) -> None:
    type_id = _type(client)
    go.reads[f"/items/{type_id}/prices"] = (200, answer("ItemPriceList"))

    [point] = client.get(f"{URL}/types/{type_id}/prices").json()

    recorded = answer("ItemPriceList")["prices"][0]
    assert point["product_id"] == recorded["offer_id"]
    assert (point["sku"], point["supplier_name"]) == ("10101", "Bambu Lab")
    assert (point["product_archived"], point["supplier_archived"]) == (False, False)
    assert client.get(f"{URL}/types/{MISSING}/prices").status_code == 404


def test_the_price_sheet_keeps_the_filament_rows(client: TestClient, go: Go) -> None:
    sheet = answer("PriceSheet")
    hardware = {**sheet["rows"][0], "type_code": None, "type_label": "M3 bolt"}
    supplier = str(uuid4())
    go.reads[f"/suppliers/{supplier}/price-sheet"] = (200, {"rows": [*sheet["rows"], hardware]})

    rows = client.get(f"{URL}/suppliers/{supplier}/price-sheet").json()

    assert [r["type_code"] for r in rows] == [r["type_code"] for r in sheet["rows"]]
    assert rows[1]["change_pct"] == "-10.0"
    assert rows[1]["newest"]["price"] == "18.0000"


# -- invoices -----------------------------------------------------------------------------


def _invoice_body(supplier_id: str, **over: object) -> dict[str, object]:
    return {
        "supplier_id": supplier_id,
        "invoice_date": "2026-11-01",
        "currency": "USD",
        "subtotal": "100.00",
        "shipping": "10.00",
        "tax": "7.00",
        "total": "117.00",
        "lines": [
            {"description": "PLA white", "quantity": 1, "unit_price": "40.00"},
            {"description": "PLA black", "quantity": 1, "unit_price": "60.00"},
        ],
        **over,
    }


def test_an_invoice_line_is_sent_as_the_one_line_model(client: TestClient, go: Go) -> None:
    type_id, spool = _type(client), str(uuid4())
    go.temporal.answers.append(done(201, answer("InvoiceCreate")))
    proposed = {
        "code": "PLA-RED",
        "material_name": "PLA",
        "rgba": "#FF0000",
        "label_weight_g": 1000,
    }
    lines = [
        {
            "description": "PLA white",
            "quantity": 2,
            "unit_price": "20.00",
            "type_id": type_id,
            "supplier_product_id": MISSING,
            "update_spool_ids": [spool],
        },
        {"description": "PLA red", "quantity": 1, "unit_price": "60", "proposed_type": proposed},
    ]
    body = _invoice_body(MISSING, lines=lines, number="A-1")

    made = client.post(f"{URL}/invoices", json=body, headers=press())

    assert made.status_code == 201, made.text
    sent = go.start.arg["body"]
    assert go.start.name == "inventory.InvoiceCreate"
    assert sent["number"] == "A-1"
    first, second = sent["lines"]
    assert first == {
        "description": "PLA white",
        "quantity": 2,
        "unit_price": "20.00",
        "item_id": type_id,
        "offer_id": MISSING,
        "adopt_ids": [spool],
    }
    assert second["proposed_item"]["kind"] == "filament"
    assert second["proposed_item"]["spool_type"]["code"] == "PLA-RED"


def test_an_invoice_reads_as_the_filament_invoice(client: TestClient, go: Go) -> None:
    """A line's item is its spool type, its adopted units their spools, and what it made
    the spools of its units."""
    type_id = _type(client)
    adopted = _spool(client, type_id)
    made = answer("InvoiceMade")
    [line] = made["lines"]
    line = {**line, "item_id": type_id, "adopt_ids": [_unit_of(client, adopted["id"])]}
    line["proposed_item"] = {
        "kind": "filament",
        "spool_type": {
            "code": "PLA-X",
            "rgba": "#000000FF",
            "label_weight_g": 1000,
            "material_name": "PLA",
        },
    }
    go.reads[f"/invoices/{made['id']}"] = (200, {**made, "lines": [line]})

    shown = client.get(f"{URL}/invoices/{made['id']}")

    assert shown.status_code == 200, shown.text
    [got] = shown.json()["lines"]
    assert got["type_id"] == type_id
    assert got["supplier_product_id"] is None
    assert got["update_spool_ids"] == [adopted["id"]]
    assert got["spool_ids"] == [m["spool_id"] for m in line["made"] if m["spool_id"]]
    assert got["proposed_type"]["code"] == "PLA-X"
    assert (got["unit_cost"], got["allocated_cost"]) == ("10.0000", "30.0000")
    assert shown.json()["spool_count"] == 3


def test_a_hardware_line_has_no_type(client: TestClient, go: Go) -> None:
    made = answer("InvoiceMade")
    [line] = made["lines"]
    go.reads[f"/invoices/{made['id']}"] = (200, {**made, "lines": [{**line, "made": []}]})
    [got] = client.get(f"{URL}/invoices/{made['id']}").json()["lines"]
    assert (got["type_id"], got["spool_ids"], got["update_spool_ids"]) == (None, [], [])


def test_the_invoice_list_and_its_filters(client: TestClient, go: Go) -> None:
    go.reads["/invoices"] = (200, answer("InvoiceList"))
    listed = client.get(f"{URL}/invoices", params={"supplier_id": MISSING, "status": "draft"})
    assert listed.json() == answer("InvoiceList")["invoices"]
    assert dict(go.seen[0].url.params) == {"supplier_id": MISSING, "status": "draft"}
    assert client.get(f"{URL}/invoices", params={"status": "bogus"}).status_code == 422


def test_a_repeated_import_run_keeps_gos_200(client: TestClient, go: Go) -> None:
    go.temporal.answers.append(done(200, answer("Invoice")))
    again = client.post(
        f"{URL}/invoices", json=_invoice_body(MISSING, import_run_id="run-1"), headers=press()
    )
    assert again.status_code == 200, again.text


def test_a_number_taken_is_a_409_with_the_first_id(client: TestClient, go: Go) -> None:
    go.temporal.answers.append(refusal(409, "invoice_exists", existing_invoice_id=MISSING))
    refused = client.post(f"{URL}/invoices", json=_invoice_body(MISSING), headers=press())
    assert refused.status_code == 409
    assert refused.json()["existing_invoice_id"] == MISSING


def test_a_patch_lines_and_a_delete_forward(client: TestClient, go: Go) -> None:
    invoice = answer("Invoice")
    go.temporal.answers += [
        done(200, answer("InvoiceUpdate")),
        done(200, answer("InvoiceLinesReplace")),
        done(200, answer("InvoiceDelete")),
    ]
    patched = client.patch(
        f"{URL}/invoices/{invoice['id']}",
        json={"note": None, "if_import_run_id": None},
        headers=press(),
    )
    lines = client.put(
        f"{URL}/invoices/{invoice['id']}/lines",
        json=[{"description": "PLA", "quantity": 1, "unit_price": "40"}],
        headers=press(),
    )
    gone = client.delete(f"{URL}/invoices/{invoice['id']}", headers=press())

    assert (patched.status_code, lines.status_code, gone.status_code) == (200, 200, 204)
    update, replace, delete = go.temporal.starts
    assert update.arg["body"] == {"note": None, "if_import_run_id": None}
    assert replace.name == "inventory.InvoiceLinesReplace"
    assert replace.arg["body"] == {
        "lines": [{"description": "PLA", "quantity": 1, "unit_price": "40"}]
    }
    assert (delete.name, delete.arg["params"]) == (
        "inventory.InvoiceDelete",
        {"invoice_id": invoice["id"]},
    )


def test_a_line_with_more_spools_than_its_quantity_is_a_422(client: TestClient, go: Go) -> None:
    line = {
        "description": "PLA",
        "quantity": 1,
        "unit_price": "40",
        "update_spool_ids": [str(uuid4()), str(uuid4())],
    }
    refused = client.post(f"{URL}/invoices", json=_invoice_body(MISSING, lines=[line]))
    assert refused.status_code == 422
    assert go.temporal.starts == []


def test_candidates_are_the_spools_go_finds(client: TestClient, go: Go) -> None:
    type_id = _type(client)
    new, costed = _spool(client, type_id), _spool(client, type_id)
    found = answer("Candidates")
    first, _, third = found["candidates"][0]["adopt"]
    adopt = [
        {**first, "spool_id": new["id"]},
        {**third, "spool_id": costed["id"]},
        {**first, "spool_id": None, "lot_id": str(uuid4()), "unit_id": None},
    ]
    go.reads[f"/invoices/{MISSING}/candidates"] = (
        200,
        {"candidates": [{**found["candidates"][0], "adopt": adopt}]},
    )

    [row] = client.get(f"{URL}/invoices/{MISSING}/candidates").json()

    assert row["position"] == 1
    assert [s["id"] for s in row["uncosted"]] == [new["id"]]
    assert [s["id"] for s in row["costed"]] == [costed["id"]]
    assert row["uncosted"][0]["number"] == new["number"]
    assert row["uncosted"][0]["rgba"] == "#FFFFFFFF"


# -- confirming an invoice ----------------------------------------------------------------


def _fetches(monkeypatch: pytest.MonkeyPatch) -> list[list[Any]]:
    """The profile fetches the confirm starts, by their type ids."""
    started: list[list[Any]] = []

    async def start(state: Any, type_ids: Any, *, actor: str) -> None:
        started.append(list(type_ids))

    monkeypatch.setattr("scadbuddy.api.filament_purchasing.start_profile_fetches", start)
    return started


def test_a_confirm_is_gos_and_starts_the_new_types_fetches(
    client: TestClient, go: Go, monkeypatch: pytest.MonkeyPatch
) -> None:
    started = _fetches(monkeypatch)
    made = answer("InvoiceConfirm")
    new_type = str(uuid4())
    go.temporal.answers.append(done(200, made | {"new_type_ids": [new_type]}))

    confirmed = client.post(f"{URL}/invoices/{made['id']}/confirm", headers=press())

    assert confirmed.status_code == 200, confirmed.text
    assert (go.start.name, go.start.arg["params"]) == (
        "inventory.InvoiceConfirm",
        {"invoice_id": made["id"]},
    )
    [line] = confirmed.json()["lines"]
    assert line["spool_ids"] == [m["spool_id"] for m in made["lines"][0]["made"]]
    assert line["supplier_product_id"] == made["lines"][0]["offer_id"]
    assert confirmed.json()["status"] == "confirmed"
    assert "new_type_ids" not in confirmed.json()
    assert started == [[UUID(new_type)]]


def test_a_repeat_confirm_starts_no_fetch(
    client: TestClient, go: Go, monkeypatch: pytest.MonkeyPatch
) -> None:
    started = _fetches(monkeypatch)
    go.temporal.answers.append(done(200, answer("InvoiceConfirm")))
    again = client.post(f"{URL}/invoices/{MISSING}/confirm", headers=press())
    assert again.status_code == 200, again.text
    assert started == [[]]


def test_a_repeated_confirm_starts_no_second_fetch(
    client: TestClient, go: Go, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Go answers a repeat of the key with the stored confirm; the fetch the first answer
    started is not started again."""
    started: list[list[Any]] = []
    pool = _state(client).refs.pool

    async def start(state: Any, type_ids: Any, *, actor: str) -> None:
        started.append(list(type_ids))
        with pool.connection() as conn:
            for type_id in type_ids:
                conn.execute(
                    "INSERT INTO filament_profile_fetches (type_id, tdfp_id, started_by)"
                    " VALUES (%s, 1, %s)",
                    (type_id, actor),
                )

    monkeypatch.setattr("scadbuddy.api.filament_purchasing.start_profile_fetches", start)
    new_type = _type(client)
    made = answer("InvoiceConfirm") | {"new_type_ids": [new_type]}
    go.temporal.answers += [done(200, made), done(200, made)]
    key = press()

    first = client.post(f"{URL}/invoices/{made['id']}/confirm", headers=key)
    assert first.status_code == 200, first.text
    with pool.connection() as conn:
        conn.execute(
            "INSERT INTO inventory_operations (id, kind, subject, status, created_at)"
            " VALUES (%s, 'inventory.InvoiceConfirm', 'invoice:x', 'succeeded',"
            " now() - interval '1 minute')",
            (go.start.arg["key"],),
        )
    again = client.post(f"{URL}/invoices/{made['id']}/confirm", headers=key)

    assert again.status_code == 200, again.text
    assert started == [[UUID(new_type)], []]


def _fetches_from_operations(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> list[list[UUID]]:
    """The fetches `confirm_fetches.after_operation` starts. Each start opens a run row,
    as `start_fetch` does, so a later notice finds it."""
    started: list[list[UUID]] = []
    pool = _state(client).refs.pool

    async def start(state: Any, type_ids: Any, *, actor: str) -> None:
        started.append(list(type_ids))
        with pool.connection() as conn:
            for type_id in type_ids:
                conn.execute(
                    "INSERT INTO filament_profile_fetches (type_id, tdfp_id, started_by)"
                    " VALUES (%s, 1, %s)",
                    (type_id, actor),
                )

    monkeypatch.setattr("scadbuddy.inventory.confirm_fetches.start_profile_fetches", start)
    return started


def _confirm_ended(client: TestClient, go: Go, operation_id: str, new_type: str) -> None:
    """Go ended the confirm `operation_id`: its row, its answer, and the notice."""
    from scadbuddy.core.events import InventoryOperationEvent

    with _state(client).refs.pool.connection() as conn:
        conn.execute(
            "INSERT INTO inventory_operations (id, kind, subject, status, actor, finished_at)"
            " VALUES (%s, 'inventory.InvoiceConfirm', 'invoice:x', 'succeeded',"
            ' \'{"kind": "browser", "principal": "p1"}\', now())'
            " ON CONFLICT (id) DO NOTHING",
            (operation_id,),
        )
    go.reads["/operations/one"] = (
        200,
        {
            "id": operation_id,
            "kind": "inventory.InvoiceConfirm",
            "subject": "invoice:x",
            "status": "succeeded",
            "result": answer("InvoiceConfirm") | {"new_type_ids": [new_type]},
            "created_at": "2026-11-29T00:00:00Z",
        },
    )
    _state(client).events.publish(InventoryOperationEvent(operation_id=operation_id))


def _until(check: Any) -> None:
    for _ in range(200):
        if check():
            return
        time.sleep(0.02)
    raise AssertionError("never happened")


def test_a_confirm_that_answers_202_starts_its_fetches_when_it_ends(
    client: TestClient, go: Go, monkeypatch: pytest.MonkeyPatch
) -> None:
    on_answer = _fetches(monkeypatch)
    started = _fetches_from_operations(client, monkeypatch)
    new_type = _type(client)
    go.temporal.answers.append(HANG)

    accepted = client.post(f"{URL}/invoices/{MISSING}/confirm", headers=press())

    assert accepted.status_code == 202, accepted.text
    assert on_answer == []
    _confirm_ended(client, go, accepted.json()["id"], new_type)
    _until(lambda: started)
    assert started == [[UUID(new_type)]]


def test_a_repeated_notice_of_a_confirm_starts_no_second_fetch(
    client: TestClient, go: Go, monkeypatch: pytest.MonkeyPatch
) -> None:
    started = _fetches_from_operations(client, monkeypatch)
    new_type = _type(client)

    _confirm_ended(client, go, "browser:p1:confirm-again", new_type)
    _until(lambda: started)
    reads = len(go.seen)
    _confirm_ended(client, go, "browser:p1:confirm-again", new_type)
    _until(lambda: len(go.seen) > reads)
    time.sleep(0.2)

    assert started == [[UUID(new_type)]]


@pytest.mark.parametrize(
    ("code", "detail"),
    [
        ("invoice_no_lines", "an invoice with no lines cannot be confirmed"),
        ("invoice_supplier_archived", "the supplier is archived: restore it"),
        ("invoice_currency", "the invoice is in EUR but the shop's currency is USD"),
        ("invoice_not_reconciled", "the total is 0.20 away from the lines plus shipping"),
        ("invoice_line_refused", "line 1: a spool type with code PLA-WHT exists"),
    ],
)
def test_a_confirm_refusal_is_a_409_with_its_message(
    client: TestClient, go: Go, monkeypatch: pytest.MonkeyPatch, code: str, detail: str
) -> None:
    started = _fetches(monkeypatch)
    sent = refusal(409, code) | {"body": refusal(409, code)["body"] | {"detail": detail}}
    go.temporal.answers.append(sent)
    refused = client.post(f"{URL}/invoices/{MISSING}/confirm", headers=press())
    assert refused.status_code == 409, refused.text
    assert (refused.json()["code"], refused.json()["detail"]) == (code, detail)
    assert started == []


def test_a_lines_step_refused_as_a_422_is_a_409(client: TestClient, go: Go) -> None:
    """Go keeps a line step's own status (`atLine`); the confirm's contract is a 409 for
    every refusal, so the API answers it as one, with Go's code and the line."""
    body = refusal(422, "bad_proposed_item")["body"] | {
        "detail": "line 2: no material",
        "position": 2,
    }
    go.temporal.answers.append(done(422, body))
    refused = client.post(f"{URL}/invoices/{MISSING}/confirm", headers=press())
    assert refused.status_code == 409, refused.text
    assert (refused.json()["code"], refused.json()["position"]) == ("bad_proposed_item", 2)
    assert "line 2" in refused.json()["detail"]


def test_a_missing_invoice_is_a_404(client: TestClient, go: Go) -> None:
    go.temporal.answers.append(refusal(404, "invoice_not_found"))
    assert client.post(f"{URL}/invoices/{MISSING}/confirm", headers=press()).status_code == 404


def test_the_generic_confirm_answers_the_new_types(
    client: TestClient, go: Go, monkeypatch: pytest.MonkeyPatch
) -> None:
    started = _fetches(monkeypatch)
    made = answer("InvoiceConfirm")
    new_type = str(uuid4())
    go.temporal.answers.append(done(200, made | {"new_type_ids": [new_type]}))

    confirmed = client.post(f"/api/v1/inventory/invoices/{made['id']}/confirm", headers=press())

    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json() == made | {"new_type_ids": [new_type]}
    assert started == [[UUID(new_type)]]


# -- the generic /inventory purchasing routes ---------------------------------------------

INVENTORY = "/api/v1/inventory"


def test_the_generic_reads_answer_gos_json(client: TestClient, go: Go) -> None:
    supplier, invoice = answer("Supplier"), answer("Invoice")
    for path, name in (
        ("/suppliers", "SupplierList"),
        ("/suppliers/stats", "SupplierStatsList"),
        (f"/suppliers/{supplier['id']}", "Supplier"),
        (f"/suppliers/{supplier['id']}/price-sheet", "PriceSheet"),
        (f"/items/{MISSING}/prices", "ItemPriceList"),
        ("/invoices", "InvoiceList"),
        (f"/invoices/{invoice['id']}", "Invoice"),
        (f"/invoices/{invoice['id']}/candidates", "Candidates"),
    ):
        go.reads[path] = (200, answer(name))
        got = client.get(INVENTORY + path)
        assert (got.status_code, got.json()) == (200, answer(name)), path
    assert go.temporal.starts == []


def test_the_generic_writes_send_the_one_line_model(client: TestClient, go: Go) -> None:
    go.temporal.answers += [
        done(201, answer("SupplierCreate")),
        done(201, answer("InvoiceCreate")),
        done(200, answer("InvoiceLinesReplace")),
        done(200, answer("InvoiceDelete")),
        done(200, answer("PriceDelete")),
    ]
    line = {"description": "M3 bolt", "quantity": 1, "unit_price": "40", "kind": "expense"}
    body = _invoice_body(MISSING, lines=[line])
    invoice = answer("Invoice")["id"]

    made = client.post(f"{INVENTORY}/suppliers", json={"name": "Bolt Depot"}, headers=press())
    drafted = client.post(f"{INVENTORY}/invoices", json=body, headers=press())
    lines = client.put(
        f"{INVENTORY}/invoices/{invoice}/lines", json={"lines": [line]}, headers=press()
    )
    gone = client.delete(f"{INVENTORY}/invoices/{invoice}", headers=press())
    price = client.delete(f"{INVENTORY}/prices/{MISSING}", headers=press())

    assert [r.status_code for r in (made, drafted, lines, gone, price)] == [201, 201, 200, 204, 204]
    names = [s.name.removeprefix("inventory.") for s in go.temporal.starts]
    assert names == [
        "SupplierCreate",
        "InvoiceCreate",
        "InvoiceLinesReplace",
        "InvoiceDelete",
        "PriceDelete",
    ]
    assert go.temporal.starts[1].arg["body"]["lines"] == [line]


# -- an invoice's file ------------------------------------------------------------------

PDF = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


def _send(client: TestClient, invoice_id: str, data: bytes, name: str) -> Response:
    sent: Response = client.post(
        f"{URL}/invoices/{invoice_id}/file", files={"file": (name, data)}, headers=press()
    )
    return sent


def _with_invoice(go: Go) -> str:
    invoice = answer("Invoice")
    go.reads[f"/invoices/{invoice['id']}"] = (200, invoice)
    return str(invoice["id"])


def test_a_pdf_is_kept_and_go_records_its_key(client: TestClient, go: Go) -> None:
    invoice_id = _with_invoice(go)
    go.temporal.answers.append(
        done(200, {"name": "inv.pdf", "media_type": "application/pdf", "size": len(PDF)})
    )

    sent = _send(client, invoice_id, PDF, "inv.pdf")

    assert sent.status_code == 200, sent.text
    assert sent.json() == {"name": "inv.pdf", "media_type": "application/pdf", "size": len(PDF)}
    assert go.start.name == "inventory.InvoiceSetFile"
    key = go.start.arg["body"]["key"]
    assert go.start.arg["body"] == {
        "key": key,
        "name": "inv.pdf",
        "media_type": "application/pdf",
        "size": len(PDF),
    }
    go.reads[f"/invoices/{invoice_id}/file"] = (200, go.start.arg["body"])
    got = client.get(f"{URL}/invoices/{invoice_id}/file")
    assert got.content == PDF
    assert got.headers["content-type"] == "application/pdf"
    assert got.headers["content-disposition"].startswith("inline")
    assert got.headers["cache-control"] == "private, no-cache"
    assert got.headers["x-content-type-options"] == "nosniff"


def test_a_photo_is_served_sandboxed(client: TestClient, go: Go) -> None:
    invoice_id = _with_invoice(go)
    go.temporal.answers.append(
        done(200, {"name": "scan.png", "media_type": "image/png", "size": len(PNG)})
    )
    _send(client, invoice_id, PNG, "scan.png")
    assert go.start.arg["body"]["media_type"] == "image/png"
    go.reads[f"/invoices/{invoice_id}/file"] = (200, go.start.arg["body"])
    got = client.get(f"{URL}/invoices/{invoice_id}/file")
    assert got.content == PNG
    assert "sandbox" in got.headers["content-security-policy"]


@pytest.mark.parametrize(
    ("data", "name"),
    [
        (b"<html><script>alert(1)</script></html>", "invoice.pdf"),
        (b'<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>', "invoice.svg"),
        (b"", "empty.pdf"),
    ],
    ids=["html", "svg", "empty"],
)
def test_a_file_that_is_no_pdf_or_photo_is_refused(
    client: TestClient, go: Go, monkeypatch: pytest.MonkeyPatch, data: bytes, name: str
) -> None:
    kept: list[object] = []

    async def spy(*args: object, **kwargs: object) -> str:
        kept.append(args)
        return "never"

    monkeypatch.setattr("scadbuddy.orders.attachments.keep_file", spy)
    assert _send(client, _with_invoice(go), data, name).status_code == 422
    assert kept == []
    assert go.temporal.starts == []


def test_a_missing_invoice_or_file_is_404(client: TestClient, go: Go) -> None:
    assert _send(client, MISSING, PDF, "inv.pdf").status_code == 404
    assert go.temporal.starts == []
    assert client.get(f"{URL}/invoices/{MISSING}/file").status_code == 404
    invoice_id = _with_invoice(go)
    go.reads[f"/invoices/{invoice_id}/file"] = (
        200,
        {
            "key": "attachment-" + "0" * 64,
            "name": "a.pdf",
            "media_type": "application/pdf",
            "size": 1,
        },
    )
    gone = client.get(f"{URL}/invoices/{invoice_id}/file")
    assert gone.status_code == 404
    assert "gone" in gone.json()["detail"]


def test_a_file_past_the_media_upload_limit_is_413(
    client: TestClient, go: Go, monkeypatch: pytest.MonkeyPatch
) -> None:
    invoice_id = _with_invoice(go)
    state = _state(client)
    monkeypatch.setattr(
        state, "settings", state.settings.model_copy(update={"media_upload_max_bytes": 10})
    )
    answer_ = _send(client, invoice_id, PDF, "inv.pdf")
    assert answer_.status_code == 413, answer_.text
    assert "an invoice's file is at most" in answer_.json()["detail"]


def test_an_upload_with_no_file_part_is_422(client: TestClient, go: Go) -> None:
    invoice_id = _with_invoice(go)
    refused = client.post(f"{URL}/invoices/{invoice_id}/file", files={"note": (None, "not a file")})
    assert refused.status_code == 422, refused.text


# -- the shopping list (still this process's, K3 layer 7) ---------------------------------


def test_a_zero_quantity_is_a_422(client: TestClient) -> None:
    refused = client.post(f"{URL}/shopping-list", json={"material": "PLA", "quantity_spools": 0})
    assert refused.status_code == 422
    item = client.post(f"{URL}/shopping-list", json={"material": "PLA"}).json()
    zero = client.patch(f"{URL}/shopping-list/{item['id']}", json={"quantity_spools": 0})
    assert zero.status_code == 422
    null = client.patch(f"{URL}/shopping-list/{item['id']}", json={"status": None})
    assert null.status_code == 422


def test_an_item_with_neither_type_nor_material_is_a_422(client: TestClient) -> None:
    assert client.post(f"{URL}/shopping-list", json={"note": "x"}).status_code == 422
    assert client.post(f"{URL}/shopping-list", json={"type_id": MISSING}).status_code == 422


def test_the_shopping_list_is_added_changed_filtered_and_cleared(client: TestClient) -> None:
    type_id = _type(client)
    from_type = client.post(f"{URL}/shopping-list", json={"type_id": type_id, "quantity_spools": 3})
    assert from_type.status_code == 201, from_type.text
    assert from_type.json()["material"] == "PLA"
    assert from_type.json()["quantity_spools"] == 3
    assert from_type.json()["type_id"] == type_id
    other = client.post(f"{URL}/shopping-list", json={"material": "PETG"}).json()
    bought = client.patch(f"{URL}/shopping-list/{other['id']}", json={"status": "purchased"})
    assert bought.status_code == 200
    assert bought.json()["purchased_at"] is not None
    assert [i["status"] for i in client.get(f"{URL}/shopping-list").json()] == [
        "pending",
        "purchased",
    ]
    only = client.get(f"{URL}/shopping-list", params={"status": "purchased"}).json()
    assert [i["id"] for i in only] == [other["id"]]
    assert client.get(f"{URL}/shopping-list", params={"status": "bogus"}).status_code == 422
    cleared = client.delete(f"{URL}/shopping-list", params={"purchased_only": "true"})
    assert (cleared.status_code, cleared.json()) == (200, {"removed": 1})
    pending_id = from_type.json()["id"]
    changed = client.patch(f"{URL}/shopping-list/{pending_id}", json={"quantity_spools": 2})
    assert changed.json()["quantity_spools"] == 2
    assert client.delete(f"{URL}/shopping-list/{pending_id}").status_code == 204
    assert client.delete(f"{URL}/shopping-list/{pending_id}").status_code == 404
    assert client.patch(f"{URL}/shopping-list/{pending_id}", json={"note": "x"}).status_code == 404
    client.post(f"{URL}/shopping-list", json={"material": "ABS"})
    assert client.delete(f"{URL}/shopping-list").json() == {"removed": 1}


def test_a_malformed_shopping_item_id_is_a_422(client: TestClient) -> None:
    assert client.patch(f"{URL}/shopping-list/nope", json={"note": "x"}).status_code == 422


# -- Bambu's colour codes -------------------------------------------------------------------

FIXTURES = Path(__file__).parents[1] / "fixtures"


def _table(client: TestClient, monkeypatch: pytest.MonkeyPatch, where: Path) -> None:
    state = _state(client)
    monkeypatch.setattr(
        state, "settings", state.settings.model_copy(update={"slicer_profiles_dir": where})
    )


def _profiles(tmp_path: Path) -> Path:
    table = tmp_path / "BBL" / "filament"
    table.mkdir(parents=True)
    (table / "filaments_color_codes.json").write_bytes(
        (FIXTURES / "bambu_filaments_color_codes.json").read_bytes()
    )
    return tmp_path


def test_a_code_gives_its_rgba_and_name(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _table(client, monkeypatch, _profiles(tmp_path))
    found = client.get(f"{URL}/bambu-colour-codes", params={"code": "13100"})
    assert found.status_code == 200, found.text
    assert found.json() == {
        "code": "13100",
        "name": "Translucent Yellow",
        "rgba": ["#F4EE2A80"],
        "fila_type": "PLA Translucent",
        "fila_id": "GFA17",
    }


def test_an_unknown_code_is_404(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _table(client, monkeypatch, _profiles(tmp_path))
    missing = client.get(f"{URL}/bambu-colour-codes", params={"code": "GFA17"})
    assert missing.status_code == 404, missing.text
    assert "GFA17" in missing.text


def test_a_missing_table_is_503(
    client: TestClient, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _table(client, monkeypatch, tmp_path / "nowhere")
    refused = client.get(f"{URL}/bambu-colour-codes", params={"code": "10101"})
    assert refused.status_code == 503, refused.text
    assert "nowhere" in refused.text


# -- the amend and the back-fill's review (#9006 K3, plan Task 10) ------------------------

_AMEND = {"subtotal": "4159.92", "tax": "291.20", "shipping": "25", "total": "4476.12"}


def _respread(made: dict[str, Any]) -> dict[str, Any]:
    """Go's recorded amend, as a re-spread that changed one spool's cost."""
    change = {
        "kind": "spool",
        "id": MISSING,
        "line_id": made["lines"][0]["id"],
        "old_unit_cost": "79.9600",
        "new_unit_cost": "81.8730",
    }
    return made | {"changed": [change]}


def test_an_amend_forwards_its_lines_and_keeps_the_filament_contract(
    client: TestClient, go: Go, monkeypatch: pytest.MonkeyPatch
) -> None:
    started = _fetches(monkeypatch)
    type_id = _type(client)
    made = _respread(answer("InvoiceAmend"))
    go.temporal.answers.append(done(200, made))
    line = {"description": "PLA black", "quantity": 1, "unit_price": "4000", "type_id": type_id}

    amended = client.post(
        f"{URL}/invoices/{made['id']}/amend",
        json=_AMEND | {"lines": [line], "respread": True},
        headers=press(),
    )

    assert amended.status_code == 200, amended.text
    assert (go.start.name, go.start.arg["params"]) == (
        "inventory.InvoiceAmend",
        {"invoice_id": made["id"]},
    )
    sent = go.start.arg["body"]
    assert (sent["respread"], sent["total"]) == (True, "4476.12")
    assert sent["lines"] == [
        {"description": "PLA black", "quantity": 1, "unit_price": "4000", "item_id": type_id}
    ]
    shown = amended.json()
    assert shown["changed"] == made["changed"]
    assert shown["allocations"] == made["allocations"]
    assert shown["lines"][0]["spool_ids"] == [m["spool_id"] for m in made["lines"][0]["made"]]
    assert "new_type_ids" not in shown
    assert started == [[]]


def test_the_generic_amend_answers_gos_body(client: TestClient, go: Go) -> None:
    made = answer("InvoiceAmend")
    go.temporal.answers.append(done(200, made))
    line = {"description": "Bambu H2C", "quantity": 1, "unit_price": "4000", "item_id": MISSING}

    amended = client.post(
        f"{INVENTORY}/invoices/{made['id']}/amend", json=_AMEND | {"lines": [line]}, headers=press()
    )

    assert amended.status_code == 200, amended.text
    assert amended.json() == made
    sent = go.start.arg["body"]
    assert {key: sent[key] for key in _AMEND} == _AMEND
    assert sent["respread"] is False
    assert [{key: one[key] for key in line} for one in sent["lines"]] == [line]


@pytest.mark.parametrize("prefix", [URL, INVENTORY])
def test_an_amend_refusal_is_a_409_with_gos_code(client: TestClient, go: Go, prefix: str) -> None:
    go.temporal.answers.append(refusal(409, "invoice_not_reconciled", difference="1.0000"))
    refused = client.post(f"{prefix}/invoices/{MISSING}/amend", json=_AMEND, headers=press())
    assert refused.status_code == 409, refused.text
    assert (refused.json()["code"], refused.json()["difference"]) == (
        "invoice_not_reconciled",
        "1.0000",
    )


def test_the_review_is_gos_on_both_contracts(client: TestClient, go: Go) -> None:
    listed = answer("InvoiceList")
    go.reads["/invoices/review"] = (200, listed)

    generic = client.get(f"{INVENTORY}/invoices/review")
    filament = client.get(f"{URL}/invoices/review")

    assert (generic.status_code, generic.json()) == (200, listed)
    assert filament.status_code == 200, filament.text
    assert [i["id"] for i in filament.json()] == [i["id"] for i in listed["invoices"]]
    assert go.temporal.starts == []


def test_a_line_links_put_forwards_its_links_and_answers_gos(client: TestClient, go: Go) -> None:
    linked = answer("LineLinkSet")
    go.temporal.answers.append(done(200, linked))
    links = [{"entity": "printer:a", "share": "2"}, {"entity": "order:o1", "share": "1"}]

    put = client.put(
        f"{INVENTORY}/invoice-lines/{MISSING}/links", json={"links": links}, headers=press()
    )

    assert put.status_code == 200, put.text
    assert put.json() == linked
    assert go.start.arg["params"] == {"line_id": MISSING}
    assert go.start.arg["body"] == {"links": links}


def test_the_link_reads_are_gos(client: TestClient, go: Go) -> None:
    linked = answer("LineLinkSet")
    go.reads[f"/invoice-lines/{MISSING}/links"] = (200, linked)
    # httpx gives the decoded path; Go reads the escaped one as one segment.
    go.reads["/entities/printer:p/1/invoice-lines"] = (200, {"lines": []})

    links = client.get(f"{INVENTORY}/invoice-lines/{MISSING}/links")
    lines = client.get(f"{INVENTORY}/entities/printer:p%2F1/invoice-lines")

    assert (links.status_code, links.json()) == (200, linked)
    assert (lines.status_code, lines.json()) == (200, {"lines": []})
    assert go.temporal.starts == []


@pytest.mark.parametrize("prefix", [URL, INVENTORY])
def test_an_amend_without_tax_or_shipping_sends_their_defaults(
    client: TestClient, go: Go, prefix: str
) -> None:
    made = answer("InvoiceAmend")
    go.temporal.answers.append(done(200, made))

    amended = client.post(
        f"{prefix}/invoices/{made['id']}/amend",
        json={"subtotal": "10", "lines": []},
        headers=press(),
    )

    assert amended.status_code == 200, amended.text
    sent = go.start.arg["body"]
    assert (sent["tax"], sent["shipping"]) == ("0", "0")
    assert "total" not in sent
