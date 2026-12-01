"""`POST /api/v1/payments/webhooks/{provider}` (#4957): a provider tells ScadBuddy that a
request was paid, refunded or expired, that a payment is pending or failed, or what its fee
was (#4958). It is the one back-office route the public
reaches (``auth/routes.py`` ``PUBLIC_ENDPOINTS``): the provider's signature is its only
credential. The route reads the raw body itself, as the signature covers those exact
bytes; a body above ``MAX_WEBHOOK_BYTES`` is 413 before anything parses it. A bad
signature is 400 and records no event or money (only its category on the credential row,
#5684); a provider call the reading needed that failed is 503 and records no event or
money either. Neither the body nor the headers are logged.

#8675: every delivery to a provider ScadBuddy offers is kept, whatever the answer (a 413, a
bad signature and a 503 too), its exact body and every header sealed under the KEK
(`payments/deliveries.py`), after the answer is known and before it is sent; keeping it
never changes the answer. A person reads one back with
``GET /payments/webhook-deliveries/{id}`` and ``…/body``.

No ``from __future__ import annotations``: FastAPI reads the dependency annotations at
runtime (``api/components.py``).
"""

import asyncio
import json
import logging
import re
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, BackgroundTasks, Query, Request, Response, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, JsonValue

from scadbuddy.api.payments import PROBLEMS, not_found
from scadbuddy.core.authorship import by_a_person, current_author
from scadbuddy.core.problems import ApiError
from scadbuddy.payments.component import PaymentsDep
from scadbuddy.payments.credentials import CredentialUnreadableError, KekMissingError
from scadbuddy.payments.deliveries import (
    JSON_DEPTH_MAX,
    Delivery,
    DeliveryAnswer,
    DeliveryNotFoundError,
    KeptAnswer,
    OpenedDelivery,
    PayloadUnavailableError,
    masked_headers,
    masked_json,
    masked_text,
)
from scadbuddy.payments.provider import (
    BadSignatureError,
    ProviderError,
    ProviderUnavailableError,
)
from scadbuddy.payments.service import ProviderNotFoundError, WebhookAnswer, WebhookReceipt

logger = logging.getLogger(__name__)

#: A provider's event is a few KiB; this is far above any of them.
MAX_WEBHOOK_BYTES = 256 * 1024

router = APIRouter(prefix="/payments", tags=["payments"])


def _too_large() -> ApiError:
    return ApiError(
        status.HTTP_413_CONTENT_TOO_LARGE,
        f"a webhook body is at most {MAX_WEBHOOK_BYTES} bytes",
    )


async def read_body(request: Request) -> bytes:
    """The raw body, read no further than the limit."""
    declared = request.headers.get("content-length")
    if declared is not None and declared.isdigit() and int(declared) > MAX_WEBHOOK_BYTES:
        raise _too_large()
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_WEBHOOK_BYTES:
            raise _too_large()
    return bytes(body)


@router.post(
    "/webhooks/{provider}",
    response_model=WebhookAnswer,
    summary="A payment provider's signed event",
    description=(
        "Public: the provider's signature is the credential. 400 for a bad signature"
        " (no event or money is recorded), 404 for a provider not connected, 413 above 256 KiB,"
        " 503 when the stored credential cannot be opened, and 503 `provider_unavailable`"
        " when reading the event needed the provider's API and that call failed (no event"
        " or money is recorded, so the provider sends it again). A replayed event answers"
        " `replayed` and records nothing more."
    ),
)
async def receive_webhook(
    provider: str, request: Request, payments: PaymentsDep, later: BackgroundTasks
) -> WebhookAnswer:
    # Taken once the body is read whole, before its handling, so a capture the handling
    # makes sorts after it, and a slow body cannot date its row back past the hourly cap
    # on unverified deliveries (`deliveries.UNVERIFIED_PER_HOUR`).
    arrived: datetime | None = None
    raw = [(name.decode("latin-1"), value.decode("latin-1")) for name, value in request.headers.raw]
    receipt = WebhookReceipt()
    body: bytes | None = None

    async def keep(answer_status: int, answer: str) -> None:
        if _PROVIDER.fullmatch(provider) is None or not payments.service.offers(provider):
            # A name no provider has is not kept: it would be the caller's own text.
            return
        await payments.deliveries.keep(
            provider,
            raw,
            body,
            DeliveryAnswer(
                status=answer_status,
                answer=answer,
                signature=receipt.signature,
                event_id=receipt.event_id,
            ),
            received_at=arrived,
        )

    try:
        body = await read_body(request)
        arrived = datetime.now(UTC)
        answer = await _answer(provider, request, payments, later, body, receipt)
    except ApiError as refused:
        await keep(refused.status, _problem_name(refused.type))
        raise
    except Exception:
        await keep(status.HTTP_500_INTERNAL_SERVER_ERROR, "internal")
        raise
    await keep(status.HTTP_200_OK, answer.outcome)
    return answer


_PROVIDER = re.compile(r"^[a-z][a-z0-9_]{0,39}$")
_PROBLEM_NAME = re.compile(r"[a-z][a-z0-9_]{0,63}")


def _problem_name(type_: str) -> str:
    """The last part of a problem's type (``bad_signature``), or the status's class."""
    name = type_.rsplit("/", 1)[-1]
    return name if _PROBLEM_NAME.fullmatch(name) else "refused"


async def _answer(
    provider: str,
    request: Request,
    payments: PaymentsDep,
    later: BackgroundTasks,
    body: bytes,
    receipt: WebhookReceipt,
) -> WebhookAnswer:
    headers = {name.lower(): value for name, value in request.headers.items()}
    try:
        # #5700: the pages the payment marked are closed once the answer is sent.
        outcome = await payments.service.handle_webhook(
            provider, headers, body, after=later.add_task, receipt=receipt
        )
    except ProviderNotFoundError as error:
        raise not_found(error) from None
    except BadSignatureError:
        raise ApiError(
            status.HTTP_400_BAD_REQUEST,
            "the webhook signature does not match",
            type_=PROBLEMS + "bad_signature",
        ) from None
    except ProviderError as error:
        raise ApiError(
            status.HTTP_400_BAD_REQUEST, str(error), type_=PROBLEMS + "malformed_event"
        ) from None
    except ProviderUnavailableError as error:
        # #4958: nothing was recorded; the provider sends the event again.
        logger.warning("a webhook from %s was not read: %s", provider, error)
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            str(error),
            type_=PROBLEMS + "provider_unavailable",
        ) from None
    except (CredentialUnreadableError, KekMissingError) as error:
        # The caller is anyone: the real reason goes to the log, a fixed text to them.
        logger.warning("a webhook from %s was not read: %s", provider, error)
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "the provider's credential is unavailable",
            type_=PROBLEMS + "credential_unreadable",
        ) from None
    return WebhookAnswer(outcome=outcome)


# -- the kept deliveries (#8675) ---------------------------------------------------------

#: The most deliveries one list answers.
LIST_MAX = 200
_NO_STORE = {"Cache-Control": "no-store"}


async def _may_read(payments: PaymentsDep) -> None:
    """Who may read the kept deliveries, whatever the auth mode: a person's own session,
    and an agent's too when the setting ``payment_webhook_readers`` (a person's to change)
    is ``people_and_agents``. A service credential, or a delegated session with no agent
    author, never may. 403 ``person_only`` otherwise."""
    if by_a_person():
        return
    stored = await asyncio.to_thread(payments.core.settings_store.load)
    if stored.payment_webhook_readers == "people_and_agents" and current_author() is not None:
        return
    raise ApiError(
        status.HTTP_403_FORBIDDEN,
        "Only a person reads payment webhook deliveries; a person may let agents read them"
        " with the setting payment_webhook_readers.",
        type_=PROBLEMS + "person_only",
    )


class DeliveryDetail(Delivery):
    """A delivery with its headers as they came, in order and with repeats. The body is
    ``…/body``, as its own bytes."""

    headers: list[tuple[str, str]]


@router.get(
    "/webhook-deliveries",
    response_model=list[Delivery],
    summary="The payment webhook deliveries kept, newest first",
    description=(
        "A person's route (#8675; agents too when `payment_webhook_readers` is"
        " `people_and_agents`, else 403 `person_only`). Each delivery's provider, time,"
        " body length, signature"
        " verdict, ScadBuddy's answer and its `payment_events` row; never a body or a header."
        " `before` pages by `received_at`. Rows older than the setting"
        " `payment_webhook_retention_days` (30 by default) are deleted."
    ),
)
async def list_deliveries(
    payments: PaymentsDep,
    provider: Annotated[str | None, Query(pattern=r"^[a-z][a-z0-9_]{0,39}$")] = None,
    before: datetime | None = None,
    limit: Annotated[int, Query(ge=1, le=LIST_MAX)] = 50,
) -> list[Delivery]:
    await _may_read(payments)
    return await asyncio.to_thread(
        payments.deliveries.list, provider=provider, before=before, limit=limit
    )


@router.get(
    "/webhook-deliveries/{delivery_id}",
    response_model=DeliveryDetail,
    summary="One payment webhook delivery, its headers opened",
    description=(
        "A person's route, as the list is (#8675): the delivery and every request header as"
        " it came, opened"
        " with the KEK. 404 for no such delivery; 409 `delivery_payload_unavailable` (with"
        " its `reason`) when its payload was not kept or cannot be opened here."
    ),
)
async def get_delivery(delivery_id: str, payments: PaymentsDep) -> JSONResponse:
    opened = await _opened(payments, delivery_id)
    detail = DeliveryDetail(**opened.delivery.model_dump(), headers=opened.headers)
    return JSONResponse(detail.model_dump(mode="json"), headers=_NO_STORE)


@router.get(
    "/webhook-deliveries/{delivery_id}/body",
    response_class=Response,
    summary="One payment webhook delivery's exact body",
    description=(
        "A person's route, as the list is (#8675): the body's bytes exactly as the provider"
        " sent them, as"
        " `application/octet-stream`, so it can be inspected or replayed. Refused as"
        " `GET …/webhook-deliveries/{id}` is."
    ),
    responses={status.HTTP_200_OK: {"content": {"application/octet-stream": {}}}},
)
async def get_delivery_body(delivery_id: str, payments: PaymentsDep) -> Response:
    opened = await _opened(payments, delivery_id)
    return Response(
        opened.body,
        media_type="application/octet-stream",
        headers={
            **_NO_STORE,
            "Content-Disposition": f'attachment; filename="webhook-{opened.delivery.id}.bin"',
        },
    )


async def _opened(payments: PaymentsDep, delivery_id: str) -> OpenedDelivery:
    await _may_read(payments)
    try:
        return await payments.deliveries.open(delivery_id)
    except DeliveryNotFoundError:
        raise ApiError(
            status.HTTP_404_NOT_FOUND,
            f"no webhook delivery {delivery_id}",
            type_=PROBLEMS + "delivery_not_found",
        ) from None
    except PayloadUnavailableError as error:
        raise ApiError(
            status.HTTP_409_CONFLICT,
            str(error),
            type_=PROBLEMS + "delivery_payload_unavailable",
            reason=error.reason,
        ) from None


# -- the payloads behind one order payment (#8685) ---------------------------------------

#: The longest body a payload shows as text when it is not JSON.
BODY_TEXT_MAX = 64 * 1024


class ProviderPayload(BaseModel):
    """One provider payload behind an order payment, opened for a person to read: a capture
    answer (``capture``) or a webhook delivery (``webhook``). Headers and the body's JSON
    keys that name a credential or a signature are masked (`deliveries.SECRET_NAME`)."""

    source: Literal["capture", "webhook"]
    id: str
    provider: str
    at: datetime
    #: The provider's HTTP status for a capture answer; ScadBuddy's own answer to a
    #: webhook delivery. None when the provider never answered.
    status: int | None
    #: What ScadBuddy made of it: an event's outcome, a problem's name, ``captured``.
    answer: str
    #: A delivery's signature verdict; None for a capture answer.
    signature: str | None = None
    event_id: str | None = None
    headers: list[tuple[str, str]] = []
    #: The body as JSON, masked; None when it is not JSON, cannot be parsed, or is not kept.
    body: JsonValue = None
    #: The body as text when it is not JSON, its secret-named pairs masked, at most
    #: `BODY_TEXT_MAX` characters.
    body_text: str | None = None
    #: Why the payload cannot be shown (`PayloadUnavailableError`'s reason, or `too_deep` for
    #: a body too deep to parse); None when it is.
    unavailable: str | None = None


def _shown(headers: list[tuple[str, str]], body: bytes) -> dict[str, object]:
    """The headers masked, and the body as masked JSON (`masked_json`). A body that is not
    JSON is shown as text, cut to `BODY_TEXT_MAX` before its secret-named pairs are masked
    (`masked_text`), so the masking reads a bounded text. A body that nests
    too deep for the parser (its `RecursionError`) is JSON that cannot be masked, so it is
    not shown: `unavailable` is `too_deep`."""
    shown = masked_headers(headers)
    try:
        parsed = json.loads(body)
    except RecursionError:
        return {"headers": shown, "unavailable": "too_deep"}
    except ValueError:
        return {
            "headers": shown,
            "body_text": masked_text(body.decode("utf-8", "replace")[:BODY_TEXT_MAX])[
                :BODY_TEXT_MAX
            ],
        }
    return {"headers": shown, "body": masked_json(parsed)}


async def _answer_payload(payments: PaymentsDep, kept: KeptAnswer) -> ProviderPayload:
    base = ProviderPayload(
        source="capture",
        id=kept.id,
        provider=kept.provider,
        at=kept.answered_at,
        status=kept.answer_status,
        answer=kept.answer,
    )
    try:
        opened = await payments.deliveries.open_answer(kept.id)
    except PayloadUnavailableError as error:
        return base.model_copy(update={"unavailable": error.reason})
    except DeliveryNotFoundError:
        return base.model_copy(update={"unavailable": "gone"})
    return base.model_copy(update=_shown(opened.headers, opened.body))


async def _delivery_payload(payments: PaymentsDep, kept: Delivery) -> ProviderPayload:
    base = ProviderPayload(
        source="webhook",
        id=kept.id,
        provider=kept.provider,
        at=kept.received_at,
        status=kept.answer_status,
        answer=kept.answer,
        signature=kept.signature,
        event_id=kept.event_id,
    )
    try:
        opened = await payments.deliveries.open(kept.id)
    except PayloadUnavailableError as error:
        return base.model_copy(update={"unavailable": error.reason})
    except DeliveryNotFoundError:
        return base.model_copy(update={"unavailable": "gone"})
    return base.model_copy(update=_shown(opened.headers, opened.body))


@router.get(
    "/order-payments/{payment_id}/payloads",
    response_model=list[ProviderPayload],
    summary="The provider payloads behind one order payment, opened and masked",
    description=(
        "A person's route, as the webhook deliveries' are (#8685; agents too when"
        " `payment_webhook_readers` is `people_and_agents`, else 403 `person_only`): the"
        " provider's answers to the captures made for the payment's request, and the webhook"
        " deliveries whose event names its request or the payment, oldest first, each with"
        " its headers and its body as JSON (or as text, when it is not JSON), opened"
        f" with the KEK. Headers and JSON keys that name a credential or a signature are"
        f" masked; an object or array deeper than {JSON_DEPTH_MAX} levels is replaced, and a"
        " body too deep to parse is listed with `unavailable` `too_deep`. A payload not kept, or"
        " past `payment_webhook_retention_days`, is listed with `unavailable` or not at all."
        " 404 `payment_not_found` for no such payment."
    ),
)
async def payment_payloads(payment_id: str, payments: PaymentsDep) -> JSONResponse:
    await _may_read(payments)
    found = await asyncio.to_thread(payments.deliveries.for_payment, payment_id)
    if found is None:
        raise ApiError(
            status.HTTP_404_NOT_FOUND,
            f"no order payment {payment_id}",
            type_=PROBLEMS + "payment_not_found",
        )
    answers, deliveries = found
    shown = [await _answer_payload(payments, a) for a in answers] + [
        await _delivery_payload(payments, d) for d in deliveries
    ]
    shown.sort(key=lambda p: p.at)
    return JSONResponse([p.model_dump(mode="json") for p in shown], headers=_NO_STORE)
