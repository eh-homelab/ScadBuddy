"""`/api/v1/inventory` stock: lots, units and moves (#7067, spec
2026-11-21-inventory-and-purchasing-design.md §6.4 and §6.6).

Since K1 (#6949, design §6.1a) scadbuddy-core owns the stock: each route here parses its
request, then reads Go's CRUD route or starts Go's activity on the queue `inventory`
(`inventory/core_client.py`), and answers Go's JSON, or 202 `OperationAccepted` when the
write takes longer than 15 s. Go's problems pass through with their codes (R-K1-23): a lots
call on an item counted in units, or the reverse, or a terms call on an item that is not a
term service, or a lots or units call on one, is 409 `wrong_counting`; a step the
item's class has none of (a service's receive) is 409 `step_not_applicable`; a handler K1
does not build (a durable's use, a service's) is 409 `handler_not_built`; a step that lacks
a required parameter is 409 `step_incomplete`.

A lot item's stock is in lots, each at its own cost; a use takes FIFO by received time
unless a lot is named (D2), and a use past the stock on hand goes on the newest lot,
flagged `needs_review`. A move's cost is a snapshot (D14). "Re-cost past uses"
(`POST /inventory/lots/{lot_id}/recost`) is the `RecostLot` workflow (Task 16,
`workflows/order_stock.py`): it reads the orders the lot's moves name, runs Go's `Recost`,
then writes the orders' events.

No ``from __future__ import annotations``: FastAPI reads the dependency annotations at
runtime (``api/components.py``).
"""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Path, Query, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from scadbuddy.api.inventory import (
    NO_NUL,
    IdempotencyKey,
    codes,
    forward,
    write_codes,
)
from scadbuddy.inventory.component import InventoryDep
from scadbuddy.inventory.core_client import operation_key, passed_through
from scadbuddy.inventory.models import (
    KIND_ID,
    AdjustInput,
    BreakDown,
    BreakDownInput,
    CountInput,
    Lot,
    LotPatch,
    Move,
    MoveIn,
    MoveInResult,
    MoveKindInput,
    MoveKindList,
    MoveKindPatch,
    MoveOut,
    MoveOutResult,
    ReceiveLot,
    ReceiveUnits,
    RecostResult,
    StockMoveKind,
    TermInput,
    Unit,
    UnitPatch,
    UnitStatusInput,
    UseInput,
)
from scadbuddy.orders.actor import current_actor
from scadbuddy.orders.component import OrdersDep
from scadbuddy.orders.stock_start import WorkflowAccepted, WorkflowRefused, accepted_response

router = APIRouter(tags=["inventory"])

_ITEM_CODES = (
    "`step_not_applicable`, `wrong_counting`, `handler_not_built`, `step_incomplete` or "
    "`filament_item_refused`"
)
_ENTITY = "`bad_entity_ref` or `unknown_entity_kind` (the `entity`)"
_UNAVAILABLE = (503, "`inventory_unavailable`: scadbuddy-core did not answer")


class LotList(BaseModel):
    lots: list[Lot]


class UnitList(BaseModel):
    units: list[Unit]


class MoveList(BaseModel):
    moves: list[Move]


MoveKindId = Annotated[
    str, Path(pattern=KIND_ID, description="A kind of stock move's id, such as `returned`")
]
_RECORD_CODES = (
    "`move_kind_system` (a kind the code writes), `move_kind_archived`, `wrong_effect` (an in "
    "kind on an out route, or the reverse), `move_kind_not_applicable` (its tracking or item "
    "kinds)"
)


def _item(item_id: UUID) -> dict[str, str]:
    return {"item_id": str(item_id)}


# -- lots --------------------------------------------------------------------------------


@router.get(
    "/inventory/items/{item_id}/lots",
    response_model=LotList,
    summary="An item's lots",
    description=(
        "The item's lots in FIFO order (received time, then id). Quantities and costs are "
        "decimal strings; costs in minor units of the shop currency. `on_hand` is below 0 "
        "after a shortfall."
    ),
    responses=codes((404, "`item_not_found`"), (409, _ITEM_CODES), _UNAVAILABLE),
)
async def list_lots(item_id: UUID, inventory: InventoryDep) -> LotList:
    return LotList.model_validate(await inventory.core.read(f"/items/{item_id}/lots"))


@router.post(
    "/inventory/items/{item_id}/lots",
    response_model=Lot,
    status_code=status.HTTP_201_CREATED,
    summary="Receive a lot",
    description=(
        "A lot with no invoice yet (`origin` `manual`) and its `receive` move. The cost is "
        "`unit_cost_minor` or `total_cost_minor`, not both, in `currency` (the shop's "
        "`orders_currency` when absent). With no cost, or a cost in another currency, the "
        "lot opens at 0 with `cost_unknown`; a cost in another currency is kept as "
        "`foreign_unit_cost_minor`. An `each` item takes whole quantities only "
        "(422 `bad_quantity`)."
    ),
    responses=write_codes(
        (404, "`item_not_found` or `location_not_found`"),
        (409, _ITEM_CODES),
        (422, "`bad_quantity` or `bad_input`"),
    ),
)
async def receive_lot(
    item_id: UUID,
    body: ReceiveLot,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "ReceiveLot",
        Lot,
        key=idempotency_key,
        subject=f"item:{item_id}",
        params=_item(item_id),
        body=body,
    )


@router.get(
    "/inventory/lots/{lot_id}",
    response_model=Lot,
    summary="A lot",
    description="The lot with what is on hand and its cost now.",
    responses=codes((404, "`lot_not_found`"), _UNAVAILABLE),
)
async def get_lot(lot_id: UUID, inventory: InventoryDep) -> Lot:
    return Lot.model_validate(await inventory.core.read(f"/lots/{lot_id}"))


@router.patch(
    "/inventory/lots/{lot_id}",
    response_model=Lot,
    summary="Edit a lot",
    description=(
        "Only what is sent changes. `unit_cost_minor` makes the lot's cost known from now "
        "on, in minor units of the shop currency; no past move changes (its cost is a "
        "snapshot) until the lot's past uses are re-costed. `location_id` null clears the "
        "location."
    ),
    responses=write_codes(
        (404, "`lot_not_found` or `location_not_found`"),
        (409, _ITEM_CODES),
        (422, "`bad_quantity` (the cost) or `bad_input`"),
    ),
)
async def patch_lot(
    lot_id: UUID,
    body: LotPatch,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "LotUpdate",
        Lot,
        key=idempotency_key,
        subject=f"lot:{lot_id}",
        params={"lot_id": str(lot_id)},
        body=body,
    )


@router.post(
    "/inventory/lots/{lot_id}/adjust",
    response_model=Lot,
    summary="Count a lot",
    description=(
        "Sets the lot's `on_hand` to the count, with one `adjust` move of the difference at "
        "the lot's cost; none when the count matches. The note says why."
    ),
    responses=write_codes(
        (404, "`lot_not_found`"), (409, _ITEM_CODES), (422, "`bad_quantity` or `bad_input`")
    ),
)
async def adjust_lot(
    lot_id: UUID,
    body: AdjustInput,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "LotAdjust",
        Lot,
        key=idempotency_key,
        subject=f"lot:{lot_id}",
        params={"lot_id": str(lot_id)},
        body=body,
    )


@router.post(
    "/inventory/lots/{lot_id}/break-down",
    response_model=BreakDown,
    summary="Break a lot down into its contents",
    description=(
        "Takes `qty` of the lot (all it has on hand when absent) out of stock with a "
        "`break_down` move, and receives a new lot of each content with a `break_down` move "
        "of its own: a kit bought as one line becomes its parts. Each new lot has origin "
        "`break_down`, names the lot it came from (`source_lot_id`) and keeps its place, "
        "received date and currency. The cost given up (`qty` times the lot's unit cost) is "
        "shared by the contents' `cost_share`, given on every content or on none, or by "
        "their quantities when none is given; a "
        "lot of unknown cost gives contents of unknown cost. A new lot names no invoice "
        "line, so the source lot stays the line's stock."
    ),
    responses=write_codes(
        (404, "`lot_not_found` or `item_not_found` (a content)"),
        (409, f"`lot_empty`, {_ITEM_CODES}"),
        (422, "`bad_quantity` (`qty` past the lot's on hand too) or `bad_input`"),
    ),
)
async def break_down_lot(
    lot_id: UUID,
    body: BreakDownInput,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "BreakDown",
        BreakDown,
        key=idempotency_key,
        subject=f"lot:{lot_id}",
        params={"lot_id": str(lot_id)},
        body=body,
    )


@router.post(
    "/inventory/lots/{lot_id}/recost",
    response_model=RecostResult,
    summary="Re-cost a lot's past uses",
    description=(
        "Every past `use`, `return` and `adjust` move of the lot takes the lot's cost now "
        "(and its `cost_unknown`): a move's cost is otherwise a snapshot. `moves` counts "
        "the moves that changed; `orders` names each order item whose parts cost or unknown "
        "flag changed as job cost reads them (`parts_minor`: the known-cost moves; unknown "
        "while a use not given back is of unknown cost), before and after. Each such "
        "order gets one `item.parts_recosted` event with its items' before and after. "
        "It runs as a workflow (#6949 K1): 202 with it when it takes longer than 15 s; the "
        "same `Idempotency-Key` again attaches to it. 409 `recost_orders_moved` when new "
        "order moves kept reaching the lot; nothing was written, try again."
    ),
    responses=write_codes(
        (404, "`lot_not_found`"),
        (409, _ITEM_CODES + " or `recost_orders_moved`"),
        (422, "`bad_quantity` (a move's amount at the cost)"),
    ),
)
async def recost_lot(
    lot_id: UUID, orders: OrdersDep, idempotency_key: IdempotencyKey = None
) -> RecostResult | JSONResponse:
    by = current_actor()
    key = operation_key(by, idempotency_key)
    try:
        # The wait for the workflow runs on the event loop, not in a worker thread (#8795).
        answer = await orders.lifecycle.stock(
            lambda: orders.lifecycle.recost_lot_call(lot_id, by, request_key=key)
        )
    except WorkflowRefused as refused:
        raise passed_through(int(refused.problem.get("status") or 409), refused.problem) from None
    if isinstance(answer, WorkflowAccepted):
        return accepted_response(answer)
    return answer


@router.post(
    "/inventory/items/{item_id}/use",
    response_model=MoveList,
    summary="Use some of an item",
    description=(
        "Takes `qty` FIFO, the named `lot_id` first, one `use` move per lot at that lot's "
        "cost now (a snapshot). A named lot with no stock on hand is 409 `lot_empty`. "
        "What no lot holds goes on the newest lot, below 0, flagged `needs_review`; an item "
        "with no lot opens a zero-cost `adjustment` lot of unknown cost. "
        "`entity` (`kind:ref`, such as `printer:<id>`) names what it was used on. A use of "
        "a durable or a service is 409 `handler_not_built` until K2 builds its handler."
    ),
    responses=write_codes(
        (404, "`item_not_found`, `lot_not_found` or `entity_not_found`"),
        (409, _ITEM_CODES + " or `lot_empty` (the named lot has no stock)"),
        (422, "`bad_quantity`, `bad_input`, " + _ENTITY),
    ),
)
async def use_item(
    item_id: UUID,
    body: UseInput,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "Take",
        MoveList,
        key=idempotency_key,
        subject=f"item:{item_id}",
        params=_item(item_id),
        body=body,
    )


@router.post(
    "/inventory/items/{item_id}/count",
    response_model=MoveList,
    summary="Count an item",
    description=(
        "Sets the item's whole `on_hand` (the sum of its lots) to the count. A lower count "
        "takes the difference FIFO as `adjust` moves; a higher one adds it to the newest "
        "lot at its cost, or to a new `adjustment` lot of unknown cost when there is none. "
        "The moves written; none when the count matches. The note says why."
    ),
    responses=write_codes(
        (404, "`item_not_found`"), (409, _ITEM_CODES), (422, "`bad_quantity` or `bad_input`")
    ),
)
async def count_item(
    item_id: UUID,
    body: CountInput,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "Count",
        MoveList,
        key=idempotency_key,
        subject=f"item:{item_id}",
        params=_item(item_id),
        body=body,
    )


# -- units -------------------------------------------------------------------------------


@router.get(
    "/inventory/items/{item_id}/units",
    response_model=UnitList,
    summary="An item's units",
    description="The item's units, oldest first; only those of `status` when given.",
    responses=codes((404, "`item_not_found`"), (409, _ITEM_CODES), _UNAVAILABLE),
)
async def list_units(
    item_id: UUID,
    inventory: InventoryDep,
    status_: Annotated[
        str | None,
        Query(alias="status", pattern=KIND_ID),
    ] = None,
) -> UnitList:
    read = await inventory.core.read(f"/items/{item_id}/units", params={"status": status_})
    return UnitList.model_validate(read)


@router.post(
    "/inventory/items/{item_id}/units",
    response_model=UnitList,
    status_code=status.HTTP_201_CREATED,
    summary="Receive units",
    description=(
        "`count` units in stock, each with a `receive` move, at `cost_minor` each in minor "
        "units of the shop currency (unknown when absent). `serials`, when given, has one "
        "entry per unit; a blank one is no serial. A serial is unique within the item "
        "(409 `serial_exists`)."
    ),
    responses=write_codes(
        (404, "`item_not_found` or `location_not_found`"),
        (409, _ITEM_CODES + " or `serial_exists`"),
        (422, "`bad_input`"),
    ),
)
async def receive_units(
    item_id: UUID,
    body: ReceiveUnits,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "ReceiveUnits",
        UnitList,
        key=idempotency_key,
        subject=f"item:{item_id}",
        params=_item(item_id),
        body=body,
    )


@router.post(
    "/inventory/items/{item_id}/terms",
    response_model=UnitList,
    status_code=status.HTTP_201_CREATED,
    summary="Receive a service term",
    description=(
        "One instance of a term service (a warranty, a plan): a unit in stock with a "
        "`receive` move, from `starts_at` to the item's `term_months` later, at "
        "`cost_minor` in minor units of the shop currency (unknown when absent). Each "
        "entry of `covers` (`unit:<id>` or `item:<id>`) gets a `covers` relation from the "
        "new unit (#9006). Only an item whose `receive` step is `receive.service_term` takes it."
    ),
    responses=write_codes(
        (404, "`item_not_found` or `entity_not_found` (an entry of `covers`)"),
        (409, _ITEM_CODES),
        (
            422,
            "`bad_input`, `relation_target_refused` (a `covers` entry of a kind the "
            "relation does not take), `bad_entity_ref` or `unknown_entity_kind` (a `covers` "
            "entry)",
        ),
    ),
)
async def receive_term(
    item_id: UUID,
    body: TermInput,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "ReceiveTerm",
        UnitList,
        key=idempotency_key,
        subject=f"item:{item_id}",
        params=_item(item_id),
        body=body,
    )


@router.get(
    "/inventory/units/{unit_id}",
    response_model=Unit,
    summary="A unit",
    description="The unit with its status, cost and service dates.",
    responses=codes((404, "`unit_not_found`"), _UNAVAILABLE),
)
async def get_unit(unit_id: UUID, inventory: InventoryDep) -> Unit:
    return Unit.model_validate(await inventory.core.read(f"/units/{unit_id}"))


@router.patch(
    "/inventory/units/{unit_id}",
    response_model=Unit,
    summary="Edit a unit",
    description=(
        "Only what is sent changes: its name, its serial (null or blank clears it; unique "
        "within the item), its location (null clears it) and its received date "
        "(`received_at`, which moves the unit's `receive` move and its spool's `created` "
        "event with it; a date after another of the unit's moves or its spool's events, or "
        "more than a day ahead, is 422 `bad_input`), and `printer_id`, the printer the "
        "unit is (null clears it; a unit put in service in a printer keeps that printer on "
        "its `use` move's `entity`, not here). No new stock moves."
    ),
    responses=write_codes(
        (404, "`unit_not_found`, `location_not_found` or `printer_not_found`"),
        (409, "`serial_exists`"),
        (422, "`bad_input`"),
    ),
)
async def patch_unit(
    unit_id: UUID,
    body: UnitPatch,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "UnitUpdate",
        Unit,
        key=idempotency_key,
        subject=f"unit:{unit_id}",
        params={"unit_id": str(unit_id)},
        body=body,
    )


@router.post(
    "/inventory/units/{unit_id}/status",
    response_model=Unit,
    summary="Change a unit's status",
    description=(
        "Leaving `in_stock` writes a move of -1 at the unit's cost (`in_service` a `use`, "
        "`sold` a `sell`, `retired` a `retire`, `scrapped` a `scrap`); coming back writes a "
        "`return` of +1; a change between two statuses out of stock moves no stock. "
        "`entity` (`kind:ref`) names what it went into or to. `entity` and `note` go on the "
        "move, so a change that writes none refuses them (422 `bad_input`). That includes a "
        "repeat of a change the unit already made: to resend one whose answer was lost, send "
        "the same `Idempotency-Key`, which answers the first change. A unit fitted in "
        "another is 409 `unit_installed`. A change to `sold` of a unit whose item is not "
        "for sale (the item's `effective_saleable`) is 409 `not_saleable`."
    ),
    responses=write_codes(
        (404, "`unit_not_found` or `entity_not_found`"),
        (409, "`unit_installed`, `not_saleable`, `step_not_applicable` or `handler_not_built`"),
        (422, "`bad_input`, " + _ENTITY),
    ),
)
async def set_unit_status(
    unit_id: UUID,
    body: UnitStatusInput,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "UnitStatus",
        Unit,
        key=idempotency_key,
        subject=f"unit:{unit_id}",
        params={"unit_id": str(unit_id)},
        body=body,
    )


# -- moves -------------------------------------------------------------------------------


@router.get(
    "/inventory/moves",
    response_model=MoveList,
    summary="Stock moves",
    description=(
        "Moves matching every filter given, newest first, up to `limit`. Each holds its "
        "cost when it was written (`unit_cost_minor`, `amount_minor`), a decimal string in "
        "minor units of the shop currency; `qty` below 0 takes stock."
    ),
    responses=codes(_UNAVAILABLE),
)
async def list_moves(
    inventory: InventoryDep,
    item_id: UUID | None = None,
    lot_id: UUID | None = None,
    unit_id: UUID | None = None,
    order_item_id: Annotated[str | None, Query(max_length=100, pattern=NO_NUL)] = None,
    limit: Annotated[int, Query(ge=1, le=1000)] = 200,
) -> MoveList:
    params = {
        "item_id": item_id,
        "lot_id": lot_id,
        "unit_id": unit_id,
        "order_item_id": order_item_id,
        "limit": limit,
    }
    return MoveList.model_validate(await inventory.core.read("/moves", params=params))


# -- kinds of move (#7925) ---------------------------------------------------------------


@router.get(
    "/inventory/move-kinds",
    response_model=MoveKindList,
    summary="Kinds of stock move",
    description=(
        "Every kind of stock move by id, with `archived` the archived ones too, and every "
        "status a unit can take. A `system` kind is one the code writes (`receive`, `use`, a "
        "count's `adjust`...); the rest are recorded through the move routes. `returned` "
        "(out: stock goes back to its supplier) and `replaced` (in: a replacement arrives) "
        "are built in."
    ),
    responses=codes(_UNAVAILABLE),
)
async def list_move_kinds(inventory: InventoryDep, archived: bool = False) -> MoveKindList:
    return MoveKindList.model_validate(
        await inventory.core.read("/move-kinds", params={"archived": archived})
    )


@router.get(
    "/inventory/move-kinds/{move_kind_id}",
    response_model=StockMoveKind,
    summary="A kind of stock move",
    responses=codes((404, "`move_kind_not_found`"), _UNAVAILABLE),
)
async def get_move_kind(move_kind_id: MoveKindId, inventory: InventoryDep) -> StockMoveKind:
    return StockMoveKind.model_validate(await inventory.core.read(f"/move-kinds/{move_kind_id}"))


@router.post(
    "/inventory/move-kinds",
    response_model=StockMoveKind,
    status_code=status.HTTP_201_CREATED,
    summary="Add a kind of stock move",
    description=(
        "`effect` `out` takes stock, `in` brings it; `tracking` (lot, unit or both; both "
        "when absent) says what it is recorded on; `kind_ids` limits it to those item kinds "
        "and their descendants. An out kind that tracks units names the `unit_status` a unit "
        "takes, made with `unit_status_label` when it is new; a label for a status that "
        "exists renames it, and a built-in status keeps its label (`bad_input`). "
        "`fields` is a JSON Schema of a "
        "move's `details`, in the subset an item kind's `attribute_schema` takes."
    ),
    responses=write_codes(
        (404, "`kind_not_found` (`kind_ids`)"),
        (409, "`move_kind_exists`"),
        (422, "`bad_property_schema` or `bad_input`"),
    ),
)
async def create_move_kind(
    body: MoveKindInput, inventory: InventoryDep, idempotency_key: IdempotencyKey = None
) -> JSONResponse:
    return await forward(
        inventory,
        "MoveKindCreate",
        StockMoveKind,
        key=idempotency_key,
        subject=f"move_kind:{body.id}",
        body=body,
    )


@router.patch(
    "/inventory/move-kinds/{move_kind_id}",
    response_model=StockMoveKind,
    summary="Edit a kind of stock move",
    description=(
        "Only what is sent changes; `kind_ids` null makes the kind apply to every item kind; "
        "`unit_status` null drops its unit status, which an out kind that tracks units "
        "refuses (`bad_input`). "
        "`unit_status_label` needs `unit_status` (`bad_input`) and renames that status as "
        "on a create. "
        "A kind's id and effect never change, and a `system` kind is not edited."
    ),
    responses=write_codes(
        (404, "`move_kind_not_found` or `kind_not_found`"),
        (409, "`move_kind_system`"),
        (422, "`bad_property_schema` or `bad_input`"),
    ),
)
async def patch_move_kind(
    move_kind_id: MoveKindId,
    body: MoveKindPatch,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "MoveKindUpdate",
        StockMoveKind,
        key=idempotency_key,
        subject=f"move_kind:{move_kind_id}",
        params={"move_kind_id": move_kind_id},
        body=body,
    )


async def _archive_move_kind(
    name: str, move_kind_id: str, inventory: InventoryDep, key: str | None
) -> JSONResponse:
    return await forward(
        inventory,
        name,
        StockMoveKind,
        key=key,
        subject=f"move_kind:{move_kind_id}",
        params={"move_kind_id": move_kind_id},
    )


@router.post(
    "/inventory/move-kinds/{move_kind_id}/archive",
    response_model=StockMoveKind,
    summary="Archive a kind of stock move",
    description="Its moves stay; it takes no new one. A `system` kind is not archived.",
    responses=write_codes((404, "`move_kind_not_found`"), (409, "`move_kind_system`")),
)
async def archive_move_kind(
    move_kind_id: MoveKindId, inventory: InventoryDep, idempotency_key: IdempotencyKey = None
) -> JSONResponse:
    return await _archive_move_kind("MoveKindArchive", move_kind_id, inventory, idempotency_key)


@router.post(
    "/inventory/move-kinds/{move_kind_id}/restore",
    response_model=StockMoveKind,
    summary="Restore an archived kind of stock move",
    responses=write_codes((404, "`move_kind_not_found`"), (409, "`move_kind_system`")),
)
async def restore_move_kind(
    move_kind_id: MoveKindId, inventory: InventoryDep, idempotency_key: IdempotencyKey = None
) -> JSONResponse:
    return await _archive_move_kind("MoveKindRestore", move_kind_id, inventory, idempotency_key)


@router.post(
    "/inventory/lots/{lot_id}/moves",
    response_model=MoveOutResult,
    summary="Record an out move of a lot",
    description=(
        "A move of an `out` kind (`returned`, or one people added) that takes `qty` of the "
        "lot (all it has on hand when absent) at the lot's cost. `at` back-dates it, never "
        "before the lot's last move; `details` are the kind's fields."
    ),
    responses=write_codes(
        (404, "`lot_not_found` or `move_kind_not_found`"),
        (409, f"`lot_empty`, {_RECORD_CODES} or {_ITEM_CODES}"),
        (422, "`bad_quantity`, `bad_move_details` or `bad_input`"),
    ),
)
async def record_lot_move(
    lot_id: UUID,
    body: MoveOut,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "LotMove",
        MoveOutResult,
        key=idempotency_key,
        subject=f"lot:{lot_id}",
        params={"lot_id": str(lot_id)},
        body=body,
    )


@router.post(
    "/inventory/units/{unit_id}/moves",
    response_model=MoveOutResult,
    summary="Record an out move of a unit",
    description=(
        "A move of an `out` kind that takes the unit, in stock, out of stock (-1 at its "
        "cost) and gives it the kind's `unit_status` (`returned` for `returned`). It takes "
        "no `qty`. `at` back-dates it, never before the unit's last move. The unit comes "
        "back in stock through `POST /inventory/units/{unit_id}/status`."
    ),
    responses=write_codes(
        (404, "`unit_not_found` or `move_kind_not_found`"),
        (409, f"`unit_not_in_stock`, `unit_installed`, {_RECORD_CODES} or {_ITEM_CODES}"),
        (422, "`bad_move_details` or `bad_input`"),
    ),
)
async def record_unit_move(
    unit_id: UUID,
    body: MoveOut,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "UnitMove",
        MoveOutResult,
        key=idempotency_key,
        subject=f"unit:{unit_id}",
        params={"unit_id": str(unit_id)},
        body=body,
    )


@router.post(
    "/inventory/items/{item_id}/moves",
    response_model=MoveInResult,
    status_code=status.HTTP_201_CREATED,
    summary="Bring stock in with a move of a configured kind",
    description=(
        "A move of an `in` kind (`replaced`, or one people added). An item counted in lots "
        "gets a new lot of `qty`; one counted in units gets `count` new units (one when "
        "absent), or one per `replaces_unit_ids`. The new stock has origin `move`. Stock it "
        "replaces (the item's own: `replaces_lot_id`, `replaces_unit_ids`) gives its cost "
        "and place, so a like-for-like swap keeps the stock's value; else `unit_cost_minor`, "
        "in the shop currency, or a cost unknown. Only stock that left with an out move of a "
        "configured kind is replaced, and only once. `at` back-dates it, at most a day ahead."
    ),
    responses=write_codes(
        (
            404,
            "`item_not_found`, `lot_not_found`, `unit_not_found`, `location_not_found` or "
            "`move_kind_not_found`",
        ),
        (
            409,
            f"{_RECORD_CODES}, {_ITEM_CODES}, `not_replaceable` (more of the lot than is "
            "left to replace, a unit whose newest move is not an out move of a "
            "configured kind, or a unit whose status was changed after it left, to another than "
            "its move gave it) or `already_replaced` (a unit replaced since it last left)",
        ),
        (422, "`bad_quantity`, `bad_move_details` or `bad_input`"),
    ),
)
async def record_item_move(
    item_id: UUID,
    body: MoveIn,
    inventory: InventoryDep,
    idempotency_key: IdempotencyKey = None,
) -> JSONResponse:
    return await forward(
        inventory,
        "ItemMove",
        MoveInResult,
        key=idempotency_key,
        subject=f"item:{item_id}",
        params=_item(item_id),
        body=body,
    )
