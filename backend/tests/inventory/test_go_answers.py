"""Go's recorded answers fit the public models (#6949 K1, R-K1-21): each file Go's
`TestTheAnswersMatchTheirGoldenFiles` writes validates with its pydantic model, and the
model writes it back unchanged. Go's `inventory_operation.changed` notice decodes as
Python's event. Go's read of a failed operation fits Python's Operation."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import BaseModel, ValidationError

from scadbuddy.api.inventory import ItemList, KindList, KindSchema
from scadbuddy.api.inventory_stock import LotList, MoveList, UnitList
from scadbuddy.core.events import InventoryOperationEvent, decode_event
from scadbuddy.core.problems import ApiError
from scadbuddy.entities.problems import bad_property_value, missing_required
from scadbuddy.entities.properties import MissingRequiredProperties
from scadbuddy.filament.purchasing_models import FileRef, Supplier
from scadbuddy.inventory.models import (
    BreakDown,
    Item,
    ItemKind,
    KindInput,
    Lot,
    Moved,
    MoveInResult,
    MoveKindList,
    MoveOutResult,
    Offer,
    OfferPricePoint,
    RecostResult,
    StockMoveKind,
    Unit,
)
from scadbuddy.inventory.problems import PROBLEMS as INVENTORY_PROBLEMS
from scadbuddy.inventory.purchasing_models import (
    CandidateList,
    CostPerUnit,
    InventoryInvoice,
    InventoryInvoiceAmended,
    InventoryPurchasingMetrics,
    InventoryShoppingItem,
    InvoiceConfirmed,
    InvoiceList,
    ItemPriceList,
    LineLinkList,
    OfferList,
    PriceList,
    PriceSheet,
    ShoppingCleared,
    ShoppingList,
    SupplierLinked,
    SupplierList,
    SupplierStatsList,
)
from scadbuddy.operations.store import Operation

ROOT = Path(__file__).resolve().parents[3]
ANSWERS = ROOT / "tools/go/core/internal/inventory/activities/testdata/answers"
NOTICE = ROOT / "tools/go/core/internal/publish/testdata/inventory_operation_changed.json"
OPERATION = ROOT / "tools/go/core/internal/inventory/store/testdata/operation_failed.json"

#: Each recorded answer's public model: the activity's, or the read family's.
MODELS: dict[str, type[BaseModel]] = {
    "BreakDown": BreakDown,
    "Count": MoveList,
    "GiveBack": MoveList,
    "ItemArchive": Item,
    "ItemCreate": Item,
    "ItemKindChange": Item,
    "Item": Item,
    "ItemKind": ItemKind,
    "ItemList": ItemList,
    "ItemRestore": Item,
    "ItemUpdate": Item,
    "KindArchive": ItemKind,
    "KindCreate": ItemKind,
    "KindList": KindList,
    "KindRestore": ItemKind,
    "KindSchema": KindSchema,
    "KindUpdate": ItemKind,
    "LotAdjust": Lot,
    "Lot": Lot,
    "LotList": LotList,
    "LotUpdate": Lot,
    "MoveList": MoveList,
    "ReceiveLot": Lot,
    "ReceiveUnits": UnitList,
    "ReceiveTerm": UnitList,
    "Recost": RecostResult,
    "RecostResult": RecostResult,
    "Repoint": Moved,
    "Take": MoveList,
    "Unit": Unit,
    "UnitList": UnitList,
    "UnitStatus": Unit,
    "UnitUpdate": Unit,
    "MoveKindList": MoveKindList,
    "MoveKindCreate": StockMoveKind,
    "MoveKindUpdate": StockMoveKind,
    "MoveKindArchive": StockMoveKind,
    "MoveKindRestore": StockMoveKind,
    "LotMove": MoveOutResult,
    "UnitMove": MoveOutResult,
    "ItemMove": MoveInResult,
}


#: The purchasing answers of K3 (#9006), in their own folder: each one's public model.
PURCHASING: dict[str, type[BaseModel]] = {
    "CostPerUnit": CostPerUnit,
    "Candidates": CandidateList,
    "Invoice": InventoryInvoice,
    "InvoiceConfirm": InvoiceConfirmed,
    "InvoiceAmend": InventoryInvoiceAmended,
    "LineLinkSet": LineLinkList,
    "InvoiceCreate": InventoryInvoice,
    "InvoiceDelete": InventoryInvoice,
    "InvoiceLinesReplace": InventoryInvoice,
    "InvoiceList": InvoiceList,
    "InvoiceMade": InventoryInvoice,
    "InvoiceSetFile": FileRef,
    "InvoiceUpdate": InventoryInvoice,
    "ItemPriceList": ItemPriceList,
    "Offer": Offer,
    "OfferArchive": Offer,
    "OfferCreate": Offer,
    "OfferList": OfferList,
    "OfferRestore": Offer,
    "OfferUpdate": Offer,
    "PriceAdd": OfferPricePoint,
    "PriceDelete": OfferPricePoint,
    "PriceList": PriceList,
    "PriceSheet": PriceSheet,
    "PurchasingMetrics": InventoryPurchasingMetrics,
    "ShoppingAdd": InventoryShoppingItem,
    "ShoppingClear": ShoppingCleared,
    "ShoppingList": ShoppingList,
    "ShoppingRemove": InventoryShoppingItem,
    "ShoppingUpdate": InventoryShoppingItem,
    "Supplier": Supplier,
    "SupplierCreate": Supplier,
    "SupplierLinkBambuddy": SupplierLinked,
    "SupplierList": SupplierList,
    "SupplierStatsList": SupplierStatsList,
    "SupplierUpdate": Supplier,
}


def test_every_purchasing_answer_has_a_model() -> None:
    assert {p.stem for p in (ANSWERS / "purchasing").glob("*.json")} == set(PURCHASING)


@pytest.mark.parametrize("name", sorted(PURCHASING))
def test_go_purchasing_answers_fit_the_public_models(name: str) -> None:
    path = ANSWERS / "purchasing" / f"{name}.json"
    recorded: Any = json.loads(path.read_text(encoding="utf-8"))

    model = PURCHASING[name].model_validate(recorded)

    assert model.model_dump(mode="json", by_alias=True) == recorded


def _made_id_refusal() -> str:
    """KindInput's own message for a typed id of k and digits, which Go's 422 repeats."""
    try:
        KindInput(id="k12", name="X")
    except ValidationError as refused:
        return str(refused.errors()[0]["ctx"]["error"])
    raise AssertionError("KindInput took k12")


#: Each recorded refusal, as Python's own builder of that problem writes it (R-K1-33): Go's
#: port answers what `apply_on` and `check_row` answer.
PROBLEMS: dict[str, ApiError] = {
    "ItemCreateMissingProperties": missing_required(MissingRequiredProperties(("material",))),
    "ItemCreateBadPropertyValue": bad_property_value("material", "does not fit 'type'"),
    "KindCreateMadeID": ApiError(
        422, _made_id_refusal(), type_=INVENTORY_PROBLEMS + "bad_input", code="bad_input"
    ),
}


def test_every_answer_has_a_model() -> None:
    assert {p.stem for p in ANSWERS.glob("*.json")} == set(MODELS) | set(PROBLEMS)


@pytest.mark.parametrize("name", sorted(PROBLEMS))
def test_gos_refusals_are_pythons_problems(name: str) -> None:
    recorded = json.loads((ANSWERS / f"{name}.json").read_text(encoding="utf-8"))
    error = PROBLEMS[name]

    assert recorded == {
        "type": error.type,
        "title": error.title,
        "status": error.status,
        "detail": error.detail,
        **error.extensions,
    }


@pytest.mark.parametrize("name", sorted(MODELS))
def test_go_answers_fit_the_public_models(name: str) -> None:
    recorded: Any = json.loads((ANSWERS / f"{name}.json").read_text(encoding="utf-8"))

    model = MODELS[name].model_validate(recorded)

    assert model.model_dump(mode="json", by_alias=True) == recorded


def test_gos_notice_decodes_as_the_event() -> None:
    event = decode_event(NOTICE.read_text(encoding="utf-8"))

    assert isinstance(event, InventoryOperationEvent)
    assert event.operation_id == "browser:op:k"


def test_gos_failed_operation_fits_the_operation_model() -> None:
    recorded: Any = json.loads(OPERATION.read_text(encoding="utf-8"))

    operation = Operation.model_validate(recorded)

    assert operation.status == "failed"
    assert operation.error is not None
    assert operation.model_dump(mode="json") == recorded
