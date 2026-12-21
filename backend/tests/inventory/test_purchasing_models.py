"""The invoice line models' owed units (#8778 Ruling D7): Python's checks of a line's input
and its read of Go's answer."""

from __future__ import annotations

import json
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from scadbuddy.inventory.purchasing_models import (
    InventoryInvoice,
    InvoiceLineInput,
    LineKindInput,
    ReceiveOwedInput,
)

ANSWERS = (
    Path(__file__).parents[3]
    / "tools/go/core/internal/inventory/activities/testdata/answers/purchasing"
)


def _line(**fields: Any) -> dict[str, Any]:
    return {"description": "Drill bit", "quantity": 3, "unit_price": "10", **fields}


def test_received_zero_needs_owed() -> None:
    with pytest.raises(ValidationError, match="received_units is 0 only when owed_units"):
        InvoiceLineInput.model_validate(_line(received_units="0"))
    with pytest.raises(ValidationError, match="received_units is 0 only when owed_units"):
        InvoiceLineInput.model_validate(_line(received_units="0", owed_units="0"))
    taken = InvoiceLineInput.model_validate(_line(received_units="0", owed_units="3"))
    assert (taken.received_units, taken.owed_units) == (Decimal(0), Decimal(3))
    with pytest.raises(ValidationError):
        InvoiceLineInput.model_validate(_line(received_units="1", owed_units="-1"))


def test_owed_units_round_trips_from_go() -> None:
    recorded = json.loads((ANSWERS / "InvoiceLinesReplace.json").read_text(encoding="utf-8"))
    recorded["lines"][0]["owed_units"] = "2"
    recorded["lines"][0]["received_units"] = "98"
    model = InventoryInvoice.model_validate(recorded)
    assert model.lines[0].owed_units == Decimal(2)
    assert model.model_dump(mode="json", by_alias=True) == recorded


def test_an_answer_stored_before_owed_units_reads_them_as_zero() -> None:
    # An Idempotency-Key answer stored before #8778 has no `owed_units`; `forward` validates it.
    recorded = json.loads((ANSWERS / "InvoiceLinesReplace.json").read_text(encoding="utf-8"))
    for line in recorded["lines"]:
        line.pop("owed_units", None)
    model = InventoryInvoice.model_validate(recorded)
    assert [line.owed_units for line in model.lines] == [Decimal(0)] * len(model.lines)


def test_a_receive_of_owed_units_takes_units_above_zero() -> None:
    assert ReceiveOwedInput.model_validate({"units": "2"}).units == Decimal(2)
    for units in ("0", "-1", "0.0000001"):
        with pytest.raises(ValidationError):
            ReceiveOwedInput.model_validate({"units": units})
    with pytest.raises(ValidationError):
        ReceiveOwedInput.model_validate({"units": "1", "extra": True})


def test_a_personal_line_reads_and_is_sent() -> None:
    """#9290: a draft line may be `personal`, and Go's answer with one reads."""
    assert InvoiceLineInput.model_validate(_line(kind="personal")).kind == "personal"
    recorded = json.loads((ANSWERS / "InvoiceLinesReplace.json").read_text(encoding="utf-8"))
    recorded["lines"][0]["kind"] = "personal"
    model = InventoryInvoice.model_validate(recorded)
    assert model.lines[0].kind == "personal"


def test_a_line_kind_change_is_personal_or_expense() -> None:
    assert LineKindInput.model_validate({"kind": "personal"}).kind == "personal"
    assert LineKindInput.model_validate({"kind": "expense"}).kind == "expense"
    for kind in ("stock", "asset", ""):
        with pytest.raises(ValidationError):
            LineKindInput.model_validate({"kind": kind})
    with pytest.raises(ValidationError):
        LineKindInput.model_validate({"kind": "personal", "extra": True})
