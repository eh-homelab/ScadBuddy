"""#8675: every delivery to `POST /api/v1/payments/webhooks/{provider}` is kept, its exact
body and headers sealed under the KEK in the blob store, whatever it answered, and a person
reads one back."""

from __future__ import annotations

import asyncio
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
from scadbuddy.payments import deliveries as deliveries_module
from scadbuddy.payments.component import PAYMENTS
from scadbuddy.payments.deliveries import DeliveryAnswer
from scadbuddy.payments.fake import FAKE, signed_event
from scadbuddy.payments.provider import ProviderUnavailableError
from scadbuddy.store.content import ContentStore
from tests.api.test_order_payments import with_payments
from tests.api.test_payment_webhooks import HOOK, linked_request, paid

pytestmark = pytest.mark.requires_postgres

DELIVERIES = "/api/v1/payments/webhook-deliveries"


def _on_s3(settings: Settings, s3: S3Settings) -> Settings:
    return settings.model_copy(
        update={
            "store_backend": "s3",
            "store_s3_endpoint": s3.endpoint,
            "store_s3_bucket": s3.bucket,
            "store_s3_prefix": s3.prefix,
            "store_s3_access_key_id": s3.access_key_id,
            "store_s3_secret_access_key": s3.secret_access_key,
        }
    )


@pytest.fixture
def settings(settings: Settings, tmp_path: Path) -> Settings:
    return with_payments(settings, tmp_path)


@pytest.fixture
def s3_client(settings: Settings, s3: S3Settings) -> Iterator[TestClient]:
    with TestClient(create_app(_on_s3(settings, s3))) as client:
        yield client


def _content(client: TestClient) -> ContentStore:
    content = getattr(client.app.state, STATE_ATTR).store.content  # type: ignore[attr-defined]
    assert isinstance(content, ContentStore)
    return content


def _only(client: TestClient) -> dict[str, Any]:
    listed = client.get(DELIVERIES)
    assert listed.status_code == 200, listed.text
    rows = listed.json()
    assert len(rows) == 1, rows
    row: dict[str, Any] = rows[0]
    return row


def test_a_paid_delivery_is_kept_sealed_and_reads_back_exactly(
    s3_client: TestClient, pg_conninfo: str
) -> None:
    _, req = linked_request(s3_client)
    body, headers = signed_event("s3cret", paid(req))
    sent = s3_client.post(
        HOOK, content=body, headers=[*headers.items(), ("x-dup", "1"), ("x-dup", "2")]
    )
    assert sent.status_code == 200, sent.text
    row = _only(s3_client)
    assert row["provider"] == "fake"
    assert (row["answer_status"], row["answer"], row["signature"]) == (200, "recorded", "valid")
    assert row["event_id"] == "e1"
    assert row["body_bytes"] == len(body)
    assert (row["payload_kept"], row["payload_missing"]) == (True, None)
    with psycopg.connect(pg_conninfo) as conn:
        event = conn.execute(
            "SELECT id FROM payment_events WHERE provider = 'fake' AND event_id = 'e1'"
        ).fetchone()
        stored = conn.execute(
            "SELECT payload_key, dek_sealed FROM payment_webhook_deliveries"
        ).fetchone()
        held = conn.execute(
            "SELECT count(*) FROM blob_refs WHERE holder_kind = 'payment_webhook_delivery'"
            " AND holder_id = %s",
            (row["id"],),
        ).fetchone()
    assert event is not None and row["payment_event_id"] == event[0]
    assert stored is not None and stored[0].startswith("webhook-")
    assert held is not None and held[0] == 1
    # The blob holds no plaintext: neither the body nor a header.
    assert s3_client.portal is not None
    stat = s3_client.portal.call(_content(s3_client).stat, stored[0])
    assert stat is not None
    sealed = s3_client.portal.call(_content(s3_client).read, stat.ref)
    assert body not in sealed and b"x-fake-signature" not in sealed
    assert req["provider_ref"].encode() not in sealed

    detail = s3_client.get(f"{DELIVERIES}/{row['id']}")
    assert detail.status_code == 200, detail.text
    assert detail.headers["cache-control"] == "no-store"
    shown = detail.json()
    assert ["x-fake-signature", headers["x-fake-signature"]] in shown["headers"]
    assert [h for h in shown["headers"] if h[0] == "x-dup"] == [["x-dup", "1"], ["x-dup", "2"]]
    raw = s3_client.get(f"{DELIVERIES}/{row['id']}/body")
    assert raw.status_code == 200
    assert raw.headers["content-type"] == "application/octet-stream"
    assert raw.content == body


def test_a_bad_signature_is_kept_with_its_verdict(s3_client: TestClient) -> None:
    _, req = linked_request(s3_client)
    body, headers = signed_event("wrong", paid(req))
    assert s3_client.post(HOOK, content=body, headers=headers).status_code == 400
    row = _only(s3_client)
    assert (row["answer_status"], row["answer"], row["signature"]) == (
        400,
        "bad_signature",
        "invalid",
    )
    assert (row["event_id"], row["payment_event_id"]) == (None, None)
    assert s3_client.get(f"{DELIVERIES}/{row['id']}/body").content == body


def test_a_503_delivery_is_kept(s3_client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    _, req = linked_request(s3_client)

    async def down(*args: object, **kwargs: object) -> object:
        raise ProviderUnavailableError("the provider did not answer")

    monkeypatch.setattr(FAKE, "parse_webhook", down)
    body, headers = signed_event("s3cret", paid(req))
    assert s3_client.post(HOOK, content=body, headers=headers).status_code == 503
    row = _only(s3_client)
    assert (row["answer_status"], row["answer"], row["signature"]) == (
        503,
        "provider_unavailable",
        "unchecked",
    )
    assert s3_client.get(f"{DELIVERIES}/{row['id']}/body").content == body


def test_a_body_over_the_limit_is_kept_without_its_payload(s3_client: TestClient) -> None:
    linked_request(s3_client)
    refused = s3_client.post(HOOK, content=b"x" * (256 * 1024 + 1))
    assert refused.status_code == 413
    row = _only(s3_client)
    assert (row["answer_status"], row["payload_kept"], row["payload_missing"]) == (
        413,
        False,
        "too_large",
    )
    opened = s3_client.get(f"{DELIVERIES}/{row['id']}")
    assert opened.status_code == 409
    assert opened.json()["reason"] == "too_large"


def test_a_name_no_provider_has_is_not_kept(s3_client: TestClient) -> None:
    assert s3_client.post("/api/v1/payments/webhooks/nosuch", content=b"{}").status_code == 404
    assert s3_client.get(DELIVERIES).json() == []


def test_an_unverified_flood_keeps_rows_but_not_payloads(
    s3_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(deliveries_module, "UNVERIFIED_PER_HOUR", 1)
    _, req = linked_request(s3_client)
    for n in range(2):
        body, headers = signed_event("wrong", paid(req, event_id=f"x{n}"))
        assert s3_client.post(HOOK, content=body, headers=headers).status_code == 400
    rows = s3_client.get(DELIVERIES).json()
    assert [(r["payload_kept"], r["payload_missing"]) for r in rows] == [
        (False, "limited"),
        (True, None),
    ]


def test_on_the_local_store_the_row_is_kept_with_no_payload(client: TestClient) -> None:
    _, req = linked_request(client)
    body, headers = signed_event("s3cret", paid(req))
    assert client.post(HOOK, content=body, headers=headers).status_code == 200
    row = _only(client)
    assert (row["answer"], row["payload_kept"], row["payload_missing"]) == (
        "recorded",
        False,
        "no_store",
    )


def test_an_unknown_delivery_is_404(s3_client: TestClient) -> None:
    for path in ("00000000-0000-0000-0000-000000000000", "not-a-uuid"):
        missing = s3_client.get(f"{DELIVERIES}/{path}")
        assert missing.status_code == 404
        assert missing.json()["type"].endswith("/delivery_not_found")


def test_the_retention_setting_prunes_old_deliveries_and_their_holds(
    s3_client: TestClient, pg_conninfo: str
) -> None:
    _, req = linked_request(s3_client)
    for n in range(2):
        body, headers = signed_event("s3cret", paid(req, event_id=f"r{n}"))
        assert s3_client.post(HOOK, content=body, headers=headers).status_code == 200
    saved = s3_client.put("/api/v1/settings", json={"payment_webhook_retention_days": 2})
    assert saved.status_code == 200, saved.text
    assert saved.json()["payment_webhook_retention_days"] == 2
    old, new = sorted(s3_client.get(DELIVERIES).json(), key=lambda r: r["event_id"])
    with psycopg.connect(pg_conninfo) as conn:
        conn.execute(
            "UPDATE payment_webhook_deliveries SET received_at = now() - interval '3 days'"
            " WHERE id = %s",
            (old["id"],),
        )
    state = getattr(s3_client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    deliveries = state.components.get(PAYMENTS).deliveries
    stored = state.settings_store.load()
    # The app's housekeeping activity prunes with the same setting and can run first
    # (#9110), so the count of this call is 0 or 1; the rows and holds left are fixed.
    assert deliveries.prune(stored.payment_webhook_retention_days) in (0, 1)
    assert [r["id"] for r in s3_client.get(DELIVERIES).json()] == [new["id"]]
    with psycopg.connect(pg_conninfo) as conn:
        holds = conn.execute(
            "SELECT holder_id FROM blob_refs WHERE holder_kind = 'payment_webhook_delivery'"
        ).fetchall()
    assert [h[0] for h in holds] == [new["id"]]
    refused = s3_client.put("/api/v1/settings", json={"payment_webhook_retention_days": 0})
    assert refused.status_code == 422


AGENT = {"X-ScadBuddy-Agent-Author": "token:p1", "X-ScadBuddy-Agent-Author-Session": "s1"}
PERSON_ONLY = "https://scadbuddy.dev/problems/payments/person_only"


def test_an_agent_reads_no_delivery_unless_a_person_lets_it(s3_client: TestClient) -> None:
    """The read-back routes gate in the handler, whatever the auth mode: a person's by
    default; `payment_webhook_readers`, a person's to change, lets an agent read too."""
    _, req = linked_request(s3_client)
    body, headers = signed_event("s3cret", paid(req))
    assert s3_client.post(HOOK, content=body, headers=headers).status_code == 200
    delivery = _only(s3_client)["id"]
    paths = (DELIVERIES, f"{DELIVERIES}/{delivery}", f"{DELIVERIES}/{delivery}/body")
    for path in paths:
        refused = s3_client.get(path, headers=AGENT)
        assert refused.status_code == 403, path
        assert refused.json()["type"] == PERSON_ONLY
    widened = s3_client.put(
        "/api/v1/settings", json={"payment_webhook_readers": "people_and_agents"}, headers=AGENT
    )
    assert widened.status_code == 403
    assert s3_client.get("/api/v1/settings").json()["payment_webhook_readers"] == "people"
    allowed = s3_client.put(
        "/api/v1/settings", json={"payment_webhook_readers": "people_and_agents"}
    )
    assert allowed.status_code == 200, allowed.text
    for path in paths:
        assert s3_client.get(path, headers=AGENT).status_code == 200, path
    assert s3_client.get(paths[2], headers=AGENT).content == body


def test_concurrent_unverified_deliveries_never_pass_the_cap(
    s3_client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The count and the row are one transaction under the provider's lock: deliveries
    that arrive together each see the others' rows, so no more than the cap keep a body."""
    monkeypatch.setattr(deliveries_module, "UNVERIFIED_PER_HOUR", 2)
    linked_request(s3_client)
    state = getattr(s3_client.app.state, STATE_ATTR)  # type: ignore[attr-defined]
    deliveries = state.components.get(PAYMENTS).deliveries
    real_put = ContentStore.put

    async def slow_put(self: ContentStore, *args: Any, **kwargs: Any) -> Any:
        await asyncio.sleep(0.3)
        return await real_put(self, *args, **kwargs)

    monkeypatch.setattr(ContentStore, "put", slow_put)
    answer = DeliveryAnswer(status=400, answer="bad_signature", signature="invalid")

    async def flood() -> list[str | None]:
        return list(
            await asyncio.gather(
                *(deliveries.keep("fake", [("x", "1")], b"{}", answer) for _ in range(8))
            )
        )

    assert s3_client.portal is not None
    kept = s3_client.portal.call(flood)
    assert all(kept)
    rows = s3_client.get(DELIVERIES).json()
    assert sorted(r["payload_missing"] or "kept" for r in rows) == ["kept"] * 2 + ["limited"] * 6


def test_a_provider_not_connected_keeps_no_payload(s3_client: TestClient) -> None:
    body, headers = signed_event("s3cret", {"id": "n1", "type": "paid"})
    assert s3_client.post(HOOK, content=body, headers=headers).status_code == 404
    row = _only(s3_client)
    assert (row["answer"], row["payload_kept"], row["payload_missing"]) == (
        "provider_not_found",
        False,
        "not_connected",
    )
