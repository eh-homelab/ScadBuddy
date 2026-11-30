"""#8685: a provider payment keeps the provider's own details (its ids, the payer, the
status, gross, fee and net, the times), from the capture's answer and the webhooks, and a
person reads the payloads behind it: each capture answer and each webhook delivery, with
its headers, opened from the sealed store (#8675) and masked."""

from __future__ import annotations

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import psycopg
import pytest
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.orders.models import PaymentDetails
from scadbuddy.payments.component import PAYMENTS
from scadbuddy.payments.deliveries import MASK
from scadbuddy.payments.fake import FAKE, signed_event
from scadbuddy.payments.models import ProviderAnswer
from tests.api.test_order_payments import payable_order, request_payment, with_payments
from tests.api.test_payment_webhook_deliveries import AGENT, PERSON_ONLY, _on_s3
from tests.api.test_payment_webhooks import HOOK, linked_request, paid

pytestmark = pytest.mark.requires_postgres

DETAILS = {
    "transaction_id": "3C679366HH908993F",
    "order_id": "5O190127TN364715T",
    "status": "COMPLETED",
    "gross_minor": 700,
    "fee_minor": 69,
    "net_minor": 631,
    "currency": "USD",
    "invoice_id": "ORD-2026-7-req-1",
}
PAYER = {"payer_id": "QYR5Z8XDVJNXQ", "payer_email": "customer@example.com"}


@pytest.fixture
def settings(settings: Settings, tmp_path: Path) -> Settings:
    return with_payments(settings, tmp_path)


@pytest.fixture
def s3_client(settings: Settings, s3: S3Settings) -> Iterator[TestClient]:
    with TestClient(create_app(_on_s3(settings, s3))) as client:
        yield client


def payments_of(client: TestClient, order_id: str) -> list[dict[str, Any]]:
    found = client.get(f"/api/v1/orders/{order_id}")
    assert found.status_code == 200, found.text
    rows: list[dict[str, Any]] = found.json()["payments"]
    return rows


def post(client: TestClient, event: dict[str, Any]) -> None:
    body, headers = signed_event("s3cret", event)
    answer = client.post(HOOK, content=body, headers=headers)
    assert answer.status_code == 200, answer.text


def test_a_webhook_payment_keeps_its_details_and_a_later_telling_fills_them(
    client: TestClient,
) -> None:
    order_id, req = linked_request(client)
    post(client, paid(req, details=DETAILS | {"net_minor": None}))
    [payment] = payments_of(client, order_id)
    assert payment["provider_details"] == {
        **{k: None for k in payment["provider_details"]},
        **DETAILS,
        "net_minor": None,
    }
    # The same money told again names the payer and the net: they fill the details, and
    # what it leaves out is kept.
    post(client, paid(req, "e2", details=PAYER | {"net_minor": 631}))
    [payment] = payments_of(client, order_id)
    shown = {k: v for k, v in payment["provider_details"].items() if v is not None}
    assert shown == DETAILS | PAYER


def test_a_payment_by_hand_has_no_details(client: TestClient) -> None:
    order_id, _ = linked_request(client)
    added = client.post(f"/api/v1/orders/{order_id}/payments", json={"amount_minor": 100})
    assert added.status_code in (200, 201), added.text
    assert [p["provider_details"] for p in payments_of(client, order_id)] == [None]


def answered(details: dict[str, Any]) -> ProviderAnswer:
    body = json.dumps({"id": "5O190127TN364715T", "status": "COMPLETED"}).encode()
    return ProviderAnswer(
        call="capture",
        status=201,
        headers=[("Content-Type", "application/json"), ("Set-Cookie", "ts=1")],
        body=body,
        details=PaymentDetails.model_validate(details),
    )


def approve(client: TestClient, req: dict[str, Any]) -> None:
    post(client, {"id": "ap1", "type": "approved", "provider_ref": req["provider_ref"]})


def test_the_capture_answer_is_kept_and_its_details_start_the_payment(
    s3_client: TestClient, monkeypatch: pytest.MonkeyPatch, pg_conninfo: str
) -> None:
    """The capture's answer names the payer, which no capture webhook carries: it is kept
    on the request, and the payment its webhook records starts from it."""
    monkeypatch.setattr(FAKE, "capture_answer", answered(PAYER | {"payer_name": "John Doe"}))
    monkeypatch.setattr(FAKE, "captured", [])
    order_id, req = linked_request(s3_client)
    approve(s3_client, req)
    assert FAKE.captured == [(req["provider_ref"], "ap1")]
    with psycopg.connect(pg_conninfo) as conn:
        kept = conn.execute(
            "SELECT answer_status, answer, payload_key IS NOT NULL, payment_request_id"
            " FROM payment_provider_answers"
        ).fetchall()
        held = conn.execute(
            "SELECT count(*) FROM blob_refs WHERE holder_kind = 'payment_provider_answer'"
        ).fetchone()
    assert kept == [(201, "captured", True, req["id"])]
    assert held == (1,)
    post(s3_client, paid(req, "cap1", details=DETAILS))
    [payment] = payments_of(s3_client, order_id)
    shown = {k: v for k, v in payment["provider_details"].items() if v is not None}
    assert shown == DETAILS | PAYER | {"payer_name": "John Doe"}

    payloads = s3_client.get(f"/api/v1/payments/order-payments/{payment['id']}/payloads")
    assert payloads.status_code == 200, payloads.text
    assert payloads.headers["cache-control"] == "no-store"
    rows = payloads.json()
    assert [(r["source"], r["answer"]) for r in rows] == [
        ("webhook", "recorded"),
        ("capture", "captured"),
        ("webhook", "recorded"),
    ]
    capture = rows[1]
    assert capture["status"] == 201
    assert capture["body"] == {"id": "5O190127TN364715T", "status": "COMPLETED"}
    assert ["Set-Cookie", MASK] in capture["headers"]
    webhook = rows[2]
    assert webhook["body"]["details"]["transaction_id"] == DETAILS["transaction_id"]
    assert ["x-fake-signature", MASK] in webhook["headers"]
    assert all(r["unavailable"] is None for r in rows)


def test_a_capture_answer_after_the_payment_fills_it_too(client: TestClient) -> None:
    """The order of the two is not kept: details the capture's answer brings after the
    payment was recorded go on that payment."""
    order_id, req = linked_request(client)
    post(client, paid(req, details=DETAILS))
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    service = state.components.get(PAYMENTS).service
    assert client.portal is not None
    client.portal.call(service._answered, "fake", req["id"], [answered(PAYER)], "captured")
    [payment] = payments_of(client, order_id)
    shown = {k: v for k, v in payment["provider_details"].items() if v is not None}
    assert shown == DETAILS | PAYER


def test_payloads_are_a_persons_and_unknown_payments_404(s3_client: TestClient) -> None:
    order_id, req = linked_request(s3_client)
    post(s3_client, paid(req, details=DETAILS))
    [payment] = payments_of(s3_client, order_id)
    path = f"/api/v1/payments/order-payments/{payment['id']}/payloads"
    refused = s3_client.get(path, headers=AGENT)
    assert refused.status_code == 403 and refused.json()["type"] == PERSON_ONLY
    missing = s3_client.get("/api/v1/payments/order-payments/nope/payloads")
    assert missing.status_code == 404
    assert missing.json()["type"].endswith("/payment_not_found")


def test_a_payload_not_kept_says_why(client: TestClient) -> None:
    """With no content store (the local store), the delivery is listed with no body."""
    order_id, req = linked_request(client)
    post(client, paid(req))
    [payment] = payments_of(client, order_id)
    rows = client.get(f"/api/v1/payments/order-payments/{payment['id']}/payloads").json()
    assert [(r["source"], r["unavailable"], r["body"]) for r in rows] == [
        ("webhook", "no_store", None)
    ]


def test_the_retention_prunes_old_capture_answers_and_their_holds(
    s3_client: TestClient, monkeypatch: pytest.MonkeyPatch, pg_conninfo: str
) -> None:
    """The retention prune deletes a capture answer past `payment_webhook_retention_days`
    and its hold, and keeps one inside it."""
    monkeypatch.setattr(FAKE, "capture_answer", answered(PAYER))
    monkeypatch.setattr(FAKE, "captured", [])
    _, old_req = linked_request(s3_client)
    approve(s3_client, old_req)
    new_req = request_payment(s3_client, payable_order(s3_client)["id"])
    post(s3_client, {"id": "ap2", "type": "approved", "provider_ref": new_req["provider_ref"]})
    with psycopg.connect(pg_conninfo) as conn:
        ids: dict[str, str] = dict(
            conn.execute(
                "SELECT payment_request_id, id::text FROM payment_provider_answers"
            ).fetchall()
        )
        assert set(ids) == {old_req["id"], new_req["id"]}
        conn.execute(
            "UPDATE payment_provider_answers SET answered_at = now() - interval '40 days'"
            " WHERE id = %s",
            (ids[old_req["id"]],),
        )
    state = getattr(s3_client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    deliveries = state.components.get(PAYMENTS).deliveries
    # The app's housekeeping prune can run first (#9110), so this call's count is 0 or 1;
    # the rows and holds left are fixed.
    assert deliveries.prune(None) in (0, 1)
    with psycopg.connect(pg_conninfo) as conn:
        left = conn.execute("SELECT id::text FROM payment_provider_answers").fetchall()
        holds = conn.execute(
            "SELECT holder_id FROM blob_refs WHERE holder_kind = 'payment_provider_answer'"
        ).fetchall()
    assert [r[0] for r in left] == [ids[new_req["id"]]]
    assert [h[0] for h in holds] == [ids[new_req["id"]]]
