"""`/api/v1/filament` purchasing (#6266, epic #6260): suppliers, their products, price
points, the price sheet, a type's price history, invoice drafts and their confirm, and the
shopping list.

Since K3 (#9006, layer 5) scadbuddy-core owns the suppliers, offers, price points and
invoices for every item (`api/inventory_purchasing.py` is the generic contract). These
routes keep the filament contract (`filament/purchasing_models.py`): each
parses its request, reads Go's CRUD route or starts Go's activity on the queue `inventory`
(`inventory/core_client.py`), and answers Go's JSON mapped to the filament models
(`filament/purchasing_projection.py`), or 202 `OperationAccepted` when a write takes longer
than 15 s. Go's problems pass through with their codes. A write takes an `Idempotency-Key`:
the same key again answers the first write. The file upload stays here (the blob API,
R-K3-9) and Go records its key. The shopping list shows the free text rows and the rows of
filament items (`proj.is_filament_row`). Money is a `Decimal` and goes over the wire as a
string.

No ``from __future__ import annotations``: FastAPI reads the dependency annotations at
runtime (``api/components.py``).
"""

import asyncio
import logging
from collections.abc import Callable, Mapping
from functools import partial
from typing import Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request, Response, status
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

from scadbuddy.api import media as media_api
from scadbuddy.api.attachment_serving import INERT, NOSNIFF
from scadbuddy.api.deps import AppState, PathsDep, StateDep
from scadbuddy.api.filament import actor, nudge_after_write
from scadbuddy.api.inventory import IdempotencyKey, write_codes
from scadbuddy.auth.component import CallerDep
from scadbuddy.auth.models import Caller
from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import ApiError
from scadbuddy.filament import purchasing_models as pm
from scadbuddy.filament import purchasing_projection as proj
from scadbuddy.filament.colour_codes import ColourCode, ColourTableMissingError, colour_codes
from scadbuddy.filament.component import FilamentDep
from scadbuddy.filament.fila_presets import start_fila_presets
from scadbuddy.filament.profile_fetch import start_profile_fetches
from scadbuddy.inventory.component import InventoryComponent, InventoryDep
from scadbuddy.inventory.confirm_fetches import not_fetched_since
from scadbuddy.inventory.core_client import Done, operation_key
from scadbuddy.inventory.problems import problem
from scadbuddy.inventory.purchasing_models import InvoiceConfirm, InvoiceConfirmed
from scadbuddy.operations.store import OperationAccepted
from scadbuddy.orders import attachments
from scadbuddy.orders.actor import current_actor

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/filament", tags=["filament"], dependencies=[Depends(nudge_after_write)])


async def _go(
    inventory: InventoryComponent,
    name: str,
    *,
    key: str | None,
    subject: str,
    params: Mapping[str, str] | None = None,
    body: Mapping[str, Any] | None = None,
) -> Done | JSONResponse:
    """Go's `inventory.{name}`: its answer, or the 202 to answer as it is."""
    by = current_actor()
    answer = await inventory.core.write(
        name, key=operation_key(by, key), by=by, subject=subject, params=params, body=body
    )
    if isinstance(answer, OperationAccepted):
        return JSONResponse(answer.model_dump(mode="json"), status_code=status.HTTP_202_ACCEPTED)
    return answer


def _shown(done: Done | JSONResponse, project: Callable[[Any], BaseModel]) -> Response:
    if isinstance(done, JSONResponse):
        return done
    return JSONResponse(project(done.body).model_dump(mode="json"), status_code=done.status)


def _none(done: Done | JSONResponse) -> Response:
    """A delete's answer: 204, or the 202."""
    if isinstance(done, JSONResponse):
        return done
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# -- suppliers ----------------------------------------------------------------------------


@router.get(
    "/suppliers",
    response_model=list[pm.Supplier],
    summary="List suppliers",
    description=(
        "The suppliers by name, each with its `product_count` (unarchived offers of every "
        "item). Archived suppliers only with `include_archived`."
    ),
)
async def list_suppliers(
    inventory: InventoryDep, include_archived: bool = False
) -> list[pm.Supplier]:
    found = await inventory.core.read("/suppliers", params={"archived": include_archived})
    return [pm.Supplier.model_validate(s) for s in found["suppliers"]]


@router.post(
    "/suppliers",
    response_model=pm.Supplier,
    status_code=status.HTTP_201_CREATED,
    summary="Add a supplier",
    description=(
        "A shop a person buys from: a `name`, and optionally a `website` (`http` or "
        "`https` only), a `customer_number` and a `note`. 409 `supplier_exists` when an "
        "unarchived supplier has the name, 422 for a bad field or a website that is not an "
        "http(s) URL."
    ),
    responses=write_codes((409, "`supplier_exists`")),
)
async def create_supplier(
    inventory: InventoryDep, body: pm.SupplierCreate, idempotency_key: IdempotencyKey = None
) -> Response:
    done = await _go(
        inventory,
        "SupplierCreate",
        key=idempotency_key,
        subject="supplier",
        body=body.model_dump(mode="json", exclude_unset=True),
    )
    return _shown(done, pm.Supplier.model_validate)


@router.get(
    "/suppliers/stats",
    response_model=list[pm.SupplierStats],
    summary="Supplier stats",
    description=(
        "Per supplier with a confirmed invoice, archived suppliers too (`archived`): "
        "`spool_count` (every spool its invoices made, archived ones included), "
        "`remaining_g` (grams left of the unarchived ones only), "
        "`consumed_g` (grams they used, by the ledger's rule: a print's actual replaces its "
        "estimate) and `spend` (the invoices' "
        "`allocated_cost`, a decimal string). Most consumed first, then by name."
    ),
)
async def supplier_stats(inventory: InventoryDep) -> list[pm.SupplierStats]:
    found = await inventory.core.read("/suppliers/stats")
    return [proj.stats(row) for row in found["stats"]]


@router.get(
    "/suppliers/{supplier_id}",
    response_model=pm.Supplier,
    summary="Read a supplier",
    description="One supplier (archived too). 404 `supplier_not_found` for none.",
)
async def get_supplier(inventory: InventoryDep, supplier_id: UUID) -> pm.Supplier:
    return pm.Supplier.model_validate(await inventory.core.read(f"/suppliers/{supplier_id}"))


@router.patch(
    "/suppliers/{supplier_id}",
    response_model=pm.Supplier,
    summary="Change a supplier",
    description=(
        "Only the fields sent change; `null` clears a nullable one. `archived: true` takes "
        "the supplier off the lists and frees its name, `false` puts it back. 404 "
        "`supplier_not_found`, 409 `supplier_exists` when another unarchived supplier has "
        "the name, 422 for a bad field."
    ),
    responses=write_codes((404, "`supplier_not_found`"), (409, "`supplier_exists`")),
)
async def patch_supplier(
    inventory: InventoryDep,
    supplier_id: UUID,
    body: pm.SupplierPatch,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    done = await _go(
        inventory,
        "SupplierUpdate",
        key=idempotency_key,
        subject=f"supplier:{supplier_id}",
        params={"supplier_id": str(supplier_id)},
        body=body.model_dump(mode="json", exclude_unset=True),
    )
    return _shown(done, pm.Supplier.model_validate)


# -- products and price points ------------------------------------------------------------


@router.get(
    "/suppliers/{supplier_id}/products",
    response_model=list[pm.SupplierProduct],
    summary="List a supplier's products",
    description=(
        "The supplier's offers of filament items, by SKU, each with its `newest_price`. "
        "Archived products only with `include_archived`. 404 `supplier_not_found`."
    ),
)
async def list_products(
    inventory: InventoryDep, supplier_id: UUID, include_archived: bool = False
) -> list[pm.SupplierProduct]:
    found = await inventory.core.read(
        f"/suppliers/{supplier_id}/offers", params={"archived": include_archived}
    )
    return [proj.product(o) for o in found["offers"] if proj.is_product(o)]


@router.post(
    "/suppliers/{supplier_id}/products",
    response_model=pm.SupplierProduct,
    status_code=status.HTTP_201_CREATED,
    summary="Add a supplier product",
    description=(
        "One SKU of the supplier for one spool type (`type_id`); `pack_size` is how many "
        "spools one SKU holds. 404 `supplier_not_found` or `item_not_found` (the type), "
        "409 `offer_exists` when the supplier has an unarchived product of the type with "
        "the SKU, or `supplier_archived`, 422 for a bad field or a product URL that is not "
        "an http(s) URL."
    ),
    responses=write_codes(
        (404, "`supplier_not_found` or `item_not_found`"),
        (409, "`offer_exists` or `supplier_archived`"),
    ),
)
async def create_product(
    inventory: InventoryDep,
    supplier_id: UUID,
    body: pm.ProductCreate,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    done = await _go(
        inventory,
        "OfferCreate",
        key=idempotency_key,
        subject=f"supplier:{supplier_id}",
        body=proj.offer_input(supplier_id, body),
    )
    return _shown(done, proj.product)


@router.get(
    "/suppliers/{supplier_id}/price-sheet",
    response_model=list[pm.PriceSheetRow],
    summary="Read a supplier's price sheet",
    description=(
        "One row per unarchived filament product, by type code: the product, its type, its "
        "newest and previous price points, and `change_pct`, the change of the price per kg "
        "from the previous point to the newest, in percent to one decimal (`null` without "
        "two points). 404 `supplier_not_found`."
    ),
)
async def price_sheet(inventory: InventoryDep, supplier_id: UUID) -> list[pm.PriceSheetRow]:
    found = await inventory.core.read(f"/suppliers/{supplier_id}/price-sheet")
    return [proj.sheet_row(row) for row in found["rows"] if row["type_code"] is not None]


def _offer_item_fixed(product_id: UUID) -> ApiError:
    return problem(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        "offer_item_fixed",
        f"supplier product {product_id} keeps its type: archive it and add another",
    )


@router.patch(
    "/products/{product_id}",
    response_model=pm.SupplierProduct,
    summary="Change a supplier product",
    description=(
        "Only the fields sent change; `null` clears a nullable one. `archived: true` takes "
        "the product off the lists and frees its SKU, `false` puts it back. A product keeps "
        "its type: another `type_id` is 422 `offer_item_fixed`. 404 `offer_not_found`, 409 "
        "`offer_exists` when the supplier has another unarchived product of the type with "
        "the SKU, 422 for a bad field."
    ),
    responses=write_codes(
        (404, "`offer_not_found`"),
        (409, "`offer_exists` or `supplier_archived`"),
        (422, "`offer_item_fixed`"),
    ),
)
async def patch_product(
    inventory: InventoryDep,
    product_id: UUID,
    body: pm.ProductPatch,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    params = {"offer_id": str(product_id)}
    subject = f"offer:{product_id}"
    offer: Any = None
    if "type_id" in body.model_fields_set:
        offer = await inventory.core.read(f"/offers/{product_id}")
        if offer.get("type_id") != str(body.type_id):
            raise _offer_item_fixed(product_id)
    # The fields and the archive state are one write (R-K3-16), so a 202 loses neither.
    patch = proj.offer_patch(body)
    if patch:
        name = "OfferUpdate"
        if body.archived is not None:
            patch["archived"] = body.archived
    elif body.archived is not None:
        name = "OfferArchive" if body.archived else "OfferRestore"
    else:
        if offer is None:
            offer = await inventory.core.read(f"/offers/{product_id}")
        return JSONResponse(proj.product(offer).model_dump(mode="json"))
    done = await _go(
        inventory,
        name,
        key=idempotency_key,
        subject=subject,
        params=params,
        body=patch or None,
    )
    return _shown(done, proj.product)


@router.get(
    "/products/{product_id}/prices",
    response_model=list[pm.PricePoint],
    summary="List a product's price points",
    description=(
        "Newest `on_date` first. `price` is per pack with tax; `price_per_kg` is derived "
        "from the pack size and the type's label weight. 404 `offer_not_found`."
    ),
)
async def list_prices(inventory: InventoryDep, product_id: UUID) -> list[pm.PricePoint]:
    found = await inventory.core.read(f"/offers/{product_id}/prices")
    return [proj.price(p) for p in found["prices"]]


@router.post(
    "/products/{product_id}/prices",
    response_model=pm.PricePoint,
    status_code=status.HTTP_201_CREATED,
    summary="Add a manual price point",
    description=(
        "A price per pack, with tax, as a decimal string. `currency` defaults to the shop's "
        "(`orders_currency`) and `on_date` to today (UTC). The point's source is `manual`. "
        "An archived product still takes a price, and a currency other than the shop's is "
        "kept as sent (Decision 6). 404 `offer_not_found`, 422 for a bad field."
    ),
    responses=write_codes((404, "`offer_not_found`")),
)
async def add_price(
    inventory: InventoryDep,
    product_id: UUID,
    body: pm.PricePointCreate,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    done = await _go(
        inventory,
        "PriceAdd",
        key=idempotency_key,
        subject=f"offer:{product_id}",
        params={"offer_id": str(product_id)},
        body=body.model_dump(mode="json", exclude_unset=True),
    )
    return _shown(done, proj.price)


@router.delete(
    "/prices/{price_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete a manual price point",
    description=(
        "Only a point of source `manual`. 404 `price_not_found`, 409 `price_from_invoice` "
        "for one an invoice made (it goes with its invoice)."
    ),
    responses=write_codes((404, "`price_not_found`"), (409, "`price_from_invoice`")),
)
async def delete_price(
    inventory: InventoryDep, price_id: UUID, idempotency_key: IdempotencyKey = None
) -> Response:
    done = await _go(
        inventory,
        "PriceDelete",
        key=idempotency_key,
        subject=f"price:{price_id}",
        params={"price_id": str(price_id)},
    )
    return _none(done)


@router.get(
    "/types/{type_id}/prices",
    response_model=list[pm.TypePricePoint],
    summary="Read a spool type's price history",
    description=(
        "Every price point of the type's supplier products, newest first, with the supplier "
        "and SKU. Points of archived products and suppliers stay, so the history stays true; "
        "`product_archived` and `supplier_archived` mark them. 404 for no such type."
    ),
)
async def type_prices(
    filament: FilamentDep, inventory: InventoryDep, type_id: UUID
) -> list[pm.TypePricePoint]:
    if await asyncio.to_thread(filament.types.get, type_id) is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no spool type {type_id}")
    # A spool type's item has the type's id (the K3 migration's step 2).
    found = await inventory.core.read(f"/items/{type_id}/prices")
    return [proj.type_price(p) for p in found["prices"]]


# -- invoices ---------------------------------------------------------------------------

_INVOICE_REFUSALS = (
    422,
    "`bad_invoice_ref` (a missing or archived supplier, a missing type or product), "
    "`invoice_out_of_range`, `mixed_line_tax`, `invoice_math` or `bad_proposed_item`",
)


def _spools(filament: FilamentDep) -> proj.Spools:
    return proj.Spools(filament.spools.pool)


async def _detail(filament: FilamentDep, body: Any) -> pm.InvoiceDetail:
    return await asyncio.to_thread(_spools(filament).detail, body)


async def _shown_detail(filament: FilamentDep, done: Done | JSONResponse) -> Response:
    if isinstance(done, JSONResponse):
        return done
    shown = await _detail(filament, done.body)
    return JSONResponse(shown.model_dump(mode="json"), status_code=done.status)


@router.get(
    "/invoices",
    response_model=list[pm.Invoice],
    summary="List invoices",
    description=(
        "Newest `invoice_date` first. Filter by `supplier_id` and `status` (`draft` or "
        "`confirmed`). Each invoice carries `difference` (its total less its lines and "
        "shipping), `reconciles`, `line_count`, `spool_count` (the spools its lines made or "
        "filled) and its `file` pointer."
    ),
)
async def list_invoices(
    inventory: InventoryDep,
    supplier_id: UUID | None = None,
    status: pm.InvoiceStatus | None = None,
) -> list[pm.Invoice]:
    found = await inventory.core.read(
        "/invoices", params={"supplier_id": supplier_id, "status": status}
    )
    return [pm.Invoice.model_validate(i) for i in found["invoices"]]


@router.post(
    "/invoices",
    response_model=pm.InvoiceDetail,
    status_code=status.HTTP_201_CREATED,
    responses={
        **write_codes(_INVOICE_REFUSALS),
        409: {
            "model": pm.InvoiceConflict,
            "description": "`invoice_exists`, with `existing_invoice_id`",
        },
    },
    summary="Add an invoice draft",
    description=(
        "A draft from the header and optionally its `lines`. Tax and shipping are spread over "
        "the lines on every write: all lines give a `line_tax`, or none does and the invoice "
        "`tax` is spread by subtotal. A repeated `import_run_id` answers 200 with the first "
        "invoice and applies nothing. 409 `invoice_exists` when the supplier has an invoice "
        "with the number (the body's `existing_invoice_id` is that invoice), 422 for a "
        "missing or archived supplier, a missing type or product, a mixed line tax, a line "
        "whose spool list is longer than its quantity or whose total is out of range, or a "
        "bad field."
    ),
)
async def create_invoice(
    filament: FilamentDep,
    inventory: InventoryDep,
    body: pm.InvoiceCreate,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    done = await _go(
        inventory,
        "InvoiceCreate",
        key=idempotency_key,
        subject=f"supplier:{body.supplier_id}",
        body=proj.invoice_input(body),
    )
    return await _shown_detail(filament, done)


#: The back-fill review's text, which both contracts share.
REVIEW_DESCRIPTION = (
    "The confirmed invoices that miss lines, for the back-fill (spec §6.7): the header "
    "`subtotal` or `tax` differs from the sum of the lines by more than 0.05, or the `note` "
    "starts `Not filament:`. Newest `invoice_date` first. Each one is amended with `POST "
    "…/invoices/{invoice_id}/amend`."
)


@router.get(
    "/invoices/review",
    response_model=list[pm.Invoice],
    summary="Invoices to back-fill",
    description=REVIEW_DESCRIPTION,
)
async def review_invoices(inventory: InventoryDep) -> list[pm.Invoice]:
    found = await inventory.core.read("/invoices/review")
    return [pm.Invoice.model_validate(i) for i in found["invoices"]]


@router.get(
    "/invoices/{invoice_id}",
    response_model=pm.InvoiceDetail,
    summary="Read an invoice",
    description=(
        "The invoice with its lines, their costs and the spools made from them. 404 "
        "`invoice_not_found`."
    ),
)
async def get_invoice(
    filament: FilamentDep, inventory: InventoryDep, invoice_id: UUID
) -> pm.InvoiceDetail:
    return await _detail(filament, await inventory.core.read(f"/invoices/{invoice_id}"))


@router.get(
    "/invoices/{invoice_id}/candidates",
    response_model=list[pm.LineCandidates],
    summary="List the spools each invoice line could update",
    description=(
        "Per line (by `position`), the spools (archived ones too, marked `archived`) whose "
        "effective material and exact RGBA match the line's type, or its proposed type when "
        "it has no type yet: `uncosted` (no cost per kg and no invoice line yet) and "
        "`costed`. A `costed` spool with no "
        "`invoice_line_id` may be filled, and the line's cost replaces its own; one with an "
        "`invoice_line_id` is refused at confirm. Archived (used-up) spools are listed too, "
        "with `archived` true: a spent spool was still bought. A line with neither type has "
        "none. 404 `invoice_not_found`."
    ),
)
async def invoice_candidates(
    filament: FilamentDep, inventory: InventoryDep, invoice_id: UUID
) -> list[pm.LineCandidates]:
    found = await inventory.core.read(f"/invoices/{invoice_id}/candidates")
    spools = await asyncio.to_thread(filament.spools.list, include_archived=True)
    return proj.candidates(found, {s.id: s for s in spools})


#: The most colours a tag's lookup names (a Bambu tag gives two at most).
_TAG_COLOURS_MAX = 4


@router.get(
    "/bambu-colour-codes",
    response_model=ColourCode,
    summary="Look up a Bambu colour code",
    description=(
        "Bambu Studio's colour table, by the `code` digits of a Bambu spool's SKU: its "
        "`name`, its `rgba` list (`#RRGGBBAA`, one per colour; a translucent colour keeps "
        "its alpha, e.g. `80`), `fila_type` and `fila_id`. Without `code`, by a Bambu tag's "
        "`fila_id` (its material ID, e.g. `GFA00`) and its colours (`rgba`, once per colour, "
        f"at most {_TAG_COLOURS_MAX}): the one code of that `fila_id` whose colours begin "
        "with them, each compared without its alpha (core's tag draft, #8271). 404 for a "
        "code the table does not have, or when no code or more than one matches; 422 "
        "without `code` or both `fila_id` and `rgba`, or for a colour that is not hex; 503 "
        "when the image has no table (the body names the path)."
    ),
)
async def bambu_colour_code(
    state: StateDep,
    code: str | None = None,
    fila_id: Annotated[str | None, Query(max_length=32)] = None,
    rgba: Annotated[list[str] | None, Query()] = None,
) -> ColourCode:
    table = colour_codes(state.settings.slicer_profiles_dir)
    if code is not None:
        look = partial(table.lookup, code)
    elif fila_id and rgba and len(rgba) <= _TAG_COLOURS_MAX:
        look = partial(table.find, fila_id, rgba)
    else:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"give a code, or a fila_id and 1 to {_TAG_COLOURS_MAX} rgba colours",
        )
    try:
        found = await asyncio.to_thread(look)
    except ColourTableMissingError as exc:
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, str(exc)) from None
    except ValueError as exc:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(exc)) from None
    if found is None:
        named = code if code is not None else f"for {fila_id} {', '.join(rgba or [])}"
        raise ApiError(status.HTTP_404_NOT_FOUND, f"no Bambu colour code {named}")
    return found


@router.patch(
    "/invoices/{invoice_id}",
    response_model=pm.InvoiceDetail,
    responses={
        **write_codes((404, "`invoice_not_found`"), _INVOICE_REFUSALS),
        409: {
            "model": pm.InvoiceConflict,
            "description": "`invoice_exists` (with `existing_invoice_id`), `invoice_confirmed`, "
            "`import_run_changed` or `invoice_line_over_adopted` (with `line_id`)",
        },
    },
    summary="Change an invoice",
    description=(
        "Only the fields sent change; the lines' tax and cost are worked out again. A "
        "confirmed invoice accepts only `note` (409 `invoice_confirmed` otherwise). "
        "`import_run_id` is the assistant session that imports the invoice; "
        "`if_import_run_id` makes the write apply only while the invoice's `import_run_id` "
        "is that value (`null` for none), else 409 `import_run_changed`. A draft's "
        "`supplier_id` moves it to another unarchived supplier (its lines drop their "
        "supplier product). 404 `invoice_not_found`, 409 `invoice_exists` for a number the "
        "supplier has (with `existing_invoice_id`), 422 for a bad field, a missing or "
        "archived supplier or a tax that cannot be spread."
    ),
)
async def patch_invoice(
    filament: FilamentDep,
    inventory: InventoryDep,
    invoice_id: UUID,
    body: pm.InvoicePatch,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    done = await _go(
        inventory,
        "InvoiceUpdate",
        key=idempotency_key,
        subject=f"invoice:{invoice_id}",
        params={"invoice_id": str(invoice_id)},
        body=body.model_dump(mode="json", exclude_unset=True),
    )
    return await _shown_detail(filament, done)


@router.put(
    "/invoices/{invoice_id}/lines",
    response_model=pm.InvoiceDetail,
    summary="Replace a draft's lines",
    description=(
        "The whole list of lines, in order. Tax and shipping are worked out again. 404 "
        "`invoice_not_found`, 409 `invoice_confirmed`, 422 for a mixed line tax, a missing "
        "type or product, or a bad field."
    ),
    responses=write_codes(
        (404, "`invoice_not_found`"), (409, "`invoice_confirmed`"), _INVOICE_REFUSALS
    ),
)
async def put_invoice_lines(
    filament: FilamentDep,
    inventory: InventoryDep,
    invoice_id: UUID,
    body: list[pm.InvoiceLineIn],
    idempotency_key: IdempotencyKey = None,
) -> Response:
    done = await _go(
        inventory,
        "InvoiceLinesReplace",
        key=idempotency_key,
        subject=f"invoice:{invoice_id}",
        params={"invoice_id": str(invoice_id)},
        body={"lines": [proj.line_input(line) for line in body]},
    )
    return await _shown_detail(filament, done)


@router.delete(
    "/invoices/{invoice_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Delete an invoice draft",
    description=(
        "A draft only; its file's hold is released. 404 `invoice_not_found`, 409 "
        "`invoice_confirmed` (archive its spools instead)."
    ),
    responses=write_codes((404, "`invoice_not_found`"), (409, "`invoice_confirmed`")),
)
async def delete_invoice(
    inventory: InventoryDep, invoice_id: UUID, idempotency_key: IdempotencyKey = None
) -> Response:
    done = await _go(
        inventory,
        "InvoiceDelete",
        key=idempotency_key,
        subject=f"invoice:{invoice_id}",
        params={"invoice_id": str(invoice_id)},
    )
    return _none(done)


#: The confirm's refusals, each a 409 with nothing written (Go's `store/confirm.go`).
CONFIRM_REFUSALS = (
    409,
    "`invoice_no_lines`, `invoice_supplier_archived`, `invoice_currency`, "
    "`invoice_not_reconciled` (with `difference`), `invoice_line_refused`, or "
    "`zero_cost_line_needs_value` (with `positions`, the $0 lines with no values in "
    "`zero_cost`, and `type_cost_positions`, those of them that need `type_cost_per_kg`); a "
    "refusal of one line's step keeps its own code, and its message names the line",
)

#: How the confirm routes describe their body.
CONFIRM_BODY = (
    " A line whose `line_total` is 0 (a gift, a free sample) needs an entry in `zero_cost`: "
    "`offer_value_minor`, what one pack of its offer is worth in minor units of the "
    "invoice's currency, becomes its price point instead of 0, and for a line of a spool "
    "type `type_cost_per_kg` becomes the type's `cost_per_kg`. The line and its stock keep "
    "cost 0. 422 `bad_input` (with `positions`) for an entry that fits no $0 line, and for "
    "two $0 lines of one spool type (an existing one, or one proposed by the same code) "
    "with different `type_cost_per_kg`."
)


def confirm_body(body: InvoiceConfirm | None) -> dict[str, Any] | None:
    """The confirm's body for Go: none when it has no `zero_cost` values."""
    if body is None or not body.zero_cost:
        return None
    return body.model_dump(mode="json")


async def confirm_with_go(
    state: AppState,
    inventory: InventoryComponent,
    caller: Caller,
    invoice_id: UUID,
    idempotency_key: str | None,
    *,
    name: str = "InvoiceConfirm",
    body: Mapping[str, Any] | None = None,
) -> Done | JSONResponse:
    """Go's `inventory.InvoiceConfirm` (or, by ``name``, `inventory.InvoiceAmend` with its
    ``body``, which confirms the lines it adds), then a profile fetch for each spool type it
    made, after Go's commit (a fetch that cannot start never fails the confirm, Decision 12),
    then the presets of its new Bambu types (`filament/fila_presets.py`, which never fails
    the confirm either).
    A refusal of one line's step is a 409, as every confirm refusal is, keeping Go's code."""
    try:
        done = await _go(
            inventory,
            name,
            key=idempotency_key,
            subject=f"invoice:{invoice_id}",
            params={"invoice_id": str(invoice_id)},
            body=body,
        )
    except ApiError as refused:
        if refused.status == status.HTTP_422_UNPROCESSABLE_CONTENT and "position" in (
            refused.extensions
        ):
            refused.status = status.HTTP_409_CONFLICT
            refused.title = "Conflict"
        raise
    if isinstance(done, Done):
        made = new = InvoiceConfirmed.model_validate(done.body).new_type_ids
        if idempotency_key is not None:
            # A repeat of the key answers the stored confirm again: skip the types whose
            # fetch started since that confirm began. A failed read starts them all.
            key = operation_key(current_actor(), idempotency_key)
            try:
                made = await not_fetched_since(state, inventory, key, made)
            except Exception:
                logger.warning("could not read the fetches of confirm %s", key, exc_info=True)
        await start_profile_fetches(state, made, actor=actor(caller))
        # Then the new Bambu types' presets, on the library worker (#8774, Ruling C1).
        # Its run skips a type that has presets, so a repeat starts it for every type.
        await start_fila_presets(state, invoice_id, new, actor=actor(caller))
    return done


@router.post(
    "/invoices/{invoice_id}/confirm",
    response_model=pm.InvoiceDetail,
    summary="Confirm an invoice",
    description=(
        "Turns a draft into spools in one transaction: new spool types for lines that propose "
        "one, supplier products by SKU, each line's `quantity` spools (or fewer new ones when "
        "the line fills the spools in `update_spool_ids`) with a `cost_per_kg` from the line's "
        "allocated cost, and one price point per line. A filled spool that has its own cost and "
        "no invoice line takes the line's cost instead, with one `edited` event by the caller "
        "that records the old and new `cost_per_kg`. An archived spool takes its cost and "
        "invoice line only, and stays archived. A spool on another invoice line or of another "
        "type is refused. Confirming a confirmed invoice answers "
        "200 with it and makes nothing more. 404 for no such invoice. 409, with nothing "
        "written, for an invoice with no lines, one of an archived supplier, one not in the "
        "shop's currency, one whose total is more than 0.05 from its lines plus shipping, or a "
        "line that cannot be confirmed (the message names the line). After the commit it "
        "starts a 3DFP preset fetch for each new type that has a `tdfp_id`, except a "
        "Bambu Lab type whose material and subtype name a Bambu Studio system filament "
        "that the image has a preset of for a printer to fetch for (`POST "
        "/filament/types/{type_id}/profile-fetch`); a fetch that cannot start never "
        "fails the confirm. Then each new type with no presets whose proposed type has a "
        "`bambu_fila_id`, or that is such a Bambu Lab type, gets the image's Bambu presets "
        "of that id, in the background; that step never fails the confirm either." + CONFIRM_BODY
    ),
    responses=write_codes((404, "`invoice_not_found`"), CONFIRM_REFUSALS),
)
async def confirm_invoice(
    state: StateDep,
    filament: FilamentDep,
    inventory: InventoryDep,
    caller: CallerDep,
    invoice_id: UUID,
    body: InvoiceConfirm | None = None,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    done = await confirm_with_go(
        state, inventory, caller, invoice_id, idempotency_key, body=confirm_body(body)
    )
    return await _shown_detail(filament, done)


#: The amend's refusals: the confirm's for the lines it adds, and its own.
AMEND_REFUSALS = (
    409,
    "`invoice_not_confirmed` (a draft is edited, then confirmed), `invoice_not_reconciled` "
    "(with `difference`), `invoice_supplier_archived`, `invoice_currency` or "
    "`invoice_line_refused`; a refusal of one new line's step keeps its own code, and its "
    "message names the line; `invoice_line_over_adopted` (with `line_id`) for a line that "
    "adopts more stock than it received; `zero_cost_line_needs_value` (with `positions` and "
    "`type_cost_positions`) for a $0 line it adds or changes with no values in `zero_cost`; "
    "`invoice_personal_shipping` (with `shipping`) when, without `respread`, every new line is "
    "personal, a confirmed line is not, and shipping is left that no confirmed line holds",
)

AMEND_DESCRIPTION = (
    "Adds lines to a confirmed invoice and sets its header to the full receipt (spec §6.7): "
    "`subtotal`, `tax`, `shipping` and `total` (their sum when absent). The confirmed lines "
    "keep their `allocated_cost`, so their stock keeps its cost: only the tax and shipping "
    "that no line holds yet are spread, over the new lines, which then confirm as a confirm "
    "does. With `respread` every line is allocated again, each lot, unit and spool whose "
    "cost changes takes its new cost (a spool's own cost per kg that a person set stays), "
    'and `changed` lists them for "Re-cost past uses". `allocations` is each line\'s '
    "allocated cost before and after. Nothing is written unless the total is within 0.05 of "
    "the lines plus shipping and of the lines' allocations. A 3DFP preset fetch starts for "
    "each spool type a new line made, as after a confirm. A line the amend adds, or whose "
    "`line_total` a re-spread changes, that costs 0 takes its values in `zero_cost`, as the "
    "confirm's do."
)


def amend_body(sent: dict[str, Any]) -> dict[str, Any]:
    """The amend's body for Go: without `zero_cost` when it has no values."""
    if not sent.get("zero_cost"):
        sent.pop("zero_cost", None)
    return sent


@router.post(
    "/invoices/{invoice_id}/amend",
    response_model=pm.InvoiceAmended,
    summary="Amend a confirmed invoice",
    description=AMEND_DESCRIPTION,
    responses=write_codes((404, "`invoice_not_found`"), AMEND_REFUSALS, _INVOICE_REFUSALS),
)
async def amend_invoice(
    state: StateDep,
    filament: FilamentDep,
    inventory: InventoryDep,
    caller: CallerDep,
    invoice_id: UUID,
    body: pm.InvoiceAmend,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    sent = body.model_dump(mode="json", exclude_none=True)
    sent["lines"] = [proj.line_input(line) for line in body.lines]
    done = await confirm_with_go(
        state,
        inventory,
        caller,
        invoice_id,
        idempotency_key,
        name="InvoiceAmend",
        body=amend_body(sent),
    )
    if isinstance(done, JSONResponse):
        return done
    detail = await _detail(filament, done.body)
    shown = pm.InvoiceAmended.model_validate(
        detail.model_dump()
        | {"changed": done.body["changed"], "allocations": done.body["allocations"]}
    )
    return JSONResponse(shown.model_dump(mode="json"), status_code=done.status)


# -- an invoice's file ------------------------------------------------------------------

#: A second upload replaces the file at the same URL, so it is never `immutable` (ruling F2).
FILE_CACHE = "private, no-cache"

_FILE_UPLOAD = {
    "requestBody": {
        "required": True,
        "content": {
            "multipart/form-data": {
                "schema": {
                    "type": "object",
                    "required": ["file"],
                    "properties": {"file": {"type": "string", "format": "binary"}},
                }
            }
        },
    }
}


async def keep_invoice_file(
    invoice_id: UUID,
    request: Request,
    inventory: InventoryComponent,
    state: AppState,
    paths: DataPaths,
    idempotency_key: str | None,
) -> Done | JSONResponse:
    """The upload (R-K3-9): the invoice read first (404 before a byte is read), the bytes
    checked and kept as a blob here, then Go's `inventory.InvoiceSetFile` with the key."""
    await inventory.core.read(f"/invoices/{invoice_id}")
    received = await media_api.receive_upload(request, paths.cache)
    try:
        path = received.files.get("file")
        if path is None or received.sizes["file"] == 0:
            raise ApiError(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "the upload has no `file` part, or it is empty",
            )
        name = attachments.clean_filename(received.filenames.get("file", ""))
        with path.open("rb") as handle:
            kind, media_type = attachments.sniff(handle.read(attachments.SNIFF_BYTES), name)
            if kind not in ("document", "image"):
                raise ApiError(
                    status.HTTP_422_UNPROCESSABLE_CONTENT,
                    "an invoice's file is a PDF or a photo",
                )
            handle.seek(0)
            key = await attachments.keep_file(
                state.store.blobs, handle, received.hashes["file"].hexdigest()
            )
        size = received.sizes["file"]
    finally:
        received.discard()
    return await _go(
        inventory,
        "InvoiceSetFile",
        key=idempotency_key,
        subject=f"invoice:{invoice_id}",
        params={"invoice_id": str(invoice_id)},
        body={"key": key, "name": name, "media_type": media_type, "size": size},
    )


async def serve_invoice_file(
    invoice_id: UUID, inventory: InventoryComponent, state: AppState
) -> FileResponse:
    """The file Go names (`GET …/invoices/{id}/file`), from the blob store, inline."""
    ref = await inventory.core.read(f"/invoices/{invoice_id}/file")
    path = await attachments.blob_path(state.store.blobs, ref["key"])
    if path is None:
        raise ApiError(status.HTTP_404_NOT_FOUND, f"the file of invoice {invoice_id} is gone")
    headers = {"Cache-Control": FILE_CACHE, **NOSNIFF}
    if ref["media_type"] != "application/pdf":
        headers |= INERT
    return FileResponse(
        path,
        media_type=ref["media_type"],
        filename=ref["name"],
        content_disposition_type="inline",
        headers=headers,
    )


@router.post(
    "/invoices/{invoice_id}/file",
    response_model=pm.FileRef,
    summary="Attach a file to an invoice",
    description=(
        "A PDF or a photo, as one multipart `file` part up to `media_upload_max_bytes` "
        "(`GET /settings`). A second upload replaces the first. A confirmed invoice accepts "
        "a file. 404 `invoice_not_found` (before a byte is read), 422 for no file, an empty "
        "one, or one that is not a PDF or a photo (judged by its bytes, never its name)."
    ),
    responses={
        413: {"description": "Larger than the upload limit in Settings"},
        **write_codes((404, "`invoice_not_found`")),
    },
    openapi_extra=_FILE_UPLOAD,
)
async def put_invoice_file(
    invoice_id: UUID,
    request: Request,
    inventory: InventoryDep,
    state: StateDep,
    paths: PathsDep,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    done = await keep_invoice_file(invoice_id, request, inventory, state, paths, idempotency_key)
    return _shown(done, pm.FileRef.model_validate)


@router.get(
    "/invoices/{invoice_id}/file",
    response_class=FileResponse,
    responses={200: {"content": {"*/*": {}}}, 404: {"description": "No file, or it is gone"}},
    summary="An invoice's file",
    description=(
        "The PDF or photo, inline, under its name. Not cached: a new upload replaces it at "
        "this URL. 404 `invoice_not_found`, `invoice_file_not_found` (no file), or a file "
        "the store has lost."
    ),
)
async def get_invoice_file(
    invoice_id: UUID, inventory: InventoryDep, state: StateDep
) -> FileResponse:
    return await serve_invoice_file(invoice_id, inventory, state)


# -- the shopping list ------------------------------------------------------------------


class ShoppingRemoved(BaseModel):
    removed: int


@router.get(
    "/shopping-list",
    response_model=list[pm.ShoppingItem],
    summary="The shopping list",
    description=(
        "The spools to buy: pending items first, then the newest. Only one `status` "
        "(`pending` or `purchased`) when given. The rows of items that are not filament "
        "are on `/inventory/shopping-list` only."
    ),
)
async def list_shopping(
    inventory: InventoryDep, status: pm.ShoppingStatus | None = None
) -> list[pm.ShoppingItem]:
    found = await inventory.core.read("/shopping-list", params={"status": status})
    return [proj.shopping_item(r) for r in found["items"] if proj.is_filament_row(r)]


@router.post(
    "/shopping-list",
    response_model=pm.ShoppingItem,
    status_code=status.HTTP_201_CREATED,
    summary="Add to the shopping list",
    description=(
        "A spool to buy, by `type_id` (its material, subtype, brand and colour name fill what "
        "the body leaves out) or by `material` and any of `subtype`, `brand`, `colour_name`. "
        "`quantity_spools` is 1 to 1000, default 1. 422 for neither a type nor a material or "
        "for a bad quantity, and 422 `bad_shopping_ref` for a type that does not exist or an "
        "item that is not a spool type."
    ),
    responses=write_codes((422, "`bad_shopping_ref`")),
)
async def add_shopping(
    inventory: InventoryDep, body: pm.ShoppingItemCreate, idempotency_key: IdempotencyKey = None
) -> Response:
    done = await _go(
        inventory,
        "ShoppingAdd",
        key=idempotency_key,
        subject="shopping",
        body={**proj.shopping_input(body), "spool_types_only": True},
    )
    return _shown(done, proj.shopping_item)


@router.delete(
    "/shopping-list",
    response_model=ShoppingRemoved,
    summary="Clear the shopping list",
    description=(
        "Remove every item this list shows, or only the purchased ones with "
        "`purchased_only=true`. Answers how many it `removed`. Rows of items that are not "
        "filament stay."
    ),
    responses=write_codes(),
)
async def clear_shopping(
    inventory: InventoryDep, purchased_only: bool = False, idempotency_key: IdempotencyKey = None
) -> Response:
    done = await _go(
        inventory,
        "ShoppingClear",
        key=idempotency_key,
        subject="shopping",
        body={"purchased_only": purchased_only, "spool_types_only": True},
    )
    return _shown(done, ShoppingRemoved.model_validate)


@router.patch(
    "/shopping-list/{item_id}",
    response_model=pm.ShoppingItem,
    summary="Change a shopping list item",
    description=(
        "Only the fields sent change: `status` (`purchased` stamps `purchased_at`, `pending` "
        "clears it), `quantity_spools` and `note` (`null` clears it). 404 "
        "`shopping_item_not_found` for none or for a row this list does not show, 422 for "
        "a bad value."
    ),
    responses=write_codes((404, "`shopping_item_not_found`")),
)
async def update_shopping(
    inventory: InventoryDep,
    item_id: UUID,
    body: pm.ShoppingItemPatch,
    idempotency_key: IdempotencyKey = None,
) -> Response:
    done = await _go(
        inventory,
        "ShoppingUpdate",
        key=idempotency_key,
        subject="shopping",
        params={"shopping_id": str(item_id)},
        body={**proj.shopping_patch(body), "spool_types_only": True},
    )
    return _shown(done, proj.shopping_item)


@router.delete(
    "/shopping-list/{item_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="Remove a shopping list item",
    description="404 `shopping_item_not_found` for none or for a row this list does not show.",
    responses=write_codes((404, "`shopping_item_not_found`")),
)
async def remove_shopping(
    inventory: InventoryDep, item_id: UUID, idempotency_key: IdempotencyKey = None
) -> Response:
    done = await _go(
        inventory,
        "ShoppingRemove",
        key=idempotency_key,
        subject="shopping",
        params={"shopping_id": str(item_id)},
        body={"spool_types_only": True},
    )
    return _none(done)
