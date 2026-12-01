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

from scadbuddy.api import payment_webhooks
from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.core.settings import Settings
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.orders.models import PaymentDetails
from scadbuddy.payments.component import PAYMENTS
from scadbuddy.payments.deliveries import JSON_DEPTH_MAX, MASK, TOO_DEEP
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
    """The retention prune deletes a capture answer past its retention and its hold, keeps
    one inside it, and counts what it deleted.

    The app's housekeeping prune runs with `payment_webhook_retention_days` and can run at
    any time (#9110). The old answer is 10 days old and this call keeps 5 days, so only
    this call deletes it, and its count is exact."""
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
            "UPDATE payment_provider_answers SET answered_at = now() - interval '10 days'"
            " WHERE id = %s",
            (ids[old_req["id"]],),
        )
    state = getattr(s3_client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    deliveries = state.components.get(PAYMENTS).deliveries
    assert deliveries.prune(5) == 1
    with psycopg.connect(pg_conninfo) as conn:
        left = conn.execute("SELECT id::text FROM payment_provider_answers").fetchall()
        holds = conn.execute(
            "SELECT holder_id FROM blob_refs WHERE holder_kind = 'payment_provider_answer'"
        ).fetchall()
    assert [r[0] for r in left] == [ids[new_req["id"]]]
    assert [h[0] for h in holds] == [ids[new_req["id"]]]


def deliver_capture_answer(client: TestClient, request_id: str, details: dict[str, Any]) -> None:
    state = getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    service = state.components.get(PAYMENTS).service
    assert client.portal is not None
    client.portal.call(service._answered, "fake", request_id, [answered(details)], "captured")


def test_a_capture_answer_never_writes_over_a_payment_by_hand(client: TestClient) -> None:
    """#9223: a payment by hand that closed the request is the request's ``payment_id``.
    A capture answer for that request keeps its details on the request only."""
    order_id, req = linked_request(client)
    added = client.post(
        f"/api/v1/orders/{order_id}/payments", json={"amount_minor": req["amount_minor"]}
    )
    assert added.status_code in (200, 201), added.text
    detail = client.get(f"/api/v1/orders/{order_id}").json()
    assert [r["status"] for r in detail["payment_requests"]] == ["paid"]
    deliver_capture_answer(client, req["id"], PAYER)
    assert [p["provider_details"] for p in payments_of(client, order_id)] == [None]


def test_a_capture_answer_reaches_the_provider_payment_of_a_request_paid_by_hand(
    client: TestClient,
) -> None:
    """#9223: the request was paid by hand first, so its ``payment_id`` stays on the cash
    payment. A capture answer after the provider's own payment still fills that payment,
    and the payment by hand keeps no details."""
    order_id, req = linked_request(client)
    added = client.post(
        f"/api/v1/orders/{order_id}/payments", json={"amount_minor": req["amount_minor"]}
    )
    assert added.status_code in (200, 201), added.text
    post(client, paid(req, details=DETAILS))
    deliver_capture_answer(client, req["id"], PAYER)
    by_hand = [p for p in payments_of(client, order_id) if p["provider"] is None]
    by_provider = [p for p in payments_of(client, order_id) if p["provider"] == "fake"]
    assert [p["provider_details"] for p in by_hand] == [None]
    [payment] = by_provider
    shown = {k: v for k, v in payment["provider_details"].items() if v is not None}
    assert shown == DETAILS | PAYER


def test_a_deeply_nested_payload_is_never_shown_unmasked(
    s3_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """#9223: a subtree past `JSON_DEPTH_MAX` is replaced while the keys above it stay
    masked, in a capture answer and in a delivery. A secret in either body never reaches
    the answer. The payloads route still answers 200."""
    deep = b'{"client_secret": "cs-deep", "nested": ' + b"[" * 5000 + b"]" * 5000 + b"}"
    monkeypatch.setattr(FAKE, "capture_answer", answered(PAYER).model_copy(update={"body": deep}))
    monkeypatch.setattr(FAKE, "captured", [])
    order_id, req = linked_request(s3_client)
    approve(s3_client, req)
    nested: Any = "x"
    for _ in range(JSON_DEPTH_MAX + 1):
        nested = [nested]
    post(s3_client, paid(req, "cap1", details=DETAILS, api_key="k-hook", nested=nested))
    [payment] = payments_of(s3_client, order_id)
    payloads = s3_client.get(f"/api/v1/payments/order-payments/{payment['id']}/payloads")
    assert payloads.status_code == 200, payloads.text
    rows = payloads.json()
    assert [(r["source"], r["answer"]) for r in rows] == [
        ("webhook", "recorded"),
        ("capture", "captured"),
        ("webhook", "recorded"),
    ]
    capture, webhook = rows[1], rows[2]
    assert capture["body_text"] is None
    assert capture["body"]["client_secret"] == MASK
    assert "cs-deep" not in payloads.text
    assert "k-hook" not in payloads.text
    assert webhook["body_text"] is None
    assert webhook["body"]["id"] == "cap1"
    assert webhook["body"]["api_key"] == MASK
    # The body is depth 1 and its "nested" list depth 2, so the lists at depths 2 to
    # JSON_DEPTH_MAX are kept and the one below them is replaced.
    shown: Any = webhook["body"]["nested"]
    for _ in range(JSON_DEPTH_MAX - 1):
        [shown] = shown
    assert shown == TOO_DEEP


def test_a_body_too_deep_to_parse_is_not_shown(monkeypatch: pytest.MonkeyPatch) -> None:
    """#9223: where the parser gives up (its `RecursionError`), the body is JSON that cannot
    be masked, so neither it nor its text is shown."""

    def too_deep(_: bytes) -> object:
        raise RecursionError("maximum recursion depth exceeded")

    monkeypatch.setattr("scadbuddy.api.payment_webhooks.json.loads", too_deep)
    shown = payment_webhooks._shown([("Authorization", "Bearer t")], b'{"password": "p1"}')
    assert shown == {"headers": [("Authorization", MASK)], "unavailable": "too_deep"}


def test_a_long_body_that_is_not_json_is_cut_then_masked() -> None:
    """#9285: a body that is not JSON is cut to its bound before it is masked, and a secret
    the cut ends inside is masked too."""
    limit = payment_webhooks.BODY_TEXT_MAX
    body = ("x" * (limit - 20) + '<r client_secret="sk_live_' + "a" * 100).encode()
    shown = payment_webhooks._shown([], body)
    text = shown["body_text"]
    assert isinstance(text, str)
    assert len(text) <= limit
    assert "sk_live_" not in text
