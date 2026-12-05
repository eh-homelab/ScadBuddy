"""What one unit of an invoice line cost (#6266, epic #6260).

On `Decimal`, never float, with four decimal places rounded half up, to match the
``numeric(12,4)`` money columns. The invoice's tax, shipping and per-kg arithmetic is Go's
(`tools/go/core/internal/inventory/money`, `internal/costing`); `unit_cost` stays here
until the spool page reads its cost from Go too (#9301).
"""

from __future__ import annotations

from decimal import ROUND_HALF_UP, Decimal

_UNIT = Decimal("0.0001")


def unit_cost(allocated_cost: Decimal, quantity: Decimal | int) -> Decimal:
    """What one unit of a line cost: its ``allocated_cost`` over ``quantity``, the units
    received plus the units owed (K3 ruling 4, #8778)."""
    return (allocated_cost / quantity).quantize(_UNIT, rounding=ROUND_HALF_UP)
