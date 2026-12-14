"""The event kinds flow triggers fire on (#10449, spec 2026-12-14 §3.2)."""

from __future__ import annotations

from typing import get_args

from scadbuddy.core.event_kinds import EventKindSpec
from scadbuddy.orders.models import ItemStatus, OrderStatus
from scadbuddy.printers.lan_models import BlockReason

_TEMPLATE = {"template": "slug"}
_BLOCK_REASONS = {"reason": frozenset(get_args(BlockReason))}
_PRINTER_OR_TEMPLATE = {"printer": "printer", "template": "slug"}

EVENT_KINDS: list[EventKindSpec] = [
    EventKindSpec("render.finished", "When a render finishes", None, _TEMPLATE),
    EventKindSpec("model.changed", "When a model changes", None, _TEMPLATE),
    EventKindSpec("print.finished", "When a print finishes", None, _TEMPLATE),
    EventKindSpec("print.failed", "When a print fails", None, _TEMPLATE),
    EventKindSpec(
        "order.changed",
        "When an order's status changes",
        None,
        {"order": "order_id"},
        {"status": frozenset(get_args(OrderStatus))},
    ),
    EventKindSpec(
        "order_item.changed",
        "When a line item's status changes",
        None,
        {"order": "order_id", "order_item": "item_id"},
        {"status": frozenset(get_args(ItemStatus))},
    ),
    EventKindSpec(
        "print.blocked",
        "When a print is blocked",
        None,
        _PRINTER_OR_TEMPLATE,
        _BLOCK_REASONS,
    ),
    EventKindSpec(
        "print.unblocked",
        "When a print is unblocked",
        None,
        _PRINTER_OR_TEMPLATE,
        _BLOCK_REASONS,
    ),
]
