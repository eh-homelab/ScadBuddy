"""#8685: what a person is shown of a kept provider payload: every header and JSON key that
names a credential or a signature is masked, at any depth; the rest is as it came."""

from __future__ import annotations

import re

import pytest
from pydantic import JsonValue

from scadbuddy.payments import deliveries
from scadbuddy.payments.deliveries import (
    JSON_DEPTH_MAX,
    MASK,
    TOO_DEEP,
    masked_headers,
    masked_json,
    masked_text,
)

VALUE = deliveries._COLON_VALUE
NAME = deliveries._COLON_NAME
NAME_AT_VALUE = deliveries._COLON_NAME_AT_VALUE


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


def test_a_body_that_is_not_json_has_its_secret_pairs_masked() -> None:
    """#9223: a body shown as text (JSON that does not parse, or a form) never shows the
    value of a secret-named pair; the other pairs stay as they came."""
    broken = '{"id": "a", "client_secret": "cs_1", "api_key": 42, "note": "token=t1",'
    assert masked_text(broken) == (
        f'{{"id": "a", "client_secret": "{MASK}", "api_key": "{MASK}", "note": "token={MASK}",'
    )
    form = "amount=5&access_token=t2&id=b;signature=s3"
    assert masked_text(form) == f"amount=5&access_token={MASK}&id=b;signature={MASK}"
    assert masked_text("plain text, no pairs") == "plain text, no pairs"
    cut = '{"id": "a", "client_secret": "ab cd ef'
    assert masked_text(cut) == f'{{"id": "a", "client_secret": "{MASK}"'


def test_unquoted_and_xml_secret_pairs_are_masked() -> None:
    """#9285: a text body's unquoted ``name: value`` and XML ``<name>value</name>`` pairs
    are masked by name too; the other pairs and the tags stay."""
    yaml = "id: a\nclient_secret: cs_1\naccess_token:   t1\nnote: ok"
    assert masked_text(yaml) == f"id: a\nclient_secret: {MASK}\naccess_token:   {MASK}\nnote: ok"
    xml = '<r><id>a</id><api_key type="x">k1</api_key><Password>p1</Password></r>'
    assert (
        masked_text(xml)
        == f'<r><id>a</id><api_key type="x">{MASK}</api_key><Password>{MASK}</Password></r>'
    )


def test_a_secret_value_with_spaces_lines_or_children_is_masked_whole() -> None:
    """#9285: a value is masked whole: to the end of its line and its indented lines, an
    element's children and CDATA, an attribute, and an element left open to the end."""
    assert (
        masked_text("Authorization: Bearer abc.def\nX-Id: 1") == f"Authorization: {MASK}\nX-Id: 1"
    )
    assert masked_text('client_secret: "a b c"\nid: 2') == f"client_secret: {MASK}\nid: 2"
    assert masked_text("api_key: |\n  line one\n  line two\nid: 3") == f"api_key: {MASK}\nid: 3"
    nested = "<r><token><part>a</part><![CDATA[b c]]></token><id>4</id></r>"
    assert masked_text(nested) == f"<r><token>{MASK}</token><id>4</id></r>"
    same = "<r><token><token>a</token>b</token><id>6</id></r>"
    assert masked_text(same) == f"<r><token>{MASK}</token><id>6</id></r>"
    assert masked_text('<r client_secret="s 1" id="5"/>') == f'<r client_secret="{MASK}" id="5"/>'
    assert masked_text("<r><password>p1 and more") == f"<r><password>{MASK}"
    # A cut can end a quoted attribute before its closing quote.
    assert masked_text('<r client_secret="s 1') == f'<r client_secret="{MASK}"'


def test_many_pairs_that_are_not_secret_are_read_without_recursion() -> None:
    """#9285: the pairs inside a value are read in a loop, so a long block of plain pairs
    still returns, and a secret pair after it is masked."""
    block = "data:\n" + "".join(f"  k{i}: v\n" for i in range(2000)) + "  api_key: sk_live_x\n"
    shown = masked_text(block)
    assert "sk_live_x" not in shown
    assert shown.count(MASK) == 1
    line = "a: " * 2000 + "token: abc"
    assert masked_text(line) == "a: " * 2000 + f"token: {MASK}"
    assert masked_text("a:b, password: p1 q") == f"a:b, password: {MASK}"


def test_a_long_body_of_plain_pairs_is_read_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """#9327, #9342: a value is read only when its name is secret, so a body of plain pairs
    reads one value: the secret one's."""
    reads: list[int] = []

    class Counted:
        def match(self, text: str, pos: int) -> re.Match[str] | None:
            reads.append(pos)
            return VALUE.match(text, pos)

    monkeypatch.setattr(deliveries, "_COLON_VALUE", Counted())
    for body in ("a: " * 2000, "".join(f"  k{i}: v\n" for i in range(2000))):
        reads.clear()
        assert masked_text(body + "token: abc").endswith(f"token: {MASK}")
        assert len(reads) == 1


def test_a_long_body_of_plain_pairs_scans_each_name_once(monkeypatch: pytest.MonkeyPatch) -> None:
    """#9368: the name scan moves forward only, and tries each pair at most twice (once where
    a value starts, once by search), so a body of plain pairs is scanned in one pass."""
    starts: list[int] = []

    class Counted:
        def __init__(self, pattern: re.Pattern[str]) -> None:
            self.pattern = pattern

        def match(self, text: str, pos: int) -> re.Match[str] | None:
            starts.append(pos)
            return self.pattern.match(text, pos)

        def search(self, text: str, pos: int) -> re.Match[str] | None:
            starts.append(pos)
            return self.pattern.search(text, pos)

    monkeypatch.setattr(deliveries, "_COLON_NAME", Counted(NAME))
    monkeypatch.setattr(deliveries, "_COLON_NAME_AT_VALUE", Counted(NAME_AT_VALUE))
    pairs = 2000
    for body in ("a: " * pairs, "".join(f"  k{i}: v\n" for i in range(pairs))):
        starts.clear()
        assert masked_text(body + "token: abc").endswith(f"token: {MASK}")
        assert starts == sorted(starts)
        assert len(starts) <= 2 * (pairs + 2)


def test_cdata_outside_a_secret_element_masks_more_never_less() -> None:
    """#9342: CDATA is skipped only when the end of a secret element is looked for. A secret
    name inside another element's CDATA, or a CDATA left open, masks more of the text, never
    less: no secret value is shown."""
    inside = "<r><note><![CDATA[<token>]]></note><token>sk_live_a</token></r>"
    assert "sk_live_a" not in masked_text(inside)
    left_open = '<r a="<![CDATA["><token>sk_live_b</token></r>'
    assert "sk_live_b" not in masked_text(left_open)


def test_a_closing_tag_inside_cdata_does_not_end_a_secret_element() -> None:
    """#9327: a tag inside CDATA is text, so it never ends the secret element's mask."""
    body = "<r><token><![CDATA[x</token>s]]></token><id>1</id></r>"
    assert masked_text(body) == f"<r><token>{MASK}</token><id>1</id></r>"
    assert masked_text("<r><token><![CDATA[x</token>s") == f"<r><token>{MASK}"
