"""The event kinds flow triggers fire on (#10449, spec 2026-12-14 §3.2)."""

from __future__ import annotations

from typing import get_args

from scadbuddy.core.event_kinds import EventKindSpec, RowFacts, row_event
from scadbuddy.orders.models import ItemStatus, OrderStatus
from scadbuddy.printers.lan_models import BlockReason

_TEMPLATE = {"template": "slug"}
_BLOCK_REASONS = {"reason": frozenset(get_args(BlockReason))}
_PRINTER_OR_TEMPLATE = {"printer": "printer", "template": "slug"}


class FlowTriggerFacts(RowFacts):
    flow_trigger_id: str
    #: The flow version it starts.
    definition_id: str


EVENT_KINDS: list[EventKindSpec] = [
    row_event(
        "flow_trigger.changed",
        "When a flow's trigger changes",
        FlowTriggerFacts,
        area="Flows",
        about="A trigger of a flow was made, edited, paused, resumed or deleted, by a person or by"
        " ScadBuddy.",
    ),
    EventKindSpec(
        "render.finished",
        "When a render finishes",
        None,
        _TEMPLATE,
        area="Models and renders",
        about="A model's render ended well and its files are ready.",
        built_facts=("slug", "job_id"),
    ),
    EventKindSpec(
        "model.changed",
        "When a model changes",
        None,
        _TEMPLATE,
        area="Models and renders",
        about="A new version of a model was saved.",
        built_facts=("slug", "commit"),
    ),
    EventKindSpec(
        "print.finished",
        "When a print finishes",
        None,
        _TEMPLATE,
        area="Prints",
        about="A print that ScadBuddy started ended well.",
        built_facts=("slug", "run_id", "output_id", "printer"),
    ),
    EventKindSpec(
        "print.failed",
        "When a print fails",
        None,
        _TEMPLATE,
        area="Prints",
        about="A print that ScadBuddy started failed. A cancelled print is not a failure.",
        built_facts=("slug", "run_id", "output_id", "printer"),
    ),
    EventKindSpec(
        "order.changed",
        "When an order's status changes",
        None,
        {"order": "order_id"},
        {"status": frozenset(get_args(OrderStatus))},
        area="Orders and customers",
        about="An order moved to another status.",
        built_facts=("order_id", "status", "customer_id"),
    ),
    EventKindSpec(
        "order_item.changed",
        "When a line item's status changes",
        None,
        {"order": "order_id", "order_item": "item_id"},
        {"status": frozenset(get_args(ItemStatus))},
        area="Orders and customers",
        about="A line item of an order moved to another status, or a print attempt was recorded.",
        built_facts=("order_id", "item_id", "status", "attempt"),
    ),
    EventKindSpec(
        "print.blocked",
        "When a print is blocked",
        None,
        _PRINTER_OR_TEMPLATE,
        _BLOCK_REASONS,
        area="Prints",
        about="A print began to wait for something, such as a clear plate or a spool.",
        built_facts=(
            "run_id",
            "block_id",
            "slug",
            "printer",
            "printer_name",
            "reason",
            "detail",
            "waiting",
            "spools",
            "since",
        ),
    ),
    EventKindSpec(
        "print.unblocked",
        "When a print is unblocked",
        None,
        _PRINTER_OR_TEMPLATE,
        _BLOCK_REASONS,
        area="Prints",
        about="What a print waited for was settled.",
        built_facts=("run_id", "block_id", "slug", "printer", "reason", "how"),
    ),
]
