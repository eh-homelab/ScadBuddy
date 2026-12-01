"""Every inbound payment webhook delivery, kept sealed (#8675).

`POST /payments/webhooks/{provider}` keeps one row of ``payment_webhook_deliveries`` per
delivery, whatever it answered (a bad signature and a 503 too): the provider, when it
came, its body's length, the signature's verdict, ScadBuddy's answer, the provider's event
id and its ``payment_events`` row once there is one. The exact body bytes and every
request header, in order and with repeats, are one payload (`pack`), sealed with
``core/secrets.py`` under the API's KEK and AAD ``payment_webhook_deliveries:<id>:<provider>``.
The sealed bytes are a ``webhook`` blob in the blob store (state in Postgres, bytes in the
blob store), held in ``blob_refs`` as (``payment_webhook_delivery``, <id>) in the row's
own transaction; the row keeps the wrapped data key. With no KEK, no content store
(``store_backend`` local), a store that fails or answers too slowly, a body over the
route's limit, a provider the shop has not connected, or more than `UNVERIFIED_PER_HOUR`
deliveries of one provider in the last hour whose signature did not hold (the route is
public; counted under a transaction lock as the row is written, so concurrent deliveries
never pass it), the row keeps no payload and says why (``payload_missing``). Keeping a
delivery never fails or delays the webhook past
`STORE_TIMEOUT_S`: a failure is logged by its type only.

#8685: each answer a provider gave a call ScadBuddy made for a payment (PayPal's capture)
is kept the same way in ``payment_provider_answers`` (`keep_answer`): its status and the
response headers and exact body, sealed under AAD ``payment_provider_answers:<id>:<provider>``
and held as (``payment_provider_answer``, <id>); never the call's own request, which
carries the token. `for_payment` lists what lies behind one order payment: the answers
for its request and the deliveries whose event names its request or itself.

`prune` deletes the rows older than the stored setting ``payment_webhook_retention_days``
(`RETENTION_DAYS_DEFAULT` when unset), answers too, with their holds; the content sweep
then removes the blobs. Nothing here logs a body, a header or a plaintext; `open` and
`open_answer` are the one way back to them (``GET /payments/webhook-deliveries/{id}``,
``…/body`` and ``GET /payments/order-payments/{id}/payloads``, a person's routes).
"""

from __future__ import annotations

import asyncio
import bisect
import json
import logging
import re
import uuid
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from typing import Literal

from psycopg.rows import DictRow
from pydantic import BaseModel, JsonValue

from scadbuddy.core.secrets import (
    Envelope,
    Kek,
    SealError,
    open_secret_bytes,
    seal_secret_bytes,
)
from scadbuddy.orders.store import OrderStore
from scadbuddy.payments.models import ProviderAnswer
from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import BlobScope, content_index_key

logger = logging.getLogger(__name__)

#: The ``blob_refs.holder_kind`` of a delivery's sealed payload.
HOLDER_KIND = "payment_webhook_delivery"
#: The ``blob_refs.holder_kind`` of a provider answer's sealed payload (#8685).
ANSWER_HOLDER_KIND = "payment_provider_answer"
#: How many days a delivery is kept when ``payment_webhook_retention_days`` is unset.
RETENTION_DAYS_DEFAULT = 30
#: The most deliveries of one provider whose signature did not hold that keep a payload in
#: any hour: the route is public, so an unsigned flood keeps rows, not 256 KiB blobs.
UNVERIFIED_PER_HOUR = 100
#: The longest the route waits for the blob store before it keeps the row with no payload.
STORE_TIMEOUT_S = 10.0
#: The most rows of each table (deliveries, provider answers) one prune deletes; the next
#: sweep deletes the rest.
PRUNE_BATCH = 1000
#: The first bytes of a payload, so a wrong one is never read as headers.
_MAGIC = b"SBWH1\n"
_LENGTH_BYTES = 4

Signature = Literal["valid", "invalid", "unchecked"]
PayloadMissing = Literal[
    "pending", "no_kek", "no_store", "store_failed", "too_large", "not_connected", "limited"
]

_ROW = (
    "id::text AS id, provider, received_at, body_bytes, signature, answer_status, answer,"
    " event_id, payment_event_id, payload_key IS NOT NULL AS payload_kept, payload_missing"
)
#: `_ROW` with each column on the delivery's side of a join (`d`), so none is ambiguous.
_ROW_D = (
    "d.id::text AS id, d.provider, d.received_at, d.body_bytes, d.signature,"
    " d.answer_status, d.answer, d.event_id, d.payment_event_id,"
    " d.payload_key IS NOT NULL AS payload_kept, d.payload_missing"
)


def delivery_aad(delivery_id: str, provider: str) -> str:
    return f"payment_webhook_deliveries:{delivery_id}:{provider}"


def answer_aad(answer_id: str, provider: str) -> str:
    return f"payment_provider_answers:{answer_id}:{provider}"


AnswerMissing = Literal["no_kek", "no_store", "store_failed", "no_answer"]
_ANSWER_ROW = (
    "id::text AS id, provider, payment_request_id, call, answered_at, answer_status, answer,"
    " body_bytes, payload_key IS NOT NULL AS payload_kept, payload_missing"
)


def pack(headers: Sequence[tuple[str, str]], body: bytes) -> bytes:
    """The headers as JSON pairs, then the body as it came: no encoding of the body."""
    head = json.dumps([[name, value] for name, value in headers]).encode()
    return _MAGIC + len(head).to_bytes(_LENGTH_BYTES, "big") + head + body


def unpack(payload: bytes) -> tuple[list[tuple[str, str]], bytes]:
    if not payload.startswith(_MAGIC):
        raise ValueError("not a webhook delivery payload")
    start = len(_MAGIC) + _LENGTH_BYTES
    length = int.from_bytes(payload[len(_MAGIC) : start], "big")
    pairs = json.loads(payload[start : start + length])
    return [(str(name), str(value)) for name, value in pairs], payload[start + length :]


#: #8685: what is never shown of a kept payload: a header or a JSON key whose name says
#: it is a credential or a signature (``Authorization``, ``Set-Cookie``,
#: ``PAYPAL-TRANSMISSION-SIG``, ``Stripe-Signature``, a Checkout Session's
#: ``client_secret``). The kept bytes stay exact; only what a page is shown is masked.
SECRET_NAME = re.compile(
    r"authorization|cookie|signature|secret|password|token|api[-_]?key|(^|[-_])sig$", re.I
)
MASK = "(masked)"


def masked_headers(headers: Sequence[tuple[str, str]]) -> list[tuple[str, str]]:
    return [(name, MASK if SECRET_NAME.search(name) else value) for name, value in headers]


#: The deepest nesting of objects and arrays that a payload is shown with. An object or
#: array deeper than this is shown as `TOO_DEEP`, so the walk and the answer's encoding
#: stay well inside Python's recursion limit, and no part of it is shown unmasked.
JSON_DEPTH_MAX = 64
TOO_DEEP = f"(nested deeper than {JSON_DEPTH_MAX} levels)"


def masked_json(value: JsonValue, *, depth: int = 1) -> JsonValue:
    """A JSON document with every value under a secret-named key masked. An object or
    array deeper than `JSON_DEPTH_MAX` becomes `TOO_DEEP`. ``depth`` is the nesting of
    ``value`` itself."""
    if isinstance(value, dict | list) and depth > JSON_DEPTH_MAX:
        return TOO_DEEP
    if isinstance(value, dict):
        return {
            key: MASK if SECRET_NAME.search(key) else masked_json(item, depth=depth + 1)
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [masked_json(item, depth=depth + 1) for item in value]
    return value


#: A quoted key and its value, as a body that does not parse as JSON may still hold them. A
#: quoted value that the text cuts off before its closing quote runs to the end of the text.
_QUOTED_PAIR = re.compile(r'"((?:[^"\\]|\\.)*)"(\s*:\s*)("(?:[^"\\]|\\.)*(?:"|$)|[^,}\]\s]*)')
#: A form or query pair: ``name=value``.
_FORM_PAIR = re.compile(r'(^|[&;?\s"])([^=&;?\s"]+)=([^&;\s",}]+)')
#: The name of an unquoted ``name: value``, as YAML or a header line holds it, with its colon.
#: Its value is `_COLON_VALUE`'s: a block scalar or a folded header takes the indented lines
#: after it.
_COLON_NAME = re.compile(r"(^|[\s,{;])([A-Za-z0-9_.-]+)([ \t]*:[ \t]*)", re.M)
#: The same name where a value starts: a value is read for pairs as if it were its own text.
_COLON_NAME_AT_VALUE = re.compile(r"()([A-Za-z0-9_.-]+)([ \t]*:[ \t]*)")
#: A colon pair's value: to the end of its line, and the indented lines after it.
_COLON_VALUE = re.compile(r"[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*")
#: An XML attribute: ``name="value"`` or ``name='value'``.
_XML_ATTRIBUTE = re.compile(r"""(\s)([A-Za-z_][\w.:-]*)(\s*=\s*)("[^"]*(?:"|$)|'[^']*(?:'|$))""")
#: An XML CDATA section. One the text cuts off runs to the end of the text.
_XML_CDATA = re.compile(r"<!\[CDATA\[.*?(?:\]\]>|$)", re.S)
#: An XML opening or closing tag.
_XML_TAG = re.compile(r"<(/?)([A-Za-z_][\w.:-]*)(?:\s[^<>]*)?(/?)>")


def _masked_xml(text: str) -> str:
    """`text` with all that a secret-named XML element holds (text, CDATA, child elements)
    masked. An element of that name inside it counts toward its own end tag. One left open
    masks the rest of the text. One pass: each tag is read once."""
    parts: list[str] = []
    copied = 0
    # A tag inside CDATA is text, so it never ends a secret element.
    cdata = [(m.start(), m.end()) for m in _XML_CDATA.finditer(text)]
    starts = [start for start, _ in cdata]

    def in_cdata(at: int) -> bool:
        i = bisect.bisect_right(starts, at) - 1
        return i >= 0 and at < cdata[i][1]

    tags = _XML_TAG.finditer(text)
    for tag in tags:
        if tag[1] or tag[3] or not SECRET_NAME.search(tag[2]):
            continue
        parts.append(text[copied : tag.end()])
        parts.append(MASK)
        depth = 1
        for inner in tags:
            if inner[2] != tag[2] or inner[3] or in_cdata(inner.start()):
                continue
            depth += -1 if inner[1] else 1
            if depth == 0:
                copied = inner.start()
                break
        else:
            return "".join(parts)
    parts.append(text[copied:])
    return "".join(parts)


def masked_text(text: str) -> str:
    """A body that is not JSON, with the value of every secret-named pair masked: a quoted
    ``"name": value`` (JSON that does not parse), an unquoted ``name: value`` to the end of
    its line, a form ``name=value``, and an XML element or attribute. A secret-named XML
    element left open masks the rest of the text. Another shape is shown as it came."""

    def quoted(match: re.Match[str]) -> str:
        if not SECRET_NAME.search(match[1]):
            return match[0]
        return f'"{match[1]}"{match[2]}"{MASK}"'

    def form(match: re.Match[str]) -> str:
        if not SECRET_NAME.search(match[2]):
            return match[0]
        return f"{match[1]}{match[2]}={MASK}"

    def colon(text: str) -> str:
        # One pass: only a name is matched, and a value is read only when its name is secret.
        # The value of a pair that is not secret is read for pairs from its start, so a pair
        # inside that value is found too.
        out: list[str] = []
        pos = 0
        at_value = False
        while match := (at_value and _COLON_NAME_AT_VALUE.match(text, pos)) or _COLON_NAME.search(
            text, pos
        ):
            if SECRET_NAME.search(match[2]):
                value = _COLON_VALUE.match(text, match.end(3))
                assert value is not None
                out += [text[pos : match.end(3)], MASK]
                pos = value.end()
                at_value = False
            else:
                out.append(text[pos : match.end(3)])
                pos = match.end(3)
                at_value = True
        out.append(text[pos:])
        return "".join(out)

    def attribute(match: re.Match[str]) -> str:
        if not SECRET_NAME.search(match[2]):
            return match[0]
        return f'{match[1]}{match[2]}{match[3]}"{MASK}"'

    text = _QUOTED_PAIR.sub(quoted, text)
    text = _masked_xml(text)
    text = _XML_ATTRIBUTE.sub(attribute, text)
    text = colon(text)
    return _FORM_PAIR.sub(form, text)


class DeliveryAnswer(BaseModel):
    """What the route answered, and what it learned of the delivery on the way."""

    status: int
    #: The outcome on a 200, else the problem's name (``bad_signature``, ...).
    answer: str
    signature: Signature = "unchecked"
    event_id: str | None = None


class Delivery(BaseModel):
    id: str
    provider: str
    received_at: datetime
    body_bytes: int | None
    signature: Signature
    answer_status: int
    answer: str
    event_id: str | None
    payment_event_id: int | None
    #: Whether the sealed body and headers are kept, so `open` can read them.
    payload_kept: bool
    payload_missing: PayloadMissing | None


class OpenedDelivery(BaseModel):
    delivery: Delivery
    headers: list[tuple[str, str]]
    body: bytes


class KeptAnswer(BaseModel):
    """#8685: a provider's answer to a call ScadBuddy made, as kept."""

    id: str
    provider: str
    payment_request_id: str | None
    call: Literal["capture"]
    answered_at: datetime
    #: The provider's HTTP status; None when it never answered.
    answer_status: int | None
    #: What ScadBuddy made of it: ``captured``, ``declined``, ``refused``, ``unavailable``,
    #: ``no_answer``.
    answer: str
    body_bytes: int | None
    payload_kept: bool
    payload_missing: AnswerMissing | None


class OpenedAnswer(BaseModel):
    answer: KeptAnswer
    headers: list[tuple[str, str]]
    body: bytes


class DeliveryNotFoundError(LookupError):
    def __init__(self, delivery_id: str) -> None:
        super().__init__(f"no webhook delivery {delivery_id}")


class PayloadUnavailableError(Exception):
    """The delivery keeps no payload, or it cannot be opened here (another key, a blob
    the store lost). Names the delivery and a fixed reason, never a byte of it."""

    def __init__(self, delivery_id: str, reason: str) -> None:
        super().__init__(f"the body of webhook delivery {delivery_id} cannot be read: {reason}")
        self.reason = reason


class WebhookDeliveries:
    def __init__(
        self,
        store: OrderStore,
        kek: Kek | None,
        content: Callable[[], ContentStore | None],
        *,
        previous_kek: Kek | None = None,
        timeout: float = STORE_TIMEOUT_S,
    ) -> None:
        self._store = store
        self._kek = kek
        self._previous = previous_kek
        self._content = content
        self._timeout = timeout

    async def keep(
        self,
        provider: str,
        headers: Sequence[tuple[str, str]],
        body: bytes | None,
        answer: DeliveryAnswer,
        *,
        body_bytes: int | None = None,
        received_at: datetime | None = None,
    ) -> str | None:
        """Keep one delivery; its id, or None when even the row failed (logged). ``body``
        None is a body refused before it was read whole (413). ``received_at`` is when
        the delivery's body was read whole (the row's write time when None): the row is
        written once it is answered, after any capture its handling made. The row is written first
        (`_reserve`), then the payload is stored and the row settled (`_settle`)."""
        delivery_id = str(uuid.uuid4())
        try:
            missing: PayloadMissing | None = None
            if body is None:
                missing = "too_large"
            elif answer.answer == "provider_not_found":
                # Anyone can post to an offered provider the shop never connected.
                missing = "not_connected"
            stored = await asyncio.to_thread(
                self._reserve,
                delivery_id,
                provider,
                len(body) if body is not None else body_bytes,
                answer,
                missing,
                received_at,
            )
            if not stored or body is None:
                return delivery_id
            key, envelope, missing = await self._seal_and_put(
                provider, headers, body, delivery_aad(delivery_id, provider)
            )
            await asyncio.to_thread(self._settle, delivery_id, key, envelope, missing)
        except Exception as failed:
            logger.warning(
                "a webhook delivery from %s was not kept (%s)", provider, type(failed).__name__
            )
            return None
        return delivery_id

    async def _seal_and_put(
        self,
        provider: str,
        headers: Sequence[tuple[str, str]],
        body: bytes,
        aad: str,
        what: str = "a webhook delivery",
    ) -> tuple[str | None, Envelope | None, Literal["no_kek", "no_store", "store_failed"] | None]:
        if self._kek is None:
            return None, None, "no_kek"
        content = self._content()
        if content is None:
            return None, None, "no_store"
        envelope = seal_secret_bytes(self._kek, pack(headers, body), aad)
        try:
            ref = await asyncio.wait_for(
                content.put(
                    "webhook",
                    envelope.secret_sealed,
                    name="delivery.sealed",
                    scope=BlobScope(folder="work"),
                ),
                self._timeout,
            )
            key = content_index_key("webhook", ref.sha256)
            # Touched before the hold, so a sweep between the two keeps it (`sweep_content`).
            await content.touch(key)
        except Exception as failed:  # any store failure keeps the row with no payload
            logger.warning(
                "the body of %s from %s was not stored (%s)",
                what,
                provider,
                type(failed).__name__,
            )
            return None, None, "store_failed"
        return key, envelope, None

    def _reserve(
        self,
        delivery_id: str,
        provider: str,
        body_bytes: int | None,
        answer: DeliveryAnswer,
        missing: PayloadMissing | None,
        received_at: datetime | None = None,
    ) -> bool:
        """Write the row; whether its payload is to be stored. A delivery whose signature
        did not hold is counted and written under the provider's transaction lock, so
        concurrent ones never pass `UNVERIFIED_PER_HOUR`: a row ``pending`` or kept counts,
        and one past the cap is written ``limited``."""
        with self._store.transaction() as conn:
            if missing is None and answer.signature != "valid":
                conn.execute(
                    "SELECT pg_advisory_xact_lock(hashtext(%s))",
                    (f"payment_webhook_deliveries:unverified:{provider}",),
                )
                row = conn.execute(
                    "SELECT count(*) AS n FROM payment_webhook_deliveries WHERE provider = %s"
                    " AND signature <> 'valid'"
                    " AND (payload_key IS NOT NULL OR payload_missing = 'pending')"
                    " AND received_at > clock_timestamp() - interval '1 hour'",
                    (provider,),
                ).fetchone()
                if row is not None and int(row["n"]) >= UNVERIFIED_PER_HOUR:
                    missing = "limited"
            conn.execute(
                "INSERT INTO payment_webhook_deliveries (id, provider, body_bytes, signature,"
                " answer_status, answer, event_id, payment_event_id, payload_missing,"
                " received_at) VALUES (%s, %s, %s, %s, %s, %s, %s,"
                " (SELECT id FROM payment_events WHERE provider = %s AND event_id = %s), %s,"
                " coalesce(%s::timestamptz, clock_timestamp()))",
                (
                    delivery_id,
                    provider,
                    body_bytes,
                    answer.signature,
                    answer.status,
                    answer.answer,
                    answer.event_id,
                    provider,
                    answer.event_id,
                    missing or "pending",
                    received_at,
                ),
            )
        return missing is None

    def _settle(
        self,
        delivery_id: str,
        key: str | None,
        envelope: Envelope | None,
        missing: PayloadMissing | None,
    ) -> None:
        """The stored payload, held in the row's transaction, or why there is none."""
        with self._store.transaction() as conn:
            conn.execute(
                "UPDATE payment_webhook_deliveries SET payload_key = %s, dek_sealed = %s,"
                " kek_id = %s, payload_missing = %s WHERE id = %s",
                (
                    key,
                    None if envelope is None else envelope.dek_sealed,
                    None if envelope is None else envelope.kek_id,
                    missing,
                    delivery_id,
                ),
            )
            if key is not None:
                conn.execute(
                    "INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES (%s, %s, %s)"
                    " ON CONFLICT DO NOTHING",
                    (key, HOLDER_KIND, delivery_id),
                )

    async def keep_answer(
        self, provider: str, request_id: str | None, answer: ProviderAnswer, outcome: str
    ) -> str | None:
        """#8685: keep one provider answer, sealed as a delivery is; its id, or None when
        even the row failed (logged by type only). An answer that never came keeps a row
        with no payload (``no_answer``). It is dated before its sealed put, so a webhook
        that arrives during a slow put lists after the answer that caused it."""
        answer_id = str(uuid.uuid4())
        answered_at = datetime.now(UTC)
        try:
            key: str | None = None
            envelope: Envelope | None = None
            missing: AnswerMissing | None = "no_answer"
            if answer.status is not None:
                key, envelope, missing = await self._seal_and_put(
                    provider,
                    answer.headers,
                    answer.body,
                    answer_aad(answer_id, provider),
                    "a provider answer",
                )
            await asyncio.to_thread(
                self._insert_answer,
                answer_id,
                provider,
                request_id,
                answer,
                outcome,
                key,
                envelope,
                missing,
                answered_at,
            )
        except Exception as failed:
            logger.warning("an answer from %s was not kept (%s)", provider, type(failed).__name__)
            return None
        return answer_id

    def _insert_answer(
        self,
        answer_id: str,
        provider: str,
        request_id: str | None,
        answer: ProviderAnswer,
        outcome: str,
        key: str | None,
        envelope: Envelope | None,
        missing: AnswerMissing | None,
        answered_at: datetime,
    ) -> None:
        with self._store.transaction() as conn:
            conn.execute(
                "INSERT INTO payment_provider_answers (id, provider, payment_request_id, call,"
                " answer_status, answer, body_bytes, payload_key, dek_sealed, kek_id,"
                " payload_missing, answered_at) VALUES (%s, %s,"
                " (SELECT id FROM payment_requests WHERE id = %s), %s, %s, %s, %s, %s, %s, %s,"
                " %s, %s)",
                (
                    answer_id,
                    provider,
                    request_id,
                    answer.call,
                    answer.status,
                    outcome,
                    None if answer.status is None else len(answer.body),
                    key,
                    None if envelope is None else envelope.dek_sealed,
                    None if envelope is None else envelope.kek_id,
                    missing,
                    answered_at,
                ),
            )
            if key is not None:
                conn.execute(
                    "INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES (%s, %s, %s)"
                    " ON CONFLICT DO NOTHING",
                    (key, ANSWER_HOLDER_KIND, answer_id),
                )

    # -- reads ------------------------------------------------------------------------

    def for_payment(self, payment_id: str) -> tuple[list[KeptAnswer], list[Delivery]] | None:
        """#8685: what lies behind one order payment, oldest first: the provider's answers
        for its request, and the deliveries whose ``payment_events`` row names its request
        or the payment itself. None for no such payment."""
        with self._store.transaction() as conn:
            payment = conn.execute(
                "SELECT id, payment_request_id FROM order_payments WHERE id = %s",
                (payment_id,),
            ).fetchone()
            if payment is None:
                return None
            request_id = payment["payment_request_id"]
            answers = conn.execute(
                f"SELECT {_ANSWER_ROW} FROM payment_provider_answers"
                " WHERE %(request)s::text IS NOT NULL AND payment_request_id = %(request)s"
                " ORDER BY answered_at, id",
                {"request": request_id},
            ).fetchall()
            deliveries = conn.execute(
                f"SELECT {_ROW_D}"
                " FROM payment_webhook_deliveries d JOIN payment_events e"
                " ON e.id = d.payment_event_id WHERE e.payment_id = %(payment)s"
                " OR (%(request)s::text IS NOT NULL AND e.payment_request_id = %(request)s)"
                " ORDER BY d.received_at, d.id",
                {"payment": payment_id, "request": request_id},
            ).fetchall()
        return (
            [KeptAnswer.model_validate(r) for r in answers],
            [Delivery.model_validate(r) for r in deliveries],
        )

    async def open_answer(self, answer_id: str) -> OpenedAnswer:
        """One kept answer with its headers and exact body; `PayloadUnavailableError` as
        `open` raises it."""

        def row() -> DictRow | None:
            with self._store.transaction() as conn:
                return conn.execute(
                    f"SELECT {_ANSWER_ROW}, payload_key, dek_sealed, kek_id"
                    " FROM payment_provider_answers WHERE id = %s",
                    (answer_id,),
                ).fetchone()

        try:
            uuid.UUID(answer_id)
        except ValueError:
            raise DeliveryNotFoundError(answer_id) from None
        found = await asyncio.to_thread(row)
        if found is None:
            raise DeliveryNotFoundError(answer_id)
        dek = found.pop("dek_sealed")
        key, kek_id = found.pop("payload_key"), found.pop("kek_id")
        answer = KeptAnswer.model_validate(found)
        if key is None or dek is None or kek_id is None:
            raise PayloadUnavailableError(answer_id, answer.payload_missing or "not kept")
        headers, body = await self._opened(
            answer_id, key, bytes(dek), kek_id, answer_aad(answer.id, answer.provider)
        )
        return OpenedAnswer(answer=answer, headers=headers, body=body)

    async def _opened(
        self, row_id: str, key: str, dek_sealed: bytes, kek_id: str, aad: str
    ) -> tuple[list[tuple[str, str]], bytes]:
        kek = next(
            (k for k in (self._kek, self._previous) if k is not None and k.id == kek_id), None
        )
        if kek is None:
            raise PayloadUnavailableError(row_id, "sealed under another key")
        content = self._content()
        if content is None:
            raise PayloadUnavailableError(row_id, "no content store")
        stat = await content.stat(key)
        if stat is None:
            raise PayloadUnavailableError(row_id, "the blob store does not hold it")
        sealed = await content.read(stat.ref)
        try:
            payload = open_secret_bytes(
                kek, Envelope(secret_sealed=sealed, dek_sealed=dek_sealed, kek_id=kek_id), aad
            )
            return unpack(payload)
        except (SealError, ValueError):
            raise PayloadUnavailableError(row_id, "it does not open") from None

    def list(
        self, *, provider: str | None = None, before: datetime | None = None, limit: int = 50
    ) -> list[Delivery]:
        """Newest first; ``before`` pages by ``received_at``."""
        with self._store.transaction() as conn:
            rows = conn.execute(
                f"SELECT {_ROW} FROM payment_webhook_deliveries"
                " WHERE (%(provider)s::text IS NULL OR provider = %(provider)s)"
                " AND (%(before)s::timestamptz IS NULL OR received_at < %(before)s)"
                " ORDER BY received_at DESC, id DESC LIMIT %(limit)s",
                {"provider": provider, "before": before, "limit": limit},
            ).fetchall()
        return [Delivery.model_validate(r) for r in rows]

    def get(self, delivery_id: str) -> Delivery | None:
        try:
            uuid.UUID(delivery_id)
        except ValueError:
            return None
        with self._store.transaction() as conn:
            row = conn.execute(
                f"SELECT {_ROW} FROM payment_webhook_deliveries WHERE id = %s", (delivery_id,)
            ).fetchone()
        return None if row is None else Delivery.model_validate(row)

    async def open(self, delivery_id: str) -> OpenedDelivery:
        """The delivery with its headers and exact body, opened with the KEK it was sealed
        under (the current one or ``SCADBUDDY_SECRET_KEY_PREVIOUS_FILE``'s)."""
        found = await asyncio.to_thread(self._sealed_row, delivery_id)
        if found is None:
            raise DeliveryNotFoundError(delivery_id)
        delivery, key, dek_sealed, kek_id = found
        if key is None or dek_sealed is None or kek_id is None:
            raise PayloadUnavailableError(delivery_id, delivery.payload_missing or "not kept")
        headers, body = await self._opened(
            delivery_id, key, dek_sealed, kek_id, delivery_aad(delivery.id, delivery.provider)
        )
        return OpenedDelivery(delivery=delivery, headers=headers, body=body)

    def _sealed_row(
        self, delivery_id: str
    ) -> tuple[Delivery, str | None, bytes | None, str | None] | None:
        try:
            uuid.UUID(delivery_id)
        except ValueError:
            return None
        with self._store.transaction() as conn:
            row = conn.execute(
                f"SELECT {_ROW}, payload_key, dek_sealed, kek_id"
                " FROM payment_webhook_deliveries WHERE id = %s",
                (delivery_id,),
            ).fetchone()
        if row is None:
            return None
        dek = row.pop("dek_sealed")
        return (
            Delivery.model_validate(row),
            row["payload_key"],
            None if dek is None else bytes(dek),
            row["kek_id"],
        )

    # -- retention --------------------------------------------------------------------

    def prune(self, days: int | None) -> int:
        """Delete up to `PRUNE_BATCH` deliveries and up to `PRUNE_BATCH` provider answers
        older than ``days`` (the setting; None is `RETENTION_DAYS_DEFAULT`), with their
        holds, in one transaction; how many went in all."""
        keep_days = RETENTION_DAYS_DEFAULT if days is None else days
        with self._store.transaction() as conn:
            rows = conn.execute(
                "DELETE FROM payment_webhook_deliveries WHERE id IN (SELECT id FROM"
                " payment_webhook_deliveries WHERE received_at < clock_timestamp()"
                " - %s * interval '1 day' ORDER BY received_at LIMIT %s)"
                " RETURNING id::text AS id",
                (keep_days, PRUNE_BATCH),
            ).fetchall()
            ids = [r["id"] for r in rows]
            if ids:
                conn.execute(
                    "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id = ANY(%s)",
                    (HOLDER_KIND, ids),
                )
            answers = conn.execute(
                "DELETE FROM payment_provider_answers WHERE id IN (SELECT id FROM"
                " payment_provider_answers WHERE answered_at < clock_timestamp()"
                " - %s * interval '1 day' ORDER BY answered_at LIMIT %s)"
                " RETURNING id::text AS id",
                (keep_days, PRUNE_BATCH),
            ).fetchall()
            answer_ids = [r["id"] for r in answers]
            if answer_ids:
                conn.execute(
                    "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id = ANY(%s)",
                    (ANSWER_HOLDER_KIND, answer_ids),
                )
        return len(ids) + len(answer_ids)
