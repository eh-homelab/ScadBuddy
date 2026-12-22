"""`/api/v1/inventory` purchasing for every item (#9006, K3 layer 5, design §6.1): the
suppliers and their stats and price sheets, an item's price history, a price point's
delete, invoices in the one line model, with their candidates, confirm, amend and file,
invoice line links to any entity, the shopping list, the purchasing metrics and the cost
per unit. The offers are in
`api/inventory.py`.

scadbuddy-core owns the tables: each route parses its request, then reads Go's CRUD route
or starts Go's activity on the queue `inventory` (`inventory/core_client.py`), and answers
Go's JSON as its model (`inventory/purchasing_models.py`), or 202 `OperationAccepted` when
the write takes longer than 15 s. Go's problems pass through with their codes. Every write
takes an `Idempotency-Key`. The file upload stays in this process (the blob API, R-K3-9);
Go records its key. The filament routes (`api/filament_purchasing.py`) are the same
writes under the filament contract.

No ``from __future__ import annotations``: FastAPI reads the dependency annotations at
runtime (``api/components.py``).
"""

from datetime import date
from typing import Annotated
from urllib.parse import quote
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request, Response, status
from fastapi.responses import FileResponse, JSONResponse

from scadbuddy.api.deps import PathsDep, SettingsStoreDep, StateDep
from scadbuddy.api.filament import _range as metrics_range
from scadbuddy.api.filament import nudge_after_write, shop_currency
from scadbuddy.api.filament_purchasing import (
    _FILE_UPLOAD,
    AMEND_DESCRIPTION,
    AMEND_REFUSALS,
    CONFIRM_BODY,
    CONFIRM_REFUSALS,
    REVIEW_DESCRIPTION,
    amend_body,
    confirm_body,
    confirm_with_go,
    keep_invoice_file,
    serve_invoice_file,
)
from scadbuddy.api.inventory import _UNAVAILABLE, IdempotencyKey, codes, forward, write_codes
from scadbuddy.api.operations import KEY_REQUIRED_DETAIL, KEY_REQUIRED_PROBLEM
from scadbuddy.auth.component import CallerDep
from scadbuddy.core.problems import ApiError
from scadbuddy.filament import purchasing_models as pm
from scadbuddy.filament.purchasing_projection import plain
from scadbuddy.inventory.component import InventoryDep
from scadbuddy.inventory.models import OfferPricePoint
from scadbuddy.inventory.purchasing_models import (
    CandidateList,
    CostPerUnit,
    CostPerUnitQuery,
    EntityLineList,
    InventoryInvoice,
    InventoryInvoiceAmend,
    InventoryInvoiceAmended,
    InventoryInvoiceLine,
    InventoryPurchasingMetrics,
    InventoryShoppingItem,
    InvoiceConfirm,
    InvoiceConfirmed,
    InvoiceInput,
    InvoiceLines,
    InvoiceList,
    ItemPriceList,
    LineInvoiceList,
    LineKindInput,
    LineLinkList,
    LineLinksInput,
    NewLineCandidatesIn,
    PriceSheet,
    ReceiveOwedInput,
    ShoppingCleared,
    ShoppingItemChange,
    ShoppingItemInput,
    ShoppingList,
    SupplierList,
    SupplierStatsList,
)

# A write here may change what the Bambuddy sync pushes (a filament offer, a supplier), so
# it nudges the sync as the filament routes do.
router = APIRouter(
    prefix="/inventory", tags=["inventory"], dependencies=[Depends(nudge_after_write)]
)

_INVOICE_REFUSALS = (
    422,
    "`bad_invoice_ref`, `invoice_out_of_range`, `mixed_line_tax`, `invoice_math` or "
    "`bad_proposed_item`",
)


def _deleted(answer: JSONResponse) -> Response:
    """A delete's answer: 204 once Go answered, or its 202."""
    if answer.status_code == status.HTTP_202_ACCEPTED:
        return answer
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# -- suppliers ----------------------------------------------------------------------------


@router.get(
    "/suppliers",
    response_model=SupplierList,
    summary="Suppliers",
    description=(
        "The suppliers by name, each with its `product_count` (unarchived offers of every "
        "item). With `archived`, archived suppliers too."
    ),
    responses=codes(_UNAVAILABLE),
)
async def list_inventory_suppliers(inventory: InventoryDep, archived: bool = False) -> SupplierList:
    return SupplierList.model_validate(
        await inventory.core.read("/suppliers", params={"archived": archived})
    )


@router.post(
    "/suppliers",
    response_model=pm.Supplier,
    status_code=status.HTTP_201_CREATED,
    summary="Add a supplier",
    description=(
        "A shop a person buys from: a `name`, and optionally a `website` (`http` or `https` "
        "only), a `customer_number` and a `note`. 409 `supplier_exists` when an unarchived "
        "supplier has the name."
    ),
    responses=write_codes((409, "`supplier_exists`")),
)
async def create_inventory_supplier(
    body: pm.SupplierCreate, inventory: InventoryDep, idempotency_key: IdempotencyKey = None
) -> JSONResponse:
    return await forward(
        inventory, "SupplierCreate", pm.Supplier, key=idempotency_key, subject="supplier", body=body
    )


@router.get(
    "/suppliers/stats",
    response_model=SupplierStatsList,
    summary="Supplier stats",
    description=(
        "Per supplier with a confirmed invoice, archived ones too (`archived`): what its "
        "confirmed lines cost (`spend`, the sum of their `allocated_cost`), what they "
        "received of each kind (`received`: the units, or the lots' quantity), and of the "
        "filament spools they made, `spool_count`, `remaining_g` (of the unarchived ones) "
        "and `consumed_g`."
    ),
    responses=codes(_UNAVAILABLE),
)
async def inventory_supplier_stats(inventory: InventoryDep) -> SupplierStatsList:
    return SupplierStatsList.model_validate(await inventory.core.read("/suppliers/stats"))


@router.get(
    "/suppliers/{supplier_id}",
    response_model=pm.Supplier,
    summary="A supplier",
    description="One supplier, archived or not.",
    responses=codes((404, "`supplier_not_found`"), _UNAVAILABLE),
)
async def get_inventory_supplier(supplier_id: UUID, inventory: InventoryDep) -> pm.Supplier:
    return pm.Supplier.model_validate(await inventory.core.read(f"/suppliers/{supplier_id}"))


@router.patch(
    "/suppliers/{supplier_id}",
    response_model=pm.Supplier,
    summary="Edit a supplier",
    description=(
        "Only what is sent changes; `null` clears a nullable field. `archived: true` takes "
        "the supplier off the lists and frees its name, `false` puts it back."
    ),
    responses=write_codes((404, "`supplier_not_found`"), (409, "`supplier_exists`")),
)
async def patch_inventory_supplier(
    supplier_id: UUID,
    body: pm.SupplierPatch,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "SupplierUpdate",
        pm.Supplier,
        key=idempotency_key,
        subject=f"supplier:{supplier_id}",
        params={"supplier_id": str(supplier_id)},
        body=body,
    )


@router.get(
    "/suppliers/{supplier_id}/price-sheet",
    response_model=PriceSheet,
    summary="A supplier's price sheet",
    description=(
        "One row per unarchived offer of every item, by the spool type's code, else the "
        "item's name: its newest and previous price points and `change_pct`, the change "
        "from the previous to the newest in percent to one place (of the price per kg for "
        "a filament offer, else of the price per unit; null without two points)."
    ),
    responses=codes((404, "`supplier_not_found`"), _UNAVAILABLE),
)
async def inventory_price_sheet(supplier_id: UUID, inventory: InventoryDep) -> PriceSheet:
    return PriceSheet.model_validate(
        await inventory.core.read(f"/suppliers/{supplier_id}/price-sheet")
    )


# -- prices -------------------------------------------------------------------------------


@router.get(
    "/items/{item_id}/prices",
    response_model=ItemPriceList,
    summary="An item's price history",
    description=(
        "Every price point of the item's offers, newest first, with the supplier and SKU. "
        "Points of archived offers and suppliers stay, marked."
    ),
    responses=codes((404, "`item_not_found`"), _UNAVAILABLE),
)
async def list_item_prices(item_id: UUID, inventory: InventoryDep) -> ItemPriceList:
    return ItemPriceList.model_validate(await inventory.core.read(f"/items/{item_id}/prices"))


@router.delete(
    "/prices/{price_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete a manual price point",
    description=(
        "Only a point of source `manual`; one an invoice made is 409 `price_from_invoice` "
        "(it goes with its invoice)."
    ),
    responses=write_codes((404, "`price_not_found`"), (409, "`price_from_invoice`")),
)
async def delete_inventory_price(
    price_id: UUID, inventory: InventoryDep, idempotency_key: IdempotencyKey = None
) -> Response:
    answer = await forward(
        inventory,
        "PriceDelete",
        OfferPricePoint,
        key=idempotency_key,
        subject=f"price:{price_id}",
        params={"price_id": str(price_id)},
    )
    return _deleted(answer)


# -- invoices -----------------------------------------------------------------------------


@router.get(
    "/invoices",
    response_model=InvoiceList,
    summary="Invoices",
    description=(
        "Newest `invoice_date` first; by `supplier_id` and `status` (`draft` or "
        "`confirmed`). Each carries `difference` (its total less its lines and shipping), "
        "`reconciles`, `line_count`, `spool_count` and its `file` pointer. Up to `limit` "
        "(1 to 500; every one when absent); `after`, an invoice's id, starts after it in that "
        "order, 409 `cursor_stale` when no invoice has it. `total` counts the invoices the "
        "filters select, `after` aside (#11027)."
    ),
    responses=codes((409, "`cursor_stale`"), _UNAVAILABLE),
)
async def list_inventory_invoices(
    inventory: InventoryDep,
    supplier_id: UUID | None = None,
    status: pm.InvoiceStatus | None = None,
    after: UUID | None = None,
    limit: Annotated[int | None, Query(ge=1, le=500)] = None,
) -> InvoiceList:
    params = {"supplier_id": supplier_id, "status": status, "after": after, "limit": limit}
    return InvoiceList.model_validate(await inventory.core.read("/invoices", params=params))


@router.post(
    "/invoices",
    response_model=InventoryInvoice,
    status_code=status.HTTP_201_CREATED,
    summary="Add an invoice draft",
    description=(
        "A draft from the header and optionally its lines, of any kind: `stock` (the "
        "default), `expense`, `asset` or `personal` (a private purchase: in the total, out "
        "of spend and the metrics, no shipping, no item). A line names an `item_id` or "
        "proposes one (`proposed_item`, made only at confirm), and may name the supplier's "
        "`offer_id`. "
        "`quantity` counts the packs billed; `received_units` is what came, when it is not "
        "`quantity * pack_size`. Tax and shipping are spread over the lines on every write. "
        "A repeated `import_run_id` answers 200 with the first invoice. 409 "
        "`invoice_exists` (with `existing_invoice_id`) for a number the supplier has."
    ),
    responses=write_codes((409, "`invoice_exists`, with `existing_invoice_id`"), _INVOICE_REFUSALS),
)
async def create_inventory_invoice(
    body: InvoiceInput, inventory: InventoryDep, idempotency_key: IdempotencyKey = None
) -> JSONResponse:
    return await forward(
        inventory,
        "InvoiceCreate",
        InventoryInvoice,
        key=idempotency_key,
        subject=f"supplier:{body.supplier_id}",
        body=body,
    )


# -- invoice line links (#9006, plan Task 11) ---------------------------------------------

_LINK_REFUSALS = (
    (404, "`invoice_line_not_found` or `entity_not_found`"),
    (409, "`link_currency`, `link_order_not_submitted` or `line_personal`"),
    (422, "`bad_input`, `bad_entity_ref`, `unknown_entity_kind` or `link_consumer_twice`"),
)


@router.put(
    "/invoice-lines/{line_id}/links",
    response_model=LineLinkList,
    summary="Link an invoice line",
    description=(
        "The line's links are these, in order: any entity, as `kind:ref`. Every link gives "
        "a `share` (a weight of the line's cost), or none does and the cost is shared "
        "equally. A confirmed `expense` line's links write consumer rows again in the same "
        "write: a maintenance event for a printer or a unit that is a printer, a material "
        "cost entry for an order or an order item, none for any other entity. A closed "
        "order's entry is replaced too, and its activity log records the change. A "
        "`personal` line takes no links (409 `line_personal`)."
    ),
    responses=write_codes(*_LINK_REFUSALS),
)
async def put_invoice_line_links(
    line_id: UUID,
    body: LineLinksInput,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "LineLinkSet",
        LineLinkList,
        key=idempotency_key,
        subject=f"invoice_line:{line_id}",
        params={"line_id": str(line_id)},
        body=body,
    )


@router.get(
    "/invoice-lines/{line_id}/links",
    response_model=LineLinkList,
    summary="An invoice line's links",
    description="The entities the line is linked to, with each one's share and consumer row.",
    responses=codes((404, "`invoice_line_not_found`"), _UNAVAILABLE),
)
async def get_invoice_line_links(line_id: UUID, inventory: InventoryDep) -> LineLinkList:
    return LineLinkList.model_validate(await inventory.core.read(f"/invoice-lines/{line_id}/links"))


@router.get(
    "/invoice-lines/{line_id}/invoice",
    response_model=InventoryInvoice,
    summary="The invoice that holds a line",
    description=(
        "The invoice with its lines, as `GET /invoices/{invoice_id}` answers it, found by one "
        "of its lines."
    ),
    responses=codes((404, "`invoice_line_not_found`"), _UNAVAILABLE),
)
async def get_invoice_line_invoice(line_id: UUID, inventory: InventoryDep) -> InventoryInvoice:
    return InventoryInvoice.model_validate(
        await inventory.core.read(f"/invoice-lines/{line_id}/invoice")
    )


#: The most ids one batch read takes. Go's route (`routes/invoices.go` `LineInvoicesMax`)
#: has the same bound.
LINE_INVOICES_MAX = 200


@router.get(
    "/invoice-lines/invoices",
    response_model=LineInvoiceList,
    summary="The invoices that hold some lines",
    description=(
        "For each line in `ids` (a repeated parameter, at most "
        f"{LINE_INVOICES_MAX}), the invoice with its lines, as "
        "`GET /invoice-lines/{line_id}/invoice` answers it, or `null` for a line that no "
        "invoice holds. The lines come in the order asked, each id once."
    ),
    responses=codes(_UNAVAILABLE),
)
async def get_invoice_lines_invoices(
    ids: Annotated[list[UUID], Query(min_length=1, max_length=LINE_INVOICES_MAX)],
    inventory: InventoryDep,
) -> LineInvoiceList:
    return LineInvoiceList.model_validate(
        await inventory.core.read("/invoice-lines/invoices", params={"ids": ids})
    )


@router.get(
    "/entities/{ref:path}/invoice-lines",
    response_model=EntityLineList,
    summary="The invoice lines an entity is linked to",
    description=(
        'The invoice lines linked to the entity `kind:ref` (its "bought on" list), newest '
        "invoice first; none for an entity no line names."
    ),
    responses=codes((422, "`bad_entity_ref`"), _UNAVAILABLE),
)
async def entity_invoice_lines(ref: str, inventory: InventoryDep) -> EntityLineList:
    return EntityLineList.model_validate(
        await inventory.core.read(f"/entities/{quote(ref, safe=':')}/invoice-lines")
    )


@router.get(
    "/invoices/review",
    response_model=InvoiceList,
    summary="Invoices to back-fill",
    description=REVIEW_DESCRIPTION,
    responses=codes(_UNAVAILABLE),
)
async def review_inventory_invoices(inventory: InventoryDep) -> InvoiceList:
    return InvoiceList.model_validate(await inventory.core.read("/invoices/review"))


@router.get(
    "/invoices/{invoice_id}",
    response_model=InventoryInvoice,
    summary="An invoice",
    description=(
        "The invoice with its lines: each one's billed, received, free and short units, its "
        "unit cost, what it `made` (lots and units, with a unit's spool) and its `links`."
    ),
    responses=codes((404, "`invoice_not_found`"), _UNAVAILABLE),
)
async def get_inventory_invoice(invoice_id: UUID, inventory: InventoryDep) -> InventoryInvoice:
    return InventoryInvoice.model_validate(await inventory.core.read(f"/invoices/{invoice_id}"))


@router.patch(
    "/invoices/{invoice_id}",
    response_model=InventoryInvoice,
    summary="Edit an invoice",
    description=(
        "Only what is sent changes; the lines' tax and cost are worked out again. A "
        "confirmed invoice takes `note` only (409 `invoice_confirmed`). `if_import_run_id` "
        "applies the write only while the invoice's `import_run_id` is that value (`null` "
        "for none), else 409 `import_run_changed`."
    ),
    responses=write_codes(
        (404, "`invoice_not_found`"),
        (
            409,
            "`invoice_exists`, `invoice_confirmed`, `import_run_changed` or "
            "`invoice_line_over_adopted` (with `line_id`)",
        ),
        _INVOICE_REFUSALS,
    ),
)
async def patch_inventory_invoice(
    invoice_id: UUID,
    body: pm.InvoicePatch,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "InvoiceUpdate",
        InventoryInvoice,
        key=idempotency_key,
        subject=f"invoice:{invoice_id}",
        params={"invoice_id": str(invoice_id)},
        body=body,
    )


@router.put(
    "/invoices/{invoice_id}/lines",
    response_model=InventoryInvoice,
    summary="Replace a draft's lines",
    description="Every line, in order; tax and shipping are worked out again. A draft only.",
    responses=write_codes(
        (404, "`invoice_not_found`"), (409, "`invoice_confirmed`"), _INVOICE_REFUSALS
    ),
)
async def put_inventory_invoice_lines(
    invoice_id: UUID,
    body: InvoiceLines,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "InvoiceLinesReplace",
        InventoryInvoice,
        key=idempotency_key,
        subject=f"invoice:{invoice_id}",
        params={"invoice_id": str(invoice_id)},
        body=body,
    )


@router.delete(
    "/invoices/{invoice_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete an invoice draft",
    description="A draft only; its file's hold is released.",
    responses=write_codes((404, "`invoice_not_found`"), (409, "`invoice_confirmed`")),
)
async def delete_inventory_invoice(
    invoice_id: UUID, inventory: InventoryDep, idempotency_key: IdempotencyKey = None
) -> Response:
    answer = await forward(
        inventory,
        "InvoiceDelete",
        InventoryInvoice,
        key=idempotency_key,
        subject=f"invoice:{invoice_id}",
        params={"invoice_id": str(invoice_id)},
    )
    return _deleted(answer)


@router.get(
    "/invoices/{invoice_id}/candidates",
    response_model=CandidateList,
    summary="What each invoice line could be",
    description=(
        "Per line (by `position`): the `items` it could be, by the supplier's offer SKU, "
        "the item's `mpn` property, the item's name in the description, or the line's "
        "`colour_code`; and the stock it could `adopt` instead of new stock: the lots and "
        "units of those items that no invoice line received, and for a filament item the "
        "spools of its material and colour, uncosted first."
    ),
    responses=codes((404, "`invoice_not_found`"), _UNAVAILABLE),
)
async def inventory_invoice_candidates(invoice_id: UUID, inventory: InventoryDep) -> CandidateList:
    return CandidateList.model_validate(
        await inventory.core.read(f"/invoices/{invoice_id}/candidates")
    )


@router.post(
    "/invoices/{invoice_id}/candidates",
    response_model=CandidateList,
    summary="What lines not saved yet could be",
    description=(
        "The candidates of lines an amend will add, by the same rules as the saved lines' "
        "(`GET …/candidates`). Each line's `position` is the one the amend gives it: after "
        "the invoice's last line, in the order sent. A read: it writes nothing."
    ),
    responses=codes((404, "`invoice_not_found`"), _UNAVAILABLE),
)
async def inventory_new_line_candidates(
    invoice_id: UUID, body: NewLineCandidatesIn, inventory: InventoryDep
) -> CandidateList:
    return CandidateList.model_validate(
        await inventory.core.read(
            f"/invoices/{invoice_id}/candidates", body=body.model_dump(mode="json")
        )
    )


@router.post(
    "/invoices/{invoice_id}/confirm",
    response_model=InvoiceConfirmed,
    summary="Confirm an invoice",
    description=(
        "Receives a draft's stock in one transaction. A stock line makes its item (a "
        "`proposed_item`, and its offer at the invoice's supplier) and receives its units or "
        "lot, or adopts the stock in `adopt_ids`, at the line's unit cost; an expense or "
        "asset line receives nothing. Each line with an offer gets an invoice price point. "
        "Confirming a confirmed invoice answers 200 with it and makes nothing more. "
        "`new_type_ids` are the spool types the confirm made; a 3DFP preset fetch starts "
        "for each one with a `tdfp_id` after the commit, and a fetch that cannot start never "
        "fails the confirm." + CONFIRM_BODY
    ),
    responses=write_codes((404, "`invoice_not_found`"), CONFIRM_REFUSALS),
)
async def confirm_inventory_invoice(
    invoice_id: UUID,
    state: StateDep,
    inventory: InventoryDep,
    caller: CallerDep,
    body: InvoiceConfirm | None = None,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    done = await confirm_with_go(
        state, inventory, caller, invoice_id, idempotency_key, body=confirm_body(body)
    )
    if isinstance(done, JSONResponse):
        return done
    shown = InvoiceConfirmed.model_validate(done.body).model_dump(mode="json")
    return JSONResponse(shown, status_code=done.status)


@router.post(
    "/invoices/{invoice_id}/amend",
    response_model=InventoryInvoiceAmended,
    summary="Amend a confirmed invoice",
    description=AMEND_DESCRIPTION + " `new_type_ids` are the spool types the new lines made.",
    responses=write_codes((404, "`invoice_not_found`"), AMEND_REFUSALS, _INVOICE_REFUSALS),
)
async def amend_inventory_invoice(
    invoice_id: UUID,
    body: InventoryInvoiceAmend,
    state: StateDep,
    inventory: InventoryDep,
    caller: CallerDep,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    done = await confirm_with_go(
        state,
        inventory,
        caller,
        invoice_id,
        idempotency_key,
        name="InvoiceAmend",
        body=amend_body(body.model_dump(mode="json", exclude_none=True)),
    )
    if isinstance(done, JSONResponse):
        return done
    shown = InventoryInvoiceAmended.model_validate(done.body).model_dump(mode="json")
    return JSONResponse(shown, status_code=done.status)


@router.post(
    "/invoices/{invoice_id}/lines/{line_id}/receive-owed",
    response_model=InventoryInvoiceLine,
    summary="Receive a line's owed units",
    description=(
        "`units` of a confirmed line's `owed_units` came (#8778): each takes the line's "
        "`unit_cost`, which spreads its cost over the units received and owed. Each "
        "`adopt_ids` entry is a lot, a unit or a spool that no invoice line has, which "
        "takes that cost instead of new stock; the rest is received on `received_at`, today "
        "when absent. The line then owes `units` less and has received `units` more. The "
        "answer is the line, whose `made` holds what this receive made or adopted. Needs an "
        "`Idempotency-Key` (428 without one): the same key and body answer the first "
        "receive again."
    ),
    responses=write_codes(
        (404, "`invoice_not_found` or `invoice_line_not_found`"),
        (
            409,
            "`invoice_not_confirmed`, `more_than_owed` (with `owed_units`), "
            "`invoice_supplier_archived`, `invoice_currency`, `invoice_line_refused` or "
            "`spool_refused`",
        ),
        (422, "`bad_input`, or `idempotency-key-reused` for a key sent with another body"),
        (428, "`idempotency-key-required`: no `Idempotency-Key`"),
    ),
)
async def receive_owed_inventory_invoice_line(
    invoice_id: UUID,
    line_id: UUID,
    body: ReceiveOwedInput,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    if idempotency_key is None:
        raise ApiError(
            status.HTTP_428_PRECONDITION_REQUIRED, KEY_REQUIRED_DETAIL, type_=KEY_REQUIRED_PROBLEM
        )
    return await forward(
        inventory,
        "InvoiceReceiveOwed",
        InventoryInvoiceLine,
        key=idempotency_key,
        subject=f"invoice:{invoice_id}",
        params={"invoice_id": str(invoice_id), "line_id": str(line_id)},
        body=body,
    )


@router.post(
    "/invoices/{invoice_id}/lines/{line_id}/kind",
    response_model=InventoryInvoice,
    summary="Change a confirmed line's kind",
    description=(
        "A confirmed `expense` line becomes `personal` (#9290), a private purchase on the "
        "receipt, or a `personal` line an `expense` again. The line keeps its amounts, item "
        "and offer, and no other line or stock changes; while it is personal it is out of "
        "spend, the purchasing metrics and the supplier stats, and still in the invoice's "
        "total. A line of that kind already answers the invoice with no change. A confirmed "
        "`expense` line with no links also becomes `stock` or `asset` (#9291), naming its "
        "`item_id`: it receives or adopts its stock as a confirm would, with the line as the "
        "stock's provenance and its allocated cost as the stock's cost. `adopt_ids` names "
        "lots, units or spools that no invoice line has (stock received by hand), which take "
        "the line and its cost instead of new stock; `received_at` is the day it came, today "
        "when absent. The line keeps its allocated cost, and no other line's changes. A "
        "stock or asset line never changes kind. A draft's lines take any kind in "
        "`PUT …/lines`. The answer is the invoice. Needs an `Idempotency-Key` (428 without "
        "one): the same key and body answer the first change again."
    ),
    responses=write_codes(
        (404, "`invoice_not_found` or `invoice_line_not_found`"),
        (
            409,
            "`invoice_not_confirmed`, `line_made_stock` (a stock or asset line, with "
            "`kind`), `line_not_expense` (a line made stock or asset that is not an expense "
            "line, with `kind`), `line_linked` (a line with links, with `links`: remove them "
            "first), or the confirm's refusals of the line's item and stock "
            "(`invoice_line_refused` with `position`, `step_not_applicable`, "
            "`wrong_counting`, `invoice_supplier_archived`, `invoice_currency`)",
        ),
        (
            422,
            "`bad_input` (a `received_at` more than a day ahead, an item other than the "
            "one the line names), or `idempotency-key-reused` for a key sent with another body",
        ),
        (428, "`idempotency-key-required`: no `Idempotency-Key`"),
    ),
)
async def set_inventory_invoice_line_kind(
    invoice_id: UUID,
    line_id: UUID,
    body: LineKindInput,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    if idempotency_key is None:
        raise ApiError(
            status.HTTP_428_PRECONDITION_REQUIRED, KEY_REQUIRED_DETAIL, type_=KEY_REQUIRED_PROBLEM
        )
    return await forward(
        inventory,
        "InvoiceLineKind",
        InventoryInvoice,
        key=idempotency_key,
        subject=f"invoice:{invoice_id}",
        params={"invoice_id": str(invoice_id), "line_id": str(line_id)},
        body=body,
    )


@router.post(
    "/invoices/{invoice_id}/file",
    response_model=pm.FileRef,
    summary="Attach a file to an invoice",
    description=(
        "A PDF or a photo, as one multipart `file` part up to `media_upload_max_bytes`. A "
        "second upload replaces the first; a confirmed invoice takes one too. 404 "
        "`invoice_not_found` before a byte is read; 422 for no file, an empty one, or one "
        "that is not a PDF or a photo (judged by its bytes)."
    ),
    responses={
        413: {"description": "Larger than the upload limit in Settings"},
        **write_codes((404, "`invoice_not_found`")),
    },
    openapi_extra=_FILE_UPLOAD,
)
async def put_inventory_invoice_file(
    invoice_id: UUID,
    request: Request,
    inventory: InventoryDep,
    state: StateDep,
    paths: PathsDep,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    done = await keep_invoice_file(invoice_id, request, inventory, state, paths, idempotency_key)
    if isinstance(done, JSONResponse):
        return done
    return JSONResponse(pm.FileRef.model_validate(done.body).model_dump(mode="json"))


@router.get(
    "/invoices/{invoice_id}/file",
    response_class=FileResponse,
    responses={200: {"content": {"*/*": {}}}, 404: {"description": "No file, or it is gone"}},
    summary="An invoice's file",
    description=(
        "The PDF or photo, inline, under its name; not cached, since a new upload replaces "
        "it. 404 `invoice_not_found`, `invoice_file_not_found`, or a file the store lost."
    ),
)
async def get_inventory_invoice_file(
    invoice_id: UUID, inventory: InventoryDep, state: StateDep
) -> FileResponse:
    return await serve_invoice_file(invoice_id, inventory, state)


# -- the shopping list (#9006, plan Task 12) ----------------------------------------------


@router.get(
    "/shopping-list",
    response_model=ShoppingList,
    summary="The shopping list",
    description=(
        "What to buy, for every item: pending rows first, then the newest. Only one "
        "`status` (`pending` or `purchased`) when given. An item with `shopping_auto_add` "
        "gets a pending row when a use, a retire or a count leaves it at or under its "
        "`low_stock`, unless one is pending; a spool that runs out adds its type's row."
    ),
    responses=codes(_UNAVAILABLE),
)
async def list_inventory_shopping(
    inventory: InventoryDep, status: pm.ShoppingStatus | None = None
) -> ShoppingList:
    return ShoppingList.model_validate(
        await inventory.core.read("/shopping-list", params={"status": status})
    )


@router.post(
    "/shopping-list",
    response_model=InventoryShoppingItem,
    status_code=status.HTTP_201_CREATED,
    summary="Add to the shopping list",
    description=(
        "A row by `item_id`, by `offer_id` (its item is the row's), or by `text` alone. An "
        "item fills the text fields the body leaves out: a filament item its material, "
        "subtype, brand and colour name, another item its name and its manufacturer as the "
        "`brand`. `quantity_packs` is 1 to 1000, default 1. 422 `bad_shopping_ref` for an "
        "item or an offer that does not exist, or an offer of another item."
    ),
    responses=write_codes((422, "`bad_input` or `bad_shopping_ref`")),
)
async def add_inventory_shopping(
    body: ShoppingItemInput, inventory: InventoryDep, idempotency_key: IdempotencyKey = None
) -> JSONResponse:
    return await forward(
        inventory,
        "ShoppingAdd",
        InventoryShoppingItem,
        key=idempotency_key,
        subject="shopping",
        body=body.model_dump(mode="json", exclude_unset=True),
    )


@router.delete(
    "/shopping-list",
    response_model=ShoppingCleared,
    summary="Clear the shopping list",
    description=(
        "Remove every row, or only the purchased ones with `purchased_only=true`. Answers "
        "how many it `removed`."
    ),
    responses=write_codes(),
)
async def clear_inventory_shopping(
    inventory: InventoryDep, purchased_only: bool = False, idempotency_key: IdempotencyKey = None
) -> JSONResponse:
    return await forward(
        inventory,
        "ShoppingClear",
        ShoppingCleared,
        key=idempotency_key,
        subject="shopping",
        body={"purchased_only": purchased_only},
    )


@router.patch(
    "/shopping-list/{shopping_id}",
    response_model=InventoryShoppingItem,
    summary="Change a shopping list row",
    description=(
        "Only the fields sent change: `status` (`purchased` stamps `purchased_at`, `pending` "
        "clears it), `quantity_packs`, `note` and `offer_id` (`null` clears a note or an "
        "offer). 404 `shopping_item_not_found`; 422 `bad_shopping_ref` for an offer of "
        "another item than the row's."
    ),
    responses=write_codes(
        (404, "`shopping_item_not_found`"), (422, "`bad_input` or `bad_shopping_ref`")
    ),
)
async def update_inventory_shopping(
    shopping_id: UUID,
    body: ShoppingItemChange,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "ShoppingUpdate",
        InventoryShoppingItem,
        key=idempotency_key,
        subject=f"shopping:{shopping_id}",
        params={"shopping_id": str(shopping_id)},
        body=body.model_dump(mode="json", exclude_unset=True),
    )


@router.delete(
    "/shopping-list/{shopping_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Remove a shopping list row",
    description="404 `shopping_item_not_found` for none.",
    responses=write_codes((404, "`shopping_item_not_found`")),
)
async def remove_inventory_shopping(
    shopping_id: UUID, inventory: InventoryDep, idempotency_key: IdempotencyKey = None
) -> Response:
    answer = await forward(
        inventory,
        "ShoppingRemove",
        InventoryShoppingItem,
        key=idempotency_key,
        subject=f"shopping:{shopping_id}",
        params={"shopping_id": str(shopping_id)},
    )
    return _deleted(answer)


# -- purchasing metrics and the cost per unit (K3 layer 7) --------------------------------


@router.get(
    "/metrics/purchasing",
    response_model=InventoryPurchasingMetrics,
    summary="Price per unit and supplier spend",
    description=(
        "Each item's price per unit (and per kg for a filament item) at each supplier over "
        "time, one series per currency and pack unit, from its price points; the confirmed "
        "invoices' totals per supplier, month and currency; and their lines' allocated cost "
        "per supplier, month, currency and item kind (`kind_id` null for a line with no "
        "item), never converted. From `since` to `until`, both included (default the 365 days "
        "before today). 422 when `since` is after `until` or the range is longer than three "
        "years."
    ),
    responses=codes(_UNAVAILABLE),
)
async def get_inventory_purchasing_metrics(
    inventory: InventoryDep, since: date | None = None, until: date | None = None
) -> InventoryPurchasingMetrics:
    start, end = metrics_range(since, until, 365)
    found = await inventory.core.read(
        "/metrics/purchasing", params={"since": start.isoformat(), "until": end.isoformat()}
    )
    return InventoryPurchasingMetrics.model_validate(found)


@router.get(
    "/cost-per-unit",
    response_model=CostPerUnit,
    summary="Work out a cost per unit",
    description=(
        "What `price` (paid for `quantity` packs, default 1), `tax` and `shipping` (default 0) "
        "come to per unit when each pack holds `pack_size` units of `uom` (default `each`): "
        "`cost_per_unit` with all three in (what an invoice line gives its stock), and "
        "`price_per_unit` with shipping out (a price point's basis). With `uom` `g` it is per "
        "kg (`per`). Money is a decimal string of at most four places, the results rounded "
        "once to four places, half to even, in `currency`, the shop's (`orders_currency`). "
        "It writes nothing. 422 for an unknown parameter, an amount out of bounds or a cost "
        "of 10^8 or more (`cost_too_high`)."
    ),
    responses=codes((422, "`cost_too_high`"), _UNAVAILABLE),
)
async def get_inventory_cost_per_unit(
    store: SettingsStoreDep, inventory: InventoryDep, query: Annotated[CostPerUnitQuery, Query()]
) -> CostPerUnit:
    currency = await shop_currency(store)
    sent = {k: plain(v) for k, v in query.model_dump().items()}
    found = await inventory.core.read("/cost-per-unit", params={**sent, "currency": currency})
    return CostPerUnit.model_validate(found)
