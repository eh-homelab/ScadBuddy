import { z } from 'zod'
import { invoiceProposalClient } from '../api/invoiceProposal.js'
import { ownerOf } from '../approvals/mcp.js'
import { liveImportHolder } from '../purchasing/importHolder.js'
import { ok } from './call.js'
import { linkingTools, type LinkKind } from './filamentLinks.js'
import {
  answer,
  changes,
  decimalOf,
  empty,
  itemId,
  keyed,
  note,
  noNul,
  offerFields,
  offerId,
  oneOf,
  positive,
  supplierId,
  text,
  wrote,
} from './inventory.js'
import { INVENTORY_UI_PATH_NOTE } from './inventoryLinks.js'
import { backendPage, PAGED, pageInput } from './pagination.js'
import { defineTool, json, ToolError, type Tool } from './registry.js'

// Purchasing for every item (#9006, K3 plan Task 15; spec 2026-11-21-inventory-and-purchasing-design.md
// §6.5–6.7): suppliers, their offers and price points, invoices in the one line model, line links,
// the shopping list, the purchasing metrics and the cost per unit. Each tool calls the
// `/api/v1/inventory/*` routes (backend/scadbuddy/api/inventory_purchasing.py, api/inventory.py),
// which forward to scadbuddy-core. Each write sends an `Idempotency-Key` per step (`keyed`), so a
// retried call writes once. A write that runs past 15 s answers 202 (`wrote`), and the tool never
// sends it again. Reads are `read`; writes are `write`; confirm and amend make stock and costs, so
// they are `outward`. Nothing here reaches Bambuddy except through the filament sync (D16).
//
// The old names (the `filament_*` purchasing tools, `filament_purchasing_metrics`,
// `filament_cost_per_kg` and `inventory_offer_*`) are aliases for one release (R-K3-8): the same
// tool under the old name (`aliasOf`). #9011 removes them with the compatibility views.

const SOURCE = "ScadBuddy's purchasing records"

const invoiceId = z.guid().describe("An invoice's id, as invoice_list gives it")
const lineId = z.guid().describe("An invoice line's id, as invoice_get gives it")
const priceId = z.guid().describe("A price point's id, as price_list gives it")
const shoppingId = z.guid().describe("A shopping list row's id, as shopping_list gives it")
const money = decimalOf(8, 4)
const day = z.iso.date()

const LINE_FIELDS =
  'A line is `{description, quantity, unit_price, line_subtotal?, line_tax?, sku?, colour_code?, kind?, item_id?, offer_id?, ' +
  'pack_size?, received_units?, owed_units?, proposed_item?, adopt_ids?, received_at?}`. `kind` is `stock` (the default), `expense` or ' +
  '`asset`. A stock line names its `item_id`, of any kind, or a `proposed_item` that the confirm makes; a good that is not ' +
  "filament is made only when a person confirms. `quantity` counts the packs billed; `pack_size` is the offer's, else 1; " +
  '`received_units` is what came, when it is not `quantity * pack_size`. `owed_units` is what is billed and still coming ' +
  '(a back-order): the confirm receives `received_units` only, and invoice_receive_owed receives the rest later at the ' +
  "line's unit cost; give `received_units` with it (0 is allowed only with `owed_units` above 0). " +
  '`adopt_ids` names lots, units or spools that ' +
  'the line takes instead of new stock (invoice_candidates lists them). Money is a decimal string.'

// A line's fields are the API's `InvoiceLineInput` (backend/scadbuddy/inventory/purchasing_models.py).
// The API checks their values and refuses any other field. The shape names them so that `aliasOf`
// can refuse an old field in a line by name.
const line = z.looseObject(
  Object.fromEntries(
    [
      'description',
      'quantity',
      'unit_price',
      'line_subtotal',
      'line_tax',
      'sku',
      'colour_code',
      'kind',
      'item_id',
      'offer_id',
      'pack_size',
      'received_units',
      'owed_units',
      'proposed_item',
      'adopt_ids',
      'received_at',
    ].map((key) => [key, z.unknown().optional()]),
  ),
)

const lines = z.array(line).max(500).describe('The whole list of lines. ' + LINE_FIELDS)

// The values a person gives a confirm or an amend for each line that costs 0 (#9301).
const zeroCost = z
  .array(
    z.object({
      position: z.number().int().min(1).describe("The $0 line's position"),
      offer_value_minor: z.number().int().min(1).describe("What one pack is worth, in minor units of the invoice's currency"),
      type_cost_per_kg: decimalOf(8, 4).optional().describe("A spool-type line's type price per kg, in major units"),
    }),
  )
  .optional()
  .describe('The values the person gave for each line that costs 0')

/**
 * The proposal route is Go's (#8774). Until core serves the area `invoice-proposals`, the path goes
 * on to Python, which answers a 404 with no `code`; each refusal of Go's has one. That 404 is
 * `PROPOSAL_UNSERVED`, written `(HTTP 404, proposal_unserved)` as a code of Go's is, so the
 * invoice-import flow ends `assistant` with that reason and the invoice page says why.
 */
const PROPOSAL_UNSERVED = 'proposal_unserved'

async function proposalOk<T>(pending: Promise<{ data?: T; error?: unknown; response: Response }>, what: string): Promise<T> {
  const result = await pending
  const status = result.response.status
  const problem = result.error as { code?: unknown; detail?: unknown } | undefined
  const code = problem?.code
  if (status === 404 && typeof code !== 'string') {
    throw new ToolError(
      `${what} failed (HTTP ${status}, ${PROPOSAL_UNSERVED}): this server does not serve the invoice proposal yet (core area invoice-proposals)`,
      status,
      undefined,
      PROPOSAL_UNSERVED,
    )
  }
  if (!result.response.ok && typeof code === 'string') {
    // The detail is the backend's text, so it is untrusted; the code is the ToolError's `problem`.
    throw new ToolError(`${what} failed (HTTP ${status}, ${code})`, status, typeof problem?.detail === 'string' ? problem.detail : undefined, code)
  }
  return ok(Promise.resolve(result as { data: T; error?: unknown; response: Response }), what)
}

/** A colour given for a Bambu colour code: Go's `bodyColours` checks the same bounds. */
const givenColour = z.object({
  name: z.string().trim().min(1).max(128),
  rgba: z
    .array(z.string().regex(/^#?[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/))
    .min(1)
    .max(17)
    .describe('The colours, `RRGGBB` or `RRGGBBAA` hex, with or without `#`'),
})

const generic: Tool[] = [
  defineTool({
    name: 'supplier_list',
    label: 'List suppliers',
    description:
      'The shops the user buys from, by name, each with its `product_count` (its unarchived offers of every item). Give ' +
      '`supplier_id` to read one supplier, archived or not. Archived suppliers only with `archived`.',
    input: z.object({ supplier_id: supplierId.optional().describe("A supplier's id; omit to list"), archived: z.boolean().default(false) }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/inventory/suppliers', 'GET /api/v1/inventory/suppliers/{supplier_id}'],
    handler: async ({ supplier_id, archived }, { backend }) =>
      json(
        supplier_id === undefined
          ? await ok(backend.GET('/api/v1/inventory/suppliers', { params: { query: { archived } } }), 'list the suppliers')
          : await ok(backend.GET('/api/v1/inventory/suppliers/{supplier_id}', { params: { path: { supplier_id } } }), `read supplier ${supplier_id}`),
      ),
  }),

  defineTool({
    name: 'supplier_upsert',
    label: 'Add or edit a supplier',
    description:
      'Add a supplier (no `supplier_id`), or edit one: only the `fields` given change, and `null` clears a nullable one. A ' +
      'new supplier needs `name`; it may have `website` (an http or https URL), `customer_number` and `note`. `archived: ' +
      'true` takes a supplier off the lists and frees its name; `false` puts it back. 409 `supplier_exists` when an ' +
      'unarchived supplier has the name. Only what the user says. Writes ScadBuddy only.',
    input: z.object({
      supplier_id: supplierId.optional().describe("A supplier's id; omit to add"),
      fields: z.record(z.string(), z.unknown()).default({}).describe('The supplier fields to set'),
      archived: z.boolean().optional(),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/inventory/suppliers', 'PATCH /api/v1/inventory/suppliers/{supplier_id}'],
    summarize: ({ supplier_id, fields }) => (supplier_id ? `Edit supplier ${supplier_id}` : `Add supplier ${String(fields['name'] ?? '')}`.trim()),
    handler: async ({ supplier_id, fields, archived }, { backend, callKey }) => {
      if (supplier_id === undefined) {
        if (archived !== undefined) throw new ToolError('archived needs a supplier_id')
        return json(await wrote(backend.POST('/api/v1/inventory/suppliers', { body: fields as never, ...keyed(callKey, 'add') }), 'add a supplier'))
      }
      const body = archived === undefined ? fields : { ...fields, archived }
      return json(
        await wrote(
          backend.PATCH('/api/v1/inventory/suppliers/{supplier_id}', { params: { path: { supplier_id } }, body: body as never, ...keyed(callKey, 'edit') }),
          `edit supplier ${supplier_id}`,
        ),
      )
    },
  }),

  defineTool({
    name: 'supplier_stats',
    label: 'Read supplier stats',
    description:
      'Per supplier with a confirmed invoice, archived ones too (`archived`): `spend` (the sum of its confirmed lines\' ' +
      '`allocated_cost`, a decimal string), `received` (what its lines received of each kind: units, or the lots\' ' +
      'quantity), and of the filament spools they made, `spool_count`, `remaining_g` (of the unarchived ones) and `consumed_g`.',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/inventory/suppliers/stats'],
    handler: async (_input, { backend }) => json(await ok(backend.GET('/api/v1/inventory/suppliers/stats', {}), 'read the supplier stats')),
  }),

  defineTool({
    name: 'offer_list',
    label: 'List supplier offers',
    description:
      'Supplier offers of items of any kind, filament included, by SKU, each with its pack (`pack_size` units of ' +
      "`pack_uom`), its purchase `url` and its newest pack price (`latest_price`, in major units of its `currency`). Give " +
      "`item_id` for an item's offers or `supplier_id` for a supplier's (one SKU may cover several items, a bundle); with " +
      "`archived`, archived offers too; these list by SKU and page. Give `offer_id` for that offer's pack prices instead, " +
      `newest first, all at once (no \`limit\` or \`cursor\`).${PAGED}` +
      INVENTORY_UI_PATH_NOTE,
    input: z.object({
      item_id: itemId.optional(),
      supplier_id: supplierId.optional(),
      offer_id: offerId.optional(),
      archived: z.boolean().default(false),
      ...pageInput,
    }),
    risk: 'read',
    source: SOURCE,
    routes: [
      'GET /api/v1/inventory/items/{item_id}/offers',
      'GET /api/v1/inventory/suppliers/{supplier_id}/offers',
      'GET /api/v1/inventory/offers/{offer_id}/prices',
    ],
    handler: async (args, { backend }) => {
      const { item_id, supplier_id, offer_id, archived } = args
      const by = oneOf({ item_id, supplier_id, offer_id })
      if (by === 'offer_id') {
        if (args.limit !== undefined || args.cursor !== undefined) throw new ToolError('`limit` and `cursor` page the offers, not an offer\'s prices')
        return answer(await ok(backend.GET('/api/v1/inventory/offers/{offer_id}/prices', { params: { path: { offer_id: offer_id! } } }), `list the prices of offer ${offer_id}`))
      }
      const listed = await backendPage(args, (offer: { id: string }) => offer.id, 'offer_list', async ({ limit, after }) => {
        const query = { archived, limit, ...(after === undefined ? {} : { after }) }
        const body =
          by === 'supplier_id'
            ? await ok(
                backend.GET('/api/v1/inventory/suppliers/{supplier_id}/offers', { params: { path: { supplier_id: supplier_id! }, query } }),
                `list the offers of supplier ${supplier_id}`,
              )
            : await ok(backend.GET('/api/v1/inventory/items/{item_id}/offers', { params: { path: { item_id: item_id! }, query } }), `list the offers of item ${item_id}`)
        return { items: body.offers, total: body.total ?? null }
      })
      return answer({ offers: listed.items, next_cursor: listed.next_cursor, total: listed.total })
    },
  }),

  defineTool({
    name: 'offer_upsert',
    label: 'Add or edit a supplier offer',
    description:
      'Add an offer of an item of any kind at a supplier (no `offer_id`; `fields` needs `item_id`, `supplier_id` and ' +
      '`sku`), or edit one: only the `fields` given change, and `null` clears `url` or `note`. A SKU is unique per supplier ' +
      'and item among the unarchived, in any case (409 `offer_exists`); the same SKU for two items is a bundle and is ' +
      'allowed. `archived: true` archives it, which frees its SKU; its prices stay. Add its pack price with price_add. ' +
      'Writes ScadBuddy only; the filament sync sends a filament offer to Bambuddy.' +
      INVENTORY_UI_PATH_NOTE,
    input: z.object({
      offer_id: offerId.optional().describe("An offer's id; omit to add"),
      fields: offerFields.default({}),
      archived: z.literal(true).optional(),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/inventory/offers', 'PATCH /api/v1/inventory/offers/{offer_id}', 'POST /api/v1/inventory/offers/{offer_id}/archive'],
    summarize: ({ offer_id, fields, archived }) =>
      (offer_id ? `Edit supplier offer ${offer_id}` : `Add supplier offer ${fields.sku ?? ''}`.trim()) + (archived ? ' and archive it' : ''),
    handler: async ({ offer_id, fields, archived }, { backend, callKey }) => {
      let row
      if (offer_id === undefined) {
        const { item_id, supplier_id, sku } = fields
        if (item_id === undefined || supplier_id === undefined || sku === undefined) {
          throw new ToolError('a new offer needs `item_id`, `supplier_id` and `sku` in `fields`')
        }
        if (archived) throw new ToolError('archived needs an offer_id')
        const added = await wrote(
          backend.POST('/api/v1/inventory/offers', { body: { ...changes(fields), item_id, supplier_id, sku }, ...keyed(callKey, 'add') }),
          'add a supplier offer',
        )
        return isStillRunning(added) ? json(added) : answer(added, 'offer')
      }
      if (fields.item_id !== undefined || fields.supplier_id !== undefined) {
        throw new ToolError("an offer's item and supplier do not change: archive it and add another")
      }
      const path = { params: { path: { offer_id } } }
      if (!empty(fields)) {
        row = await wrote(backend.PATCH('/api/v1/inventory/offers/{offer_id}', { ...path, body: changes(fields), ...keyed(callKey, 'edit') }), `edit offer ${offer_id}`)
        // A 202: the edit still runs, so the archive waits for the model to read the offer again.
        if (isStillRunning(row)) return json(row)
      } else if (!archived) throw new ToolError('nothing to change: give `fields` or `archived`')
      if (archived) {
        row = await wrote(backend.POST('/api/v1/inventory/offers/{offer_id}/archive', { ...path, ...keyed(callKey, 'archive') }), `archive offer ${offer_id}`)
        if (isStillRunning(row)) return json(row)
      }
      return answer(row, 'offer')
    },
  }),

  defineTool({
    name: 'price_list',
    label: 'List price points',
    description:
      "An offer's price points (`offer_id`), or every price point of an item's offers (`item_id`, with the supplier and " +
      'SKU), newest first. `price` is per pack; `price_per_unit` is per unit of the pack, and `price_per_kg` is per kg for a ' +
      'filament item. Points of archived offers and suppliers stay, marked. Give one of the two.' +
      INVENTORY_UI_PATH_NOTE,
    input: z.object({ offer_id: offerId.optional(), item_id: itemId.optional() }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/inventory/offers/{offer_id}/prices', 'GET /api/v1/inventory/items/{item_id}/prices'],
    handler: async ({ offer_id, item_id }, { backend }) => {
      if (oneOf({ offer_id, item_id }) === 'offer_id') {
        return answer(await ok(backend.GET('/api/v1/inventory/offers/{offer_id}/prices', { params: { path: { offer_id: offer_id! } } }), `list the prices of offer ${offer_id}`))
      }
      return answer(await ok(backend.GET('/api/v1/inventory/items/{item_id}/prices', { params: { path: { item_id: item_id! } } }), `list the prices of item ${item_id}`))
    },
  }),

  defineTool({
    name: 'price_add',
    label: 'Add a pack price to an offer',
    description:
      "A pack price of a supplier offer (`manual`): `price` is one pack's, in major units of `currency` (`4.99`; up to 4 " +
      "decimals), in any ISO currency, the shop's `orders_currency` when absent; `on_date` is today when absent. The newest " +
      "by date is the offer's `latest_price`, which a receive of the item prefills its cost from. Only what the user says. " +
      'Writes ScadBuddy only.' +
      INVENTORY_UI_PATH_NOTE,
    input: z.object({
      offer_id: offerId,
      price: money,
      currency: z.string().regex(/^[A-Z]{3}$/).optional().describe('An ISO 4217 code: `USD`, `EUR`, ...'),
      on_date: day.optional(),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/inventory/offers/{offer_id}/prices'],
    summarize: ({ offer_id, price, currency }) => `Add the pack price ${price}${currency ? ` ${currency}` : ''} to offer ${offer_id}`,
    handler: async ({ offer_id, ...body }, { backend, callKey }) => {
      const done = await wrote(
        backend.POST('/api/v1/inventory/offers/{offer_id}/prices', { params: { path: { offer_id } }, body, ...keyed(callKey, 'price') }),
        `add a price to offer ${offer_id}`,
      )
      return isStillRunning(done) ? json(done) : answer(done, 'price')
    },
  }),

  defineTool({
    name: 'price_delete',
    label: 'Delete a price point',
    description:
      'Delete a manual price point. 409 `price_from_invoice` for one an invoice made: it goes with its invoice. Only when ' +
      'the user asks. Writes ScadBuddy only.',
    input: z.object({ price_id: priceId }),
    risk: 'write',
    source: SOURCE,
    routes: ['DELETE /api/v1/inventory/prices/{price_id}'],
    summarize: ({ price_id }) => `Delete price point ${price_id}`,
    handler: async ({ price_id }, { backend, callKey }) => {
      const done = await wrote(backend.DELETE('/api/v1/inventory/prices/{price_id}', { params: { path: { price_id } }, ...keyed(callKey, 'delete') }), `delete price point ${price_id}`)
      return json(isStillRunning(done) ? done : { deleted: price_id })
    },
  }),

  defineTool({
    name: 'price_sheet',
    label: "Read a supplier's price sheet",
    description:
      "One row per unarchived offer of a supplier, of every item, by the spool type's code, else the item's name: its newest " +
      'and previous price points and `change_pct`, the change between them in percent (of the price per kg for a filament ' +
      'offer, else of the price per unit; `null` without two points).',
    input: z.object({ supplier_id: supplierId }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/inventory/suppliers/{supplier_id}/price-sheet'],
    handler: async ({ supplier_id }, { backend }) =>
      json(await ok(backend.GET('/api/v1/inventory/suppliers/{supplier_id}/price-sheet', { params: { path: { supplier_id } } }), `read the price sheet of supplier ${supplier_id}`)),
  }),

  defineTool({
    name: 'invoice_list',
    label: 'List invoices',
    description:
      'Invoices of every kind of good, newest `invoice_date` first. Filter by `supplier_id` and `status` (`draft` or ' +
      '`confirmed`). Each has `difference` (its total less its lines and shipping), `reconciles`, `line_count`, ' +
      `\`spool_count\` and a \`file\` pointer. Money is a decimal string.${PAGED}`,
    input: z.object({ supplier_id: supplierId.optional(), status: z.enum(['draft', 'confirmed']).optional(), ...pageInput }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/inventory/invoices'],
    handler: async (args, { backend }) => {
      const { supplier_id, status } = args
      const listed = await backendPage(args, (invoice: { id: string }) => invoice.id, 'invoice_list', async ({ limit, after }) => {
        const body = await ok(
          backend.GET('/api/v1/inventory/invoices', { params: { query: { supplier_id, status, limit, ...(after === undefined ? {} : { after }) } } }),
          'list the invoices',
        )
        return { items: body.invoices, total: body.total ?? null }
      })
      return json({ invoices: listed.items, next_cursor: listed.next_cursor, total: listed.total })
    },
  }),

  defineTool({
    name: 'invoice_get',
    label: 'Read an invoice',
    description:
      'One invoice with its lines: each line has its kind, its billed, received, free and short units, its tax, ' +
      '`allocated_cost` (with its share of shipping), its unit cost, what it `made` (lots and units, with a unit\'s spool) ' +
      'and its `links` to other entities.',
    input: z.object({ invoice_id: invoiceId }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/inventory/invoices/{invoice_id}'],
    handler: async ({ invoice_id }, { backend }) =>
      json(await ok(backend.GET('/api/v1/inventory/invoices/{invoice_id}', { params: { path: { invoice_id } } }), `read invoice ${invoice_id}`)),
  }),

  defineTool({
    name: 'invoice_candidates',
    label: "Read what an invoice's lines could be",
    description:
      'Per line of an invoice (by `position`): the `items` it could be (by the supplier\'s offer SKU, the item\'s `mpn`, ' +
      "the item's name in the description, or the line's `colour_code`), and the stock it could `adopt` instead of new " +
      'stock: the lots and units of those items that no invoice line received, and for a filament item the spools of its ' +
      'material and colour, uncosted first. A costed spool with no invoice line may be adopted after the person agrees, ' +
      'and the line cost replaces its own. Use it before a line makes new stock, so stock the user already has is costed, ' +
      'not added twice. When a line has more candidates than you can place, ask the person. With `new_lines` (the lines ' +
      'an invoice_amend will add, in order) it reads their candidates instead, at the positions the amend gives them: ' +
      "after the invoice's last line. Reads only.",
    input: z.object({
      invoice_id: invoiceId,
      new_lines: z
        .array(
          z.object({
            description: z.string().max(500).optional(),
            sku: z.string().nullable().optional(),
            colour_code: z.string().nullable().optional(),
            item_id: z.string().uuid().nullable().optional(),
            proposed_item: z.record(z.string(), z.unknown()).nullable().optional(),
          }),
        )
        .max(200)
        .optional(),
    }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/inventory/invoices/{invoice_id}/candidates', 'POST /api/v1/inventory/invoices/{invoice_id}/candidates'],
    handler: async ({ invoice_id, new_lines }, { backend }) =>
      json(
        await ok(
          new_lines === undefined
            ? backend.GET('/api/v1/inventory/invoices/{invoice_id}/candidates', { params: { path: { invoice_id } } })
            : backend.POST('/api/v1/inventory/invoices/{invoice_id}/candidates', { params: { path: { invoice_id } }, body: { lines: new_lines } as never }),
          `read the candidates of invoice ${invoice_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'invoice_upsert',
    label: 'Add or edit an invoice draft',
    description:
      'Without `invoice_id`, add a draft: `fields` needs `supplier_id`, `invoice_date`, `currency`, `subtotal` and `total`, ' +
      'and may have `number`, `shipping`, `tax` and `note`. With `invoice_id`, edit a draft: the `fields` given change, and ' +
      'when `lines` is sent, it replaces every line. Tax and shipping are spread over the lines on each write: give ' +
      '`line_tax` on every line or on none. 409 `invoice_exists` (with `existing_invoice_id`) for a number the supplier ' +
      'has; a confirmed invoice takes a `note` only (use invoice_amend to add lines). An edit with both `fields` and ' +
      '`lines` is two requests: if the second fails, the header change stays. ' +
      LINE_FIELDS +
      ' Only what the user says. Writes ScadBuddy only.',
    input: z.object({
      invoice_id: invoiceId.optional().describe("An invoice's id; omit to add"),
      fields: z.record(z.string(), z.unknown()).default({}).describe('The invoice header fields'),
      lines: lines.optional(),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/inventory/invoices', 'PATCH /api/v1/inventory/invoices/{invoice_id}', 'PUT /api/v1/inventory/invoices/{invoice_id}/lines'],
    summarize: ({ invoice_id, fields }) => (invoice_id ? `Edit invoice ${invoice_id}` : `Add invoice ${String(fields['number'] ?? '')}`.trim()),
    handler: async ({ invoice_id, fields, lines: given }, { backend, callKey }) => {
      // The link to an import session is the import route's alone (#6267): a model edit must not move it.
      if ('import_run_id' in fields || 'if_import_run_id' in fields) {
        throw new ToolError('`import_run_id` and `if_import_run_id` are not yours to set; leave them out')
      }
      if (invoice_id === undefined) {
        return json(await wrote(backend.POST('/api/v1/inventory/invoices', { body: { ...fields, lines: given ?? [] } as never, ...keyed(callKey, 'add') }), 'add an invoice'))
      }
      if (Object.keys(fields).length === 0 && given === undefined) throw new ToolError('give fields or lines to change')
      const path = { params: { path: { invoice_id } } }
      let result: unknown
      if (Object.keys(fields).length > 0) {
        result = await wrote(backend.PATCH('/api/v1/inventory/invoices/{invoice_id}', { ...path, body: fields as never, ...keyed(callKey, 'edit') }), `edit invoice ${invoice_id}`)
        if (isStillRunning(result)) return json(result)
      }
      if (given !== undefined) {
        result = await wrote(
          backend.PUT('/api/v1/inventory/invoices/{invoice_id}/lines', { ...path, body: { lines: given } as never, ...keyed(callKey, 'lines') }),
          `replace the lines of invoice ${invoice_id}`,
        )
      }
      return json(result)
    },
  }),

  defineTool({
    name: 'invoice_confirm',
    label: 'Confirm an invoice',
    description:
      "Confirm a draft invoice in one transaction: each stock line makes its item (a `proposed_item`, with its offer at the " +
      "invoice's supplier) and receives its lot or units, or adopts the stock in `adopt_ids`, at the line's unit cost; a " +
      'filament line makes or fills its spools. An expense or asset line receives nothing. Each line with an offer gets an ' +
      'invoice price point. A confirmed invoice is frozen; confirming it again changes nothing. 409, with nothing written, ' +
      "for no lines, a currency other than the shop's, a total more than 0.05 off its lines plus shipping, or a line that " +
      'cannot be confirmed (the refusal names its position). A line whose `line_total` is 0 (a gift, a free sample) needs ' +
      'an entry in `zero_cost`; without one the confirm is 409 `zero_cost_line_needs_value`, whose `positions` are those ' +
      'lines and `type_cost_positions` the spool-type lines among them. Then ask the person, for each line, what one pack ' +
      "is worth (`offer_value_minor`, in minor units of the invoice's currency: 12.50 USD is 1250), and for a spool-type " +
      "line the type's price per kg (`type_cost_per_kg`; offer the type's current cost, else the pack's worth over its " +
      'label kg), and confirm again with them. Never make the values up. The line and its stock stay 0; the worth becomes ' +
      "the offer's price point and the price per kg the type's cost. Only when the person asks to confirm.",
    input: z.object({
      invoice_id: invoiceId,
      zero_cost: zeroCost,
    }),
    risk: 'outward',
    source: SOURCE,
    routes: ['POST /api/v1/inventory/invoices/{invoice_id}/confirm'],
    summarize: ({ invoice_id, zero_cost }) => `Confirm invoice ${invoice_id}${zero_cost?.length ? ` with values for ${zero_cost.length} line(s) that cost 0` : ''}`,
    handler: async ({ invoice_id, zero_cost }, { backend, callKey }) =>
      json(
        await wrote(
          backend.POST('/api/v1/inventory/invoices/{invoice_id}/confirm', {
            params: { path: { invoice_id } },
            ...(zero_cost?.length ? { body: { zero_cost } } : {}),
            ...keyed(callKey, 'confirm'),
          }),
          `confirm invoice ${invoice_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'invoice_receive_owed',
    label: "Receive a line's owed units",
    description:
      "Receive `units` of a confirmed invoice line's `owed_units` (the part of a back-order that has come, #8778). Each unit " +
      "takes the line's `unit_cost`, which spreads its cost over the units received and owed. `adopt_ids` names lots, units " +
      'or spools that no invoice line has and that take that cost instead of new stock (invoice_candidates lists them); the rest ' +
      'is received on `received_at` (a date), today when absent; more than a day ahead is 422 `bad_input`. The line then owes `units` less and has received `units` more. ' +
      "Answers the line, whose `made` holds what this receive made or adopted. 409 `more_than_owed` (with the line's " +
      '`owed_units`) for more than it owes; 409 `invoice_not_confirmed` for a draft invoice; 404 `invoice_line_not_found`; 503 `owed_units_unavailable` while the API has not ' +
      'applied the owed-units migration. A receive that answers `still_running` may still land: read its operation with ' +
      'inventory_operation_get, and do not send it again. Only what the person says came. Writes ScadBuddy only.',
    input: z.object({
      invoice_id: invoiceId,
      line_id: lineId,
      units: positive.describe("The units that came; at most the line's `owed_units`"),
      adopt_ids: z.array(z.guid()).max(1000).optional().describe('Lots, units or spools that no invoice line has, taken instead of new stock'),
      received_at: day.optional().describe('The day they came; today when absent'),
    }),
    risk: 'outward',
    source: SOURCE,
    routes: ['POST /api/v1/inventory/invoices/{invoice_id}/lines/{line_id}/receive-owed'],
    summarize: ({ invoice_id, line_id, units }) => `Receive ${units} owed unit(s) of line ${line_id} of invoice ${invoice_id}`,
    handler: async ({ invoice_id, line_id, units, adopt_ids, received_at }, { backend, callKey }) =>
      json(
        await wrote(
          backend.POST('/api/v1/inventory/invoices/{invoice_id}/lines/{line_id}/receive-owed', {
            params: { path: { invoice_id, line_id } },
            body: { units, ...(adopt_ids === undefined ? {} : { adopt_ids }), ...(received_at === undefined ? {} : { received_at }) },
            ...keyed(callKey, 'receive-owed'),
          }),
          `receive owed units of line ${line_id} of invoice ${invoice_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'invoice_amend',
    label: 'Amend a confirmed invoice',
    description:
      'Add lines to a confirmed invoice and give its full header again (`subtotal`, `tax`, `shipping`, `total`). Without ' +
      '`respread`, the confirmed lines keep their `allocated_cost`, and only the new tax and shipping are spread over the ' +
      'new lines. With `respread: true`, every line is allocated again and each lot, unit and spool whose cost changed is ' +
      'in `changed`; re-cost their past uses with inventory_lot_recost if the person asks. The new lines confirm as ' +
      'invoice_confirm does. 409 when the header does not reconcile. A $0 line the amend adds, or whose `line_total` a ' +
      're-spread changes, needs its `zero_cost` entry as invoice_confirm\'s does (409 `zero_cost_line_needs_value` ' +
      'without it): ask the person for the values, never make them up. ' +
      LINE_FIELDS +
      ' Only when the person asks.',
    input: z.object({
      invoice_id: invoiceId,
      subtotal: money,
      tax: money.optional(),
      shipping: money.optional(),
      total: money.optional(),
      lines: lines.optional(),
      respread: z.boolean().optional(),
      zero_cost: zeroCost,
    }),
    risk: 'outward',
    source: SOURCE,
    routes: ['POST /api/v1/inventory/invoices/{invoice_id}/amend'],
    summarize: ({ invoice_id, lines: added, respread }) =>
      `Amend invoice ${invoice_id}${added?.length ? ` with ${added.length} new line(s)` : ''}${respread ? ', re-spread over all lines' : ''}`,
    handler: async ({ invoice_id, ...body }, { backend, callKey }) =>
      json(
        await wrote(
          backend.POST('/api/v1/inventory/invoices/{invoice_id}/amend', { params: { path: { invoice_id } }, body: changes(body) as never, ...keyed(callKey, 'amend') }),
          `amend invoice ${invoice_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'invoice_line_links_set',
    label: "Set an invoice line's links",
    description:
      "Replace an invoice line's links: each `entity` is `kind:ref` (`printer:<id>`, `unit:<id>`, `order:<id>`, ...). Every " +
      "link gives a `share` (a weight of the line's cost), or none does and the cost is shared equally. A confirmed " +
      '`expense` line writes its consumer rows again in the same write: a maintenance event for a printer or a unit that ' +
      'is a printer, a material cost entry for an order or an order item (a closed order\'s too, and its activity log ' +
      'says so), none for any other entity. A stock or asset line\'s links are references only. Only what the user says. ' +
      'Writes ScadBuddy only.',
    input: z.object({
      line_id: lineId,
      links: z
        .array(
          z.object({
            entity: z.string().min(3).max(300).regex(/^[a-z_]{1,40}:.+$/).refine(noNul, 'no U+0000').describe('`kind:ref`'),
            share: decimalOf(14, 6).optional().describe("A weight of the line's cost"),
          }),
        )
        .max(100),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['PUT /api/v1/inventory/invoice-lines/{line_id}/links'],
    summarize: ({ line_id, links }) => `Link invoice line ${line_id} to ${links.length} entit${links.length === 1 ? 'y' : 'ies'}`,
    handler: async ({ line_id, links }, { backend, callKey }) =>
      json(
        await wrote(
          backend.PUT('/api/v1/inventory/invoice-lines/{line_id}/links', { params: { path: { line_id } }, body: { links } as never, ...keyed(callKey, 'links') }),
          `link invoice line ${line_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'invoice_delete',
    label: 'Delete an invoice draft',
    description: 'Delete a draft invoice and its lines. 409 `invoice_confirmed` for a confirmed invoice. Only when the user asks. Writes ScadBuddy only.',
    input: z.object({ invoice_id: invoiceId }),
    risk: 'write',
    source: SOURCE,
    routes: ['DELETE /api/v1/inventory/invoices/{invoice_id}'],
    summarize: ({ invoice_id }) => `Delete invoice ${invoice_id}`,
    handler: async ({ invoice_id }, { backend, callKey }) => {
      const done = await wrote(backend.DELETE('/api/v1/inventory/invoices/{invoice_id}', { params: { path: { invoice_id } }, ...keyed(callKey, 'delete') }), `delete invoice ${invoice_id}`)
      return json(isStillRunning(done) ? done : { deleted: invoice_id })
    },
  }),

  defineTool({
    name: 'invoice_review',
    label: 'List invoices to back-fill',
    description:
      'The confirmed invoices whose header subtotal or tax is off its lines by more than the tolerance, or whose note ' +
      'starts `Not filament:`: the invoices that an amend can complete with their missing lines. Reads only.',
    input: z.object({}),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/inventory/invoices/review'],
    handler: async (_input, { backend }) => json(await ok(backend.GET('/api/v1/inventory/invoices/review', {}), 'list the invoices to back-fill')),
  }),

  defineTool({
    name: 'invoice_proposal',
    label: "Read what an invoice's PDF says",
    description:
      "What a draft invoice's PDF says, as lines a draft takes, read by ScadBuddy's parser for its supplier: " +
      '`{outcome, reason, detail, parser, supplier_name, header, lines}`. `outcome` is `read`, or `unread` with a ' +
      '`reason` (`no_text` for a scan with no text, `no_parser`, `does_not_add_up`, `unsupported`, `not_a_pdf`, ' +
      '`invoice_file_not_found`, ...) and a `detail`; then the assistant imports it instead. `header` has `shipping_tax`, ' +
      "the tax on shipping, which no line prints. Each line has its `variant_id`, `refill`, its `colour` and `line`, the " +
      "line as invoice_upsert's `lines` take it, a filament line with its proposed spool type. `colours` gives a colour " +
      "code's name and colours in place of Bambu Studio's table. 409 `invoice_confirmed`; 503 `proposal_pending` (the " +
      'read may still run: ask again), `proposal_not_configured` or `colour_table_missing`. Writes nothing.',
    input: z.object({
      invoice_id: invoiceId,
      colours: z.record(z.string().min(1).max(64), givenColour).optional().describe('A colour by Bambu colour code, used in place of the table'),
    }),
    risk: 'read',
    source: SOURCE,
    routes: [],
    handler: async ({ invoice_id, colours }, { backend }) =>
      json(
        await proposalOk(
          invoiceProposalClient(backend).POST('/api/v1/inventory/invoices/{invoice_id}/proposal', {
            params: { path: { invoice_id } },
            body: colours === undefined ? {} : { colours },
          }),
          `read the proposal of invoice ${invoice_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'invoice_import_claim',
    label: "Claim an invoice's import",
    description:
      "In a flow run only: hold an invoice's import for the run that calls it, so no second import (another run, or " +
      "the assistant's import session) runs at the same time. It sets the invoice's `import_run_id` to the calling " +
      "run's id, which it takes from the call, never from its input. Answers `{claimed: true, run_id}`. While another " +
      'import is live it writes nothing and answers `{claimed: false, code: "import_running", holder}`: `holder` ' +
      'is `run` with its `run_id`, or `session` with its `session_id`, or `session` alone for a session this run ' +
      "may not see. A holder is taken over only once it is gone or has ended (a session done, failed or archived; a " +
      'run succeeded, failed or terminated). A claim that answers `still_running` may still land: read its ' +
      'operation with inventory_operation_get until it ends, then call invoice_import_claim again. Refused outside ' +
      'a flow run, and 409 `invoice_confirmed` for a confirmed invoice. Writes ScadBuddy only.',
    input: z.object({ invoice_id: invoiceId }),
    risk: 'write',
    source: SOURCE,
    routes: ['GET /api/v1/inventory/invoices/{invoice_id}', 'PATCH /api/v1/inventory/invoices/{invoice_id}', 'GET /api/v1/workflow-runs/{run_id}'],
    summarize: ({ invoice_id }) => `Claim the import of invoice ${invoice_id}`,
    handler: async ({ invoice_id }, ctx) => {
      // From the activity's own context (`flow-<run>`), never from the input: a script claims for its own run only.
      const runId = ctx.flowTurn?.run_id
      if (runId === undefined) throw new ToolError('invoice_import_claim runs only in a flow run: it claims the invoice for the run that calls it', 403)
      const sessions = ctx.sessions
      if (!sessions) throw new ToolError('agent sessions are not set up in this process, so a live import session cannot be found', 503)
      const { backend } = ctx
      const owner = ownerOf(ctx.principal)
      const path = { params: { path: { invoice_id } } }
      const read = () => ok(backend.GET('/api/v1/inventory/invoices/{invoice_id}', path), `read invoice ${invoice_id}`)
      /** The answer the invoice as read gives, or undefined when the claim may be written over it. */
      const settled = async (invoice: { status: string; import_run_id: string | null }) => {
        if (invoice.status === 'confirmed') {
          throw new ToolError(`invoice ${invoice_id} is confirmed: there is nothing to import`, 409, undefined, 'invoice_confirmed')
        }
        const held = invoice.import_run_id
        if (held === runId) return { claimed: true, run_id: runId }
        if (held === null) return undefined
        const holder = await liveImportHolder(held, sessions, owner, backend)
        return holder === undefined ? undefined : { claimed: false, code: 'import_running', ...holder }
      }

      const before = await read()
      const known = await settled(before)
      if (known) return json(known)
      // Written only while `import_run_id` is still the value read (one UPDATE under the invoice's row lock).
      const written = await backend.PATCH('/api/v1/inventory/invoices/{invoice_id}', {
        ...path,
        body: { import_run_id: runId, if_import_run_id: before.import_run_id },
        ...keyed(ctx.callKey, 'claim'),
      })
      if (written.response.status === 409) {
        // Another import claimed it, or a person confirmed it, after the read: answer what holds now.
        const now = await settled(await read())
        if (now) return json(now)
        throw new ToolError(`the import of invoice ${invoice_id} changed while it was claimed (HTTP 409, import_run_changed); call invoice_import_claim again`, 409, undefined, 'import_run_changed')
      }
      const done = await wrote(Promise.resolve(written), `claim the import of invoice ${invoice_id}`)
      if (!isStillRunning(done)) return json({ claimed: true, run_id: runId })
      // `wrote`'s note says never to send the write again; the claim's next step is a new claim, which reads first.
      const { operation_id } = done as { operation_id: string }
      return json({
        ...(done as object),
        run_id: runId,
        note:
          `claim the import of invoice ${invoice_id}: still running, operation ${operation_id}. Read it with ` +
          'inventory_operation_get until it ends, then call invoice_import_claim again.',
      })
    },
  }),

  defineTool({
    name: 'shopping_list',
    label: 'Read the shopping list',
    description:
      'What the user means to buy, of every item: pending rows first, then the newest. A row names an item (and maybe ' +
      'an offer) or free `text`. ScadBuddy adds a pending row itself when a use, a retire or a count leaves an item with ' +
      '`shopping_auto_add` at or under its `low_stock`, and when a spool runs out, unless a row is pending. Nothing is ' +
      'ordered. Only one `status` when given.',
    input: z.object({ status: z.enum(['pending', 'purchased']).optional() }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/inventory/shopping-list'],
    handler: async ({ status }, { backend }) => json(await ok(backend.GET('/api/v1/inventory/shopping-list', { params: { query: { status } } }), 'read the shopping list')),
  }),

  defineTool({
    name: 'shopping_add',
    label: 'Add to the shopping list',
    description:
      'Add a row by `item_id`, by `offer_id` (its item is the row\'s), or by `text` alone. An item fills the text fields you ' +
      'leave out: a filament item its material, subtype, brand and colour name, another item its name and manufacturer. ' +
      '`quantity_packs` is 1 to 1000, default 1. 422 `bad_shopping_ref` for an item or an offer that does not exist. Only ' +
      'what the user says. Writes ScadBuddy only.',
    input: z.object({
      item_id: itemId.optional(),
      offer_id: offerId.optional(),
      text: text(200).optional(),
      subtype: text(200).optional(),
      brand: text(200).optional(),
      colour_name: text(200).optional(),
      quantity_packs: z.number().int().min(1).max(1000).optional(),
      note: note.optional(),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['POST /api/v1/inventory/shopping-list'],
    summarize: ({ item_id, offer_id, text: what }) => `Add ${what ?? item_id ?? offer_id ?? 'a row'} to the shopping list`,
    handler: async (body, { backend, callKey }) =>
      json(await wrote(backend.POST('/api/v1/inventory/shopping-list', { body: changes(body) as never, ...keyed(callKey, 'add') }), 'add to the shopping list')),
  }),

  defineTool({
    name: 'shopping_update',
    label: 'Change a shopping list row',
    description:
      'Change one row: only what is given changes. `status: purchased` marks it bought; `pending` puts it back. ' +
      '`quantity_packs` is 1 to 1000. `note: null` clears the note and `offer_id: null` the offer. 404 for no such row. ' +
      'Only what the user says. Writes ScadBuddy only.',
    input: z.object({
      shopping_id: shoppingId,
      status: z.enum(['pending', 'purchased']).optional(),
      quantity_packs: z.number().int().min(1).max(1000).optional(),
      note: note.nullable().optional(),
      offer_id: offerId.nullable().optional(),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['PATCH /api/v1/inventory/shopping-list/{shopping_id}'],
    summarize: ({ shopping_id }) => `Change shopping list row ${shopping_id}`,
    handler: async ({ shopping_id, ...body }, { backend, callKey }) =>
      json(
        await wrote(
          backend.PATCH('/api/v1/inventory/shopping-list/{shopping_id}', { params: { path: { shopping_id } }, body: changes(body) as never, ...keyed(callKey, 'edit') }),
          `change shopping list row ${shopping_id}`,
        ),
      ),
  }),

  defineTool({
    name: 'shopping_remove',
    label: 'Remove from the shopping list',
    description:
      'Remove one row: give `shopping_id`. To clear the list, give `clear` instead: `purchased` removes only the purchased ' +
      'rows, `all` removes every row. Give exactly one of them. Returns `{removed: n}`. Only when the user asks. Writes ' +
      'ScadBuddy only.',
    input: z.object({
      shopping_id: shoppingId.optional(),
      clear: z.enum(['all', 'purchased']).optional().describe('Clear the list: every row, or only the purchased ones'),
    }),
    risk: 'write',
    source: SOURCE,
    routes: ['DELETE /api/v1/inventory/shopping-list/{shopping_id}', 'DELETE /api/v1/inventory/shopping-list'],
    summarize: ({ shopping_id, clear }) =>
      shopping_id ? `Remove shopping list row ${shopping_id}` : clear === 'purchased' ? 'Clear the purchased rows' : 'Clear the shopping list',
    handler: async ({ shopping_id, clear }, { backend, callKey }) => {
      if (oneOf({ shopping_id, clear }) === 'clear') {
        return json(
          await wrote(
            backend.DELETE('/api/v1/inventory/shopping-list', { params: { query: { purchased_only: clear === 'purchased' } }, ...keyed(callKey, 'clear') }),
            'clear the shopping list',
          ),
        )
      }
      const done = await wrote(
        backend.DELETE('/api/v1/inventory/shopping-list/{shopping_id}', { params: { path: { shopping_id: shopping_id! } }, ...keyed(callKey, 'remove') }),
        `remove shopping list row ${shopping_id}`,
      )
      return json(isStillRunning(done) ? done : { removed: 1 })
    },
  }),

  defineTool({
    name: 'purchasing_metrics',
    label: 'Read prices per unit and supplier spend',
    description:
      "Each item's price per unit (and per kg for a filament item) at each supplier over time, one series per currency " +
      "and pack unit; the confirmed invoices' totals per supplier, month and currency; and their lines' allocated cost per " +
      'supplier, month, currency and item kind (`kind_id` null for a line with no item), never converted. `since` and ' +
      '`until` are dates (`YYYY-MM-DD`), both included; default the 365 days before today. 422 when `since` is after ' +
      '`until` or the range is longer than three years.',
    input: z.object({ since: day.optional(), until: day.optional() }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/inventory/metrics/purchasing'],
    handler: async ({ since, until }, { backend }) =>
      json(await ok(backend.GET('/api/v1/inventory/metrics/purchasing', { params: { query: { since, until } } }), 'read the purchasing metrics')),
  }),

  defineTool({
    name: 'cost_per_unit',
    label: 'Work out a cost per unit',
    description:
      'What `price` (paid for `quantity` packs, default 1), `tax` and `shipping` (default 0) come to per unit when each ' +
      'pack holds `pack_size` units of `uom` (default `each`): `cost_per_unit` with all three in (what an invoice line ' +
      'gives its stock) and `price_per_unit` with shipping out (a price point\'s basis). With `uom` `g` it is per kg ' +
      '(`per`). Money is a decimal string of at most four places; the answer is rounded once to four places, half to ' +
      "even, in the shop's `currency`. It writes nothing.",
    input: z.object({
      price: money,
      tax: money.optional(),
      shipping: money.optional(),
      quantity: z.number().int().min(1).max(1000).optional().describe('Packs the price paid for; default 1'),
      pack_size: decimalOf(13, 6).describe('Units of `uom` in one pack: 1000 for a 1 kg spool with `uom` `g`'),
      uom: z.string().min(1).max(100).refine(noNul, 'no U+0000').optional().describe('The unit: `each`, `g`, `m`, ...'),
    }),
    risk: 'read',
    source: SOURCE,
    routes: ['GET /api/v1/inventory/cost-per-unit'],
    handler: async (query, { backend }) =>
      json(await ok(backend.GET('/api/v1/inventory/cost-per-unit', { params: { query: changes(query) as never } }), 'work out the cost per unit')),
  }),
]

function isStillRunning(row: unknown): boolean {
  return typeof row === 'object' && row !== null && (row as { still_running?: unknown }).still_running === true
}

/** The tools whose answers name suppliers, invoices or shopping rows get their pages (`filamentLinks.ts`). */
const LINKS: Record<string, LinkKind> = {
  supplier_list: 'supplier',
  supplier_upsert: 'supplier',
  price_sheet: 'price_sheet_row',
  invoice_list: 'invoice',
  invoice_get: 'invoice',
  invoice_upsert: 'invoice',
  invoice_confirm: 'invoice',
  invoice_amend: 'invoice',
  invoice_review: 'invoice',
  invoice_candidates: 'invoice_candidates',
  shopping_list: 'shopping_item',
  shopping_add: 'shopping_item',
  shopping_update: 'shopping_item',
}

/** The purchasing tools for every item. */
export const purchasingTools: Tool[] = [
  ...linkingTools(
    generic.filter((t) => t.name in LINKS),
    LINKS,
  ),
  ...generic.filter((t) => !(t.name in LINKS)),
]

const byName = new Map(purchasingTools.map((t) => [t.name, t]))

/** The fields of `value` that `shape` does not name, each as its path after `prefix`. */
function unknownFields(shape: z.ZodRawShape, value: unknown, prefix: string): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return []
  return Object.entries(value).flatMap(([key, field]) =>
    Object.hasOwn(shape, key) ? nestedUnknown(shape[key] as z.ZodType, field, `${prefix}${key}`) : [`${prefix}${key}`],
  )
}

/**
 * The fields of `value` that `schema` does not name: an object's fields against its shape, and
 * each element of an array of objects against the element's shape. A record has no shape, so
 * nothing in it is named.
 */
function nestedUnknown(schema: z.ZodType, value: unknown, path: string): string[] {
  let inner: z.ZodType = schema
  // Each wrapper that keeps its inner schema's shape is looked through.
  while (
    inner instanceof z.ZodOptional ||
    inner instanceof z.ZodNullable ||
    inner instanceof z.ZodDefault ||
    inner instanceof z.ZodPrefault ||
    inner instanceof z.ZodCatch ||
    inner instanceof z.ZodReadonly
  ) {
    inner = inner.unwrap() as z.ZodType
  }
  if (inner instanceof z.ZodObject) return unknownFields(inner.shape, value, `${path}.`)
  if (inner instanceof z.ZodArray && Array.isArray(value)) {
    const element = inner.element as z.ZodType
    return value.flatMap((item) => nestedUnknown(element, item, `${path}[]`))
  }
  return []
}

/**
 * The purchasing tool `target` under its old `name` for one release (R-K3-8): the same input,
 * handler, tier and routes; the description says which tool it stands for, and `aliasOf` names
 * it, so Settings' access overrides treat the two as one tool (access/resolver.ts `withAliases`).
 * #9011 removes it. It reads `byName` when its caller's module loads, so `filament*.ts` call it at
 * load and this module must never import from them: that cycle would leave `byName` unset here.
 */
export function aliasOf(target: string, name: string): Tool {
  const tool = byName.get(target)
  if (!tool) throw new Error(`no purchasing tool ${target}`)
  const label = `Old name: ${name.replaceAll('_', ' ')}`
  // An old field the new tool does not take (`type_id`, `update_spool_ids`, ...) is refused by
  // name, never dropped: a saved call that used it would else run with less than it asked for.
  // A field nested in an object or in an array's elements is named by its path (`lines[].type_id`).
  const checked = (args: unknown): unknown => {
    const unknown = [...new Set(unknownFields(tool.shape, args, ''))]
    if (unknown.length > 0) throw new ToolError(`${name} is now \`${target}\`, which does not take ${unknown.map((key) => `\`${key}\``).join(', ')}: see its input`)
    return args
  }
  return {
    ...tool,
    name,
    label,
    annotations: { ...tool.annotations, title: label },
    aliasOf: target,
    description: `Alias of \`${target}\` for one release; call \`${target}\`. ${tool.description}`,
    summarize: (args) => tool.summarize(checked(args)),
    prepareApproval: async (args, ctx, needs) => tool.prepareApproval(checked(args), ctx, needs),
    parse: (args) => tool.parse(checked(args)),
    execute: async (args, ctx) => tool.execute(checked(args), ctx),
  }
}

/** The `inventory_offer_*` names, aliases of the offer tools. */
export const inventoryOfferAliases: Tool[] = [
  aliasOf('offer_list', 'inventory_offer_list'),
  aliasOf('offer_upsert', 'inventory_offer_upsert'),
  aliasOf('price_add', 'inventory_offer_price_add'),
]
