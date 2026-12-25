"""The event kinds that the payment providers and the bank link publish (#11619;
`migrations/*_access_events.sql`): that something about them changed, never an account."""

from __future__ import annotations

from scadbuddy.core.event_kinds import Area, EventKindSpec, RowFacts, row_event

_AREA: Area = "Orders and customers"


class PaymentProviderFacts(RowFacts):
    #: The provider's name, such as `stripe`.
    payment_provider_id: str


class BankLinkFacts(RowFacts):
    bank_link_id: str


EVENT_KINDS: list[EventKindSpec] = [
    row_event(
        "payment_provider.changed",
        "When a payment provider changes",
        PaymentProviderFacts,
        area=_AREA,
        about="A payment provider was connected, set up another way or removed, or its calls"
        " began or stopped failing: `changed` names `last_webhook_error`.",
    ),
    row_event(
        "bank_link.changed",
        "When the bank link changes",
        BankLinkFacts,
        area=_AREA,
        about="The shop's bank account was linked or removed, its sync began or stopped failing"
        " (`sync_error`), or the bank asks for a new sign-in (`login_required_at`).",
    ),
]
