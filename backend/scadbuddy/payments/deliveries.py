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

`prune` deletes the rows older than the stored setting ``payment_webhook_retention_days``
(`RETENTION_DAYS_DEFAULT` when unset) with their holds; the content sweep then removes the
blobs. Nothing here logs a body, a header or a plaintext; `open` is the one way back to
them (``GET /payments/webhook-deliveries/{id}`` and ``…/body``, a person's routes).
"""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from collections.abc import Callable, Sequence
from datetime import datetime
from typing import Literal

from pydantic import BaseModel

from scadbuddy.core.secrets import (
    Envelope,
    Kek,
    SealError,
    open_secret_bytes,
    seal_secret_bytes,
)
from scadbuddy.orders.store import OrderStore
from scadbuddy.store.content import ContentStore
from scadbuddy.store.content_models import BlobScope, content_index_key

logger = logging.getLogger(__name__)

#: The ``blob_refs.holder_kind`` of a delivery's sealed payload.
HOLDER_KIND = "payment_webhook_delivery"
#: How many days a delivery is kept when ``payment_webhook_retention_days`` is unset.
RETENTION_DAYS_DEFAULT = 30
#: The most deliveries of one provider whose signature did not hold that keep a payload in
#: any hour: the route is public, so an unsigned flood keeps rows, not 256 KiB blobs.
UNVERIFIED_PER_HOUR = 100
#: The longest the route waits for the blob store before it keeps the row with no payload.
STORE_TIMEOUT_S = 10.0
#: The most rows one prune deletes; the next sweep deletes the rest.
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


def delivery_aad(delivery_id: str, provider: str) -> str:
    return f"payment_webhook_deliveries:{delivery_id}:{provider}"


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
    ) -> str | None:
        """Keep one delivery; its id, or None when even the row failed (logged). ``body``
        None is a body refused before it was read whole (413). The row is written first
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
            )
            if not stored or body is None:
                return delivery_id
            key, envelope, missing = await self._seal_and_put(delivery_id, provider, headers, body)
            await asyncio.to_thread(self._settle, delivery_id, key, envelope, missing)
        except Exception as failed:
            logger.warning(
                "a webhook delivery from %s was not kept (%s)", provider, type(failed).__name__
            )
            return None
        return delivery_id

    async def _seal_and_put(
        self, delivery_id: str, provider: str, headers: Sequence[tuple[str, str]], body: bytes
    ) -> tuple[str | None, Envelope | None, PayloadMissing | None]:
        if self._kek is None:
            return None, None, "no_kek"
        content = self._content()
        if content is None:
            return None, None, "no_store"
        envelope = seal_secret_bytes(
            self._kek, pack(headers, body), delivery_aad(delivery_id, provider)
        )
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
                "the body of a webhook delivery from %s was not stored (%s)",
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
                " answer_status, answer, event_id, payment_event_id, payload_missing)"
                " VALUES (%s, %s, %s, %s, %s, %s, %s,"
                " (SELECT id FROM payment_events WHERE provider = %s AND event_id = %s), %s)",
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

    # -- reads ------------------------------------------------------------------------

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
        kek = next(
            (k for k in (self._kek, self._previous) if k is not None and k.id == kek_id), None
        )
        if kek is None:
            raise PayloadUnavailableError(delivery_id, "sealed under another key")
        content = self._content()
        if content is None:
            raise PayloadUnavailableError(delivery_id, "no content store")
        stat = await content.stat(key)
        if stat is None:
            raise PayloadUnavailableError(delivery_id, "the blob store does not hold it")
        sealed = await content.read(stat.ref)
        try:
            payload = open_secret_bytes(
                kek,
                Envelope(secret_sealed=sealed, dek_sealed=dek_sealed, kek_id=kek_id),
                delivery_aad(delivery.id, delivery.provider),
            )
            headers, body = unpack(payload)
        except (SealError, ValueError):
            raise PayloadUnavailableError(delivery_id, "it does not open") from None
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
        """Delete up to `PRUNE_BATCH` rows older than ``days`` (the setting; None is
        `RETENTION_DAYS_DEFAULT`) and their holds, in one transaction."""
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
        return len(ids)
