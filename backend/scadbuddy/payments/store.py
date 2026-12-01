"""SQL of the payments seam (#4957). Every function runs in the caller's transaction, so
a lifecycle step writes its payment, its request and its audit line together."""

from __future__ import annotations

from collections.abc import Collection

from psycopg.types.json import Jsonb

from scadbuddy.orders.models import Actor, Money
from scadbuddy.orders.store import Conn
from scadbuddy.payments.models import (
    EventOutcome,
    PaymentRequest,
    PaymentRequestKind,
    PaymentRequestStatus,
    PaymentRequestView,
    ProviderEvent,
)

_PUBLIC = (
    "id, order_id, kind, provider, amount_minor, currency, hosted_url, status, created_at, paid_at"
)
_VIEW = (
    f"{_PUBLIC}, provider_ref, link_error, payment_id, created_by, close_pending_at,"
    " close_abandoned_at"
)

#: #5700: the first wait before the sweep closes a marked page. It gives the close after
#: the commit time to finish; each failed try doubles the wait, up to a day.
CLOSE_RETRY_FIRST_MINUTES = 5
#: The most marked pages one sweep tries.
CLOSE_RETRY_BATCH = 8
#: A page is given up (`close_abandoned_at`) on the first try, at or after this many
#: failed tries (the close after the commit counts), that finds its provider not
#: connected. With the backoff the tenth try comes about 66.5 hours (2.8 days) after the cancel
#: (10 + 20 + ... + 1280 minutes, then a day): long enough for a shop to reconnect, and
#: a reconnect starts the tries over (`resume_closes`).
CLOSE_GIVE_UP_ATTEMPTS = 10
#: #4959: how long after an approval moved a request to `pending` (or after the sweep's
#: last read) the sweep reads its capture. PayPal's own capture event usually settles it
#: well within this. Each read that finds the outcome still unknown doubles the wait, up
#: to a day.
CAPTURE_SETTLE_FIRST_MINUTES = 60
#: The most pending captures one sweep reads; the housekeeping budget
#: (`PAYMENT_CAPTURES_TIMEOUT`) counts the provider calls of this many.
CAPTURE_SETTLE_BATCH = 4
#: A read that found the capture pending at the provider sets the count to at least
#: this, so the backoff (60 minutes doubled 5 times is past a day) is at its daily cap:
#: the capture's own event settles it, and the sweep reads it once a day in case that
#: event is lost too. A pending read does not add to the count.
CAPTURE_DAILY_ATTEMPTS = 5
#: After this many counted reads the request is marked `failed`, so it never blocks its
#: order's cancel and the disconnect for good. A read is counted when it found the
#: outcome unknown, when the lifecycle did not take its event, or when its settling
#: raised (about five days with the backoff: 1 + 2 + ... + 16 hours, then a day each).
#: After a pending read the count is at least `CAPTURE_DAILY_ATTEMPTS`, so at most four
#: more counted reads, a day apart, give up.
CAPTURE_GIVE_UP_ATTEMPTS = 9
#: A capture still pending at the provider this many days after the approval marks the
#: request `failed` (`capture_pending_unsettled`). It is counted from
#: `capture_pending_at`: for a request the backfill
#: (`20261109T0026Z_payment_capture_backfill.sql`) marked, that is when the migration ran,
#: so its bound comes later than the approval's would. PayPal says an eCheck usually clears
#: in 4 to 7 business days and can take longer
#: (https://www.paypal.com/us/cshelp/article/what-is-an-echeck-help285); 30 days is more
#: than twice that with weekends and holidays, so a capture that is only slow is not
#: failed while its money may still arrive.
CAPTURE_PENDING_GIVE_UP_DAYS = 30
#: #8676: how long after a request opens the sweep first reads its approval at the provider
#: (`approvals_due`): the payer is usually still on the provider's page, and the webhook
#: usually settles it before. Each read doubles the wait, up to a day.
APPROVAL_READ_FIRST_MINUTES = 5
#: The most open requests one sweep reads; the housekeeping budget
#: (`PAYMENT_CAPTURES_TIMEOUT`) counts the provider calls of this many.
APPROVAL_READ_BATCH = 2
#: A request open this many days is no longer read: by then the shop's own close or
#: cancel has ended most, and the daily reads would go on for good.
APPROVAL_READ_GIVE_UP_DAYS = 30
#: The storefront's return page reads a request's approval at most once in this many
#: seconds (`claim_approval_read`): a page loaded again, or a caller who knows the
#: provider's order id, costs no more provider calls than that.
APPROVAL_RETURN_COOLDOWN_SECONDS = 10


def insert_request(
    conn: Conn,
    *,
    order_id: str,
    kind: PaymentRequestKind,
    provider: str | None,
    amount_minor: Money,
    currency: str,
    created_by: Actor,
) -> PaymentRequestView:
    row = conn.execute(
        "INSERT INTO payment_requests"
        " (order_id, kind, provider, amount_minor, currency, created_by)"
        f" VALUES (%s, %s, %s, %s, %s, %s) RETURNING {_VIEW}",
        (
            order_id,
            kind,
            provider,
            amount_minor,
            currency,
            Jsonb(created_by.model_dump(mode="json")),
        ),
    ).fetchone()
    assert row is not None
    return PaymentRequestView.model_validate(row)


def request(conn: Conn, request_id: str) -> PaymentRequestView | None:
    row = conn.execute(
        f"SELECT {_VIEW} FROM payment_requests WHERE id = %s", (request_id,)
    ).fetchone()
    return None if row is None else PaymentRequestView.model_validate(row)


def requests_for_order(conn: Conn, order_id: str) -> list[PaymentRequestView]:
    rows = conn.execute(
        f"SELECT {_VIEW} FROM payment_requests WHERE order_id = %s ORDER BY created_at, id",
        (order_id,),
    ).fetchall()
    return [PaymentRequestView.model_validate(r) for r in rows]


def open_requests_for_order(conn: Conn, order_id: str) -> list[PaymentRequest]:
    """Built from the public columns only, so ``provider_ref`` never leaves."""
    rows = conn.execute(
        f"SELECT {_PUBLIC} FROM payment_requests WHERE order_id = %s AND status = 'open'"
        " ORDER BY created_at, id",
        (order_id,),
    ).fetchall()
    return [PaymentRequest.model_validate(r) for r in rows]


def has_payment(conn: Conn, order_id: str) -> bool:
    """Whether money is recorded on the order: a payment (a deposit, a manual one) of
    more than zero, or a paid request."""
    row = conn.execute(
        "SELECT EXISTS (SELECT 1 FROM order_payments WHERE order_id = %s AND amount_minor > 0)"
        " OR EXISTS (SELECT 1 FROM payment_requests WHERE order_id = %s AND status = 'paid')"
        " AS paid",
        (order_id, order_id),
    ).fetchone()
    return bool(row and row["paid"])


def request_by_ref(conn: Conn, provider: str, provider_ref: str) -> PaymentRequestView | None:
    row = conn.execute(
        f"SELECT {_VIEW} FROM payment_requests WHERE provider = %s AND provider_ref = %s",
        (provider, provider_ref),
    ).fetchone()
    return None if row is None else PaymentRequestView.model_validate(row)


def set_request_status(
    conn: Conn,
    request_id: str,
    status: PaymentRequestStatus,
    *,
    payment_id: str | None = None,
) -> PaymentRequestView:
    """#5700: the one place that marks a provider's page to close (``close_pending_at``).
    A request with a page that is cancelled, or paid by a payment that is not its own
    provider's (by hand, or a payment on another request that cleared the balance), is
    marked. Its own provider's payment clears the mark: the page was paid. A new mark, or
    a cleared one, starts the close over: no tries and no give-up (#5728 review). A
    request that ends (paid, cancelled or expired) drops its pay token (#4960) in the
    same write: a spent token never reads again. A ``pending`` or ``failed`` one keeps it:
    a capture PayPal refused leaves the request ``failed``, and its page can be approved
    again (#4959), so its link must still work (#5769 review)."""
    row = conn.execute(
        "UPDATE payment_requests r SET status = %(status)s,"
        " paid_at = CASE WHEN %(status)s = 'paid' THEN clock_timestamp() END,"
        " payment_id = COALESCE(%(payment)s, r.payment_id),"
        " pay_token_hash = CASE WHEN %(status)s IN ('open', 'pending', 'failed')"
        "  THEN r.pay_token_hash END,"
        " close_pending_at = CASE WHEN m.mark THEN clock_timestamp()"
        "  WHEN %(status)s = 'paid' THEN NULL ELSE r.close_pending_at END,"
        " close_abandoned_at = CASE WHEN m.mark OR %(status)s = 'paid' THEN NULL"
        "  ELSE r.close_abandoned_at END,"
        " close_attempts = CASE WHEN m.mark OR %(status)s = 'paid' THEN 0"
        "  ELSE r.close_attempts END,"
        " close_tried_at = CASE WHEN m.mark OR %(status)s = 'paid' THEN NULL"
        "  ELSE r.close_tried_at END,"
        " capture_pending_at = CASE WHEN %(status)s = 'pending' THEN r.capture_pending_at END,"
        " capture_tried_at = CASE WHEN %(status)s = 'pending' THEN r.capture_tried_at END,"
        " capture_attempts = CASE WHEN %(status)s = 'pending' THEN r.capture_attempts ELSE 0 END"
        " FROM (SELECT q.provider_ref IS NOT NULL AND (%(status)s = 'cancelled' OR"
        "   (%(status)s = 'paid' AND EXISTS (SELECT 1 FROM order_payments p"
        "    WHERE p.id = %(payment)s"
        "    AND (p.provider IS NULL OR p.payment_request_id IS DISTINCT FROM q.id))))"
        "  AS mark FROM payment_requests q WHERE q.id = %(id)s) m"
        f" WHERE r.id = %(id)s RETURNING {_VIEW}",
        {"status": status, "payment": payment_id, "id": request_id},
    ).fetchone()
    assert row is not None
    return PaymentRequestView.model_validate(row)


def closes_due(conn: Conn, limit: int = CLOSE_RETRY_BATCH) -> list[PaymentRequestView]:
    """Claim the marked pages whose wait is over: `CLOSE_RETRY_FIRST_MINUTES` after the
    mark or the last try, doubled for each failed try, at most a day; never a page given
    up. Oldest mark first. The sweep runs from both Schedules, so the rows are taken with
    ``FOR UPDATE SKIP LOCKED`` and their ``close_tried_at`` is stamped as they are taken:
    an overlapping run finds them not due, and a page is never tried twice at once.
    A sweep that dies after the claim and before `close_failed` leaves the stamp but no
    counted try, so the page waits one full backoff at its current count. That is
    intended: the claim is what keeps a second sweep off the page."""
    rows = conn.execute(
        "UPDATE payment_requests SET close_tried_at = clock_timestamp()"
        " WHERE id IN (SELECT id FROM payment_requests WHERE close_pending_at IS NOT NULL"
        "  AND close_abandoned_at IS NULL"
        "  AND COALESCE(close_tried_at, close_pending_at) <= clock_timestamp() - LEAST("
        "   %s * interval '1 minute' * power(2, LEAST(close_attempts, 16)),"
        "   interval '1 day')"
        "  ORDER BY close_pending_at, id LIMIT %s FOR UPDATE SKIP LOCKED)"
        f" RETURNING {_VIEW}",
        (CLOSE_RETRY_FIRST_MINUTES, limit),
    ).fetchall()
    found = [PaymentRequestView.model_validate(r) for r in rows]
    return sorted(found, key=lambda r: (r.close_pending_at or r.created_at, r.id))


def add_request_details(conn: Conn, request_id: str, details: str) -> str | None:
    """#8685: a capture answer's details (``details``, the JSON of a `PaymentDetails` with
    only its known fields) over the request's own; the request's own provider payment, if
    any, so it takes them too. The caller holds the order's lock, as the lifecycle's write
    of the payment does, so the two never miss each other.

    The payment is found as `Lifecycle._provider_payment` finds it: the request's provider,
    request and reference, money in. It is not read from ``payment_id``: a request paid by
    hand first points at the cash payment, which never takes a provider's details."""
    row = conn.execute(
        "UPDATE payment_requests SET provider_details ="
        " coalesce(provider_details, '{}'::jsonb) || %s::jsonb WHERE id = %s"
        " RETURNING (SELECT p.id FROM order_payments p"
        " WHERE p.payment_request_id = payment_requests.id"
        " AND p.provider = payment_requests.provider"
        " AND p.reference = payment_requests.provider_ref"
        " AND p.amount_minor > 0"
        " ORDER BY p.created_at, p.id LIMIT 1) AS payment_id",
        (details, request_id),
    ).fetchone()
    return None if row is None else row["payment_id"]


def mark_capture_pending(conn: Conn, request_id: str) -> None:
    """#4959: an approval moved the request to `pending`; its capture is read again by
    the sweep (`captures_due`) until the request leaves `pending`, which clears the
    mark (`set_request_status`). A new approval starts the reads over."""
    conn.execute(
        "UPDATE payment_requests SET capture_pending_at = clock_timestamp(),"
        " capture_tried_at = NULL, capture_attempts = 0 WHERE id = %s",
        (request_id,),
    )


def captures_due(
    conn: Conn, providers: Collection[str], limit: int = CAPTURE_SETTLE_BATCH
) -> list[PaymentRequestView]:
    """Claim the pending captures of ``providers`` whose wait is over:
    `CAPTURE_SETTLE_FIRST_MINUTES` after the approval or the last read, doubled for each
    read that found the outcome unknown, at most a day. Oldest first. As `closes_due`:
    taken ``FOR UPDATE SKIP LOCKED`` with ``capture_tried_at`` stamped, so the two
    Schedules' runs never read one request at once."""
    if not providers:
        return []
    rows = conn.execute(
        "UPDATE payment_requests SET capture_tried_at = clock_timestamp()"
        " WHERE id IN (SELECT id FROM payment_requests WHERE status = 'pending'"
        "  AND capture_pending_at IS NOT NULL AND provider = ANY(%s)"
        "  AND provider_ref IS NOT NULL"
        "  AND COALESCE(capture_tried_at, capture_pending_at) <= clock_timestamp() - LEAST("
        "   %s * interval '1 minute' * power(2, LEAST(capture_attempts, 16)),"
        "   interval '1 day')"
        "  ORDER BY capture_pending_at, id LIMIT %s FOR UPDATE SKIP LOCKED)"
        f" RETURNING {_VIEW}",
        (list(providers), CAPTURE_SETTLE_FIRST_MINUTES, limit),
    ).fetchall()
    found = [PaymentRequestView.model_validate(r) for r in rows]
    return sorted(found, key=lambda r: (r.created_at, r.id))


def approvals_due(
    conn: Conn, providers: Collection[str], limit: int = APPROVAL_READ_BATCH
) -> list[PaymentRequestView]:
    """#8676: claim the open or failed requests of ``providers`` (those that capture) whose
    approval read is due: `APPROVAL_READ_FIRST_MINUTES` after the request opened or its
    last read, doubled for each read, at most a day, for `APPROVAL_READ_GIVE_UP_DAYS`.
    The requests never read go first, the oldest first, so a request that just opened (the
    payer who just approved) never waits behind old requests that are on their daily read.
    Then every other request goes by its due time, the earliest first. So a request read
    once or more waits only behind the unread requests and the requests due before it, and
    a stream of fresh requests cannot keep it from its read for good. As `captures_due`:
    taken ``FOR UPDATE SKIP LOCKED`` with ``approval_tried_at`` stamped and the read
    counted as it is taken, so two runs never read one request at once and a read that
    dies still backs off."""
    if not providers:
        return []
    rows = conn.execute(
        "UPDATE payment_requests SET approval_tried_at = clock_timestamp(),"
        " approval_reads = approval_reads + 1"
        # `due_at` is the request's last read (or open) plus its backoff. The due check
        # and the order both read it, so they cannot get out of step.
        " WHERE id IN (SELECT p.id FROM payment_requests p"
        "  CROSS JOIN LATERAL (SELECT COALESCE(p.approval_tried_at, p.created_at) + LEAST("
        "   %(first_minutes)s * interval '1 minute' * power(2, LEAST(p.approval_reads, 16)),"
        "   interval '1 day') AS due_at) d"
        "  WHERE p.status IN ('open', 'failed')"
        "  AND p.provider = ANY(%(providers)s) AND p.provider_ref IS NOT NULL"
        "  AND p.created_at > clock_timestamp() - %(give_up_days)s * interval '1 day'"
        "  AND d.due_at <= clock_timestamp()"
        # The requests never read go first (false sorts before true), the oldest first.
        # Then every other request goes by its due time, so the wait of a read request is
        # bounded.
        "  ORDER BY p.approval_reads > 0,"
        "   CASE WHEN p.approval_reads = 0 THEN p.created_at ELSE d.due_at END,"
        "   p.id"
        "  LIMIT %(limit)s FOR UPDATE OF p SKIP LOCKED)"
        f" RETURNING {_VIEW}",
        {
            "providers": list(providers),
            "give_up_days": APPROVAL_READ_GIVE_UP_DAYS,
            "first_minutes": APPROVAL_READ_FIRST_MINUTES,
            "limit": limit,
        },
    ).fetchall()
    found = [PaymentRequestView.model_validate(r) for r in rows]
    return sorted(found, key=lambda r: (r.created_at, r.id))


def storefront_request_by_ref(
    conn: Conn, providers: Collection[str], provider_ref: str
) -> PaymentRequestView | None:
    """#8676, the storefront's return page: the request of one of ``providers`` that holds
    ``provider_ref``, only when its order is a submitted storefront order with a number.
    Any other request is None, so the page claims nothing and calls no provider for it."""
    if not providers:
        return None
    row = conn.execute(
        f"SELECT {', '.join(f'r.{c.strip()}' for c in _VIEW.split(','))}"
        " FROM payment_requests r JOIN orders o ON o.id = r.order_id"
        " WHERE r.provider = ANY(%s) AND r.provider_ref = %s AND o.source = 'storefront'"
        " AND o.submitted_at IS NOT NULL AND o.number IS NOT NULL",
        (list(providers), provider_ref),
    ).fetchone()
    return None if row is None else PaymentRequestView.model_validate(row)


def claim_approval_read(conn: Conn, request_id: str) -> bool:
    """#8676, the storefront's return page: whether it may read the request's approval at
    the provider now, at most once in `APPROVAL_RETURN_COOLDOWN_SECONDS`. The claim
    stamps ``approval_tried_at``, which the sweep's backoff also counts from; it adds no
    read to ``approval_reads``. Only an open or failed request, or one ``pending`` on a
    capture whose outcome the return page then reads, is claimed."""
    row = conn.execute(
        "UPDATE payment_requests SET approval_tried_at = clock_timestamp()"
        " WHERE id = %s AND status IN ('open', 'failed', 'pending')"
        " AND (approval_tried_at IS NULL"
        "  OR approval_tried_at <= clock_timestamp() - %s * interval '1 second')"
        " RETURNING id",
        (request_id, APPROVAL_RETURN_COOLDOWN_SECONDS),
    ).fetchone()
    return row is not None


def capture_unsettled(conn: Conn, request_id: str) -> int:
    """One more read that found the capture's outcome unknown; how many there were. A
    request no longer marked is left as it is (0)."""
    row = conn.execute(
        "UPDATE payment_requests SET capture_attempts = capture_attempts + 1,"
        " capture_tried_at = clock_timestamp()"
        " WHERE id = %s AND status = 'pending' AND capture_pending_at IS NOT NULL"
        " RETURNING capture_attempts",
        (request_id,),
    ).fetchone()
    return 0 if row is None else int(row["capture_attempts"])


def capture_read_daily(conn: Conn, request_id: str) -> bool:
    """The capture was made and is pending at the provider (#4959): its own event
    settles it, as a bank debit's does, and the sweep reads it once a day in case that
    event is lost (`CAPTURE_DAILY_ATTEMPTS`). The read is not counted toward
    `CAPTURE_GIVE_UP_ATTEMPTS`: True once ``capture_pending_at`` (the latest approval, or
    the backfill's run) is `CAPTURE_PENDING_GIVE_UP_DAYS` old. A request no longer marked
    is left as it is (False)."""
    row = conn.execute(
        "UPDATE payment_requests SET capture_attempts = GREATEST(capture_attempts, %s),"
        " capture_tried_at = clock_timestamp()"
        " WHERE id = %s AND status = 'pending' AND capture_pending_at IS NOT NULL"
        " RETURNING capture_pending_at <= clock_timestamp() - %s * interval '1 day' AS past",
        (CAPTURE_DAILY_ATTEMPTS, request_id, CAPTURE_PENDING_GIVE_UP_DAYS),
    ).fetchone()
    return row is not None and bool(row["past"])


def close_confirmed(conn: Conn, request_id: str, provider_ref: str) -> None:
    """The provider closed the page ``provider_ref``, or says it was closed already. A
    request that no longer holds that reference keeps its mark."""
    conn.execute(
        "UPDATE payment_requests SET close_pending_at = NULL, close_abandoned_at = NULL"
        " WHERE id = %s AND provider_ref = %s",
        (request_id, provider_ref),
    )


def close_failed(
    conn: Conn, request_id: str, provider_ref: str, *, provider_gone: bool = False
) -> None:
    """One more failed try of the marked page ``provider_ref``; a request with no mark,
    or with another reference, is left as it is. ``provider_gone``: the provider is not
    connected; the first such try at or after the `CLOSE_GIVE_UP_ATTEMPTS`th (this try
    counted) gives the page up (`close_abandoned_at`)."""
    conn.execute(
        "UPDATE payment_requests SET close_attempts = close_attempts + 1,"
        " close_tried_at = clock_timestamp(),"
        " close_abandoned_at = CASE WHEN %s AND close_attempts + 1 >= %s"
        "  THEN clock_timestamp() ELSE close_abandoned_at END"
        " WHERE id = %s AND provider_ref = %s AND close_pending_at IS NOT NULL",
        (provider_gone, CLOSE_GIVE_UP_ATTEMPTS, request_id, provider_ref),
    )


def resume_closes(conn: Conn, provider: str) -> None:
    """#5728 review: the shop connected ``provider`` again. Its marked pages, given up or
    not, start their tries over, so the sweep closes them from the first wait."""
    conn.execute(
        "UPDATE payment_requests SET close_abandoned_at = NULL, close_attempts = 0,"
        " close_tried_at = NULL WHERE provider = %s AND close_pending_at IS NOT NULL",
        (provider,),
    )


def set_request_link(
    conn: Conn,
    request_id: str,
    *,
    provider_ref: str | None,
    hosted_url: str | None,
    link_error: str | None,
    close_pending: bool = False,
    new_link: bool = False,
    pay_token_hash: str | None = None,
) -> PaymentRequestView:
    """``close_pending`` (#5700): the page was made after the request closed, so it is
    kept only as a page to close, marked as `set_request_status` marks one. A ``new_link``
    writes ``pay_token_hash`` (#4960) as given, so a link with no token drops the old one
    and its pay page; any other write keeps the token it had."""
    row = conn.execute(
        "UPDATE payment_requests SET provider_ref = %s, hosted_url = %s, link_error = %s,"
        " close_pending_at = CASE WHEN %s THEN clock_timestamp() ELSE close_pending_at END,"
        " pay_token_hash = CASE WHEN %s THEN %s ELSE pay_token_hash END"
        f" WHERE id = %s RETURNING {_VIEW}",
        (provider_ref, hosted_url, link_error, close_pending, new_link, pay_token_hash, request_id),
    ).fetchone()
    assert row is not None
    return PaymentRequestView.model_validate(row)


def insert_event(conn: Conn, provider: str, event: ProviderEvent) -> int | None:
    """The new row's id, or None when this provider already sent this event."""
    row = conn.execute(
        "INSERT INTO payment_events (provider, event_id, kind, reverses)"
        " VALUES (%s, %s, %s, %s)"
        " ON CONFLICT (provider, event_id) DO NOTHING RETURNING id",
        (provider, event.event_id, event.kind, event.reverses),
    ).fetchone()
    return None if row is None else int(row["id"])


def reversed_by_failure(conn: Conn, provider: str, event_id: str) -> bool:
    """Whether this provider already told the failure of the refund event ``event_id``."""
    row = conn.execute(
        "SELECT 1 FROM payment_events WHERE provider = %s AND reverses = %s LIMIT 1",
        (provider, event_id),
    ).fetchone()
    return row is not None


def told_event(conn: Conn, provider: str, event_id: str) -> tuple[bool, str | None]:
    """Whether this provider's event was told, and the payment it recorded, if any."""
    row = conn.execute(
        "SELECT outcome, payment_id FROM payment_events WHERE provider = %s AND event_id = %s",
        (provider, event_id),
    ).fetchone()
    if row is None:
        return False, None
    return True, row["payment_id"] if row["outcome"] == "recorded" else None


def event_outcome(conn: Conn, provider: str, event_id: str) -> str | None:
    """The outcome a provider's event was recorded with, or None when it was never told."""
    row = conn.execute(
        "SELECT outcome FROM payment_events WHERE provider = %s AND event_id = %s",
        (provider, event_id),
    ).fetchone()
    return None if row is None else str(row["outcome"])


def finish_event(
    conn: Conn,
    event_row: int,
    *,
    outcome: EventOutcome,
    order_id: str | None = None,
    payment_request_id: str | None = None,
    payment_id: str | None = None,
) -> None:
    conn.execute(
        "UPDATE payment_events SET outcome = %s, order_id = %s, payment_request_id = %s,"
        " payment_id = %s WHERE id = %s",
        (outcome, order_id, payment_request_id, payment_id, event_row),
    )


def default_provider(conn: Conn, offered: Collection[str]) -> str | None:
    """The default provider when it is still ``offered``, its row held ``FOR SHARE`` until
    the caller commits (see ``hold_provider``)."""
    row = conn.execute(
        "SELECT provider FROM payment_credentials WHERE is_default AND provider = ANY(%s)"
        " FOR SHARE",
        (list(offered),),
    ).fetchone()
    return None if row is None else str(row["provider"])


def hold_provider(conn: Conn, provider: str) -> bool:
    """Whether ``provider`` is connected. Its row stays ``FOR SHARE`` until the caller
    commits: a disconnect (``EXCLUSIVE`` on the table) waits, then sees the request the
    caller wrote and refuses (plan gap 11)."""
    row = conn.execute(
        "SELECT 1 FROM payment_credentials WHERE provider = %s FOR SHARE", (provider,)
    ).fetchone()
    return row is not None


def has_open_requests(conn: Conn, provider: str) -> bool:
    """An open request, a pending one (its settling event still needs the credential), or
    a failed one: it holds its provider until it is cancelled (#4959; PayPal's page of a
    failed request can still be approved, and only a connected provider captures it)."""
    row = conn.execute(
        "SELECT EXISTS (SELECT 1 FROM payment_requests WHERE provider = %s"
        " AND status IN ('open', 'pending', 'failed'))"
        " AS found",
        (provider,),
    ).fetchone()
    return bool(row and row["found"])
