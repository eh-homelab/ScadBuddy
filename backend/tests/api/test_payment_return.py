"""#8676: an approval whose webhook never arrives is still captured. The storefront's return
page (``POST …/crud/storefront/pay/return``, `Payments.settle_return`) and the housekeeping
sweep (`Payments.read_approvals`) read the provider's order, record an approval as the
webhook would, capture it, and read the capture back. Settings shows the webhook URL
ScadBuddy expects beside the one the provider holds (``GET …/providers/{id}/webhook``)."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from scadbuddy.core.settings import Settings
from scadbuddy.orders.component import ORDERS
from scadbuddy.payments import service as payments_service
from scadbuddy.payments.component import PAYMENTS
from scadbuddy.payments.fake import FAKE, signed_event
from scadbuddy.payments.models import CaptureOutcome, ProviderEvent
from scadbuddy.payments.provider import Credential, ProviderUnavailableError
from scadbuddy.payments.store import APPROVAL_READ_BATCH
from tests.api.test_crud_storefront_pay import token
from tests.api.test_order_payments import (
    connect_fake,
    payable_order,
    request_payment,
    with_payments,
)
from tests.api.test_payment_capture_sweep import audit, paid_read, status_of
from tests.api.test_settings_runtime import _state

pytestmark = pytest.mark.requires_postgres

RETURN = "/api/v1/internal/crud/storefront/pay/return"
HOOK = "/api/v1/payments/webhooks/fake"
SHOP = "https://shop.example"


@pytest.fixture
def settings(settings: Settings, tmp_path: Path) -> Settings:
    return with_payments(settings, tmp_path).model_copy(update={"storefront_public_url": SHOP})


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, str]]:
    """The fake provider's captures, each answered ``captured``; no read set."""
    calls: list[tuple[str, str]] = []

    async def capture(
        credential: Credential, provider_ref: str, event_id: str, **_: object
    ) -> CaptureOutcome:
        calls.append((provider_ref, event_id))
        return "captured"

    monkeypatch.setattr(FAKE, "capture_request", capture)
    monkeypatch.setattr(FAKE, "capture_reads", {})
    monkeypatch.setattr(FAKE, "approval_reads", {})
    monkeypatch.setattr(FAKE, "cancelled", [])
    monkeypatch.setattr(FAKE, "webhook_url", None)
    monkeypatch.setattr(payments_service, "RETRY_WAIT_SECONDS", 0.0)
    return calls


def storefront_request(client: TestClient) -> tuple[str, dict[str, Any]]:
    """A submitted storefront order with an open request through the fake provider."""
    connect_fake(client)
    order = payable_order(client)
    with _state(client).components.get(ORDERS).store.transaction() as conn:
        conn.execute(
            "UPDATE orders SET source = 'storefront', submitted_at = now() WHERE id = %s",
            (order["id"],),
        )
    return order["id"], request_payment(client, order["id"])


def approval(req: dict[str, Any], event_id: str = "approval:1") -> ProviderEvent:
    return ProviderEvent(event_id=event_id, kind="approved", provider_ref=req["provider_ref"])


def back(client: TestClient, ref: str) -> Any:
    return client.post(RETURN, json={"token": ref}, headers=token(client))


def cooled(client: TestClient, request_id: str) -> None:
    """The return page's cool-down on the request is over."""
    with _state(client).components.get(ORDERS).store.transaction() as conn:
        conn.execute(
            "UPDATE payment_requests SET approval_tried_at = approval_tried_at - interval"
            " '1 minute' WHERE id = %s",
            (request_id,),
        )


def aged(client: TestClient, request_id: str, ago: str) -> None:
    """The request opened ``ago``, and the sweep's last read of it was then too."""
    with _state(client).components.get(ORDERS).store.transaction() as conn:
        conn.execute(
            "UPDATE payment_requests SET created_at = clock_timestamp() - %s::interval,"
            " approval_tried_at = CASE WHEN approval_tried_at IS NULL THEN NULL"
            "  ELSE clock_timestamp() - %s::interval END WHERE id = %s",
            (ago, ago, request_id),
        )


def reads(client: TestClient, request_id: str) -> int:
    with _state(client).components.get(ORDERS).store.transaction() as conn:
        row = conn.execute(
            "SELECT approval_reads FROM payment_requests WHERE id = %s", (request_id,)
        ).fetchone()
    assert row is not None
    return int(row["approval_reads"])


def sweep(client: TestClient) -> int:
    found: int = asyncio.run(_state(client).components.get(PAYMENTS).service.read_approvals())
    return found


# -- the return page ---------------------------------------------------------------------


def test_a_return_captures_the_approval_and_says_paid(
    client: TestClient, fake: list[tuple[str, str]]
) -> None:
    """ORD-2026-26: no webhook came. The return reads the order, records the approval,
    captures it under the approval's key and reads the capture back: the page says paid."""
    order_id, req = storefront_request(client)
    FAKE.approval_reads[req["provider_ref"]] = approval(req)
    FAKE.capture_reads[req["provider_ref"]] = paid_read(req)
    answer = back(client, req["provider_ref"])
    assert answer.status_code == 200, answer.text
    with _state(client).components.get(ORDERS).store.transaction() as conn:
        row = conn.execute("SELECT number FROM orders WHERE id = %s", (order_id,)).fetchone()
    assert row is not None
    assert answer.json() == {
        "order_number": row["number"],
        "status": "paid",
        "amount_minor": req["amount_minor"],
        "currency": req["currency"],
        "minor_exponent": 2,
    }
    assert fake == [(req["provider_ref"], "approval:1")]
    assert status_of(client, order_id, req["id"]) == "paid"
    with _state(client).components.get(ORDERS).store.transaction() as conn:
        paid = conn.execute(
            "SELECT amount_minor FROM order_payments WHERE order_id = %s", (order_id,)
        ).fetchall()
    assert [p["amount_minor"] for p in paid] == [req["amount_minor"]]


def test_a_return_before_any_approval_changes_nothing(
    client: TestClient, fake: list[tuple[str, str]]
) -> None:
    _, req = storefront_request(client)
    answer = back(client, req["provider_ref"])
    assert answer.status_code == 200, answer.text
    assert answer.json()["status"] == "open"
    assert fake == []


def test_a_return_reads_the_provider_at_most_once_in_its_cool_down(
    client: TestClient, fake: list[tuple[str, str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A page loaded again, or a caller who knows the order id, costs no more provider
    calls than one in `APPROVAL_RETURN_COOLDOWN_SECONDS`."""
    _, req = storefront_request(client)
    asked: list[str] = []

    async def read(credential: Credential, provider_ref: str) -> ProviderEvent | None:
        asked.append(provider_ref)
        return None

    monkeypatch.setattr(FAKE, "read_approval", read)
    for _ in range(3):
        assert back(client, req["provider_ref"]).status_code == 200
    assert asked == [req["provider_ref"]]
    cooled(client, req["id"])
    assert back(client, req["provider_ref"]).status_code == 200
    assert len(asked) == 2


def test_a_provider_that_does_not_answer_is_asked_again(
    client: TestClient, fake: list[tuple[str, str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Each try is under its idempotent key: the read, then the capture."""
    _, req = storefront_request(client)
    answers: list[ProviderEvent | Exception] = [
        ProviderUnavailableError("no answer"),
        ProviderUnavailableError("no answer"),
        approval(req),
    ]

    async def read(credential: Credential, provider_ref: str) -> ProviderEvent | None:
        found = answers.pop(0)
        if isinstance(found, Exception):
            raise found
        return found

    tries: list[str] = []

    async def capture(
        credential: Credential, provider_ref: str, event_id: str, **_: object
    ) -> CaptureOutcome:
        tries.append(event_id)
        if len(tries) == 1:
            raise ProviderUnavailableError("no answer")
        return "captured"

    monkeypatch.setattr(FAKE, "read_approval", read)
    monkeypatch.setattr(FAKE, "capture_request", capture)
    FAKE.capture_reads[req["provider_ref"]] = paid_read(req)
    answer = back(client, req["provider_ref"])
    assert answer.json()["status"] == "paid", answer.text
    assert answers == [] and tries == ["approval:1", "approval:1"]


def test_a_return_still_unsettled_says_so_and_the_sweep_settles_it(
    client: TestClient, fake: list[tuple[str, str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The provider never answers the capture: the request stays ``pending`` for the
    captures' sweep, and the page says the payment is being processed."""
    order_id, req = storefront_request(client)
    FAKE.approval_reads[req["provider_ref"]] = approval(req)

    async def capture(
        credential: Credential, provider_ref: str, event_id: str, **_: object
    ) -> CaptureOutcome:
        raise ProviderUnavailableError("no answer")

    monkeypatch.setattr(FAKE, "capture_request", capture)
    answer = back(client, req["provider_ref"])
    assert answer.json()["status"] == "pending", answer.text
    assert status_of(client, order_id, req["id"]) == "pending"


def test_a_webhook_after_the_return_captures_nothing_more(
    client: TestClient, fake: list[tuple[str, str]]
) -> None:
    """The return moved the request out of ``open``: PayPal's own approval, late, is
    ``ignored``, so the order is captured once."""
    _, req = storefront_request(client)
    FAKE.approval_reads[req["provider_ref"]] = approval(req)
    FAKE.capture_reads[req["provider_ref"]] = paid_read(req)
    assert back(client, req["provider_ref"]).json()["status"] == "paid"
    body, headers = signed_event(
        "s3cret", {"id": "WH-late", "type": "approved", "provider_ref": req["provider_ref"]}
    )
    late = client.post(HOOK, content=body, headers=headers)
    assert late.status_code == 200, late.text
    assert late.json() == {"outcome": "ignored"}
    assert fake == [(req["provider_ref"], "approval:1")]


def test_a_return_for_no_storefront_request_is_a_bare_404(
    client: TestClient, fake: list[tuple[str, str]], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A back-office order's reference, or a storefront cart's, is checked before any claim:
    no provider call, nothing captured, and the request's cool-down is not stamped."""
    asked: list[str] = []

    async def read(credential: Credential, provider_ref: str) -> ProviderEvent | None:
        asked.append(provider_ref)
        return approval({"provider_ref": provider_ref})

    monkeypatch.setattr(FAKE, "read_approval", read)
    connect_fake(client)
    office = payable_order(client)
    req = request_payment(client, office["id"])
    cart = payable_order(client)
    carted = request_payment(client, cart["id"])
    with _state(client).components.get(ORDERS).store.transaction() as conn:
        conn.execute(
            "UPDATE orders SET source = 'storefront', submitted_at = NULL WHERE id = %s",
            (cart["id"],),
        )
    for ref in ("fake_unknown", req["provider_ref"], carted["provider_ref"], "not a token!"):
        answer = back(client, ref)
        assert (answer.status_code, answer.content) == (404, b""), ref
    assert asked == [] and fake == []
    assert status_of(client, office["id"], req["id"]) == "open"
    with _state(client).components.get(ORDERS).store.transaction() as conn:
        row = conn.execute(
            "SELECT approval_tried_at FROM payment_requests WHERE id = %s", (req["id"],)
        ).fetchone()
    assert row is not None and row["approval_tried_at"] is None


def test_only_the_storefront_credential_reaches_the_return(
    client: TestClient, fake: list[tuple[str, str]]
) -> None:
    assert client.post(RETURN, json={"token": "fake_x"}).status_code == 401
    agent = client.post(RETURN, json={"token": "fake_x"}, headers=token(client, "agent"))
    assert agent.status_code == 403


# -- the sweep -----------------------------------------------------------------------------


def test_the_sweep_captures_an_approval_no_webhook_told(
    client: TestClient, fake: list[tuple[str, str]]
) -> None:
    order_id, req = storefront_request(client)
    FAKE.approval_reads[req["provider_ref"]] = approval(req)
    FAKE.capture_reads[req["provider_ref"]] = paid_read(req)
    assert sweep(client) == 0  # too new: the payer is still on PayPal's page
    aged(client, req["id"], "10 minutes")
    assert sweep(client) == 1
    assert fake == [(req["provider_ref"], "approval:1")]
    assert status_of(client, order_id, req["id"]) == "paid"
    assert audit(client, order_id, "payment_request.pending")[-1]["event_id"] == "approval:1"


def test_the_sweep_backs_off_each_open_request(
    client: TestClient, fake: list[tuple[str, str]]
) -> None:
    """Each read doubles the wait: 5 minutes, then 10, up to a day; a request open longer
    than `APPROVAL_READ_GIVE_UP_DAYS` is no longer read."""
    _, req = storefront_request(client)
    aged(client, req["id"], "6 minutes")
    sweep(client)
    assert reads(client, req["id"]) == 1
    sweep(client)
    assert reads(client, req["id"]) == 1
    aged(client, req["id"], "11 minutes")
    sweep(client)
    assert reads(client, req["id"]) == 2
    aged(client, req["id"], "31 days")
    sweep(client)
    assert reads(client, req["id"]) == 2


def test_the_sweep_takes_a_fresh_request_before_old_ones_on_their_daily_read(
    client: TestClient, fake: list[tuple[str, str]]
) -> None:
    """#8957: more requests are due than one sweep takes (`APPROVAL_READ_BATCH`). The
    request never read is read first; the old ones on their daily read wait, the one due
    earliest first."""
    _, fresh = storefront_request(client)
    old = [
        request_payment(client, payable_order(client)["id"]) for _ in range(APPROVAL_READ_BATCH + 1)
    ]
    with _state(client).components.get(ORDERS).store.transaction() as conn:
        for n, req in enumerate(old):
            conn.execute(
                "UPDATE payment_requests SET created_at = clock_timestamp() - interval"
                " '20 days', approval_reads = 10,"
                " approval_tried_at = clock_timestamp() - %s::interval WHERE id = %s",
                (f"{25 + n} hours", req["id"]),
            )
    aged(client, fresh["id"], "6 minutes")
    sweep(client)
    assert reads(client, fresh["id"]) == 1
    assert [reads(client, r["id"]) for r in old] == [10, 10] + [11] * (APPROVAL_READ_BATCH - 1)


def test_the_sweep_takes_read_requests_by_due_time_not_by_reads(
    client: TestClient, fake: list[tuple[str, str]]
) -> None:
    """#8992: among requests read before, the sweep takes the one due earliest, whatever
    its reads. The old requests on their daily read came due hours ago, so a request read
    once that came due a few minutes ago waits behind them, and fresh requests read once
    cannot keep the old ones from their read for good."""
    connect_fake(client)
    stale = [
        request_payment(client, payable_order(client)["id"]) for _ in range(APPROVAL_READ_BATCH)
    ]
    recent = request_payment(client, payable_order(client)["id"])
    with _state(client).components.get(ORDERS).store.transaction() as conn:
        for n, req in enumerate(stale):
            # 10 reads: the backoff is at its cap of a day, so each came due 6 hours ago
            # or more.
            conn.execute(
                "UPDATE payment_requests SET created_at = clock_timestamp() - interval"
                " '20 days', approval_reads = 10,"
                " approval_tried_at = clock_timestamp() - %s::interval WHERE id = %s",
                (f"{30 + n} hours", req["id"]),
            )
        # 1 read: the backoff is 10 minutes, so it came due 5 minutes ago.
        conn.execute(
            "UPDATE payment_requests SET created_at = clock_timestamp() - interval"
            " '20 days', approval_reads = 1,"
            " approval_tried_at = clock_timestamp() - interval '15 minutes' WHERE id = %s",
            (recent["id"],),
        )
    sweep(client)
    assert [reads(client, r["id"]) for r in stale] == [11] * APPROVAL_READ_BATCH
    assert reads(client, recent["id"]) == 1
    sweep(client)
    assert reads(client, recent["id"]) == 2


def test_one_request_that_raises_does_not_stop_the_sweep(
    client: TestClient, fake: list[tuple[str, str]]
) -> None:
    order_id, first = storefront_request(client)
    second = request_payment(client, order_id, kind="deposit", amount_minor=100)
    FAKE.approval_reads[first["provider_ref"]] = RuntimeError("boom")
    FAKE.approval_reads[second["provider_ref"]] = approval(second, "approval:2")
    aged(client, first["id"], "20 minutes")
    aged(client, second["id"], "10 minutes")
    assert sweep(client) == 1
    assert fake == [(second["provider_ref"], "approval:2")]


# -- the webhook URL -----------------------------------------------------------------------


def test_settings_shows_the_expected_webhook_url_and_whether_it_matches(
    client: TestClient, fake: list[tuple[str, str]]
) -> None:
    connect_fake(client)
    url = "/api/v1/payments/providers/fake/webhook"
    FAKE.webhook_url = "https://internal.example/hooks/paypal"
    answer = client.get(url)
    assert answer.status_code == 200, answer.text
    assert answer.headers["cache-control"] == "no-store"
    assert answer.json() == {
        "expected_url": f"{SHOP}/api/v1/payments/webhooks/fake",
        "registered_url": "https://internal.example/hooks/paypal",
        "checked": True,
        "matches": False,
        "error": None,
    }
    FAKE.webhook_url = f"{SHOP}/api/v1/payments/webhooks/fake"
    assert client.get(url).json()["matches"] is True


def test_the_webhook_url_of_a_provider_not_connected_is_404(
    client: TestClient, fake: list[tuple[str, str]]
) -> None:
    for provider in ("fake", "nope"):
        answer = client.get(f"/api/v1/payments/providers/{provider}/webhook")
        assert answer.status_code == 404, provider
