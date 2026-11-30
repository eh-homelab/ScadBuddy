"""The payments service (#4957): what the routes call. It opens a request through the
lifecycle, then asks the provider for its hosted page after the commit (plan gap 9), so
a slow or failed provider never holds the order's lock. In the same way, once a cancel,
an accept, a deposit change or a manual payment closes a request, it asks the provider
to close the request's page (``run_closing``).
It reads a provider's webhook, and it connects the shop's account at a provider. No
exception, log line or answer here carries a secret."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime
from functools import partial
from typing import TYPE_CHECKING, Annotated, Literal, cast

from pydantic import BaseModel, ConfigDict, Field

from scadbuddy.orders.lifecycle import CAPTURABLE, ENDED, LifecycleError
from scadbuddy.orders.models import Actor, Money, Order, Payment, PaymentDetails
from scadbuddy.orders.store import UNSET, Conn, UnsetType
from scadbuddy.payments import store as payments
from scadbuddy.payments.credentials import (
    CredentialUnreadableError,
    KekMissingError,
    PaymentCredentials,
    ProviderNotConnectedError,
    WebhookError,
)
from scadbuddy.payments.models import (
    CaptureOutcome,
    EventOutcome,
    HostedRequest,
    PaymentRequestKind,
    PaymentRequestView,
    ProviderAnswer,
    ProviderEvent,
)
from scadbuddy.payments.provider import (
    BadSignatureError,
    CapturingProvider,
    Credential,
    EventTooEarlyError,
    PaymentProvider,
    ProviderError,
    ProviderField,
    ProviderUnavailableError,
)
from scadbuddy.payments.venmo import (
    pay_link,
    pay_token,
    venmo_eligible,
    venmo_setting_error,
)

if TYPE_CHECKING:
    from scadbuddy.orders.component import OrdersComponent

__all__ = [
    "BadSignatureError",
    "CredentialUnreadableError",
    "FieldError",
    "PaymentRequestCreate",
    "Payments",
    "ProviderConnect",
    "ProviderNotFoundError",
    "ProviderStatus",
    "WebhookAnswer",
    "WebhookCheck",
    "WebhookReceipt",
]

logger = logging.getLogger(__name__)

#: #8676: how many times the storefront's return page asks the provider when it does not
#: answer (the read of the approval, then its capture, each under its own idempotent key),
#: and the first wait between two tries, doubled after each. The sweep tries once: its
#: next pass is its retry.
RETURN_TRIES = 3
RETRY_WAIT_SECONDS = 0.5
#: How long the return page waits for that work before it answers what ScadBuddy has; the
#: work itself goes on.
RETURN_BUDGET_SECONDS = 20.0
#: Where a provider sends its webhooks: ``…/api/v1/payments/webhooks/<provider>``.
WEBHOOK_PATH = "/api/v1/payments/webhooks/"

#: The longest value a connect form field takes.
MAX_FIELD_CHARS = 2000

FieldValue = Annotated[str, Field(max_length=MAX_FIELD_CHARS)]


class ProviderNotFoundError(LookupError):
    """The provider is not offered here, or the shop has not connected it."""

    def __init__(self, provider: str) -> None:
        super().__init__(f"no connected payment provider {provider!r}")
        self.provider = provider


class CurrencyMismatchError(Exception):
    """The account takes payments in one currency, and it is not the shop's (#5666)."""

    def __init__(self, provider: str, account: str, shop: str) -> None:
        super().__init__(
            f"{provider} takes payments in {account}, but the shop's orders are in {shop}"
        )


class CurrencyUnknownError(Exception):
    """A provider whose account takes one currency did not name it (#5752 review): such a
    row would read "Currency not checked" for good, so it is not connected."""

    def __init__(self, provider: str) -> None:
        super().__init__(f"{provider} did not say which currency the account takes")


class FieldError(ValueError):
    """A connect body that names a field the provider does not declare, or leaves one
    out. ``loc`` is the field's place in the body."""

    def __init__(self, loc: tuple[str, str], message: str) -> None:
        super().__init__(message)
        self.loc = loc


def _webhook_error(failed: Exception) -> WebhookError:
    """The fixed category Settings shows for a failed webhook; never its text."""
    if isinstance(failed, BadSignatureError):
        return "signature"
    if isinstance(failed, ProviderUnavailableError):
        return "provider_unavailable"
    return "handler_error"


class ProviderStatus(BaseModel):
    id: str
    label: str
    fields: list[ProviderField]
    connected: bool
    #: What the provider calls the shop's account ("Connected as ...").
    account_label: str | None
    is_default: bool
    connected_at: datetime | None
    last_webhook_at: datetime | None
    #: Why the last webhook failed, cleared by the next that succeeds (#5684).
    last_webhook_error: WebhookError | None
    last_webhook_error_at: datetime | None
    #: The one currency the connected account takes, when it has one (#5666: a Square
    #: location's); Settings warns when it is not the shop's ``orders_currency``.
    currency: str | None = None
    #: Whether a failed request's page can still be paid (#4959): true for a provider
    #: that captures an approval (PayPal), whose order the customer can approve again.
    reapprovable: bool
    #: Whether the provider's account takes one currency (`PaymentProvider
    #: .reports_currency`): a connected row of it with no ``currency`` was connected
    #: before the currency was kept, and is asked to reconnect.
    reports_currency: bool = False


class ProviderConnect(BaseModel):
    """The connect form: each field the provider declares, the secret ones in
    ``secrets``. The answer never repeats a secret."""

    model_config = ConfigDict(extra="forbid")

    settings: dict[str, FieldValue]
    secrets: dict[str, FieldValue]


class PaymentRequestCreate(BaseModel):
    """A request for ``amount_minor`` (the balance now when left out), through
    ``provider`` (the default provider when left out; null collects by hand)."""

    model_config = ConfigDict(extra="forbid")

    kind: PaymentRequestKind = "balance"
    amount_minor: Money | None = Field(default=None, ge=1)
    provider: str | UnsetType | None = UNSET


class WebhookAnswer(BaseModel):
    outcome: EventOutcome


class WebhookCheck(BaseModel):
    """#8676: the webhook URL ScadBuddy expects a provider to send to, and the one the
    provider holds for the connected account, so Settings can say when they differ."""

    #: The storefront's origin (else the back office's) and `WEBHOOK_PATH`: the provider
    #: must reach it from the internet, as Plaid's webhook must; none without either URL.
    expected_url: str | None
    #: What the provider holds for the stored webhook; None when it was not read.
    registered_url: str | None
    #: Whether the provider was asked and answered.
    checked: bool
    #: Both are known and equal; None when either is unknown.
    matches: bool | None
    #: Why the provider's URL could not be read, in the provider's own safe words.
    error: str | None = None


@dataclass
class WebhookReceipt:
    """What `Payments.handle_webhook` learned of a delivery, for its kept record (#8675):
    whether the provider's signature check held (``valid``) or failed (``invalid``), and
    the event id once the body was read. It stays ``unchecked`` when the check never ran
    or its own call failed."""

    signature: Literal["valid", "invalid", "unchecked"] = "unchecked"
    event_id: str | None = None


#: #8685: keeps one provider answer (provider, request id, the answer, what it meant).
KeepAnswer = Callable[[str, str | None, ProviderAnswer, str], Awaitable[object]]


class Payments:
    def __init__(
        self,
        orders: OrdersComponent,
        credentials: PaymentCredentials,
        registry: Mapping[str, PaymentProvider],
        public_url: Callable[[], str | None],
        storefront_url: Callable[[], str | None] = lambda: None,
        *,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
        keep_answer: KeepAnswer | None = None,
    ) -> None:
        self._orders = orders
        self._sleep = sleep
        #: #8685: where a provider's answers to the calls made here are kept, sealed.
        self._keep_answer = keep_answer
        #: #8676: the returns still settling past their page's budget, kept until they end.
        self._returns: set[asyncio.Future[None]] = set()
        self._credentials = credentials
        self._registry = registry
        self._public_url = public_url
        #: The storefront's origin (#4960): a Venmo-eligible request's link is its pay page.
        self._storefront_url = storefront_url

    # -- requests ---------------------------------------------------------------------

    def _is_connected(self, provider: str) -> bool:
        return provider in self._registry and any(
            row.provider == provider for row in self._credentials.rows()
        )

    async def request_payment(
        self, order_id: str, by: Actor, body: PaymentRequestCreate
    ) -> PaymentRequestView:
        """Open the request, then link it. A named provider that is not offered or not
        connected is refused before any row is written."""
        provider = body.provider
        if isinstance(provider, str) and not await asyncio.to_thread(self._is_connected, provider):
            raise ProviderNotFoundError(provider)
        opened = await asyncio.to_thread(
            lambda: self._orders.lifecycle.open_payment_request(
                order_id, by, kind=body.kind, amount_minor=body.amount_minor, provider=provider
            )
        )
        return await self.link(opened.id)

    def _request(self, request_id: str) -> PaymentRequestView:
        with self._orders.store.transaction() as conn:
            found = payments.request(conn, request_id)
        if found is None:
            raise LifecycleError(
                "payment_request_not_found", f"no payment request {request_id}", not_found=True
            )
        return found

    def _return_url(self, order_id: str, source: str) -> str | None:
        """Where the provider sends the payer back. A storefront order has no back office
        page for its customer: it is the storefront's ``/o``, which cannot carry the order
        link's token, so the page asks for the mail's link (#5283 phase 4)."""
        if source == "storefront":
            storefront = self._storefront_url()
            return f"{storefront.rstrip('/')}/o" if storefront else None
        public = self._public_url()
        return f"{public.rstrip('/')}/orders/{order_id}" if public else None

    async def link(self, request_id: str) -> PaymentRequestView:
        """Ask the request's provider for its hosted page, with the request id as the
        idempotency key. A request with no provider, one already linked and one no
        longer open are returned as they are. A failure is kept as ``link_error``."""
        found = await asyncio.to_thread(self._request, request_id)
        if found.provider is None or found.hosted_url is not None or found.status != "open":
            return found
        order = await asyncio.to_thread(self._orders.store.order, found.order_id)
        # The request's foreign key keeps its order; the number goes in the provider's
        # metadata (#4958). A cart has no number, but it never holds a request (#5282).
        assert order is not None and order.number is not None
        hosted: HostedRequest | None = None
        error: str | None = None
        token_digest: str | None = None
        try:
            adapter, credential = await asyncio.to_thread(self._connected, found.provider)
            hosted = await adapter.create_request(
                credential,
                found,
                return_url=self._return_url(found.order_id, order.source),
                idempotency_key=found.id,
                order_number=order.number,
            )
            storefront = self._storefront_url()
            if storefront and venmo_eligible(
                found.provider, credential.settings, found.currency, storefront
            ):
                # #4960: once the pay page is switched on (`PAY_PAGE_READY`), it
                # offers Venmo for the same order.
                token, token_digest = pay_token()
                hosted = HostedRequest.model_validate(
                    {"provider_ref": hosted.provider_ref, "hosted_url": pay_link(storefront, token)}
                )
        except (
            ProviderNotFoundError,
            ProviderError,
            KekMissingError,
            CredentialUnreadableError,
        ) as failed:
            # Each message names the provider or the provider's own safe text only.
            error = str(failed)
            logger.warning("payment request %s was not linked: %s", found.id, error)
        linked = await asyncio.to_thread(
            lambda: self._orders.lifecycle.set_request_link(
                found.id, hosted=hosted, error=error, pay_token_hash=token_digest
            )
        )
        if (
            hosted is not None
            and linked.status != "open"
            and linked.provider_ref == hosted.provider_ref
            and linked.close_pending_at is not None
        ):
            # Closed while the provider answered: the new page must not stay payable. The
            # lifecycle kept its reference with the mark (#5700), so a failure here is
            # tried again by the sweep. A reference another request holds names that
            # request's live page: it is not kept, and not closed.
            await self._close_page(found.id, found.provider, hosted.provider_ref)
        return linked

    async def run_linking[T](self, order_id: str, call: Callable[[], T]) -> T:
        """Runs ``call``, a lifecycle call that may open a request on a provider (a balance
        request, #5281), then links each request it opened. An older request whose link
        failed is left to ``POST …/link``, so an edit does not call the provider again."""
        before = await self.request_ids(order_id)
        result = await asyncio.to_thread(call)
        await self.link_opened(order_id, before)
        return result

    async def request_ids(self, order_id: str) -> set[str]:
        """The order's request ids now, for ``link_opened``."""
        return {r.id for r in await asyncio.to_thread(self._requests, order_id)}

    async def link_opened(self, order_id: str, before: set[str]) -> None:
        """Link each open request on a provider that is not in ``before``."""
        for found in await asyncio.to_thread(self._requests, order_id):
            if found.id not in before and found.status == "open" and found.provider is not None:
                await self.link(found.id)

    async def link_pending(self, order_id: str) -> list[PaymentRequestView]:
        """Link every open request of the order that has a provider and no page yet."""

        def pending() -> list[PaymentRequestView]:
            with self._orders.store.transaction() as conn:
                found = payments.requests_for_order(conn, order_id)
            return [
                r
                for r in found
                if r.status == "open" and r.provider is not None and r.hosted_url is None
            ]

        return [await self.link(r.id) for r in await asyncio.to_thread(pending)]

    # -- closed requests --------------------------------------------------------------
    # Each call closes requests through the lifecycle (a request's cancel, an order's
    # cancel or accept, a deposit set or applied, a manual payment), then, after the
    # commit, closes the provider's page of each request it moved from ``open`` or
    # ``failed`` to ``cancelled`` or to ``paid`` by hand. A provider that fails is logged
    # and undoes nothing: the request stays closed here, and a provider's paid event on it
    # is still recorded. The close
    # transaction marks each such page (``close_pending_at``, #5700); a confirmed close
    # clears the mark, and a failed one leaves it for `retry_closes`, the housekeeping
    # sweep's, which tries again with a backoff.

    async def cancel_request(
        self, order_id: str, request_id: str, by: Actor, reason: str | None = None
    ) -> PaymentRequestView:
        cancelled = await asyncio.to_thread(
            self._orders.lifecycle.cancel_payment_request, order_id, request_id, by, reason
        )
        if await self._close_pages([cancelled]):
            return cancelled.model_copy(update={"close_pending_at": None})
        return cancelled

    async def run_closing[T](self, order_id: str, call: Callable[[], T]) -> T:
        """Runs ``call``, a lifecycle call that may cancel requests of the order (an order's
        cancel, its accept, a deposit set or applied), then closes the page of each request
        it cancelled. A request cancelled before the call, or kept by it, is not touched."""
        before = {
            r.id
            for r in await asyncio.to_thread(self._requests, order_id)
            if r.status == "cancelled"
        }
        result = await asyncio.to_thread(call)
        after = await asyncio.to_thread(self._requests, order_id)
        await self._close_pages(r for r in after if r.status == "cancelled" and r.id not in before)
        return result

    async def run_closing_linked[T](self, order_id: str, call: Callable[[], T]) -> T:
        """`run_closing`, then a link for each request ``call`` opened: a lifecycle call
        that may accept the order (a customer's last accept, #5283), which cancels the
        order's open and failed requests and opens a balance request."""
        before = await self.request_ids(order_id)
        result = await self.run_closing(order_id, call)
        await self.link_opened(order_id, before)
        return result

    async def cancel_order(self, order_id: str, cancel: Callable[[], Order]) -> Order:
        """``cancel`` cancels the order and its open and failed requests."""
        return await self.run_closing(order_id, cancel)

    async def add_payment(self, order_id: str, add: Callable[[], Payment]) -> Payment:
        """``add`` records a payment the shop received, which can pay open and failed
        requests."""
        payment = await asyncio.to_thread(add)
        after = await asyncio.to_thread(self._requests, order_id)
        await self._close_pages(r for r in after if r.payment_id == payment.id)
        return payment

    def _requests(self, order_id: str) -> list[PaymentRequestView]:
        with self._orders.store.transaction() as conn:
            return payments.requests_for_order(conn, order_id)

    async def retry_closes(self) -> int:
        """#5700, the housekeeping sweep: close each marked page whose wait is over
        (`payments.closes_due`). Returns how many the providers confirmed."""

        def due() -> list[PaymentRequestView]:
            with self._orders.store.transaction() as conn:
                return payments.closes_due(conn)

        return await self._close_pages(await asyncio.to_thread(due))

    async def _close_pages(self, closed: Iterable[PaymentRequestView]) -> int:
        """Close each page; how many the providers confirmed. A failed request's page is
        asked too (#4959): PayPal's can still be approved, and an adapter whose page closed
        already answers so (Stripe's ``cancel_request`` reads a completed session as
        closed), which confirms the close."""
        confirmed = 0
        for request in closed:
            if request.provider is not None and request.provider_ref is not None:
                confirmed += await self._close_page(
                    request.id, request.provider, request.provider_ref
                )
        return confirmed

    async def settle_captures(self) -> int:
        """#4959, the housekeeping sweep: settle each pending capture whose wait is over
        (`payments.captures_due`): an approval moved the request to ``pending`` and the
        capture's outcome was never told (no answer to the capture, then PayPal stopped
        sending the approval). With no lock held, the provider reads the order:

        - a capture made is recorded as its event through ``record_provider_event``, the
          webhook's own path, so a ``paid`` one settles the balance and deposit requests
          and their pages close after the commit; a read the lifecycle does not take
          (the request still ``pending``: ``currency_mismatch``, ``ignored``,
          ``unmatched``) counts as one that could not tell; a ``pending`` one is left to
          the capture's own event, as a bank debit is, and read once a day in case that
          event is lost (`payments.CAPTURE_DAILY_ATTEMPTS`), not counted; once its
          ``capture_pending_at`` (the latest approval, or the backfill's run) is
          `payments.CAPTURE_PENDING_GIVE_UP_DAYS` old the request is marked ``failed``
          (``capture_pending_unsettled``);
        - an order approved with no capture is captured again, keyed on the approval,
          once the order lock says the order still takes money (`Lifecycle.recapture_key`;
          an order that does not marks the request ``failed``); a refused or declined
          capture marks it ``failed``, and one made is read on the next pass;
        - a voided or unknown order with no capture marks it ``failed``;
        - an outcome that cannot be told yet, or a request whose settling raised, is read
          again after the backoff; after `payments.CAPTURE_GIVE_UP_ATTEMPTS` such reads
          (counted from at least `payments.CAPTURE_DAILY_ATTEMPTS` after a pending read)
          the request is marked ``failed``
          (``capture_unsettled``), so it never blocks its order's cancel for good. One
          request that raises does not stop the batch.

        Returns how many requests it settled."""
        readers = {pid: a for pid, a in self._registry.items() if hasattr(a, "read_capture")}

        def due() -> list[PaymentRequestView]:
            with self._orders.store.transaction() as conn:
                return payments.captures_due(conn, readers)

        settled = 0
        for request in await asyncio.to_thread(due):
            assert request.provider is not None and request.provider_ref is not None
            adapter = cast(CapturingProvider, readers[request.provider])
            try:
                if await self._settle_capture(adapter, request.provider, request):
                    settled += 1
            except Exception:
                logger.exception("the capture of payment request %s was not settled", request.id)
                try:
                    if await self._unsettled(request.provider, request):
                        settled += 1
                except Exception:
                    logger.exception("payment request %s: its read was not counted", request.id)
        return settled

    async def _settle_capture(
        self, adapter: CapturingProvider, provider: str, request: PaymentRequestView
    ) -> bool:
        assert request.provider_ref is not None
        lifecycle = self._orders.lifecycle
        try:
            _, credential = await asyncio.to_thread(self._connected, provider)
        except (ProviderNotFoundError, KekMissingError, CredentialUnreadableError) as failed:
            logger.warning("the capture of payment request %s was not read: %s", request.id, failed)
            return await self._unsettled(provider, request)
        read = await adapter.read_capture(credential, request.provider_ref)
        if isinstance(read, ProviderEvent):
            before = await asyncio.to_thread(self._marked, request.order_id)
            outcome = await asyncio.to_thread(lifecycle.record_provider_event, provider, read)
            logger.info("payment request %s capture read as %s: %s", request.id, read.kind, outcome)
            now = await asyncio.to_thread(self._requests, request.order_id)
            await self._close_pages(
                r for r in now if r.close_pending_at is not None and r.id not in before
            )
            if read.kind == "pending":
                return await self._pending_read(provider, request)
            if any(r.id == request.id and r.status == "pending" for r in now):
                return await self._unsettled(provider, request)
            return True
        if read == "gone":
            logger.info("payment request %s: its order holds no capture and is gone", request.id)
            await asyncio.to_thread(lifecycle.capture_failed, provider, request.id)
            return True
        if read == "uncaptured":
            key = await asyncio.to_thread(lifecycle.recapture_key, provider, request.id)
            if key is None:
                return True
            try:
                captured = await self._captured(
                    adapter, provider, credential, request.provider_ref, key, request.id
                )
            except ProviderUnavailableError:
                return await self._unsettled(provider, request)
            except ProviderError as refused:
                logger.warning("payment request %s was not captured: %s", request.id, refused)
                await asyncio.to_thread(lifecycle.capture_failed, provider, request.id)
                return True
            if captured == "declined":
                await asyncio.to_thread(lifecycle.capture_failed, provider, request.id)
                return True
            # Captured: the capture's own event, or the next read, records the money.
            await asyncio.to_thread(self._count_read, request.id)
            return False
        return await self._unsettled(provider, request)

    async def read_approvals(self) -> int:
        """#8676, the housekeeping sweep: read each open or failed request of a provider that
        captures, once its backoff is over (`payments.approvals_due`), so an approval whose
        webhook never arrived is still captured. An approval found is recorded and captured
        as the webhook's would be (`_take_approval`). One request that raises does not stop
        the batch. Returns how many approvals it found."""
        readers = {pid: a for pid, a in self._registry.items() if hasattr(a, "read_approval")}

        def due() -> list[PaymentRequestView]:
            with self._orders.store.transaction() as conn:
                return payments.approvals_due(conn, readers)

        found = 0
        for request in await asyncio.to_thread(due):
            try:
                if await self._take_approval(request, tries=1):
                    found += 1
            except Exception:
                logger.exception("the approval of payment request %s was not read", request.id)
        return found

    async def settle_return(self, provider_ref: str) -> PaymentRequestView | None:
        """#8676: the payer is back from the provider's page, which names its order
        (PayPal's ``token``). The request that holds it, of a provider that captures, is
        read at the provider at most once in `payments.APPROVAL_RETURN_COOLDOWN_SECONDS`:
        an approval found is recorded and captured, and the capture read back, so the
        page can say the money arrived. The approval's read and its capture are asked again
        when the provider does not answer (`RETURN_TRIES`); the capture's read-back is asked
        once; what is still not told is left to the webhook and the sweeps.
        None when no request of a submitted storefront order holds the reference: any
        other is never claimed and its provider never called. The answer is the request as
        ScadBuddy now has it, never what the browser was told."""
        capturing = [pid for pid, a in self._registry.items() if hasattr(a, "read_approval")]

        def find() -> tuple[PaymentRequestView | None, bool]:
            with self._orders.store.transaction() as conn:
                # Only a submitted storefront order's request, checked before any claim or
                # provider call: the page is the storefront's, and another order's
                # payer comes back elsewhere.
                found = payments.storefront_request_by_ref(conn, capturing, provider_ref)
                if found is None:
                    return None, False
                return found, payments.claim_approval_read(conn, found.id)

        found, claimed = await asyncio.to_thread(find)
        if found is None:
            return None
        if claimed:
            # The work goes on past the page's budget, so a slow provider never leaves a
            # capture half made; the page then says it is being processed.
            task = asyncio.ensure_future(self._settle_return(found))
            self._returns.add(task)
            task.add_done_callback(self._returns.discard)
            try:
                await asyncio.wait_for(asyncio.shield(task), RETURN_BUDGET_SECONDS)
            except TimeoutError:
                logger.info("the return to payment request %s goes on in the background", found.id)
        return await asyncio.to_thread(self._request, found.id)

    async def _settle_return(self, request: PaymentRequestView) -> None:
        try:
            await self._take_approval(request, tries=RETURN_TRIES)
        except Exception:
            logger.exception("the return to payment request %s was not settled", request.id)

    async def _take_approval(self, request: PaymentRequestView, *, tries: int) -> bool:
        """#8676: read the request's approval at its provider; one found is recorded as the
        webhook records its event (`record_provider_event`, keyed by the approval, so a
        second read is a replay and the webhook's own event, after it, is ``ignored``) and
        captured (`_capture`, keyed by the approval at the provider). A request that is
        then ``pending`` has its capture read back and recorded (`_capture_told`). Whether
        an approval was found."""
        assert request.provider is not None and request.provider_ref is not None
        provider, ref = request.provider, request.provider_ref
        adapter = cast(CapturingProvider, self._registry[provider])
        _, credential = await asyncio.to_thread(self._connected, provider)
        event: ProviderEvent | None = None
        if request.status in CAPTURABLE:
            event = await self._retrying(lambda: adapter.read_approval(credential, ref), tries)
            if event is not None:
                outcome = await asyncio.to_thread(
                    self._orders.lifecycle.record_provider_event, provider, event
                )
                logger.info("payment request %s approval read: %s", request.id, outcome)
                if outcome != "ignored":
                    approved = event
                    await self._retrying(
                        lambda: self._capture(provider, adapter, credential, approved), tries
                    )
        await self._capture_told(adapter, provider, credential, request)
        return event is not None

    async def _capture_told(
        self,
        adapter: CapturingProvider,
        provider: str,
        credential: Credential,
        request: PaymentRequestView,
    ) -> None:
        """A request ``pending`` on a capture: read what became of it and record a capture
        made, as the sweep does (`_settle_capture`), closing the pages its payment marked.
        A read that cannot tell is left to the sweep, uncounted."""
        assert request.provider_ref is not None
        now = await asyncio.to_thread(self._request, request.id)
        if now.status != "pending":
            return
        read = await adapter.read_capture(credential, request.provider_ref)
        if not isinstance(read, ProviderEvent):
            return
        before = await asyncio.to_thread(self._marked, request.order_id)
        outcome = await asyncio.to_thread(
            self._orders.lifecycle.record_provider_event, provider, read
        )
        logger.info("payment request %s capture read as %s: %s", request.id, read.kind, outcome)
        after = await asyncio.to_thread(self._requests, request.order_id)
        await self._close_pages(
            r for r in after if r.close_pending_at is not None and r.id not in before
        )

    async def _retrying[T](self, call: Callable[[], Awaitable[T]], tries: int) -> T:
        """``call`` again while the provider does not answer, up to ``tries`` times, each
        wait twice the last. Only a call under an idempotent key is passed here."""
        for attempt in range(tries - 1):
            try:
                return await call()
            except ProviderUnavailableError:
                await self._sleep(RETRY_WAIT_SECONDS * 2**attempt)
        return await call()

    async def _pending_read(self, provider: str, request: PaymentRequestView) -> bool:
        """The capture is pending at the provider: read once a day, not counted; once
        ``capture_pending_at`` (the latest approval, or the backfill's run) is
        `payments.CAPTURE_PENDING_GIVE_UP_DAYS` old, the request is ``failed``."""
        if not await asyncio.to_thread(self._read_daily, request.id):
            return False
        logger.warning("payment request %s: its capture stayed pending; marked failed", request.id)
        await asyncio.to_thread(
            partial(self._orders.lifecycle.capture_failed, reason="capture_pending_unsettled"),
            provider,
            request.id,
        )
        return True

    async def _unsettled(self, provider: str, request: PaymentRequestView) -> bool:
        """One more read that could not tell; past the last, the request is ``failed``."""
        reads = await asyncio.to_thread(self._count_read, request.id)
        if reads < payments.CAPTURE_GIVE_UP_ATTEMPTS:
            return False
        logger.warning("payment request %s: its capture was never told; marked failed", request.id)
        await asyncio.to_thread(
            partial(self._orders.lifecycle.capture_failed, reason="capture_unsettled"),
            provider,
            request.id,
        )
        return True

    def _count_read(self, request_id: str) -> int:
        with self._orders.store.transaction() as conn:
            return payments.capture_unsettled(conn, request_id)

    def _read_daily(self, request_id: str) -> bool:
        with self._orders.store.transaction() as conn:
            return payments.capture_read_daily(conn, request_id)

    def _reapprovable(self, provider: str) -> bool:
        adapter = self._registry.get(provider)
        return adapter is not None and hasattr(adapter, "capture_request")

    async def _close_page(self, request_id: str, provider: str, provider_ref: str) -> bool:
        """Clears the request's mark when the provider confirms; counts a failed try."""
        try:
            adapter, credential = await asyncio.to_thread(self._connected, provider)
            await adapter.cancel_request(credential, provider_ref)
        except (
            ProviderNotFoundError,
            ProviderError,
            KekMissingError,
            CredentialUnreadableError,
        ) as failed:
            logger.warning("the page of payment request %s was not closed: %s", request_id, failed)
            gone = isinstance(failed, ProviderNotFoundError)
            await asyncio.to_thread(
                self._note_close,
                request_id,
                provider_ref,
                partial(payments.close_failed, provider_gone=gone),
            )
            return False
        await asyncio.to_thread(
            self._note_close, request_id, provider_ref, payments.close_confirmed
        )
        return True

    def _note_close(
        self, request_id: str, provider_ref: str, note: Callable[[Conn, str, str], None]
    ) -> None:
        with self._orders.store.transaction() as conn:
            note(conn, request_id, provider_ref)

    # -- webhooks ---------------------------------------------------------------------

    def offers(self, provider: str) -> bool:
        """Whether ``provider`` is one this build offers, connected or not."""
        return provider in self._registry

    def _connected(self, provider: str) -> tuple[PaymentProvider, Credential]:
        adapter = self._registry.get(provider)
        if adapter is None:
            raise ProviderNotFoundError(provider)
        credential = self._credentials.credential(provider)
        if credential is None:
            raise ProviderNotFoundError(provider)
        return adapter, credential

    async def handle_webhook(
        self,
        provider: str,
        headers: Mapping[str, str],
        body: bytes,
        *,
        after: Callable[[Callable[[], Awaitable[object]]], None] | None = None,
        receipt: WebhookReceipt | None = None,
    ) -> EventOutcome:
        """Check the signature, then record the event. ``BadSignatureError`` leaves
        before any event or money is written (only its category, below);
        ``ProviderError`` is a signed body it cannot read;
        ``ProviderUnavailableError`` is a provider call the reading needed that failed,
        and also leaves before anything is written. A capture after an ``approved`` event
        (#4959) that the provider did not answer raises it too, after the request moved to
        ``pending`` (its audit row written): the capture may have landed, so the request
        stays ``pending`` and the event's row stays, and the provider's retry reads
        ``replayed`` and captures again under the same key. An event that came before one it
        depends on (``EventTooEarlyError``, a late fee within ``FEE_RETRY_WINDOW``) writes
        nothing and answers the same 503, so the provider sends it again; that bounded wait
        is not a failure, so it keeps no category. Every other failure but an unknown
        provider keeps its category on the credential row, and the next success clears it
        (#5684). The success's start is the database's clock (``PaymentCredentials.now``),
        as the failure's stamp is. The pages the event's payment marked are closed by
        a job handed to ``after`` (the route runs it once the answer is sent, so a slow
        provider never delays the reply), or awaited here when there is none. ``receipt``
        is filled in as the delivery is read (#8675).
        """
        began = await asyncio.to_thread(self._credentials.now)
        try:
            outcome, closes = await self._handle_webhook(
                provider, headers, body, receipt or WebhookReceipt()
            )
        except ProviderNotFoundError:
            raise
        except EventTooEarlyError as early:
            raise ProviderUnavailableError(str(early)) from None
        except Exception as failed:
            await self._note_webhook_error(provider, _webhook_error(failed))
            raise
        await asyncio.to_thread(self._credentials.clear_webhook_error, provider, since=began)
        if closes:
            job = partial(self._close_pages, closes)
            if after is None:
                await job()
            else:
                after(job)
        return outcome

    async def _note_webhook_error(self, provider: str, error: WebhookError) -> None:
        """Keep the category; a failure to keep it is logged, never raised over the
        webhook's own failure, so the route still answers for that one."""
        try:
            await asyncio.to_thread(self._credentials.set_webhook_error, provider, error)
        except Exception:
            logger.exception("could not keep the webhook failure of %s (%s)", provider, error)

    async def _handle_webhook(
        self, provider: str, headers: Mapping[str, str], body: bytes, receipt: WebhookReceipt
    ) -> tuple[EventOutcome, list[PaymentRequestView]]:
        adapter, credential = await asyncio.to_thread(self._connected, provider)
        try:
            event = await adapter.parse_webhook(credential, headers, body)
        except BadSignatureError:
            receipt.signature = "invalid"
            raise
        receipt.signature = "valid"
        receipt.event_id = event.event_id
        await asyncio.to_thread(self._credentials.touch_webhook, provider)
        capture = getattr(adapter, "capture_request", None)
        if event.kind == "approved" and capture is None:
            # Only a provider that can capture sends ``approved`` (#4959).
            logger.warning("%s sent an approval but cannot capture; ignored", provider)
            event = event.model_copy(update={"kind": "other"})
        order_id = await asyncio.to_thread(self._order_of, provider, event.provider_ref)
        before = set() if order_id is None else await asyncio.to_thread(self._marked, order_id)
        outcome = await asyncio.to_thread(
            self._orders.lifecycle.record_provider_event, provider, event
        )
        logger.info("payment event from %s (%s): %s", provider, event.kind, outcome)
        if event.kind == "approved" and capture is not None and outcome != "ignored":
            await self._capture(provider, cast(CapturingProvider, adapter), credential, event)
        if order_id is None:
            return outcome, []
        # #5700: the open balance and deposit requests this payment settled
        # (`_close_balance`, `_close_deposit`) are marked; their pages are closed after the
        # reply, as a manual payment's are.
        now = await asyncio.to_thread(self._requests, order_id)
        return outcome, [r for r in now if r.close_pending_at is not None and r.id not in before]

    def _order_of(self, provider: str, provider_ref: str | None) -> str | None:
        if provider_ref is None:
            return None
        with self._orders.store.transaction() as conn:
            found = payments.request_by_ref(conn, provider, provider_ref)
        return None if found is None else found.order_id

    def _marked(self, order_id: str) -> set[str]:
        return {r.id for r in self._requests(order_id) if r.close_pending_at is not None}

    async def _capture(
        self,
        provider: str,
        adapter: CapturingProvider,
        credential: Credential,
        event: ProviderEvent,
    ) -> None:
        """#4959: capture an approval after its ``pending`` committed, with no lock held.
        A replay captures only a request still ``pending`` (the process may have stopped
        before its capture); the event id keys the provider's capture, so one that did
        land is not made twice. A capture the provider refused or declined puts the
        request back to ``failed``. One whose outcome is unknown (no answer, a timeout)
        leaves it ``pending``, so a cancel or a manual payment on it is refused until the
        provider's capture event or its retried approval settles it. Only the approval
        that moved the request to ``pending`` last (its event recorded, not ``ignored``, and
        named on that audit row) captures, and never on an order that has ended or is a
        cart since."""
        assert event.provider_ref is not None

        def pending() -> PaymentRequestView | None:
            with self._orders.store.transaction() as conn:
                found = payments.request_by_ref(conn, provider, event.provider_ref or "")
                if found is None or found.status != "pending":
                    return None
                if payments.event_outcome(conn, provider, event.event_id) != "recorded":
                    return None
                order = self._orders.store.order(found.order_id, conn=conn)
                if order is None or order.status in ENDED or order.unsubmitted:
                    return None
                return found

        found = await asyncio.to_thread(pending)
        if found is None:
            return
        if not await asyncio.to_thread(
            self._orders.lifecycle.approval_pending, found.id, event.event_id
        ):
            return

        def failed() -> Awaitable[None]:
            return asyncio.to_thread(self._orders.lifecycle.capture_failed, provider, found.id)

        try:
            captured = await self._captured(
                adapter, provider, credential, event.provider_ref, event.event_id, found.id
            )
        except ProviderUnavailableError:
            raise
        except ProviderError as refused:
            logger.warning("payment request %s was not captured: %s", found.id, refused)
            await failed()
            return
        if captured == "declined":
            logger.info("%s declined the capture of payment request %s", provider, found.id)
            await failed()

    async def _captured(
        self,
        adapter: CapturingProvider,
        provider: str,
        credential: Credential,
        provider_ref: str,
        key: str,
        request_id: str,
    ) -> CaptureOutcome:
        """#8685: ``capture_request``, and each answer the provider gave it kept, sealed,
        whatever it was; the details it names go on the request and its payment. Keeping
        them never changes the capture's outcome."""
        answers: list[ProviderAnswer] = []
        outcome = "no_answer"
        try:
            captured = await adapter.capture_request(credential, provider_ref, key, answers=answers)
            outcome = captured
            return captured
        except ProviderUnavailableError:
            outcome = "unavailable"
            raise
        except ProviderError:
            outcome = "refused"
            raise
        finally:
            await self._answered(provider, request_id, answers, outcome)

    async def _answered(
        self, provider: str, request_id: str, answers: list[ProviderAnswer], outcome: str
    ) -> None:
        for answer in answers:
            said = outcome if answer.status is not None else "no_answer"
            if self._keep_answer is not None:
                await self._keep_answer(provider, request_id, answer, said)
            if answer.details is None:
                continue
            found = answer.details.model_dump_json(exclude_none=True)
            try:
                await asyncio.to_thread(self._add_details, request_id, found)
            except Exception:
                logger.exception(
                    "payment request %s: its capture's details were not kept", request_id
                )

    def _add_details(self, request_id: str, details: str) -> None:
        """Under the order's lock, taken first as the lifecycle takes it, so this write and
        the lifecycle's of the payment never wait on each other's rows."""
        with self._orders.store.transaction() as conn:
            found = conn.execute(
                "SELECT order_id FROM payment_requests WHERE id = %s", (request_id,)
            ).fetchone()
            if found is None:
                return
            self._orders.store.lock_order(conn, found["order_id"])
            payment_id = payments.add_request_details(conn, request_id, details)
            if payment_id is not None:
                self._orders.store.add_details(
                    conn, payment_id, PaymentDetails.model_validate_json(details)
                )

    # -- the shop's accounts ----------------------------------------------------------

    async def connect(
        self, provider: str, body: ProviderConnect, *, shop_currency: str
    ) -> ProviderStatus:
        """Check the fields, refuse without a KEK, let the provider verify the account,
        refuse an account in another currency than ``shop_currency`` (the shop's
        ``orders_currency``, #5666), then seal and store it."""
        adapter = self._registry.get(provider)
        if adapter is None:
            raise ProviderNotFoundError(provider)
        defaults = {
            f.name: f.default
            for f in adapter.fields
            if f.default is not None and f.name not in body.settings
        }
        if defaults:
            body = body.model_copy(update={"settings": {**body.settings, **defaults}})
        for part, given in (("settings", body.settings), ("secrets", body.secrets)):
            declared = {f.name for f in adapter.fields if f.secret == (part == "secrets")}
            if extra := sorted(set(given) - declared):
                raise FieldError((part, extra[0]), f"{provider} takes no {part} field {extra[0]!r}")
            if missing := sorted(declared - set(given)):
                raise FieldError(
                    (part, missing[0]), f"{provider} needs the {part} field {missing[0]!r}"
                )
        for field in adapter.fields:
            value = body.settings.get(field.name)
            if field.choices is not None and value not in field.choices:
                raise FieldError(
                    ("settings", field.name),
                    f"{provider}'s {field.name} is one of {', '.join(field.choices)}",
                )
        if venmo := venmo_setting_error(provider, body.settings, self._storefront_url()):
            raise FieldError(("settings", "venmo"), venmo)
        if not self._credentials.can_seal:
            raise KekMissingError()
        verified = await adapter.verify(
            Credential(settings=dict(body.settings), secrets=dict(body.secrets))
        )
        if adapter.reports_currency and verified.currency is None:
            raise CurrencyUnknownError(provider)
        if verified.currency is not None and verified.currency != shop_currency:
            raise CurrencyMismatchError(provider, verified.currency, shop_currency)
        account_label = verified.account_label
        await asyncio.to_thread(
            lambda: self._credentials.connect(
                provider,
                settings=body.settings,
                secrets=body.secrets,
                account_label=account_label,
                currency=verified.currency,
            )
        )
        logger.info("payment provider %s connected", provider)
        found = await asyncio.to_thread(self.statuses)
        return next(s for s in found if s.id == provider)

    def disconnect(self, provider: str) -> None:
        """``ProviderBusyError`` while an open request names it."""
        if not self._credentials.disconnect(provider):
            raise ProviderNotFoundError(provider)
        logger.info("payment provider %s disconnected", provider)

    def set_default(self, provider: str) -> None:
        if provider not in self._registry:
            raise ProviderNotFoundError(provider)
        try:
            self._credentials.set_default(provider)
        except ProviderNotConnectedError:
            raise ProviderNotFoundError(provider) from None

    async def webhook_check(self, provider: str) -> WebhookCheck:
        """#8676: the webhook URL ScadBuddy expects ``provider`` to send to, and, for a
        provider that can tell it (PayPal), the URL it holds for the connected account's
        webhook. ``ProviderNotFoundError`` for a provider not offered or not connected."""
        adapter = self._registry.get(provider)
        if adapter is None:
            raise ProviderNotFoundError(provider)
        public = self._storefront_url() or self._public_url()
        expected = f"{public.rstrip('/')}{WEBHOOK_PATH}{provider}" if public else None
        reader = getattr(adapter, "registered_webhook_url", None)
        try:
            _, credential = await asyncio.to_thread(self._connected, provider)
            if reader is None:
                return WebhookCheck(
                    expected_url=expected, registered_url=None, checked=False, matches=None
                )
            registered = await reader(credential)
        except (ProviderError, KekMissingError, CredentialUnreadableError) as failed:
            # Each message names the provider or the provider's own safe text only.
            return WebhookCheck(
                expected_url=expected,
                registered_url=None,
                checked=False,
                matches=None,
                error=str(failed),
            )
        return WebhookCheck(
            expected_url=expected,
            registered_url=registered,
            checked=True,
            matches=None if expected is None or registered is None else expected == registered,
        )

    def statuses(self) -> list[ProviderStatus]:
        """Every provider offered, then any connected one no longer offered (so the
        shop can still disconnect it)."""
        rows = {row.provider: row for row in self._credentials.rows()}
        found: list[ProviderStatus] = []
        for provider_id in [*self._registry, *(p for p in rows if p not in self._registry)]:
            adapter = self._registry.get(provider_id)
            row = rows.get(provider_id)
            found.append(
                ProviderStatus(
                    id=provider_id,
                    label=provider_id if adapter is None else adapter.label,
                    fields=[] if adapter is None else list(adapter.fields),
                    connected=row is not None,
                    account_label=None if row is None else row.account_label,
                    is_default=row is not None and row.is_default,
                    connected_at=None if row is None else row.connected_at,
                    last_webhook_at=None if row is None else row.last_webhook_at,
                    last_webhook_error=None if row is None else row.last_webhook_error,
                    last_webhook_error_at=None if row is None else row.last_webhook_error_at,
                    currency=None if row is None else row.currency,
                    reapprovable=self._reapprovable(provider_id),
                    reports_currency=adapter is not None and adapter.reports_currency,
                )
            )
        return found
