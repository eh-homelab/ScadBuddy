import type { Diagnostic, Problem, SourceCheck } from '../api/types'

/**
 * A refused save carries the parse check that refused it, as the `diagnostics` and
 * `log_tail` problem extensions — so the editor can mark the same lines the explicit
 * Check button would have, without asking again.
 */
export function refusedCheck(problem: Problem): SourceCheck | undefined {
  const raw = problem.diagnostics
  if (!Array.isArray(raw)) return undefined
  const diagnostics = raw.filter(
    (entry): entry is Diagnostic =>
      typeof entry === 'object' && entry !== null && 'severity' in entry && 'message' in entry,
  )
  const log = problem.log_tail
  return {
    ok: false,
    checked: true,
    timed_out: problem.timed_out === true,
    diagnostics,
    log_tail: Array.isArray(log) ? log.map(String) : [],
  }
}

/**
 * A delete refused because templates of mine are duplicates of this one carries their
 * slugs as the `slugs` problem extension (and the count as `duplicates`).
 */
export function trackingDuplicates(problem: Problem): string[] | undefined {
  const { duplicates, slugs } = problem
  if (typeof duplicates !== 'number' || duplicates < 1) return undefined
  if (!Array.isArray(slugs) || slugs.length === 0) return undefined
  return slugs.map(String)
}

/**
 * A delete refused because a render of the model is queued or running (#2387), most
 * often the preview its own page started: the `render_in_progress` problem extension.
 */
export function renderInProgress(problem: Problem): boolean {
  return problem.render_in_progress === true
}

/**
 * #6949 K1 (R-K1-23) — every code scadbuddy-core's inventory answers
 * (`tools/go/core/internal/inventory/routes/problems.go` `Codes`; `problems.test.ts` reads
 * that list), each as a sentence for a person. Go's detail is for a log; for the codes in
 * `WITH_DETAIL` it names the field or the reason, so the message adds it.
 */
const INVENTORY_MESSAGES: Record<string, string> = {
  // 404
  kind_not_found: 'That item kind is not there. It may have been merged or deleted.',
  item_not_found: 'That item is not there. It may have been merged or deleted.',
  lot_not_found: 'That lot is not there. It may have been merged or deleted.',
  unit_not_found: 'That unit is not there. It may have been merged or deleted.',
  location_not_found: 'That place is not there. Choose another place.',
  printer_not_found: 'That printer is not there. Choose another printer.',
  entity_not_found: 'Something this names is not there. It may have been merged or deleted.',
  operation_not_found: 'ScadBuddy has no record of that operation.',
  supplier_not_found: 'That supplier is not there. It may have been deleted.',
  offer_not_found: 'That offer is not there. It may have been deleted.',
  price_not_found: 'That price is not there. It may have been deleted.',
  invoice_not_found: 'That invoice is not there. It may have been deleted.',
  invoice_line_not_found: 'That invoice line is not there. It may have been removed from its invoice.',
  invoice_file_not_found: 'That invoice has no file. Attach one first.',
  shopping_item_not_found: 'That shopping list entry is not there. It may have been removed.',
  move_kind_not_found: 'That kind of move is not there. Choose another kind.',
  // 409
  move_kind_exists: 'A kind of move already has that id. Choose another id.',
  move_kind_system: 'ScadBuddy writes this kind of move itself. Choose another kind.',
  move_kind_archived: 'That kind of move is archived. Restore it first.',
  move_kind_not_applicable: 'That kind of move does not apply to this stock or this item.',
  wrong_effect: 'That kind of move goes the other way. Choose a kind that takes stock out, or one that brings it in.',
  unit_not_in_stock: 'That unit is not in stock, so this move cannot take it.',
  kind_exists: 'An item kind already has that id. Choose another id.',
  kind_in_use: 'The kind has items or live child kinds, or it is built in, so it cannot change like that.',
  kind_archived: 'The item kind, or the parent it goes under, is archived. Restore that first.',
  item_exists: 'An item of this kind already has that name. Choose another name.',
  lot_empty: 'That lot has no stock on hand. Take from another lot.',
  unit_installed: 'The unit is fitted in another unit. Take it out first.',
  not_saleable: 'This item is not for sale. Turn on "For sale" on the item or its kind first.',
  serial_exists: 'Another unit of this item has that serial.',
  filament_item_refused: 'Filament is kept on the Filament pages, not here.',
  step_not_applicable: 'This item cannot do that: its kind has no such step.',
  step_incomplete: "The item's kind has not set up this step yet. Finish the kind first.",
  handler_not_built: 'ScadBuddy cannot do this step for this kind yet.',
  wrong_counting: 'This item is counted another way: use lots for an item counted in lots, units for one counted in units, and a term for a term service.',
  recost_orders_moved: 'Orders kept taking from this lot while it was re-costed. Try again.',
  supplier_exists: 'A supplier already has that name. Choose another name.',
  supplier_archived: 'The supplier is archived. Restore the supplier first.',
  offer_exists: 'This supplier already has an offer of this item with that SKU.',
  price_from_invoice: 'This price came from an invoice. It goes with its invoice, so you cannot delete it alone.',
  invoice_exists: 'This supplier already has an invoice with that number.',
  invoice_confirmed: 'This invoice is confirmed. You can change only its note and its file.',
  import_run_changed: 'Another import changed this invoice since you read it. Read it again, then try again.',
  invoice_no_lines: 'This invoice has no lines. Add a line before you confirm it.',
  invoice_supplier_archived: 'The supplier is archived. Restore the supplier or move the invoice to another supplier.',
  invoice_currency: "The invoice is not in the shop's currency. Change the shop's currency or the invoice's currency.",
  invoice_not_reconciled: 'The total is not the lines plus shipping. Correct the amounts before you confirm.',
  invoice_line_refused: 'A line cannot be confirmed. Correct that line, then confirm again.',
  zero_cost_line_needs_value: 'A line costs nothing. Say what each such line is worth and the price per kg of its type, then confirm again.',
  invoice_line_over_adopted: 'A line takes in more stock than it received, so it cannot change until that line is corrected.',
  invoice_not_confirmed: 'Only a confirmed invoice can be amended, or have a line marked personal or made stock. Confirm it first.',
  line_personal: 'A personal line takes no links. Mark it as a business expense first.',
  line_linked: 'This line has links. Remove its links first: a personal or stock line takes none.',
  line_not_expense: 'Only an expense line can be made stock or an asset. This line is not an expense.',
  line_made_stock: 'This line made stock, so it cannot be marked personal.',
  invoice_personal_shipping: 'Every new line is personal, and a personal line takes no shipping, so the new shipping goes on no line. Add a business line, or re-spread over all lines.',
  link_currency: 'That order is in another currency than the invoice. Link the line to an order in the same currency.',
  link_order_not_submitted: 'That order is a storefront cart that has not been submitted yet. Link the line to a submitted order.',
  link_consumer_twice: 'Two links reach the same printer or order. Keep one link for each.',
  spool_refused: 'A spool on this invoice cannot be written. Check the spool and its type, then try again.',
  spool_type_refused: 'A new spool type on this invoice cannot be made. Check its code and names, then try again.',
  more_than_owed: 'That is more units than the line still owes. Receive at most the units it owes.',
  cursor_stale: 'The list changed while you paged through it. Go back to the first page.',
  // 422
  bad_move_details: "The details do not fit this kind of move's fields. Correct them, then try again.",
  kind_cycle: 'A kind cannot be under itself or under one of its own kinds. Choose another parent.',
  bad_quantity: 'Enter a quantity above 0.',
  bad_property_schema: 'The property keys are not valid.',
  bad_entity_ref: 'Something this names is not written correctly.',
  unknown_entity_kind: 'Something this names is of a kind ScadBuddy does not know.',
  class_open: "The item's kind has not chosen everything it needs yet. Set up the kind first.",
  class_invalid: 'Those kind settings do not go together.',
  bad_limit: 'Ask for 1 to 5000 rows.',
  bad_input: 'Some of the values are not correct. Check them and try again.',
  bad_property_value: 'A property value does not fit its key.',
  bad_invoice_ref: 'The invoice names a supplier, item or offer that is not there or cannot be used.',
  bad_proposed_item: 'A new item on a line is missing what its kind needs.',
  mixed_line_tax: 'Give a tax on every line, or on no line.',
  invoice_math: 'The invoice amounts cannot be worked out. Check the tax and the line amounts.',
  invoice_out_of_range: 'A line amount or the invoice total is too large.',
  bad_shopping_ref: 'The shopping list entry names an item or offer that is not there, or an offer of another item.',
  cost_too_high: 'The cost per unit is too large to keep. Check the amounts.',
  relation_target_refused: 'A service term covers only a unit or an item. Remove the other entry.',
  kind_counting_differs: 'That kind counts its items another way. Choose a kind with the same tracking and unit.',
  kind_special_differs: 'That kind is of another special type. Choose a kind of the same type.',
  kind_class_differs: 'That kind is another class of thing (consumable, durable or service). Choose a kind of the same class.',
  // 500
  inventory_activity_failed: 'The change stopped before it finished. Check the item before you try again.',
  // 503
  inventory_unavailable: 'ScadBuddy could not reach its inventory service. Try again in a moment.',
  owed_units_unavailable: 'Owed units are not available until the server update is complete. Try again later.',
}

/** The codes whose detail names the field or the reason, added to the message. */
const WITH_DETAIL = new Set(['bad_quantity', 'bad_property_schema', 'bad_input', 'class_invalid', 'bad_property_value', 'invoice_line_over_adopted'])

const name = (ref: unknown) => String(ref).replace(/^item_kind:/, '')
const value = (v: unknown) => (v == null ? 'not set' : String(v))

/** A person's message for an inventory problem, or undefined for a code it does not know. */
export function inventoryProblemMessage(problem: Problem): string | undefined {
  const code = typeof problem.code === 'string' ? problem.code : undefined
  const listed = Array.isArray(problem.problems) ? (problem.problems as Record<string, unknown>[]) : []
  if (code === 'steps_invalid') {
    const lines = listed.map((p) => `${String(p.step)}${p.owner ? ` (in ${name(p.owner)})` : ''}: ${String(p.reason)}.`)
    return ['A step cannot run as set up.', ...lines].join(' ')
  }
  if (code === 'missing_required_properties') {
    // R-K1-33: `missing` (keys) and `invalid` ({key, reason}); nothing was written.
    const missing = Array.isArray(problem.missing) ? (problem.missing as unknown[]).map(String) : []
    const invalid = Array.isArray(problem.invalid) ? (problem.invalid as Record<string, unknown>[]).map((p) => `${String(p.key)} (${String(p.reason)})`) : []
    const parts = [missing.length ? `Fill the required properties: ${missing.join(', ')}.` : '', invalid.length ? `Fix the values that do not fit: ${invalid.join(', ')}.` : '']
    return ['Nothing was saved.', ...parts.filter(Boolean)].join(' ')
  }
  if (code === 'class_changed') {
    // Go sends what changes in `problems: [{owner?, key, from, to}]`; no owner is the kind saved.
    const changes = listed.map((p) => `${p.owner ? `the kind ${name(p.owner)}'s` : "the kind's"} ${String(p.key)} from ${value(p.from)} to ${value(p.to)}`)
    return `This would change ${changes.length ? changes.join(', and ') : "the class of a kind"}, which has items. Its items keep their class.`
  }
  const message = code ? INVENTORY_MESSAGES[code] : undefined
  if (message && code && WITH_DETAIL.has(code) && problem.detail) return `${message} ${problem.detail}`
  return message
}
