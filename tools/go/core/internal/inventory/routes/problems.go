package routes

import (
	"errors"
	"slices"
	"strings"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/problem"
)

// Codes are the problem codes of the inventory's routes and activities, with their status,
// as inventory/problems.py PROBLEMS writes them: type problem.Base plus the code, and the
// code as a member. bad_property_schema, the entity reference codes and the two property
// codes of an item create or save (R-K1-33), missing_required_properties (members missing
// and invalid: [{key, reason}]) and bad_property_value, keep the entities' type. K1's new codes (R-K1-23): step_not_applicable, step_incomplete, handler_not_built,
// wrong_counting and recost_orders_moved (409); steps_invalid, class_changed, class_open,
// class_invalid and bad_input (422). A steps_invalid answer lists problems: [{owner?, step,
// handler, reason, missing?}]; a class_changed answer names the key it changes (owner, key,
// from, to). K3's purchasing codes (#9006): supplier_not_found, offer_not_found and
// price_not_found (404); supplier_exists, supplier_archived, offer_exists and
// price_from_invoice (409). K3's invoice codes: invoice_not_found and invoice_file_not_found
// (404); invoice_exists (with existing_invoice_id), invoice_confirmed and import_run_changed
// (409); the confirm's invoice_no_lines, invoice_supplier_archived, invoice_currency,
// invoice_not_reconciled (with difference) and invoice_line_refused (409; a refusal of a
// line's step keeps its own code, and each names the line's position);
// invoice_line_over_adopted (409, with line_id when the write can name the line: a line
// adopts more stock rows than it received, #9175); zero_cost_line_needs_value (409, with
// positions and type_cost_positions: a $0 line the confirm or the amend has no values for,
// #9301); the amend's
// invoice_not_confirmed (409, plan Task 10); invoice_line_not_found (404, the links' and a
// receive of owed units'), link_currency and link_order_not_submitted (409), and
// link_consumer_twice (422, plan Task 11);
// bad_invoice_ref, bad_proposed_item, mixed_line_tax, invoice_math and
// invoice_out_of_range (422). K3's spool codes: spool_refused and spool_type_refused (409).
// K3's shopping list codes (plan Task 12): shopping_item_not_found (404) and
// bad_shopping_ref (422); cost per unit's cost_too_high (422, plan Task 13). A receive of
// owed units (#8778 Ruling D7): more_than_owed (409, with owed_units), and
// owed_units_unavailable (503) for a line that owes units before the API's migration. The
// item list's cursor_stale (409, #10911): its after names no item. A unit's printer_id
// (#10937): printer_not_found (404). A personal line (#9290): line_personal (409, its
// links' refusal), and a confirmed line's kind change's line_made_stock (409, with kind),
// line_linked (409, with links) and, for a line made stock or asset (#9291),
// line_not_expense (409, with kind), and the amend's invoice_personal_shipping (409, with
// shipping: shipping that only new personal lines could take). The move kinds (#7925):
// move_kind_not_found (404); move_kind_exists, move_kind_system (a kind the code writes),
// move_kind_archived, move_kind_not_applicable (its tracking or item kinds), wrong_effect
// (an in kind on an out route, or the reverse) and unit_not_in_stock (409); and
// bad_move_details (422: details that do not fit the kind's fields).
var Codes = map[string]int{
	// 404
	"kind_not_found": 404, "item_not_found": 404, "lot_not_found": 404, "unit_not_found": 404,
	"location_not_found": 404, "printer_not_found": 404, "entity_not_found": 404, "operation_not_found": 404,
	"supplier_not_found": 404, "offer_not_found": 404, "price_not_found": 404,
	"invoice_not_found": 404, "invoice_file_not_found": 404, "invoice_line_not_found": 404, "shopping_item_not_found": 404,
	"move_kind_not_found": 404,
	// 409
	"kind_exists": 409, "kind_in_use": 409, "kind_archived": 409, "item_exists": 409,
	"lot_empty": 409, "unit_installed": 409, "not_saleable": 409, "serial_exists": 409,
	"step_not_applicable": 409, "step_incomplete": 409, "handler_not_built": 409,
	"wrong_counting": 409, "recost_orders_moved": 409,
	"supplier_exists": 409, "supplier_archived": 409, "offer_exists": 409, "price_from_invoice": 409,
	"invoice_exists": 409, "invoice_confirmed": 409, "import_run_changed": 409,
	"invoice_no_lines": 409, "invoice_supplier_archived": 409, "invoice_currency": 409, "invoice_not_reconciled": 409,
	"invoice_line_refused": 409, "invoice_line_over_adopted": 409, "invoice_not_confirmed": 409, "link_currency": 409, "link_order_not_submitted": 409,
	"spool_refused": 409, "spool_type_refused": 409, "zero_cost_line_needs_value": 409, "more_than_owed": 409,
	"cursor_stale": 409, "line_personal": 409, "line_made_stock": 409, "line_linked": 409, "line_not_expense": 409,
	"invoice_personal_shipping": 409,
	"move_kind_exists":          409, "move_kind_system": 409, "move_kind_archived": 409, "move_kind_not_applicable": 409,
	"wrong_effect": 409, "unit_not_in_stock": 409,
	// 422
	"kind_cycle": 422, "bad_quantity": 422, "bad_property_schema": 422, "bad_entity_ref": 422,
	"unknown_entity_kind": 422, "steps_invalid": 422, "class_changed": 422, "class_open": 422,
	"class_invalid": 422, "bad_input": 422, "bad_limit": 422,
	"missing_required_properties": 422, "bad_property_value": 422, "relation_target_refused": 422,
	"kind_counting_differs": 422, "kind_special_differs": 422, "kind_class_differs": 422,
	"bad_invoice_ref": 422, "bad_proposed_item": 422, "mixed_line_tax": 422, "invoice_math": 422,
	"invoice_out_of_range": 422, "link_consumer_twice": 422, "bad_shopping_ref": 422, "cost_too_high": 422,
	"bad_move_details": 422,
	// 500: an activity that Temporal closed without an answer (an operation's error only).
	"inventory_activity_failed": 500,
	// 503: a read of an operation with no row that could not ask Temporal
	// (store.ErrTemporalUnavailable), as core_client.py unavailable writes it.
	"inventory_unavailable": 503,
	// 503: a line that owes units before the API's migration (store.OwedMigration).
	"owed_units_unavailable": 503,
}

// problemOf is a read's error as the route answers it: a refusal as its problem document,
// every other error as it is (crud answers a database out of reach with a 503).
func problemOf(err error) error {
	var refused *problem.Refused
	if !errors.As(err, &refused) {
		return err
	}
	body := refused.Body()
	p := &httpx.Problem{Status: refused.Status, Detail: refused.Detail, Type: body["type"].(string)}
	keys := make([]string, 0, len(body))
	for k := range body {
		switch k {
		case "type", "title", "status", "detail":
		default:
			keys = append(keys, k)
		}
	}
	// code first, as core/problems.py ApiError writes its extensions; the rest by name.
	slices.SortFunc(keys, func(a, b string) int {
		if a == "code" || b == "code" {
			return map[bool]int{true: -1, false: 1}[a == "code"]
		}
		return strings.Compare(a, b)
	})
	for _, k := range keys {
		p.Extensions = append(p.Extensions, httpx.Field{Key: k, Value: body[k]})
	}
	return p
}

// refuse is the problem code at its status, with detail.
func refuse(code, detail string) error {
	return problemOf(&problem.Refused{Status: Codes[code], Code: code, Detail: detail})
}
