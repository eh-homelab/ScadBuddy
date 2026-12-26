import { HttpResponse, http } from 'msw'
import { newId } from '../newId'
import { mockSettings } from '../handlers'
import { LINE_INVOICES_MAX } from '../../api/purchasing'
import type { components } from '../../api/schema'
import { addDecimals, cmpDecimals, divDecimal, fromScaled, mulDecimal, mulDecimals, roundDecimal, subDecimals, toScaled } from '../../lib/decimal'
// Cycles (`filament/index.ts` and `inventory.ts` import from here): use them only inside functions.
import { addInvoicedSpools, adoptableSpools, checkTypeProposal, createType, linkBookType, spoolClaimRefusal, spoolLabelWeight, setInvoicedTypeCost, spoolUsage, typeCodeTaken, typeInfo, updateInvoicedSpool } from './filament'
import {
  adoptableStock,
  adoptStock,
  allPrices,
  answerOfferRow,
  deletePricePoint,
  invoicePrice,
  kindTracking,
  lineStock,
  makeItem,
  newOffer,
  offerPrices,
  offerRow,
  offerRows,
  purchasingItem,
  receivedByKind,
  receiveLineLot,
  receiveLineUnits,
  recostLineStock,
  seedPrice,
  stockOf,
} from './inventory'
import { isSessionLive, startImportSession } from './assistantSessions'
import { seedInput, SHOP_CURRENCY, type SeedInvoice } from './purchasingSeed'
// A cycle too (`tasks.ts` imports `filament/index.ts`, which imports from here): only inside functions.
import { addTask } from './tasks'

type S = components['schemas']

/**
 * #6266, #9006 K3 — purchasing for every item, as `backend/scadbuddy/api/inventory_purchasing.py`
 * answers it (the shapes are `inventory/purchasing_models.py`'s), over an in-memory seed
 * (`purchasingSeed.ts`), with `reset`: suppliers and their stats, an item's price history, the
 * price sheet, invoices in the one line model (lines, candidates, file, confirm, amend, line
 * links), the shopping list and the purchasing metrics. The offers and their price points are
 * the inventory mock's (`inventory.ts`), one store for every item: each spool type is a
 * `filament` item with the same id there. Money is a decimal string; the arithmetic is
 * `lib/decimal.ts`, with the backend's rules (four decimals, half up, tax and shipping spread
 * by the largest remainder). A confirm receives each stock line through its item's counting:
 * a lot, units, or (filament) spools from the Filament mock's `addInvoicedSpools`. Every refusal
 * is checked before anything is written, with Go's status and code.
 *
 * #8774 — the built-in `invoice-import` flow's run (`invoiceImportStarted`,
 * `invoiceImportAnswered`), which `flows.ts` hands over, and the assistant's start route's 409
 * `import_running` naming its `holder`, a live session or a live flow run.
 */

const BASE = '/api/v1/inventory'
const UNIT = 4
const TOLERANCE = '0.05'
const PROBLEMS = 'https://scadbuddy.dev/problems/inventory/'

type Supplier = Omit<S['Supplier'], 'product_count'>
type ShopRow = Omit<S['InventoryShoppingItem'], 'item_name' | 'kind_id' | 'type_id'>
type LineLinkRow = S['LineLink']
type Line = Omit<S['InventoryInvoiceLine'], 'variant_id' | 'billed_units' | 'free_units' | 'short_units' | 'unit_cost' | 'made' | 'links'> & {
  /** The spools a filament line made or adopted, each with its unit (R-K3-3). */
  spools: { unit_id: string; spool_id: string }[]
  links: LineLinkRow[]
}
type Head = Omit<S['Invoice'], 'difference' | 'reconciles' | 'line_count' | 'spool_count' | 'minor_exponent'>
type Stored = Head & { lines: Line[] }

const now = () => new Date().toISOString()
const AT = '2026-11-15T07:00:00Z'

const TITLES: Record<number, string> = { 404: 'Not Found', 409: 'Conflict', 422: 'Unprocessable Content' }

/** A refusal as Go's routes write it (`routes/problems.go`): its `code`, and `extra` members (`existing_invoice_id`, `position`). */
const problem = (status: number, code: string, detail: string, extra: Record<string, unknown> = {}) =>
  HttpResponse.json(
    { type: PROBLEMS + code, title: TITLES[status] ?? 'Error', status, detail, code, ...extra },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  )

/** FastAPI's own 422 for a body field. */
const fieldProblem = (detail: string) =>
  HttpResponse.json({ type: 'about:blank', title: TITLES[422], status: 422, detail }, { status: 422, headers: { 'Content-Type': 'application/problem+json' } })

const money = (value: string) => fromScaled(toScaled(value, UNIT), UNIT)
/** A quantity normalized as Go writes a plain numeric (`"50"`, `"0.5"`). */
const plain = (value: string) => roundDecimal(value, 6)
const max0 = (value: string) => (cmpDecimals(value, '0') > 0 ? value : '0')

/** A short copy of `backend/scadbuddy/orders/currency.py` `minor_exponent` (ISO 4217): the codes the mock's tests use. */
const minorExponent = (currency: string) => (['JPY', 'KRW', 'VND'].includes(currency) ? 0 : 2)

// -- the state -----------------------------------------------------------------------------

/** An invoice file's upload, as core's begin signed it, and the bytes the store took for it. */
interface FileUpload {
  invoiceId: string
  name: string
  size: number
  sha256: string
  type: string
  put: ArrayBuffer | null
  committed: S['FileRef'] | null
}

/** Where the mock store takes an invoice file's PUT (#9283). */
export const INVOICE_FILE_BUCKET = '/mock-bucket/invoice-file-staging'

function build() {
  const input = seedInput()
  const suppliers: Supplier[] = input.suppliers.map((row) => ({ ...row, archived_at: null, created_at: '2026-08-01T09:00:00Z', updated_at: '2026-08-01T09:00:00Z' }))
  const invoices: Stored[] = input.invoices.map((row) => stored(row))
  const shopping: ShopRow[] = input.shopping.map((row, at) => ({ ...row, created_at: `2026-11-1${at}T10:00:00Z`, updated_at: `2026-11-1${at}T10:00:00Z` }))
  // #8774: the invoice-import runs that hold their invoice and have not ended.
  // #9283: the invoice files' presigned uploads, by upload id.
  const fileUploads = new Map<string, FileUpload>()
  return { suppliers, invoices, shopping, seeding: false, importRuns: new Set<string>(), fileUploads }
}

/**
 * The filament offers and their price points, laid in the inventory mock's store when it has
 * none of them (its first use, or after its reset). The inventory mock calls it on each read.
 */
export function seedPurchasingOffers() {
  if (state.seeding) return
  state.seeding = true
  try {
    const input = seedInput()
    if (input.products.length && !offerRow(input.products[0]!.id)) seedOffers(input)
  } finally {
    state.seeding = false
  }
}

function seedOffers(input: ReturnType<typeof seedInput>) {
  for (const row of input.products) {
    if (!offerRow(row.id)) newOffer({ id: row.id, supplier_id: row.supplier_id, item_id: row.item_id, type_id: row.item_id, sku: row.sku, url: row.url, pack_size: row.pack_size, pack_uom: 'each', note: row.note, created_at: '2026-08-01T09:00:00Z', updated_at: '2026-08-01T09:00:00Z' })
  }
  for (const row of input.manualPrices) seedPrice(row.offer_id, money(row.price), SHOP_CURRENCY, row.on_date)
  for (const invoice of state.invoices) {
    if (invoice.status !== 'confirmed') continue
    for (const line of invoice.lines) if (line.offer_id) invoicePrice(line.offer_id, pricePerPack(line, offerRow(line.offer_id)?.pack_size ?? '1'), invoice.currency, invoice.invoice_date, line.id, invoice.id)
  }
}

/** An invoice from its seed inputs, its lines worked out. */
function stored(row: SeedInvoice): Stored {
  const at = row.status === 'confirmed' ? '2026-10-22T12:00:00Z' : AT
  const invoice: Stored = {
    id: row.id,
    supplier_id: row.supplier_id,
    number: row.number,
    invoice_date: row.invoice_date,
    currency: SHOP_CURRENCY,
    subtotal: money(row.subtotal),
    shipping: money(row.shipping),
    tax: money(row.tax),
    total: money(row.total),
    status: row.status,
    import_run_id: null,
    confirmed_at: row.status === 'confirmed' ? at : null,
    note: row.note,
    file: row.file,
    created_at: at,
    updated_at: at,
    lines: row.lines.map((line, index) => ({
      id: line.id,
      invoice_id: row.id,
      position: index + 1,
      description: line.description,
      sku: line.sku,
      quantity: line.quantity,
      unit_price: money(line.unit_price),
      line_subtotal: money(mulDecimal(line.unit_price, line.quantity)),
      line_tax: money('0'),
      line_total: money('0'),
      allocated_cost: money('0'),
      tax_basis: 'none',
      colour_code: null,
      kind: 'stock',
      item_id: line.item_id,
      offer_id: line.offer_id,
      pack_size: '1',
      received_units: null,
      owed_units: '0',
      proposed_item: line.proposed_item ?? null,
      adopt_ids: [],
      received_at: null,
      spools: (line.spool_ids ?? []).map((spool) => ({ unit_id: newId(), spool_id: spool })),
      links: [],
      created_at: at,
      updated_at: at,
    })),
  }
  recompute(invoice)
  return invoice
}

// -- the arithmetic (`internal/inventory/money`) ----------------------------------------------

/** A refusal of the arithmetic: `mixed_line_tax`, or `invoice_math` (Go's `moneyRefusal`). */
class MoneyError extends Error {
  readonly code: 'mixed_line_tax' | 'invoice_math'
  constructor(code: 'mixed_line_tax' | 'invoice_math', message: string) {
    super(message)
    this.code = code
  }
}

/** `total` shared by `weights` by the largest remainder; equal shares when every weight is 0. */
function spread(total: string, weights: string[]): string[] {
  if (!weights.length) return []
  const sum = weights.reduce((acc, weight) => acc + toScaled(weight, UNIT), 0n)
  const scaled = weights.map((weight) => (sum === 0n ? 1n : toScaled(weight, UNIT)))
  const divisor = sum === 0n ? BigInt(weights.length) : sum
  const whole = toScaled(total, UNIT)
  const floors = scaled.map((weight) => (whole * weight) / divisor)
  const remainders = scaled.map((weight) => (whole * weight) % divisor)
  let leftover = whole - floors.reduce((acc, floor) => acc + floor, 0n)
  const order = remainders.map((_, at) => at).sort((a, b) => (remainders[a]! === remainders[b]! ? a - b : remainders[a]! < remainders[b]! ? 1 : -1))
  for (const at of order) {
    if (leftover <= 0n) break
    floors[at]! += 1n
    leftover -= 1n
  }
  return floors.map((floor) => fromScaled(floor, UNIT))
}

/** Each line's tax and the basis, as Go's `money.TaxPerLine`: the lines' own, or `tax` spread. */
function taxPerLine(lines: Line[], tax: string): { taxes: string[]; basis: string } {
  const subtotals = lines.map((line) => line.line_subtotal)
  const given = lines.map((line) => (line.tax_basis === 'line' ? line.line_tax : null))
  const set = given.filter((value) => value !== null)
  if (set.length && set.length === given.length) return { taxes: set.map(money), basis: 'line' }
  if (set.length) throw new MoneyError('mixed_line_tax', "every line gives a line_tax, or none does and the invoice's tax is spread")
  if (cmpDecimals(tax, '0') > 0) {
    const sum = subtotals.reduce(addDecimals)
    if (cmpDecimals(sum, '0') === 0) throw new MoneyError('invoice_math', 'tax on a receipt whose lines cost nothing')
    return { taxes: spread(tax, subtotals), basis: `receipt-wide ${divDecimal(mulDecimal(tax, 100), sum, 1)}%` }
  }
  return { taxes: subtotals.map(() => money('0')), basis: 'none' }
}

/** Tax, line totals and allocated costs of every line from the header and the lines' subtotals. */
function recompute(invoice: Stored) {
  const lines = invoice.lines
  if (!lines.length) return
  const subtotals = lines.map((line) => line.line_subtotal)
  const { taxes, basis } = taxPerLine(lines, invoice.tax)
  const totals = subtotals.map((subtotal, at) => addDecimals(subtotal, taxes[at]!))
  const shares = shippingShares(invoice.shipping, totals, lines.map((line) => line.kind === 'personal'))
  lines.forEach((line, at) => {
    line.line_tax = money(taxes[at]!)
    line.line_total = money(totals[at]!)
    line.allocated_cost = money(addDecimals(totals[at]!, shares[at]!))
    line.tax_basis = basis
    line.updated_at = now()
  })
}

/**
 * Go's `store/invoice_lines.go` `allocate` (#9290): the shipping goes onto the lines that are
 * not personal, by their totals; when every line is personal, they share it.
 */
function shippingShares(shipping: string, totals: string[], personal: boolean[]): string[] {
  const business = totals.map((_, at) => at).filter((at) => !personal[at])
  if (business.length === 0) return spread(shipping, totals)
  const shares = spread(shipping, business.map((at) => totals[at]!))
  const out = totals.map(() => '0')
  business.forEach((at, k) => (out[at] = shares[k]!))
  return out
}

const difference = (invoice: Stored) =>
  money(subDecimals(invoice.total, addDecimals(invoice.lines.map((line) => line.line_total).reduce(addDecimals, '0'), invoice.shipping)))

const billedOf = (line: Line) => plain(mulDecimal(line.pack_size, line.quantity))
const receivedOf = (line: Line) => line.received_units ?? billedOf(line)
/** What the line's cost is spread over: the units received and the units owed (#8778 Ruling D7). */
const costedOf = (line: Line) => addDecimals(receivedOf(line), line.owed_units)
const unitCost = (line: Line) => (cmpDecimals(costedOf(line), '0') > 0 ? money(divDecimal(line.allocated_cost, costedOf(line), UNIT)) : null)
/** `money.PricePerPack`: the line total over the units billed, times the offer's pack. */
const pricePerPack = (line: Line, offerPack: string) => money(divDecimal(mulDecimals(line.line_total, offerPack), billedOf(line), UNIT))
/** The line's unit cost in minor units of `currency`, to the millionth (Go's `six`). */
const unitCostMinor = (line: Line, currency: string) => roundDecimal(divDecimal(mulDecimal(line.allocated_cost, 10 ** minorExponent(currency)), costedOf(line), 6), 6)

// -- reads ------------------------------------------------------------------------------------

const supplierOf = (id: string) => state.suppliers.find((row) => row.id === id)
const invoiceOf = (id: string) => state.invoices.find((row) => row.id === id)
const lineOf = (id: string) => {
  for (const invoice of state.invoices) {
    const line = invoice.lines.find((one) => one.id === id)
    if (line) return { invoice, line }
  }
  return null
}

const supplierView = (row: Supplier): S['Supplier'] => ({
  ...row,
  product_count: offerRows({ supplierId: row.id }).filter((offer) => !offer.archived_at).length,
})

/** A Bambu Lab filament SKU's variant (`A06-R0` in `A06-R0-1.75-1000-SPL`), as Go's `invoiceparse.VariantID` reads it. */
const variantId = (sku: string | null): string | null => /^([A-Z][0-9]{2}-[A-Z0-9]{2,3})-[0-9]\.[0-9]{2}-[0-9]+-(SPL|SPLFREE)$/.exec(sku ?? '')?.[1] ?? null

function lineView(line: Line): S['InventoryInvoiceLine'] {
  const { spools, ...rest } = line
  const billed = billedOf(line)
  const received = receivedOf(line)
  const made: S['Made'][] = [...lineStock(line.id).map((one) => ({ kind: one.kind, id: one.id, spool_id: null })), ...spools.map((one) => ({ kind: 'unit' as const, id: one.unit_id, spool_id: one.spool_id }))]
  return {
    ...rest,
    variant_id: variantId(line.sku),
    billed_units: billed,
    free_units: plain(max0(subDecimals(received, billed))),
    short_units: plain(max0(subDecimals(billed, costedOf(line)))),
    unit_cost: unitCost(line),
    made,
  }
}

function invoiceView(invoice: Stored): S['Invoice'] {
  const { lines: _lines, ...head } = invoice
  const diff = difference(invoice)
  return {
    ...head,
    minor_exponent: minorExponent(invoice.currency),
    difference: diff,
    reconciles: cmpDecimals(diff.replace('-', ''), TOLERANCE) <= 0,
    line_count: invoice.lines.length,
    spool_count: invoice.lines.reduce((n, line) => n + line.spools.length, 0),
  }
}

const detailView = (invoice: Stored): S['InventoryInvoice'] => ({ ...invoiceView(invoice), lines: invoice.lines.map(lineView) })

/** For the Filament mock's spool detail (#6266): the invoice line a spool was bought on. */
export function invoiceRefOf(spoolId: string, lineId?: string): S['SpoolInvoiceRef'] | null {
  for (const invoice of state.invoices) {
    const line = invoice.lines.find((one) => (lineId ? one.id === lineId : one.spools.some((spool) => spool.spool_id === spoolId)))
    if (!line) continue
    return {
      invoice_id: invoice.id,
      number: invoice.number,
      invoice_date: invoice.invoice_date,
      supplier_id: invoice.supplier_id,
      supplier_name: supplierOf(invoice.supplier_id)?.name ?? '',
      line_id: line.id,
      line_position: line.position,
      unit_cost: unitCost(line) ?? money('0'),
    }
  }
  return null
}

/** For the Filament mock's spool detail (#6266): the unarchived offers of unarchived suppliers of a type's item, by supplier name. */
export function typeSuppliersOf(typeId: string): S['SpoolTypeSupplier'][] {
  seedPurchasingOffers()
  return offerRows({ itemId: typeId })
    .filter((offer) => !offer.archived_at && !supplierOf(offer.supplier_id)?.archived_at)
    .map((offer) => {
      const newest = offerPrices(offer.id)[0]
      return {
        supplier_id: offer.supplier_id,
        supplier_name: supplierOf(offer.supplier_id)?.name ?? '',
        sku: offer.sku,
        product_url: offer.url,
        newest_price: newest?.price ?? null,
        price_per_kg: newest?.price_per_kg ?? null,
        currency: newest?.currency ?? null,
      }
    })
    .sort((a, b) => a.supplier_name.localeCompare(b.supplier_name))
}

/** #7067 — a supplier by id, archived ones too, for the inventory mock's offers. */
export function supplierById(id: string): { id: string; name: string; archived_at: string | null } | undefined {
  return state.suppliers.find((row) => row.id === id)
}

/** Code-point order, as Go and Postgres compare these strings here. */
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The ids of every personal invoice line (#9290): their price points set no offer's price. */
export const personalLineIds = (): Set<string> =>
  new Set(state.invoices.flatMap((invoice) => invoice.lines.filter((line) => line.kind === 'personal').map((line) => line.id)))

/** `GET /inventory/metrics/purchasing` from `since` to `until`, both included; archived suppliers and offers count. */
function purchasingMetrics(since: string, until: string): S['InventoryPurchasingMetrics'] {
  const series = new Map<string, S['InventoryPriceSeries']>()
  const personal = personalLineIds()
  for (const price of allPrices().filter((one) => since <= one.on_date && one.on_date <= until && !(one.invoice_line_id && personal.has(one.invoice_line_id)))) {
    const offer = offerRow(price.offer_id)
    const item = offer ? purchasingItem(offer.item_id) : undefined
    if (!offer || !item) continue
    const type = offer.type_id ? typeInfo(offer.type_id) : null
    const key = `${offer.item_id}|${offer.supplier_id}|${price.currency}|${offer.pack_uom}`
    const found = series.get(key) ?? {
      item_id: offer.item_id,
      item_name: item.name,
      kind_id: item.kind_id,
      type_id: offer.type_id ?? null,
      type_label: type?.code ?? null,
      supplier_id: offer.supplier_id,
      supplier_name: supplierOf(offer.supplier_id)?.name ?? '',
      currency: price.currency,
      pack_uom: offer.pack_uom,
      points: [],
    }
    found.points.push({ on_date: price.on_date, created_at: price.created_at, price_per_unit: price.price_per_unit, price_per_kg: price.price_per_kg ?? null, price_per_unit_rounded: price.price_per_unit_rounded, price_per_kg_rounded: price.price_per_kg_rounded })
    series.set(key, found)
  }
  const spend = new Map<string, S['InventorySpendRow']>()
  const byKind = new Map<string, S['KindSpendRow']>()
  for (const invoice of state.invoices) {
    if (invoice.status !== 'confirmed' || invoice.invoice_date < since || invoice.invoice_date > until) continue
    const month = `${invoice.invoice_date.slice(0, 7)}-01`
    const supplier_name = supplierOf(invoice.supplier_id)?.name ?? ''
    const key = `${invoice.supplier_id}|${month}|${invoice.currency}`
    const found = spend.get(key)
    // A personal line counts in the total but not in spend (#9290).
    const total = subDecimals(invoice.total, invoice.lines.filter((line) => line.kind === 'personal').map((line) => line.allocated_cost).reduce(addDecimals, '0'))
    spend.set(key, found ? { ...found, total: addDecimals(found.total, total), invoices: found.invoices + 1 } : { supplier_id: invoice.supplier_id, supplier_name, month, currency: invoice.currency, total: money(total), invoices: 1 })
    for (const line of invoice.lines) {
      if (line.kind === 'personal') continue
      const kind_id = line.item_id ? (purchasingItem(line.item_id)?.kind_id ?? null) : null
      const k = `${key}|${kind_id}`
      const had = byKind.get(k)
      byKind.set(k, had ? { ...had, total: addDecimals(had.total, line.allocated_cost), lines: had.lines + 1 } : { supplier_id: invoice.supplier_id, supplier_name, month, currency: invoice.currency, kind_id, total: line.allocated_cost, lines: 1 })
    }
  }
  const upper = (text: string | null) => (text ?? '').toUpperCase()
  return {
    prices: [...series.values()].sort((a, b) => cmp(upper(a.item_name), upper(b.item_name)) || cmp(upper(a.supplier_name), upper(b.supplier_name)) || cmp(a.currency, b.currency)),
    spend: [...spend.values()].sort((a, b) => cmp(a.month, b.month) || cmp(upper(a.supplier_name), upper(b.supplier_name)) || cmp(a.currency, b.currency)),
    spend_by_kind: [...byKind.values()].sort((a, b) => cmp(a.month, b.month) || cmp(upper(a.supplier_name), upper(b.supplier_name)) || cmp(a.kind_id ?? '', b.kind_id ?? '')),
  }
}

// -- bodies -----------------------------------------------------------------------------------

const FIELDS = {
  supplier: ['name', 'website', 'customer_number', 'note'],
  invoice: ['supplier_id', 'number', 'invoice_date', 'currency', 'subtotal', 'shipping', 'tax', 'total', 'note', 'import_run_id', 'lines'],
  line: ['description', 'sku', 'quantity', 'unit_price', 'line_subtotal', 'line_tax', 'colour_code', 'kind', 'item_id', 'offer_id', 'pack_size', 'received_units', 'owed_units', 'proposed_item', 'adopt_ids', 'received_at'],
  shopping: ['item_id', 'offer_id', 'text', 'subtype', 'brand', 'colour_name', 'quantity_packs', 'note'],
  amend: ['subtotal', 'tax', 'shipping', 'total', 'lines', 'respread', 'zero_cost'],
} as const

/** The 422 for a key outside `allowed` (every body model forbids extras), or `null`. */
function extraKeys(body: unknown, allowed: readonly string[]): Response | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return fieldProblem('body: Input should be a valid dictionary')
  const extra = Object.keys(body).find((field) => !allowed.includes(field))
  return extra ? fieldProblem(`${extra}: Extra inputs are not permitted`) : null
}

/** A money field: a non-negative decimal of at most 12 digits, 4 of them after the point; the 422 text, or `null`. */
function badMoney(field: string, value: unknown): string | null {
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text !== 'string' || !/^\d+(\.\d+)?$/.test(text)) return `${field}: Input should be a valid decimal`
  if ((text.split('.')[1] ?? '').length > UNIT) return `${field}: Decimal input should have no more than ${UNIT} decimal places`
  if (text.replace('.', '').replace(/^0+/, '').length > 12) return `${field}: Decimal input should have no more than 12 digits in total`
  return null
}

/** A positive decimal of at most 6 places (`pack_size`, `received_units`). */
const badCount = (field: string, value: unknown): string | null =>
  typeof value === 'string' && /^\d+(\.\d{1,6})?$/.test(value) && cmpDecimals(value, '0') > 0 ? null : `${field}: Input should be greater than 0`

const badUrl = (field: string, value: unknown): string | null =>
  value == null || (typeof value === 'string' && /^https?:\/\/\S+$/i.test(value) && value.length <= 500) ? null : `${field}: a URL must start with http:// or https://`

const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
const isUuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
const sameName = (a: string, b: string) => a.trim().toUpperCase() === b.trim().toUpperCase()

// -- invoices: writes -------------------------------------------------------------------------

/** The refusal for a line body, or `null`. */
function lineRefusal(line: unknown): Response | null {
  const extra = extraKeys(line, FIELDS.line)
  if (extra) return extra
  const body = line as Record<string, unknown>
  if (!text(body.description)) return fieldProblem('description: String should have at least 1 character')
  if (!Number.isInteger(body.quantity) || (body.quantity as number) < 1 || (body.quantity as number) > 1_000) return fieldProblem('quantity: Input should be greater than 0')
  for (const field of ['unit_price', 'line_subtotal', 'line_tax'] as const) {
    if (body[field] == null && field !== 'unit_price') continue
    const bad = badMoney(field, body[field])
    if (bad) return fieldProblem(bad)
  }
  if (body.kind != null && !['stock', 'expense', 'asset', 'personal'].includes(String(body.kind))) return fieldProblem("kind: Input should be 'stock', 'expense', 'asset' or 'personal'")
  if (body.kind === 'personal' && (body.item_id != null || body.offer_id != null || body.proposed_item != null)) return problem(422, 'bad_input', 'a personal line names no item, offer or proposed item')
  if (body.kind === 'personal' && Array.isArray(body.adopt_ids) && body.adopt_ids.length) return problem(422, 'bad_input', 'a personal line adopts no stock')
  const owed = typeof body.owed_units === 'string' && /^\d+(\.\d{1,6})?$/.test(body.owed_units) ? body.owed_units : null
  if (body.owed_units != null && owed === null) return fieldProblem('owed_units: Input should be greater than or equal to 0')
  const owes = owed !== null && cmpDecimals(owed, '0') > 0
  for (const field of ['pack_size', 'received_units'] as const) {
    // received_units 0 is taken only beside owed units (Go's checkReceived).
    if (field === 'received_units' && owes && body[field] === '0') continue
    const bad = body[field] == null ? null : badCount(field, body[field])
    if (bad) return fieldProblem(bad)
  }
  if (owes) {
    if (body.kind === 'expense') return problem(422, 'bad_input', 'an expense line owes no units')
    if (body.kind === 'personal') return problem(422, 'bad_input', 'a personal line owes no units')
    if (typeof body.received_units !== 'string') return problem(422, 'bad_input', 'a line with owed_units gives its received_units')
    const billed = mulDecimal(typeof body.pack_size === 'string' ? body.pack_size : '1', body.quantity as number)
    if (cmpDecimals(addDecimals(body.received_units, owed), billed) > 0) return problem(422, 'bad_input', 'received_units and owed_units together are at most the billed units')
  }
  if (body.item_id != null && body.proposed_item != null) return problem(422, 'bad_proposed_item', 'a line names an item or proposes one, not both')
  if (body.item_id != null && !purchasingItem(String(body.item_id))) return problem(422, 'bad_invoice_ref', 'no such supplier, item or offer')
  if (body.offer_id != null && !offerRow(String(body.offer_id))) return problem(422, 'bad_invoice_ref', 'no such supplier, item or offer')
  if (body.proposed_item != null) {
    const proposed = body.proposed_item as Record<string, unknown>
    const tracking = typeof proposed.kind === 'string' ? kindTracking(proposed.kind) : undefined
    if (!tracking) return problem(422, 'bad_proposed_item', 'its proposed item names no kind')
    if (tracking === 'filament' ? proposed.spool_type == null : !text(proposed.name)) return problem(422, 'bad_proposed_item', tracking === 'filament' ? 'a filament item proposes its spool_type' : 'a proposed item has a name')
  }
  return null
}

function newLine(invoiceId: string, body: Record<string, unknown>, position: number): Line {
  const unitPrice = money(String(body.unit_price))
  const quantity = body.quantity as number
  const given = body.line_tax != null
  const offer = typeof body.offer_id === 'string' ? offerRow(body.offer_id) : undefined
  const itemId = (body.item_id as string | null | undefined) ?? (body.proposed_item == null ? (offer?.item_id ?? null) : null)
  return {
    id: newId(),
    invoice_id: invoiceId,
    position,
    description: text(body.description),
    sku: text(body.sku) || null,
    quantity,
    unit_price: unitPrice,
    line_subtotal: money(body.line_subtotal != null ? String(body.line_subtotal) : mulDecimal(unitPrice, quantity)),
    line_tax: money(given ? String(body.line_tax) : '0'),
    line_total: money('0'),
    allocated_cost: money('0'),
    tax_basis: given ? 'line' : 'none',
    colour_code: text(body.colour_code) || null,
    kind: (body.kind as Line['kind'] | null | undefined) ?? 'stock',
    item_id: itemId,
    offer_id: offer?.id ?? null,
    // The offer's pack when the body gives none, else 1 (ruling 4).
    pack_size: plain(typeof body.pack_size === 'string' ? body.pack_size : (offer?.pack_size ?? '1')),
    received_units: typeof body.received_units === 'string' ? plain(body.received_units) : null,
    owed_units: typeof body.owed_units === 'string' ? plain(body.owed_units) : '0',
    proposed_item: (body.proposed_item as Line['proposed_item'] | null | undefined) ?? null,
    adopt_ids: (body.adopt_ids as string[] | undefined) ?? [],
    received_at: (body.received_at as string | null | undefined) ?? null,
    spools: [],
    links: [],
    created_at: now(),
    updated_at: now(),
  }
}

/** The invoice that already has `number` at the supplier (another one than `self`), as the 409. */
function numberTaken(supplierId: string, number: unknown, self?: string): Response | null {
  const taken = typeof number === 'string' && number ? state.invoices.find((one) => one.id !== self && one.supplier_id === supplierId && one.number === number) : undefined
  return taken ? problem(409, 'invoice_exists', 'the supplier has an invoice with that number', { existing_invoice_id: taken.id }) : null
}

/** Runs `work`, turning a refusal of the arithmetic into the route's 422. */
function worked(work: () => void): Response | null {
  try {
    work()
    return null
  } catch (error) {
    if (error instanceof MoneyError) return problem(422, error.code, error.message)
    throw error
  }
}

/** The 422 for the header fields a body gives (`required` on a create). */
function headerRefusal(body: Record<string, unknown>, required: boolean): Response | null {
  if (required) {
    for (const field of ['supplier_id', 'invoice_date', 'currency', 'subtotal', 'total']) if (body[field] == null) return fieldProblem(`${field}: Field required`)
  }
  for (const field of ['subtotal', 'shipping', 'tax', 'total'] as const) {
    if (body[field] === undefined || body[field] === null) continue
    const bad = badMoney(field, body[field])
    if (bad) return fieldProblem(bad)
  }
  if (body.currency !== undefined && !/^[A-Z]{3}$/.test(String(body.currency))) return fieldProblem('currency: String should match pattern')
  if (body.invoice_date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(body.invoice_date))) return fieldProblem('invoice_date: Input should be a valid date')
  return null
}

const HEADER_MONEY = ['subtotal', 'shipping', 'tax', 'total'] as const

/** `lineRefused`: 409 `invoice_line_refused`, naming the line. */
const lineRefused = (line: Line, reason: string) => problem(409, 'invoice_line_refused', `line ${line.position}: ${reason}`, { position: line.position })

/** The confirm's refusals for the lines, every one checked before anything is written. */
async function linesRefusal(invoice: Stored, lines: Line[]): Promise<Response | null> {
  const codes = new Set<string>()
  const claimed = new Set<string>()
  for (const line of lines) {
    if (line.kind === 'personal') continue
    if (line.kind === 'expense' && line.adopt_ids.length) return lineRefused(line, 'an expense line adopts no stock')
    let tracking: string | undefined
    if (line.item_id) {
      const item = purchasingItem(line.item_id)
      if (!item) return lineRefused(line, 'its item no longer exists')
      if (item.archived_at) return lineRefused(line, 'its item is archived: restore it or choose another')
      tracking = item.tracking
    } else if (line.proposed_item) {
      const proposed = line.proposed_item as { kind?: string; spool_type?: Record<string, unknown> }
      tracking = kindTracking(String(proposed.kind))
      if (tracking === 'filament') {
        const code = String(proposed.spool_type?.code ?? '')
        if (!codes.has(code.toUpperCase())) {
          if (typeCodeTaken(code)) return lineRefused(line, `a spool type like '${code}' already exists; choose it instead`)
          const invalid = checkTypeProposal(proposed.spool_type)
          if (invalid) return lineRefused(line, `its proposed spool type is invalid (${((await invalid.json()) as { detail: string }).detail})`)
        }
        codes.add(code.toUpperCase())
      }
    } else if (line.kind !== 'expense') {
      return lineRefused(line, 'it names no item and proposes none')
    }
    if (line.offer_id) {
      const offer = offerRow(line.offer_id)
      if (!offer || offer.archived_at || offer.supplier_id !== invoice.supplier_id) return lineRefused(line, "its offer is archived or not this supplier's")
      if (line.item_id && offer.item_id !== line.item_id) return lineRefused(line, 'its offer is of another item')
    }
    const received = receivedOf(line)
    if (cmpDecimals(String(line.adopt_ids.length), received) > 0) return lineRefused(line, `it adopts ${line.adopt_ids.length} rows but receives ${received}`)
    for (const id of line.adopt_ids) {
      if (claimed.has(id)) return lineRefused(line, `it names ${id} twice`)
      claimed.add(id)
      if (tracking === 'filament') {
        const reason = spoolClaimRefusal(id, line.item_id)
        if (reason === 'does not exist') return lineRefused(line, `it adopts ${id}, which is no lot, unit or spool`)
        if (reason === 'has another spool type') return lineRefused(line, `it adopts ${id}, which is stock of another item`)
        if (reason) return lineRefused(line, `it adopts ${id}, which an invoice line has`)
      } else {
        const stock = stockOf(id)
        if (!stock) return lineRefused(line, `it adopts ${id}, which is no lot, unit or spool`)
        if (stock.item_id !== line.item_id) return lineRefused(line, `it adopts ${id}, which is stock of another item`)
        if (stock.invoice_line_id) return lineRefused(line, `it adopts ${id}, which an invoice line has`)
      }
    }
    if (tracking === 'unit' && line.kind !== 'expense' && !/^\d+$/.test(subDecimals(receivedOf(line), String(line.adopt_ids.length)).replace(/\.0+$/, ''))) {
      return problem(422, 'bad_quantity', `line ${line.position}: an item counted in units receives whole units`, { position: line.position })
    }
  }
  return null
}

/**
 * Go's `store/zero_cost.go` `zeroCostValues` (#9301): each line whose `line_total` is 0 and that
 * names or proposes an item needs an entry in `zero_cost` (and a type cost when it is a spool
 * type's). An entry that fits no $0 line is 422 `bad_input`; a $0 line without its values is
 * 409 `zero_cost_line_needs_value`. Answers the values by position, or the refusal.
 */
function zeroCostValues(lines: Line[], given: S['ZeroCostValue'][]): Map<number, S['ZeroCostValue']> | Response {
  const zero = new Map<number, boolean>()
  // The spool type a $0 line names by its item, or proposes by its code (upper case, trimmed), as confirm keys it.
  const typeOf = new Map<number, string>()
  for (const line of lines) {
    if (cmpDecimals(line.line_total, '0') !== 0 || (!line.item_id && !line.proposed_item)) continue
    const proposed = line.proposed_item as { kind?: string } | null
    const filament = line.item_id ? purchasingItem(line.item_id)?.tracking === 'filament' : kindTracking(String(proposed?.kind)) === 'filament'
    zero.set(line.position, filament)
    if (!filament) continue
    if (line.item_id) typeOf.set(line.position, line.item_id)
    else typeOf.set(line.position, `new:${String((line.proposed_item as { spool_type?: { code?: unknown } }).spool_type?.code).trim().toUpperCase()}`)
  }
  const out = new Map<number, S['ZeroCostValue']>()
  const bad = new Set<number>()
  for (const value of given) {
    const filament = zero.get(value.position)
    const cost = value.type_cost_per_kg == null ? null : String(value.type_cost_per_kg)
    const costOk = cost !== null && /^\d+(\.\d{1,4})?$/.test(cost) && cmpDecimals(cost, '0') > 0 && cmpDecimals(cost, '100000000') < 0
    if (filament === undefined || out.has(value.position) || !(value.offer_value_minor > 0) || (cost !== null && (!filament || !costOk))) bad.add(value.position)
    else out.set(value.position, value)
  }
  // Two lines of one type give it one cost (Go's `disagree`).
  const byType = new Map<string, number[]>()
  for (const line of lines) {
    const value = out.get(line.position)
    const type = typeOf.get(line.position)
    if (!value || value.type_cost_per_kg == null || !type) continue
    byType.set(type, [...(byType.get(type) ?? []), line.position])
  }
  for (const positions of byType.values()) {
    const first = String(out.get(positions[0]!)!.type_cost_per_kg)
    if (positions.some((position) => cmpDecimals(String(out.get(position)!.type_cost_per_kg), first) !== 0)) positions.forEach((position) => bad.add(position))
  }
  if (bad.size) {
    const positions = [...bad].sort((a, b) => a - b)
    return problem(422, 'bad_input', `the values for lines ${positions.join(', ')} do not fit`, { positions })
  }
  const missing: number[] = []
  const typeCost: number[] = []
  for (const [position, filament] of [...zero].sort((a, b) => a[0] - b[0])) {
    const value = out.get(position)
    if (value && (!filament || value.type_cost_per_kg != null)) continue
    missing.push(position)
    if (filament) typeCost.push(position)
  }
  if (missing.length) {
    return problem(409, 'zero_cost_line_needs_value', `lines ${missing.join(', ')} cost 0: give what one pack is worth, and for a spool type its cost per kg`, { positions: missing, type_cost_positions: typeCost })
  }
  return out
}

/** `Confirmer.line` for each line: its item, its offer, its stock, and its price point. */
/** `lineOffer` and the line's price point: the named offer, else the supplier's offer of the item by SKU, else a new one. */
function linePrice(invoice: Stored, line: Line, item: NonNullable<ReturnType<typeof purchasingItem>>, zero: Map<number, S['ZeroCostValue']> = new Map()) {
  const sku = line.sku || line.description
  let offer = line.offer_id ? offerRow(line.offer_id) : offerRows({ supplierId: invoice.supplier_id, itemId: item.id }).find((one) => !one.archived_at && sameName(one.sku, sku))
  offer ??= newOffer({ supplier_id: invoice.supplier_id, item_id: item.id, type_id: item.tracking === 'filament' ? item.id : null, sku, pack_size: line.pack_size })
  line.offer_id = offer.id
  const value = zero.get(line.position)
  if (value?.type_cost_per_kg != null) setInvoicedTypeCost(item.id, String(value.type_cost_per_kg))
  const price = value ? money(fromScaled(BigInt(value.offer_value_minor), minorExponent(invoice.currency))) : pricePerPack(line, offer.pack_size)
  invoicePrice(offer.id, price, invoice.currency, invoice.invoice_date, line.id, invoice.id)
}

/** `Confirmer.stock`: a stock or asset line's adopted rows take its unit cost, and the rest is received at `at`. */
function lineReceive(invoice: Stored, line: Line, item: NonNullable<ReturnType<typeof purchasingItem>>, at: string) {
  const minor = unitCostMinor(line, invoice.currency)
  const major = unitCost(line) ?? '0'
  let adopted = 0
  for (const id of line.adopt_ids) {
    if (item.tracking === 'filament') {
      const label = spoolLabelWeight(id) || typeInfo(item.id)?.label_weight_g || 1000
      updateInvoicedSpool(id, item.id, money(divDecimal(mulDecimal(major, 1000), String(label), UNIT)), line.id)
      line.spools.push({ unit_id: newId(), spool_id: id })
    } else adoptStock(id, minor, line.id)
    adopted += 1
  }
  const rest = subDecimals(receivedOf(line), String(adopted))
  if (cmpDecimals(rest, '0') > 0) {
    if (item.tracking === 'lot') receiveLineLot(item.id, rest, minor, line.id, at)
    else if (item.tracking === 'unit') receiveLineUnits(item.id, Number(rest), minor, line.id, at)
    else if (item.tracking === 'filament') {
      const label = typeInfo(item.id)?.label_weight_g ?? 1000
      const made = addInvoicedSpools(item.id, Math.ceil(Number(rest)), money(divDecimal(mulDecimal(major, 1000), String(label), UNIT)), line.id)
      line.spools.push(...made.map((spool) => ({ unit_id: newId(), spool_id: spool })))
    }
  }
}

function confirmLines(invoice: Stored, lines: Line[], zero: Map<number, S['ZeroCostValue']> = new Map()): string[] {
  const madeTypes = new Map<string, string>()
  const newTypes: string[] = []
  const at = `${invoice.invoice_date}T12:00:00Z`
  for (const line of lines) {
    // A personal line makes nothing (#9290).
    if (line.kind === 'personal') continue
    if (!line.item_id && line.proposed_item) {
      const proposed = line.proposed_item as { kind: string; name?: string; manufacturer?: string; spool_type?: Record<string, unknown> }
      if (kindTracking(proposed.kind) === 'filament') {
        const key = String(proposed.spool_type?.code).toUpperCase()
        if (!madeTypes.has(key)) {
          const type = createType(proposed.spool_type)
          if (type instanceof Response) throw new Error('a checked proposal was refused')
          // Go's `CreateSpoolType` names no book row: the price book import links it (#9301).
          linkBookType(type.id, null)
          madeTypes.set(key, type.id)
          newTypes.push(type.id)
        }
        line.item_id = madeTypes.get(key)!
      } else {
        line.item_id = makeItem(proposed.kind, String(proposed.name), proposed.manufacturer ?? '')
      }
    }
    if (!line.item_id) continue
    const item = purchasingItem(line.item_id)!
    linePrice(invoice, line, item, zero)
    if (line.kind !== 'expense') lineReceive(invoice, line, item, at)
  }
  return newTypes
}

/** Confirm's header refusals (`InvoiceConfirm`). */
function headRefusal(invoice: Stored): Response | null {
  if (supplierOf(invoice.supplier_id)?.archived_at) return problem(409, 'invoice_supplier_archived', 'the supplier is archived: restore it or move the invoice to another')
  if (invoice.currency !== SHOP_CURRENCY) {
    return problem(409, 'invoice_currency', `the invoice is in ${invoice.currency} but the shop's currency is ${SHOP_CURRENCY}: change the shop's currency or retype the invoice`, { currency: invoice.currency, shop: SHOP_CURRENCY })
  }
  const diff = difference(invoice)
  if (cmpDecimals(diff.replace('-', ''), TOLERANCE) > 0) {
    return problem(409, 'invoice_not_reconciled', `the total is ${diff} away from the lines plus shipping; confirm needs it within ${TOLERANCE}`, { difference: diff })
  }
  return null
}

/** Confirms a draft as Go's `InvoiceConfirm` does: its refusal, or the new types' ids once it is confirmed. */
async function confirmRow(row: Stored, zeroCost: S['ZeroCostValue'][]): Promise<Response | string[]> {
  if (!row.lines.length) return problem(409, 'invoice_no_lines', 'an invoice with no lines cannot be confirmed')
  const refused = headRefusal(row)
  if (refused) return refused
  const zero = zeroCostValues(row.lines, zeroCost)
  if (zero instanceof Response) return zero
  const linesProblem = await linesRefusal(row, row.lines)
  if (linesProblem) return linesProblem
  const newTypes = confirmLines(row, row.lines, zero)
  row.status = 'confirmed'
  row.confirmed_at = now()
  row.updated_at = now()
  return newTypes
}

// -- #8774: the built-in `invoice-import` flow's run ------------------------------------------
//
// `flows.ts` starts the run and hands it here (`invoiceImportStarted`), and hands over the answer
// to its confirm task (`invoiceImportAnswered`), each with the run's handle (`ImportRun`): this
// module imports nothing from `flows.ts`, which imports it. The mock reads no PDF: it asks to
// confirm the draft as it stands, and on a yes confirms it as the flow's one `invoice_confirm` does.
// #8778: with the input `receive` it scans no box. On a draft it asks the same confirm task and
// ends with the receive fields over the spools the confirm made: the first spool to label, a tag
// on each of the others, and one tag with no spool (`MOCK_TRAY`). On a confirmed invoice that owes
// units it asks one summary task, and a yes receives every owed unit (no stock is made).

/** A run of the flow, as `flows.ts` hands it over: its inputs, and a write of it. */
export type ImportRun = {
  id: string
  inputs: Record<string, unknown> | null | undefined
  change: (fields: Pick<S['Run'], 'status'> & Partial<Pick<S['Run'], 'waiting_on' | 'result' | 'result_value'>>) => void
}

/** A receive run's own fields (`invoice_import_flow.py` `result` with `received`). */
type ReceiveFields = {
  bound?: { spool_id: string; tray_uuid: string }[]
  unbound?: { tray_uuid: string; spool_id: string | null; reason: string }[]
  label_spool_ids?: string[]
  owed?: { position: number; owed_units: string }[] | null
  scan?: { matched: number; expected: number } | null
  counted?: { matched: number; expected: number } | null
}

/** The tray UUID of the mock's tag that no spool takes. */
export const MOCK_TRAY = 'A1B2C3D4E5F60718293A4B5C6D7E8F90'

/**
 * A run's end as the API keeps it: the script's value as `result_value` (Ruling T8-1), and the
 * harness's text of it (`result: ` and its Python `repr`), which the run page shows. A receive
 * run's value (`receive` set) has its fields too; the text leaves them out.
 */
function importResult(
  invoiceId: string,
  outcome: string,
  fields: { reason?: string; existing_invoice_id?: string; run_id?: string; session_id?: string } = {},
  receive: ReceiveFields | null = null,
): Pick<S['Run'], 'result' | 'result_value'> {
  const value = {
    outcome,
    invoice_id: invoiceId,
    reason: fields.reason ?? null,
    existing_invoice_id: fields.existing_invoice_id ?? null,
    run_id: fields.run_id ?? null,
    session_id: fields.session_id ?? null,
    lines: [],
    ...(receive ? { bound: [], unbound: [], label_spool_ids: [], owed: [], scan: null, counted: null, ...receive } : {}),
  }
  const text = (one: string | null) => (one === null ? 'None' : `'${one.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`)
  const result =
    `result: {'outcome': ${text(value.outcome)}, 'invoice_id': ${text(invoiceId)}, 'reason': ${text(value.reason)}, ` +
    `'existing_invoice_id': ${text(value.existing_invoice_id)}, 'run_id': ${text(value.run_id)}, 'session_id': ${text(value.session_id)}, 'lines': []}`
  return { result, result_value: value }
}

const IMPORT_CONFIRM = {
  type: 'object',
  properties: { confirm: { type: 'boolean', title: 'Confirm', 'x-sb-widget': 'confirm' } },
  additionalProperties: false,
}

/** Each line's units still owed, as the flow's `owed_list`. */
const owedList = (row: Stored) =>
  row.lines.filter((line) => cmpDecimals(line.owed_units, '0') > 0).map((line) => ({ position: line.position, owed_units: line.owed_units }))

/** The whole owed units of the invoice, as the flow's `counted` over a scan that read each of them. */
const owedCount = (row: Stored) => row.lines.reduce((sum, line) => sum + Math.floor(Number(line.owed_units)), 0)

/** The run's start: the invoice's checks, its claim, then its confirm task (in owed mode, its summary task). */
export function invoiceImportStarted(run: ImportRun): void {
  const invoiceId = String(run.inputs?.['invoice_id'] ?? '')
  const receive = run.inputs?.['receive'] === true
  const row = invoiceOf(invoiceId)
  const end = (outcome: string, fields?: Parameters<typeof importResult>[2]) =>
    run.change({ status: 'succeeded', waiting_on: [], ...importResult(invoiceId, outcome, fields, receive ? {} : null) })
  const ask = (title: string, context: string) => {
    const task = addTask({ id: newId(), run_id: run.id, title, schema: IMPORT_CONFIRM, context: [{ text: context }] })
    run.change({
      status: 'waiting',
      waiting_on: [{ call_id: task.id, kind: 'answer', fn: 'prompt', prompt: title, since: now(), proposed: false, hops: [] }],
    })
  }
  if (!row) return run.change({ status: 'failed', result: `Script error (no invoice ${invoiceId})` })
  if (row.status === 'confirmed') {
    if (!receive || owedList(row).length === 0) return end('confirmed')
    // Owed mode takes no claim (plan step 9).
    return ask(`Receive the owed units of invoice ${row.number ?? row.id}`, `${owedCount(row)} owed units read. Yes receives them.`)
  }
  // Receive mode keeps a draft's lines and reads no PDF (Ruling 17).
  if (!(receive && row.lines.length > 0) && row.file?.media_type.toLowerCase() !== 'application/pdf') return end('assistant', { reason: 'not_a_pdf' })
  const held = row.import_run_id
  if (held && isSessionLive(held)) return end('import_running', { session_id: held })
  if (held && state.importRuns.has(held)) return end('import_running', { run_id: held })
  row.import_run_id = run.id
  row.updated_at = now()
  state.importRuns.add(run.id)
  ask(`Confirm invoice ${row.number ?? row.id}`, `${row.lines.length} line${row.lines.length === 1 ? '' : 's'}, ${row.total} ${row.currency}. Confirm receives the stock.`)
}

/** A draft receive's fields over the spools its confirm made: the first to label, a tag on each other, and one tag with no spool. */
function receivedDraft(row: Stored): ReceiveFields {
  const spools = row.lines.flatMap((line) => line.spools.map((one) => one.spool_id))
  const bound = spools.slice(1).map((spool, at) => ({ spool_id: spool, tray_uuid: `${String(at + 1).padStart(2, '0')}${MOCK_TRAY.slice(2)}` }))
  return {
    bound,
    unbound: [{ tray_uuid: MOCK_TRAY, spool_id: null, reason: 'no_spool' }],
    label_spool_ids: spools.slice(0, 1),
    owed: owedList(row),
    scan: { matched: bound.length + 1, expected: spools.length },
  }
}

/**
 * The confirm task's answer: no leaves the draft; yes confirms it once, and a refusal leaves the
 * draft with its code. In owed mode (a confirmed invoice the run did not claim) a yes receives
 * every owed unit and ends `received`; a no ends `confirmed` with `not_confirmed`.
 */
export async function invoiceImportAnswered(run: ImportRun, answer: Record<string, unknown> | null): Promise<void> {
  const invoiceId = String(run.inputs?.['invoice_id'] ?? '')
  const receive = run.inputs?.['receive'] === true
  const row = invoiceOf(invoiceId)
  const end = (outcome: string, reason?: string, fields: ReceiveFields = {}) => {
    state.importRuns.delete(run.id)
    run.change({ status: 'succeeded', waiting_on: [], ...importResult(invoiceId, outcome, reason === undefined ? {} : { reason }, receive ? fields : null) })
  }
  if (receive && row?.status === 'confirmed' && !state.importRuns.has(run.id)) {
    const counted = { matched: owedCount(row), expected: owedCount(row) }
    if (answer?.['confirm'] !== true) return end('confirmed', 'not_confirmed', { owed: owedList(row), counted })
    for (const line of row.lines) {
      if (cmpDecimals(line.owed_units, '0') <= 0) continue
      line.received_units = plain(addDecimals(receivedOf(line), line.owed_units))
      line.owed_units = '0'
      line.updated_at = now()
    }
    row.updated_at = now()
    return end('received', undefined, { owed: [], counted })
  }
  if (!row || answer?.['confirm'] !== true) return end('left_as_draft')
  if (row.status === 'confirmed') return end('confirmed')
  const done = await confirmRow(row, [])
  if (!(done instanceof Response)) return end('confirmed', undefined, receive ? receivedDraft(row) : {})
  const refusal = (await done.json()) as { code?: string; detail?: string }
  end('left_as_draft', `${refusal.code ?? 'refused'}: ${refusal.detail ?? ''}`)
}

let state = build()

export function reset() {
  state = build()
}

// -- the routes -------------------------------------------------------------------------------

/** A 1 x 1 PNG: the bytes a photo's file answers with. */
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0))

const flag = (request: Request, name: string) => new URL(request.url).searchParams.get(name) === 'true'

function shopView(row: ShopRow): S['InventoryShoppingItem'] {
  const item = row.item_id ? purchasingItem(row.item_id) : undefined
  return { ...row, item_name: item?.name ?? null, kind_id: item?.kind_id ?? null, type_id: item?.tracking === 'filament' ? item.id : null }
}

/** `shopping.py` `_CAUSE_WORDS`. */
const EMPTY_CAUSES = { ran_out: 'ran out', archived: 'was archived' } as const

/** What an emptied spool puts on the list: its type, or its own names when it has none. */
type EmptiedSpool = { id: string; number: number; type_id: string | null; material: string | null; subtype: string | null; brand: string | null; colour_name: string | null }

/**
 * `shopping.py` `add_for_empty_on` (#6868): a spool that moved into empty adds its type, once
 * while an item of it is pending, and only with `filament_shopping_auto_add_empty` on.
 */
export function addShoppingForEmpty(spool: EmptiedSpool, cause: keyof typeof EMPTY_CAUSES, at: string): void {
  if (mockSettings().filament_shopping_auto_add_empty === false) return
  const names = spool.type_id ? typeInfo(spool.type_id) : spool
  const material = names?.material
  if (!names || !material) return
  const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').toLowerCase() === (b ?? '').toLowerCase()
  const held = state.shopping.some(
    (item) =>
      item.status === 'pending' &&
      (spool.type_id
        ? item.item_id === spool.type_id
        : item.item_id == null && same(item.text, material) && same(item.subtype, names.subtype) && same(item.brand, names.brand) && same(item.colour_name, names.colour_name)),
  )
  if (held) return
  state.shopping.push({
    id: newId(),
    item_id: spool.type_id,
    offer_id: null,
    text: material,
    subtype: names.subtype,
    brand: names.brand,
    colour_name: names.colour_name,
    quantity_packs: 1,
    note: `Spool #${spool.number} ${EMPTY_CAUSES[cause]} on ${at.slice(0, 16).replace('T', ' ')} UTC.`,
    status: 'pending',
    purchased_at: null,
    empty_spool_id: spool.id,
    created_at: now(),
    updated_at: now(),
  })
}

/** `shopping.py` `remove_for_undo_on` (#11547): the pending item that the spool's archive at `since` added goes. */
export function removeShoppingForUndo(spoolId: string, since: string): void {
  state.shopping = state.shopping.filter((item) => !(item.empty_spool_id === spoolId && item.status === 'pending' && item.created_at >= since))
}

const itemsOrdered = () => {
  const rows = state.shopping.map((item, at) => ({ item, at }))
  return rows.sort((a, b) => Number(a.item.status === 'purchased') - Number(b.item.status === 'purchased') || b.at - a.at).map(({ item }) => item)
}

/** An entity ref `kind:ref`, as `EntityRefText` checks it. */
const ENTITY_REF = /^[a-z_]{1,40}:.+$/

/** What a line could be and could adopt at the supplier, as Go's candidates read it. */
function lineCandidates(supplierId: string, position: number, line: { description: string; sku?: string | null; item_id?: string | null }): S['InventoryLineCandidates'] {
  const offers = offerRows({ supplierId }).filter((offer) => !offer.archived_at)
  const items: S['ItemMatch'][] = []
  const add = (itemId: string, by: S['ItemMatch']['by']) => {
    if (items.some((one) => one.item_id === itemId)) return
    items.push({ item_id: itemId, offer_id: offers.find((offer) => offer.item_id === itemId)?.id ?? null, by })
  }
  for (const offer of offers) if (line.sku && sameName(offer.sku, line.sku)) add(offer.item_id, 'sku')
  for (const offer of offers) {
    const item = purchasingItem(offer.item_id)
    if (item && !item.archived_at && line.description.toLowerCase().includes(item.name.toLowerCase())) add(item.id, 'name')
  }
  const wanted = line.item_id ? [line.item_id] : items.map((one) => one.item_id)
  const adopt: S['Adoptable'][] = wanted.flatMap((itemId): S['Adoptable'][] => {
    const item = purchasingItem(itemId)
    if (!item) return []
    if (item.tracking === 'filament') return adoptableSpools(itemId).map((spool) => ({ unit_id: null, lot_id: null, item_id: itemId, spool_id: spool.id, costed: spool.costed, archived: spool.archived, invoice_line_id: null }))
    return adoptableStock(itemId).map((one) => ({ ...one, item_id: itemId, spool_id: null, invoice_line_id: null }))
  })
  return { position, items, adopt }
}

// The filament offers are laid before each route answers by the inventory mock's catch-all
// (`inventory.ts` `ready`), which answers every `/api/v1/inventory/*` route first.
export const handlers = [
  // -- suppliers
  http.get(`${BASE}/suppliers`, ({ request }) => {
    const all = flag(request, 'archived')
    return HttpResponse.json({ suppliers: state.suppliers.filter((row) => all || !row.archived_at).sort((a, b) => a.name.localeCompare(b.name)).map(supplierView) })
  }),
  http.post(`${BASE}/suppliers`, async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>
    const extra = extraKeys(body, FIELDS.supplier)
    if (extra) return extra
    if (!text(body.name)) return fieldProblem('name: String should have at least 1 character')
    const bad = badUrl('website', body.website)
    if (bad) return fieldProblem(bad)
    if (state.suppliers.some((row) => !row.archived_at && sameName(row.name, text(body.name)))) return problem(409, 'supplier_exists', 'a supplier with that name exists')
    const made: Supplier = {
      id: newId(),
      name: text(body.name),
      website: (body.website as string | null | undefined) ?? null,
      customer_number: text(body.customer_number) || null,
      note: text(body.note) || null,
      archived_at: null,
      created_at: now(),
      updated_at: now(),
    }
    state.suppliers.push(made)
    return HttpResponse.json(supplierView(made), { status: 201 })
  }),
  http.get(`${BASE}/suppliers/stats`, () => {
    const stats = state.suppliers.flatMap((supplier) => {
      const confirmed = state.invoices.filter((invoice) => invoice.supplier_id === supplier.id && invoice.status === 'confirmed')
      if (!confirmed.length) return []
      const lines = confirmed.flatMap((invoice) => invoice.lines)
      const usage = spoolUsage(lines.flatMap((line) => line.spools.map((spool) => spool.spool_id)))
      const received = [...receivedByKind(new Set(lines.map((line) => line.id))).entries()].map(([kind_id, qty]) => ({ kind_id, qty: plain(qty) }))
      if (usage.count) received.push({ kind_id: 'filament', qty: String(usage.count) })
      return [
        {
          supplier_id: supplier.id,
          supplier_name: supplier.name,
          spool_count: usage.count,
          remaining_g: usage.remaining_g,
          consumed_g: usage.consumed_g,
          spend: lines.filter((line) => line.kind !== 'personal').map((line) => line.allocated_cost).reduce(addDecimals, money('0')),
          archived: !!supplier.archived_at,
          received,
        } satisfies S['InventorySupplierStats'],
      ]
    })
    return HttpResponse.json({ stats: stats.sort((a, b) => b.consumed_g - a.consumed_g || a.supplier_name.localeCompare(b.supplier_name)) })
  }),
  http.get(`${BASE}/suppliers/:id`, ({ params }) => {
    const row = supplierOf(String(params.id))
    return row ? HttpResponse.json(supplierView(row)) : problem(404, 'supplier_not_found', `no supplier ${String(params.id)}`)
  }),
  http.patch(`${BASE}/suppliers/:id`, async ({ params, request }) => {
    const row = supplierOf(String(params.id))
    const body = (await request.json()) as Record<string, unknown>
    const extra = extraKeys(body, [...FIELDS.supplier, 'archived'])
    if (extra) return extra
    if (!row) return problem(404, 'supplier_not_found', `no supplier ${String(params.id)}`)
    if ('name' in body && !text(body.name)) return fieldProblem('name cannot be cleared')
    if ('archived' in body && typeof body.archived !== 'boolean') return fieldProblem('archived cannot be cleared')
    const bad = badUrl('website', body.website)
    if (bad) return fieldProblem(bad)
    const { archived, ...rest } = body
    const next: Supplier = { ...row, ...rest, updated_at: now() } as Supplier
    if ('name' in body) next.name = text(body.name)
    if (archived === true && !row.archived_at) next.archived_at = now()
    if (archived === false) next.archived_at = null
    if (!next.archived_at && state.suppliers.some((one) => one.id !== row.id && !one.archived_at && sameName(one.name, next.name))) return problem(409, 'supplier_exists', 'a supplier with that name exists')
    state.suppliers[state.suppliers.indexOf(row)] = next
    return HttpResponse.json(supplierView(next))
  }),
  http.get(`${BASE}/suppliers/:id/price-sheet`, ({ params }) => {
    if (!supplierOf(String(params.id))) return problem(404, 'supplier_not_found', `no supplier ${String(params.id)}`)
    const rows = offerRows({ supplierId: String(params.id) })
      .filter((offer) => !offer.archived_at)
      .map((offer): S['InventoryPriceSheetRow'] => {
        const [newest, previous] = offerPrices(offer.id)
        const info = offer.type_id ? typeInfo(offer.type_id) : null
        const item = purchasingItem(offer.item_id)
        const [a, b] = info ? [newest?.price_per_kg, previous?.price_per_kg] : [newest?.price_per_unit, previous?.price_per_unit]
        const change = a && b && cmpDecimals(b, '0') > 0 ? divDecimal(mulDecimal(subDecimals(a, b), 100), b, 1) : null
        return { offer: answerOfferRow(offer), item_name: item?.name ?? '', type_code: info?.code ?? null, type_label: info?.label ?? item?.name ?? '', newest: newest ?? null, previous: previous ?? null, change_pct: change }
      })
    return HttpResponse.json({ rows: rows.sort((a, b) => (a.type_code ?? a.item_name).localeCompare(b.type_code ?? b.item_name)) })
  }),
  // -- prices
  http.get(`${BASE}/items/:id/prices`, ({ params }) => {
    if (!purchasingItem(String(params.id))) return problem(404, 'item_not_found', `no item '${String(params.id)}'`)
    const prices = offerRows({ itemId: String(params.id) }).flatMap((offer) => {
      const supplier = supplierOf(offer.supplier_id)
      return offerPrices(offer.id).map(
        (point): S['ItemPricePoint'] => ({ ...point, supplier_id: offer.supplier_id, supplier_name: supplier?.name ?? '', sku: offer.sku, supplier_archived: !!supplier?.archived_at, offer_archived: !!offer.archived_at }),
      )
    })
    return HttpResponse.json({ prices: prices.sort((a, b) => b.on_date.localeCompare(a.on_date)) })
  }),
  http.delete(`${BASE}/prices/:id`, ({ params }) => {
    const refused = deletePricePoint(String(params.id))
    if (refused === 'missing') return problem(404, 'price_not_found', `no price point ${String(params.id)}`)
    if (refused === 'invoice') return problem(409, 'price_from_invoice', 'a price from an invoice goes with its invoice, not alone')
    return new HttpResponse(null, { status: 204 })
  }),
  // -- invoices
  http.get(`${BASE}/invoices`, ({ request }) => {
    const url = new URL(request.url)
    const supplier = url.searchParams.get('supplier_id')
    const status = url.searchParams.get('status')
    if (status && status !== 'draft' && status !== 'confirmed') return fieldProblem("status: Input should be 'draft' or 'confirmed'")
    const rows = state.invoices.filter((row) => (!supplier || row.supplier_id === supplier) && (!status || row.status === status))
    return HttpResponse.json({ invoices: rows.sort((a, b) => b.invoice_date.localeCompare(a.invoice_date) || b.created_at.localeCompare(a.created_at)).map(invoiceView) })
  }),
  http.post(`${BASE}/invoices`, async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>
    const extra = extraKeys(body, FIELDS.invoice)
    if (extra) return extra
    const refused = headerRefusal(body, true)
    if (refused) return refused
    const lines = (body.lines ?? []) as unknown[]
    if (!Array.isArray(lines)) return fieldProblem('lines: Input should be a valid list')
    for (const line of lines) {
      const bad = lineRefusal(line)
      if (bad) return bad
    }
    const runId = text(body.import_run_id) || null
    const repeat = runId ? state.invoices.find((one) => one.import_run_id === runId) : undefined
    if (repeat) return HttpResponse.json(detailView(repeat), { status: 200 })
    const supplier = supplierOf(String(body.supplier_id))
    if (!supplier || supplier.archived_at) return problem(422, 'bad_invoice_ref', supplier ? 'the supplier is archived: restore it or pick another' : 'no such supplier, item or offer')
    const taken = numberTaken(String(body.supplier_id), text(body.number))
    if (taken) return taken
    const id = newId()
    const made: Stored = {
      id,
      supplier_id: String(body.supplier_id),
      number: text(body.number) || null,
      invoice_date: String(body.invoice_date),
      currency: String(body.currency),
      subtotal: money(String(body.subtotal)),
      shipping: money(String(body.shipping ?? '0')),
      tax: money(String(body.tax ?? '0')),
      total: money(String(body.total)),
      status: 'draft',
      import_run_id: runId,
      confirmed_at: null,
      note: text(body.note) || null,
      file: null,
      created_at: now(),
      updated_at: now(),
      lines: (lines as Record<string, unknown>[]).map((line, at) => newLine(id, line, at + 1)),
    }
    const failed = worked(() => recompute(made))
    if (failed) return failed
    state.invoices.push(made)
    return HttpResponse.json(detailView(made), { status: 201 })
  }),
  // The back-fill review: confirmed invoices with a line that names no item (`InvoiceReview`).
  http.get(`${BASE}/invoices/review`, () =>
    HttpResponse.json({ invoices: state.invoices.filter((row) => row.status === 'confirmed' && row.lines.some((line) => !line.item_id)).map(invoiceView) }),
  ),
  http.get(`${BASE}/invoices/:id`, ({ params }) => {
    const row = invoiceOf(String(params.id))
    return row ? HttpResponse.json(detailView(row)) : problem(404, 'invoice_not_found', `no invoice ${String(params.id)}`)
  }),
  http.patch(`${BASE}/invoices/:id`, async ({ params, request }) => {
    const row = invoiceOf(String(params.id))
    const body = (await request.json()) as Record<string, unknown>
    const extra = extraKeys(body, [...FIELDS.invoice.filter((field) => field !== 'lines' && field !== 'import_run_id'), 'if_import_run_id'])
    if (extra) return extra
    for (const field of ['supplier_id', 'invoice_date', 'currency', 'subtotal', 'shipping', 'tax', 'total']) if (field in body && body[field] === null) return fieldProblem(`${field} cannot be cleared`)
    if ('supplier_id' in body && !isUuid(body.supplier_id)) return fieldProblem('supplier_id: Input should be a valid UUID')
    const refused = headerRefusal(body, false)
    if (refused) return refused
    if (!row) return problem(404, 'invoice_not_found', `no invoice ${String(params.id)}`)
    if (row.status === 'confirmed' && Object.keys(body).some((field) => field !== 'note')) return problem(409, 'invoice_confirmed', 'a confirmed invoice takes its note only; amend it to add lines')
    const supplier = typeof body.supplier_id === 'string' ? supplierOf(body.supplier_id) : undefined
    if (typeof body.supplier_id === 'string' && (!supplier || supplier.archived_at)) return problem(422, 'bad_invoice_ref', 'no such supplier, or it is archived')
    const supplierId = supplier?.id ?? row.supplier_id
    const number = 'number' in body ? text(body.number) : row.number
    const taken = 'number' in body || supplierId !== row.supplier_id ? numberTaken(supplierId, number ?? '', row.id) : null
    if (taken) return taken
    const next: Stored = { ...row, lines: row.lines.map((line) => ({ ...line })), updated_at: now() }
    // A move drops the lines' offers of the old supplier.
    if (supplierId !== row.supplier_id) for (const line of next.lines) line.offer_id = null
    next.supplier_id = supplierId
    for (const field of ['invoice_date', 'currency'] as const) if (field in body) next[field] = String(body[field])
    for (const field of HEADER_MONEY) if (field in body) next[field] = money(String(body[field]))
    if ('number' in body) next.number = text(body.number) || null
    if ('note' in body) next.note = text(body.note) || null
    const failed = worked(() => recompute(next))
    if (failed) return failed
    state.invoices[state.invoices.indexOf(row)] = next
    return HttpResponse.json(detailView(next))
  }),
  http.put(`${BASE}/invoices/:id/lines`, async ({ params, request }) => {
    const row = invoiceOf(String(params.id))
    const body = (await request.json()) as Record<string, unknown>
    const extra = extraKeys(body, ['lines'])
    if (extra) return extra
    if (!Array.isArray(body.lines)) return fieldProblem('lines: Input should be a valid list')
    for (const line of body.lines) {
      const bad = lineRefusal(line)
      if (bad) return bad
    }
    if (!row) return problem(404, 'invoice_not_found', `no invoice ${String(params.id)}`)
    if (row.status === 'confirmed') return problem(409, 'invoice_confirmed', 'a confirmed invoice takes its note only; amend it to add lines')
    // The server's ReplaceLines leaves the invoice's updated_at as it was.
    const next: Stored = { ...row, lines: (body.lines as Record<string, unknown>[]).map((line, at) => newLine(row.id, line, at + 1)) }
    const failed = worked(() => recompute(next))
    if (failed) return failed
    state.invoices[state.invoices.indexOf(row)] = next
    return HttpResponse.json(detailView(next))
  }),
  http.delete(`${BASE}/invoices/:id`, ({ params }) => {
    const row = invoiceOf(String(params.id))
    if (!row) return problem(404, 'invoice_not_found', `no invoice ${String(params.id)}`)
    if (row.status === 'confirmed') return problem(409, 'invoice_confirmed', 'a confirmed invoice cannot be deleted')
    state.invoices = state.invoices.filter((one) => one !== row)
    return new HttpResponse(null, { status: 204 })
  }),
  http.get(`${BASE}/invoices/:id/candidates`, ({ params }) => {
    const row = invoiceOf(String(params.id))
    if (!row) return problem(404, 'invoice_not_found', `no invoice ${String(params.id)}`)
    // A personal line has no candidates (#9290).
    return HttpResponse.json({ candidates: row.lines.map((line) => (line.kind === 'personal' ? { position: line.position, items: [], adopt: [] } : lineCandidates(row.supplier_id, line.position, line))) })
  }),
  // #9277: an amend's new lines, by the positions the amend gives them (after the last line).
  http.post(`${BASE}/invoices/:id/candidates`, async ({ params, request }) => {
    const row = invoiceOf(String(params.id))
    if (!row) return problem(404, 'invoice_not_found', `no invoice ${String(params.id)}`)
    const body = (await request.json()) as S['NewLineCandidatesIn']
    const last = row.lines.reduce((most, line) => Math.max(most, line.position), 0)
    return HttpResponse.json({ candidates: body.lines.map((line, at) => lineCandidates(row.supplier_id, last + 1 + at, { ...line, description: line.description ?? '' })) })
  }),
  http.post(`${BASE}/invoices/:id/confirm`, async ({ params, request }) => {
    const raw = await request.text()
    const body = (raw ? JSON.parse(raw) : null) as S['InvoiceConfirm'] | null
    const row = invoiceOf(String(params.id))
    if (!row) return problem(404, 'invoice_not_found', `no invoice ${String(params.id)}`)
    if (row.status === 'confirmed') return HttpResponse.json({ ...detailView(row), new_type_ids: [] })
    const done = await confirmRow(row, body?.zero_cost ?? [])
    if (done instanceof Response) return done
    return HttpResponse.json({ ...detailView(row), new_type_ids: done })
  }),
  http.post(`${BASE}/invoices/:id/amend`, async ({ params, request }) => {
    const row = invoiceOf(String(params.id))
    const body = (await request.json()) as Record<string, unknown>
    const extra = extraKeys(body, FIELDS.amend)
    if (extra) return extra
    for (const field of ['subtotal', 'tax', 'shipping', 'total'] as const) {
      if (body[field] == null) continue
      const bad = badMoney(field, body[field])
      if (bad) return fieldProblem(bad)
    }
    if (body.subtotal == null) return fieldProblem('subtotal: Field required')
    const lines = (body.lines ?? []) as unknown[]
    for (const line of lines) {
      const bad = lineRefusal(line)
      if (bad) return bad
    }
    if (!row) return problem(404, 'invoice_not_found', `no invoice ${String(params.id)}`)
    if (row.status !== 'confirmed') return problem(409, 'invoice_not_confirmed', 'a draft is edited, then confirmed')
    const tax = money(String(body.tax ?? '0'))
    const shipping = money(String(body.shipping ?? '0'))
    const subtotal = money(String(body.subtotal))
    const total = money(body.total == null ? addDecimals(addDecimals(subtotal, tax), shipping) : String(body.total))
    const respread = body.respread === true
    const old = row.lines.map((line) => ({ ...line }))
    // A new line is received on the invoice's date unless it gives its own (#9277).
    const added = (lines as Record<string, unknown>[]).map((line, at) => newLine(row.id, { ...line, received_at: line.received_at ?? row.invoice_date }, row.lines.length + at + 1))
    const next: Stored = { ...row, subtotal, tax, shipping, total, lines: [...old.map((line) => ({ ...line })), ...added] }
    if (respread) {
      const failed = worked(() => recompute(next))
      if (failed) return failed
    } else if (added.length) {
      // The confirmed lines keep their tax and allocation. The header tax and shipping no
      // confirmed line holds go on the new lines, the tax as a new line states it, the shipping
      // on the new business lines only, as Go's `spreadNew`.
      const fresh = next.lines.slice(old.length)
      const taxLeft = max0(subDecimals(tax, old.map((line) => line.line_tax).reduce(addDecimals, '0')))
      const heldShipping = old.map((line) => subDecimals(line.allocated_cost, line.line_total)).reduce(addDecimals, '0')
      const ship = max0(subDecimals(shipping, heldShipping))
      let shares = { taxes: [] as string[], basis: '' }
      const failed = worked(() => {
        shares = taxPerLine(fresh, taxLeft)
      })
      if (failed) return failed
      const business = fresh.filter((line) => line.kind !== 'personal')
      if (business.length === 0 && cmpDecimals(ship, '0') > 0 && old.some((line) => line.kind !== 'personal')) {
        return problem(
          409,
          'invoice_personal_shipping',
          `${ship} of shipping goes on no line: every new line is personal, and a personal line takes no shipping while the invoice has a business line; add a business line, or amend with respread`,
          { shipping: ship },
        )
      }
      const { taxes, basis } = shares
      fresh.forEach((line, at) => {
        line.line_tax = money(taxes[at]!)
        line.line_total = money(addDecimals(line.line_subtotal, taxes[at]!))
        line.allocated_cost = line.line_total
        line.tax_basis = basis
      })
      const takers = business.length ? business : fresh
      const shipShares = spread(ship, takers.map((line) => line.line_total))
      takers.forEach((line, at) => {
        line.allocated_cost = money(addDecimals(line.line_total, shipShares[at]!))
      })
    }
    const head = headRefusal(next)
    if (head) return head
    // The $0 lines the amend adds or whose line total it changes need their values, as a confirm's.
    const touched = next.lines.filter((line, at) => at >= old.length || cmpDecimals(line.line_total, old[at]!.line_total) !== 0)
    const zero = zeroCostValues(touched, (body.zero_cost ?? []) as S['ZeroCostValue'][])
    if (zero instanceof Response) return zero
    const refusedLines = await linesRefusal(next, next.lines.slice(old.length))
    if (refusedLines) return refusedLines
    const changed: S['CostChange'][] = []
    if (respread) {
      next.lines.slice(0, old.length).forEach((line, at) => {
        if (cmpDecimals(line.allocated_cost, old[at]!.allocated_cost) === 0) return
        const was = unitCostMinor(old[at]!, next.currency)
        const now_ = unitCostMinor(line, next.currency)
        for (const one of lineStock(line.id)) changed.push({ id: one.id, kind: one.kind, line_id: line.id, old_unit_cost: was, new_unit_cost: now_ })
        // A spool's change is its cost per kg in major units, as Go's `recostLine` answers it.
        for (const spool of line.spools) {
          const label = String(spoolLabelWeight(spool.spool_id) || typeInfo(line.item_id ?? '')?.label_weight_g || 1000)
          const perKg = (one: Line) => money(divDecimal(mulDecimal(unitCost(one) ?? '0', 1000), label, UNIT))
          const wasKg = perKg(old[at]!)
          const nowKg = perKg(line)
          if (wasKg === nowKg) continue
          updateInvoicedSpool(spool.spool_id, line.item_id ?? '', nowKg, line.id)
          changed.push({ id: spool.spool_id, kind: 'spool', line_id: line.id, old_unit_cost: wasKg, new_unit_cost: nowKg })
        }
        recostLineStock(line.id, now_)
      })
    }
    const allocations: S['Allocation'][] = next.lines.map((line, at) => ({ line_id: line.id, position: line.position, old: at < old.length ? old[at]!.allocated_cost : null, new: line.allocated_cost }))
    const newTypes = confirmLines(next, next.lines.slice(old.length), zero)
    next.updated_at = now()
    state.invoices[state.invoices.indexOf(row)] = next
    return HttpResponse.json({ ...detailView(next), new_type_ids: newTypes, changed, allocations })
  }),
  // #9290: a confirmed expense line marked personal, or a personal line made an expense again.
  // #9291: a confirmed expense line made stock or asset of an item, which receives or adopts its stock.
  http.post(`${BASE}/invoices/:id/lines/:lineId/kind`, async ({ params, request }) => {
    const body = (await request.json()) as Record<string, unknown>
    const extra = extraKeys(body, ['kind', 'item_id', 'adopt_ids', 'received_at'])
    if (extra) return extra
    const kind = body.kind
    if (kind !== 'personal' && kind !== 'expense' && kind !== 'stock' && kind !== 'asset') return fieldProblem("kind: Input should be 'personal', 'expense', 'stock' or 'asset'")
    const toStock = kind === 'stock' || kind === 'asset'
    const adopt = Array.isArray(body.adopt_ids) ? body.adopt_ids.map(String) : []
    if (toStock && body.item_id == null) return fieldProblem(`a ${kind} line names its item_id`)
    if (!toStock && (body.item_id != null || adopt.length || body.received_at != null)) return fieldProblem('only a stock or an asset line takes item_id, adopt_ids or received_at')
    const received = body.received_at == null ? null : String(body.received_at)
    if (received && Date.parse(`${received}T00:00:00Z`) > Date.now() + 24 * 3600 * 1000) return problem(422, 'bad_input', `received_at is more than a day ahead: ${received}`)
    const row = invoiceOf(String(params.id))
    if (!row) return problem(404, 'invoice_not_found', `no invoice ${String(params.id)}`)
    if (row.status !== 'confirmed') return problem(409, 'invoice_not_confirmed', "only a confirmed invoice's line changes kind here: set a draft's line kind in its lines")
    const line = row.lines.find((one) => one.id === String(params.lineId))
    if (!line) return problem(404, 'invoice_line_not_found', `no invoice line ${String(params.lineId)}`)
    const linked = () => problem(409, 'line_linked', `the line has links: remove them first, since a ${kind} line takes none`, { links: line.links.length })
    if (toStock) {
      if (line.kind !== 'expense') return problem(409, 'line_not_expense', `a ${line.kind} line: only an expense line is made stock or asset`, { kind: line.kind })
      if (line.links.length) return linked()
      const itemId = String(body.item_id)
      if (line.item_id && line.item_id !== itemId) return problem(422, 'bad_input', `line ${line.position} names item ${line.item_id}: a stock or an asset line keeps it`)
      const item = purchasingItem(itemId)
      if (!item) return problem(409, 'invoice_line_refused', `line ${line.position}: its item no longer exists`, { position: line.position })
      if (adopt.length > Number(receivedOf(line))) return problem(409, 'invoice_line_refused', `line ${line.position}: it adopts ${adopt.length} rows but receives ${receivedOf(line)}`, { position: line.position })
      const day = received ?? now().slice(0, 10)
      if (!line.offer_id) linePrice(row, line, item)
      Object.assign(line, { kind, item_id: itemId, adopt_ids: adopt, received_at: day, updated_at: now() })
      lineReceive(row, line, item, `${day}T12:00:00Z`)
      return HttpResponse.json(detailView(row))
    }
    if (line.kind !== kind) {
      if (line.kind !== 'expense' && line.kind !== 'personal') return problem(409, 'line_made_stock', `a ${line.kind} line made stock: only an expense line is marked personal`, { kind: line.kind })
      if (line.links.length) return linked()
      line.kind = kind
      line.updated_at = now()
    }
    return HttpResponse.json(detailView(row))
  }),
  http.post(`${BASE}/invoices/:id/file`, async ({ params, request }) => {
    const row = invoiceOf(String(params.id))
    if (!row) return problem(404, 'invoice_not_found', `no invoice ${String(params.id)}`)
    // Read as text, not `formData()`: undici's parser refuses the body jsdom's XHR sends
    // (`printAttachments.ts`). The part's type decides, its bytes give the size.
    const raw = await request.text()
    const part = /name="file"; filename="([^"]*)"\r\nContent-Type: ([^\r]+)\r\n\r\n([\s\S]*)\r\n--/.exec(raw)
    if (!part || part[3]!.length === 0) return fieldProblem('the upload has no `file` part, or it is empty')
    const type = part[2]!
    if (type !== 'application/pdf' && !type.startsWith('image/')) return fieldProblem("an invoice's file is a PDF or a photo")
    row.file = { name: part[1] || 'invoice', media_type: type, size: new TextEncoder().encode(part[3]!).length }
    row.updated_at = now()
    return HttpResponse.json(row.file)
  }),
  // core's begin (`internal/invoicefiles` `uploads.go`): the type is declared, and the store signs the size and SHA-256 in.
  http.post(`${BASE}/invoices/:id/file/uploads`, async ({ params, request }) => {
    const body = (await request.json()) as { name?: string; size?: number; sha256?: string; media_type?: string }
    if (!invoiceOf(String(params.id))) return problem(404, 'invoice_not_found', `no invoice ${String(params.id)}`, { reason: 'invoice_not_found' })
    const type = body.media_type ?? ''
    if (!['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].includes(type)) return problem(415, 'file_not_supported', "an invoice's file is a PDF, or a JPEG, PNG or WebP photo", { reason: 'file_not_supported' })
    if (!body.size) return problem(422, 'file_empty', 'the file is empty', { reason: 'file_empty' })
    // core's cap: the smaller of `FileMax` and the setting media_upload_max_bytes (`fileLimit`).
    const fileMax = 32 << 20
    const limit = Math.min(fileMax, mockSettings().media_upload_max_bytes)
    if (body.size > limit) {
      const detail = `the file is ${body.size} bytes; an invoice's file is at most ${limit}${limit < fileMax ? ' (media_upload_max_bytes in Settings)' : ''}`
      return problem(413, 'upload_too_large', detail, { reason: 'upload_too_large' })
    }
    const id = newId()
    state.fileUploads.set(id, { invoiceId: String(params.id), name: body.name || 'file', size: body.size, sha256: body.sha256 ?? '', type, put: null, committed: null })
    return HttpResponse.json({
      upload_id: id,
      url: `${INVOICE_FILE_BUCKET}/${id}?X-Amz-Signature=mock`,
      headers: { 'Content-Type': type, 'x-amz-acl': 'private' },
      expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
    })
  }),
  // The store: a PUT whose size, type or SHA-256 is not what core signed is refused, as S3 refuses it.
  http.put(`${INVOICE_FILE_BUCKET}/:id`, async ({ params, request }) => {
    const upload = state.fileUploads.get(String(params.id))
    if (!upload) return new HttpResponse(null, { status: 403 })
    const bytes = await request.arrayBuffer()
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('')
    if (bytes.byteLength !== upload.size || request.headers.get('Content-Type') !== upload.type || digest !== upload.sha256) return new HttpResponse(null, { status: 400 })
    upload.put = bytes
    return new HttpResponse(null, { status: 200 })
  }),
  // core's commit: a commit sent again answers what the first did. The mock reads no bytes, so it keeps the declared type.
  http.post(`${BASE}/invoices/:id/file/uploads/:upload/commit`, ({ params }) => {
    const upload = state.fileUploads.get(String(params.upload))
    if (!upload || upload.invoiceId !== String(params.id)) return problem(404, 'upload_not_found', 'no such upload', { reason: 'upload_not_found' })
    if (upload.committed) return HttpResponse.json(upload.committed)
    if (!upload.put) return problem(409, 'upload_not_received', 'nothing was uploaded for this upload', { reason: 'upload_not_received' })
    const row = invoiceOf(upload.invoiceId)
    if (!row) return problem(404, 'invoice_not_found', `no invoice ${upload.invoiceId}`, { reason: 'invoice_not_found' })
    row.file = { name: upload.name, media_type: upload.type, size: upload.size }
    row.updated_at = now()
    upload.committed = row.file
    return HttpResponse.json(row.file)
  }),
  http.get(`${BASE}/invoices/:id/file`, ({ params }) => {
    const row = invoiceOf(String(params.id))
    if (!row?.file) return problem(404, 'invoice_file_not_found', `invoice ${String(params.id)} has no file`)
    const bytes = row.file.media_type.startsWith('image/') ? PNG : new TextEncoder().encode('%PDF-1.4\n% mock invoice\n')
    return new HttpResponse(bytes, {
      headers: { 'Content-Type': row.file.media_type, 'Content-Disposition': `inline; filename="${row.file.name}"`, 'Cache-Control': 'private, no-cache' },
    })
  }),
  // -- line links (#9006 Task 11)
  http.get(`${BASE}/invoice-lines/invoices`, ({ request }) => {
    const asked = new URL(request.url).searchParams.getAll('ids')
    if (asked.length === 0 || asked.length > LINE_INVOICES_MAX) return problem(422, 'bad_input', `ids takes 1 to ${LINE_INVOICES_MAX} line ids`)
    const lines = [...new Set(asked)].map((lineId) => {
      const row = state.invoices.find((invoice) => invoice.lines.some((line) => line.id === lineId))
      return { line_id: lineId, invoice: row ? detailView(row) : null }
    })
    return HttpResponse.json({ lines })
  }),
  http.get(`${BASE}/invoice-lines/:id/invoice`, ({ params }) => {
    const row = state.invoices.find((invoice) => invoice.lines.some((line) => line.id === String(params.id)))
    return row ? HttpResponse.json(detailView(row)) : problem(404, 'invoice_line_not_found', `no invoice line ${String(params.id)}`)
  }),
  http.get(`${BASE}/invoice-lines/:id/links`, ({ params }) => {
    const found = lineOf(String(params.id))
    return found ? HttpResponse.json({ links: found.line.links }) : problem(404, 'invoice_line_not_found', `no invoice line ${String(params.id)}`)
  }),
  http.put(`${BASE}/invoice-lines/:id/links`, async ({ params, request }) => {
    const body = (await request.json()) as Record<string, unknown>
    const extra = extraKeys(body, ['links'])
    if (extra) return extra
    if (!Array.isArray(body.links) || body.links.length > 100) return fieldProblem('links: Input should be a valid list of at most 100')
    const links = body.links as { entity?: unknown; share?: unknown }[]
    for (const link of links) {
      if (typeof link.entity !== 'string' || !ENTITY_REF.test(link.entity)) return problem(422, 'bad_entity_ref', 'an entity is `kind:ref`')
      if (link.share != null && badCount('share', link.share)) return fieldProblem('share: Input should be greater than 0')
    }
    const shared = links.filter((link) => link.share != null).length
    if (shared && shared !== links.length) return problem(422, 'bad_input', 'every link gives a share, or none does')
    const found = lineOf(String(params.id))
    if (!found) return problem(404, 'invoice_line_not_found', `no invoice line ${String(params.id)}`)
    if (found.line.kind === 'personal' && links.length) return problem(409, 'line_personal', 'a personal line takes no links: make it a business expense first')
    found.line.links = links.map((link) => {
      const kept = found.line.links.find((one) => one.entity === link.entity)
      return { id: kept?.id ?? newId(), entity_id: kept?.entity_id ?? newId(), entity: String(link.entity), share: link.share == null ? null : plain(String(link.share)), maintenance_event_id: null, cost_entry_id: null, created_at: kept?.created_at ?? now() }
    })
    return HttpResponse.json({ links: found.line.links })
  }),
  http.get(`${BASE}/entities/:ref/invoice-lines`, ({ params }) => {
    const ref = decodeURIComponent(String(params.ref))
    if (!ENTITY_REF.test(ref)) return problem(422, 'bad_entity_ref', 'an entity is `kind:ref`')
    const lines: S['EntityLine'][] = []
    for (const invoice of [...state.invoices].sort((a, b) => b.invoice_date.localeCompare(a.invoice_date))) {
      for (const line of invoice.lines) {
        for (const link of line.links.filter((one) => one.entity === ref)) {
          lines.push({ link_id: link.id, line_id: line.id, invoice_id: invoice.id, invoice_number: invoice.number, invoice_date: invoice.invoice_date, invoice_status: invoice.status, supplier_id: invoice.supplier_id, currency: invoice.currency, position: line.position, description: line.description, kind: line.kind, allocated_cost: line.allocated_cost, share: link.share })
        }
      }
    }
    return HttpResponse.json({ lines })
  }),
  // #6267 — the agent's start route (`agent/src/routes/invoiceImport.ts`): its refusals, its answers, and the link it writes.
  http.post('/api/v1/ai/filament/invoice-import', async ({ request }) => {
    const { invoice_id } = (await request.json()) as { invoice_id: string }
    const row = invoiceOf(invoice_id)
    const refuse = (status: number, body: Record<string, unknown>) => HttpResponse.json(body, { status })
    if (!row) return refuse(404, { detail: 'the backend refused to read the invoice', type: 'backend_refused' })
    if (row.status === 'confirmed') return refuse(409, { detail: 'This invoice is confirmed. There is nothing left to import.', type: 'confirmed' })
    if (!row.file) return refuse(422, { detail: 'This invoice has no file. Add its PDF or photo first, then import it.' })
    const kind = row.file.media_type.toLowerCase()
    if (kind !== 'application/pdf' && !/^image\/(png|jpeg|gif|webp)$/.test(kind)) {
      return refuse(422, { detail: `This file is a ${kind}. ScadBuddy reads invoices as PDF, PNG, JPEG, GIF or WebP.` })
    }
    if (row.import_run_id && isSessionLive(row.import_run_id)) {
      return refuse(409, { detail: 'This invoice is already being imported. Open its session.', type: 'import_running', holder: 'session', session_id: row.import_run_id })
    }
    if (row.import_run_id && state.importRuns.has(row.import_run_id)) {
      return refuse(409, { detail: 'This invoice is already being imported. Open its flow run.', type: 'import_running', holder: 'run', run_id: row.import_run_id })
    }
    row.import_run_id = startImportSession(`Import invoice ${row.number ?? row.file.name}`)
    row.updated_at = now()
    return HttpResponse.json({ session_id: row.import_run_id })
  }),
  // -- the shopping list
  http.get(`${BASE}/shopping-list`, ({ request }) => {
    const status = new URL(request.url).searchParams.get('status')
    if (status && status !== 'pending' && status !== 'purchased') return fieldProblem("status: Input should be 'pending' or 'purchased'")
    return HttpResponse.json({ items: itemsOrdered().filter((item) => !status || item.status === status).map(shopView) })
  }),
  http.post(`${BASE}/shopping-list`, async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>
    const extra = extraKeys(body, FIELDS.shopping)
    if (extra) return extra
    const quantity = body.quantity_packs ?? 1
    if (!Number.isInteger(quantity) || (quantity as number) < 1 || (quantity as number) > 1000) return fieldProblem('quantity_packs: Input should be greater than 0')
    const offer = typeof body.offer_id === 'string' ? offerRow(body.offer_id) : undefined
    if (body.offer_id != null && !offer) return problem(422, 'bad_shopping_ref', 'no such offer')
    const itemId = (body.item_id as string | null | undefined) ?? offer?.item_id ?? null
    const item = itemId ? purchasingItem(itemId) : undefined
    if (itemId && !item) return problem(422, 'bad_shopping_ref', 'no such item')
    if (offer && itemId && offer.item_id !== itemId) return problem(422, 'bad_shopping_ref', 'the offer is of another item')
    if (!item && !text(body.text)) return problem(422, 'bad_input', 'a row names an item, an offer or a text')
    // An item fills the text fields the body leaves out: a filament item its material, subtype, brand and colour name, another its name and manufacturer.
    const type = item?.tracking === 'filament' ? typeInfo(item.id) : null
    const made: ShopRow = {
      id: newId(),
      item_id: item?.id ?? null,
      offer_id: offer?.id ?? null,
      text: text(body.text) || (type ? type.material : (item?.name ?? '')),
      subtype: text(body.subtype) || type?.subtype || null,
      brand: text(body.brand) || type?.brand || (item && !type ? item.manufacturer || null : null),
      colour_name: text(body.colour_name) || type?.colour_name || null,
      quantity_packs: quantity as number,
      note: text(body.note) || null,
      status: 'pending',
      purchased_at: null,
      // #6868: a person's row; only an empty spool's move into empty names one.
      empty_spool_id: null,
      created_at: now(),
      updated_at: now(),
    }
    state.shopping.push(made)
    return HttpResponse.json(shopView(made), { status: 201 })
  }),
  http.delete(`${BASE}/shopping-list`, ({ request }) => {
    const only = flag(request, 'purchased_only')
    const before = state.shopping.length
    state.shopping = state.shopping.filter((item) => only && item.status !== 'purchased')
    return HttpResponse.json({ removed: before - state.shopping.length } satisfies S['ShoppingCleared'])
  }),
  http.patch(`${BASE}/shopping-list/:id`, async ({ params, request }) => {
    const row = state.shopping.find((item) => item.id === params.id)
    const body = (await request.json()) as Record<string, unknown>
    const extra = extraKeys(body, ['quantity_packs', 'note', 'status', 'offer_id'])
    if (extra) return extra
    if (body.quantity_packs === null || body.status === null) return fieldProblem('quantity_packs and status cannot be cleared')
    if ('quantity_packs' in body && (!Number.isInteger(body.quantity_packs) || (body.quantity_packs as number) < 1 || (body.quantity_packs as number) > 1000)) return fieldProblem('quantity_packs: Input should be greater than 0')
    if ('status' in body && body.status !== 'pending' && body.status !== 'purchased') return fieldProblem("status: Input should be 'pending' or 'purchased'")
    if (!row) return problem(404, 'shopping_item_not_found', `no shopping list row ${String(params.id)}`)
    const next: ShopRow = { ...row, updated_at: now() }
    if ('offer_id' in body) {
      const offer = typeof body.offer_id === 'string' ? offerRow(body.offer_id) : undefined
      if (body.offer_id != null && (!offer || offer.item_id !== row.item_id)) return problem(422, 'bad_shopping_ref', 'the offer is of another item')
      next.offer_id = offer?.id ?? null
    }
    if ('quantity_packs' in body) next.quantity_packs = body.quantity_packs as number
    if ('note' in body) next.note = text(body.note) || null
    if ('status' in body) {
      next.status = body.status as ShopRow['status']
      next.purchased_at = next.status === 'purchased' ? now() : null
    }
    state.shopping[state.shopping.indexOf(row)] = next
    return HttpResponse.json(shopView(next))
  }),
  http.delete(`${BASE}/shopping-list/:id`, ({ params }) => {
    const row = state.shopping.find((item) => item.id === params.id)
    if (!row) return problem(404, 'shopping_item_not_found', `no shopping list row ${String(params.id)}`)
    state.shopping = state.shopping.filter((item) => item !== row)
    return new HttpResponse(null, { status: 204 })
  }),
  // -- metrics
  http.get(`${BASE}/metrics/purchasing`, ({ request }) => {
    const url = new URL(request.url)
    const until = url.searchParams.get('until') ?? now().slice(0, 10)
    const since = url.searchParams.get('since') ?? new Date(Date.parse(`${until}T00:00:00Z`) - 365 * 86_400_000).toISOString().slice(0, 10)
    if (since > until) return fieldProblem('since is after until')
    return HttpResponse.json(purchasingMetrics(since, until))
  }),
]
