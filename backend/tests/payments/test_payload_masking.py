"""#8685: what a person is shown of a kept provider payload: every header and JSON key that
names a credential or a signature is masked, at any depth; the rest is as it came."""

from __future__ import annotations

from pydantic import JsonValue

from scadbuddy.payments.deliveries import (
    JSON_DEPTH_MAX,
    MASK,
    TOO_DEEP,
    masked_headers,
    masked_json,
)


def test_signature_and_credential_headers_are_masked() -> None:
    headers = [
        ("Content-Type", "application/json"),
        ("PAYPAL-TRANSMISSION-SIG", "Hk3SEXPtqw0X"),
        ("PAYPAL-TRANSMISSION-ID", "db49fb10"),
        ("Stripe-Signature", "t=1,v1=abc"),
        ("x-square-hmacsha256-signature", "c2ln"),
        ("Authorization", "Bearer A21AA"),
        ("Set-Cookie", "ts=1"),
        ("Set-Cookie", "tsrce=2"),
        ("PayPal-Debug-Id", "f1"),
    ]
    assert masked_headers(headers) == [
        ("Content-Type", "application/json"),
        ("PAYPAL-TRANSMISSION-SIG", MASK),
        ("PAYPAL-TRANSMISSION-ID", "db49fb10"),
        ("Stripe-Signature", MASK),
        ("x-square-hmacsha256-signature", MASK),
        ("Authorization", MASK),
        ("Set-Cookie", MASK),
        ("Set-Cookie", MASK),
        ("PayPal-Debug-Id", "f1"),
    ]


def test_secret_keys_are_masked_at_any_depth() -> None:
    body: JsonValue = {
        "id": "cs_test_1",
        "client_secret": "cs_test_1_secret_abc",
        "payer": {"email_address": "customer@example.com", "access_token": "A21"},
        "items": [{"transmission_sig": "x", "api_key": "k", "amount": {"value": "7.00"}}],
    }
    assert masked_json(body) == {
        "id": "cs_test_1",
        "client_secret": MASK,
        "payer": {"email_address": "customer@example.com", "access_token": MASK},
        "items": [{"transmission_sig": MASK, "api_key": MASK, "amount": {"value": "7.00"}}],
    }


def nested(levels: int, inner: JsonValue) -> JsonValue:
    value: JsonValue = inner
    for _ in range(levels - 1):
        value = [value]
    return value


def test_json_to_the_depth_bound_is_masked_and_deeper_json_is_replaced() -> None:
    """#9223: the walk stops at `JSON_DEPTH_MAX` levels, so a deep body never reaches the
    recursion limit. A deeper subtree is replaced, and the secrets above it stay masked."""
    deepest = nested(JSON_DEPTH_MAX, {"client_secret": "x"})
    assert masked_json(deepest) == nested(JSON_DEPTH_MAX, {"client_secret": MASK})
    deeper = {"api_key": "k", "id": "a", "nested": nested(JSON_DEPTH_MAX, {"client_secret": "x"})}
    assert masked_json(deeper) == {
        "api_key": MASK,
        "id": "a",
        "nested": nested(JSON_DEPTH_MAX - 1, [TOO_DEEP]),
    }
