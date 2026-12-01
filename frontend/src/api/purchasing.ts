/**
 * #9006 K3 — the purchasing client for every item, over `/api/v1/inventory/*`
 * (`backend/scadbuddy/api/inventory_purchasing.py`): suppliers, an item's price history, the
 * price sheet, invoices in the one line model with their candidates, confirm, amend, file and
 * line links, the shopping list and the purchasing metrics, typed from the generated
 * `schema.d.ts`. The offers and their price points are `pages/inventory/api.ts`'s. A money
 * amount is a decimal string on the wire; never turn one into a number to add it
 * (`lib/decimal.ts`). Each write sends an `Idempotency-Key` and follows a slow write's 202 at
 * `GET /inventory/operations/{id}` (`command`).
 */
import { ApiError, API_BASE, command, request } from './client'
import type { components } from './schema'

type Schemas = components['schemas']

export type Supplier = Schemas['Supplier']
export type SupplierCreate = Schemas['SupplierCreate']
export type SupplierPatch = Schemas['SupplierPatch']
export type SupplierStats = Schemas['InventorySupplierStats']
export type PriceSheetRow = Schemas['InventoryPriceSheetRow']
export type ItemPricePoint = Schemas['ItemPricePoint']
export type PricePoint = Schemas['OfferPricePoint']
export type Invoice = Schemas['Invoice']
export type InvoiceLine = Schemas['InventoryInvoiceLine']
export type InvoiceDetail = Schemas['InventoryInvoice'] & { lines: InvoiceLine[] }
export type InvoiceLineIn = Schemas['InvoiceLineInput']
export type LineKind = InvoiceLine['kind']
export type ProposedItem = Schemas['ProposedItem']
/** `shipping`, `tax` and `lines` have defaults, which the spec lists as required. */
export type InvoiceCreate = Omit<Schemas['InvoiceInput'], 'shipping' | 'tax' | 'lines'> & Partial<Pick<Schemas['InvoiceInput'], 'shipping' | 'tax' | 'lines'>>
export type InvoicePatch = Schemas['InvoicePatch']
export type InvoiceConflict = Schemas['InvoiceConflict']
export type InvoiceStatus = Invoice['status']
export type InvoiceAmend = Schemas['InventoryInvoiceAmend']
export type InvoiceAmended = Schemas['InventoryInvoiceAmended'] & { lines: InvoiceLine[]; changed: CostChange[]; allocations: Schemas['Allocation'][] }
export type CostChange = Schemas['CostChange']
export type FileRef = Schemas['FileRef']
export type LineCandidates = Schemas['InventoryLineCandidates']
export type ItemMatch = Schemas['ItemMatch']
export type Adoptable = Schemas['Adoptable']
export type Made = Schemas['Made']
export type LineLink = Schemas['LineLink']
export type LineLinkIn = Schemas['LineLinkInput']
export type EntityLine = Schemas['EntityLine']
export type ShoppingItem = Schemas['InventoryShoppingItem']
export type ShoppingItemCreate = Schemas['ShoppingItemInput']
export type ShoppingItemPatch = Schemas['ShoppingItemChange']
export type ShoppingStatus = ShoppingItem['status']
export type PurchasingMetrics = Schemas['InventoryPurchasingMetrics']
export type PriceSeries = Schemas['InventoryPriceSeries']
export type KindSpendRow = Schemas['KindSpendRow']
export type SpoolInvoiceRef = Schemas['SpoolInvoiceRef']
export type SpoolTypeSupplier = Schemas['SpoolTypeSupplier']

const BASE = '/inventory'
const OPERATIONS = `${BASE}/operations`
const seg = encodeURIComponent

function query(params: Record<string, string | number | boolean | null | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) if (value != null) search.set(key, String(value))
  const text = search.toString()
  return text ? `?${text}` : ''
}

const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) })
/** A write: its own `Idempotency-Key`, and a slow one followed to its answer. */
const write = <T>(path: string, init: RequestInit, key?: string) => command<T>(path, init, OPERATIONS, key)

// -- suppliers ------------------------------------------------------------------------

export const listSuppliers = (options: { includeArchived?: boolean } = {}) =>
  request<{ suppliers: Supplier[] }>(`${BASE}/suppliers${query({ archived: options.includeArchived || undefined })}`).then((body) => body.suppliers)

export const getSupplier = (id: string) => request<Supplier>(`${BASE}/suppliers/${seg(id)}`)

/** 409 when an unarchived supplier has the name. */
export const createSupplier = (body: SupplierCreate) => write<Supplier>(`${BASE}/suppliers`, json('POST', body))

/** Only the fields sent change; `null` clears a nullable one; `archived: false` restores. */
export const patchSupplier = (id: string, body: SupplierPatch) => write<Supplier>(`${BASE}/suppliers/${seg(id)}`, json('PATCH', body))

/** Per supplier with a confirmed invoice, archived suppliers too (`archived`). */
export const getSupplierStats = () => request<{ stats: SupplierStats[] }>(`${BASE}/suppliers/stats`).then((body) => body.stats)

/** One row per unarchived offer of every item. */
export const getPriceSheet = (supplierId: string) => request<{ rows: PriceSheetRow[] }>(`${BASE}/suppliers/${seg(supplierId)}/price-sheet`).then((body) => body.rows)

// -- prices ---------------------------------------------------------------------------

/** Every price point of the item's offers, newest first, archived ones marked. A spool type's id is its item's. */
export const listItemPrices = (itemId: string) => request<{ prices: ItemPricePoint[] }>(`${BASE}/items/${seg(itemId)}/prices`).then((body) => body.prices)

/** Only a manual point (409 for one an invoice made). */
export const deletePrice = (id: string) => write<void>(`${BASE}/prices/${seg(id)}`, { method: 'DELETE' })

// -- invoices -------------------------------------------------------------------------

export const listInvoices = (options: { supplierId?: string; status?: InvoiceStatus } = {}) =>
  request<{ invoices: Invoice[] }>(`${BASE}/invoices${query({ supplier_id: options.supplierId, status: options.status })}`).then((body) => body.invoices)

export const getInvoice = (id: string) => request<InvoiceDetail>(`${BASE}/invoices/${seg(id)}`)
/** The invoice that holds an invoice line, with its lines. */
export const getLineInvoice = (lineId: string) => request<InvoiceDetail>(`${BASE}/invoice-lines/${seg(lineId)}/invoice`)

/** How long a read invoice serves `readLineInvoice` for every line of it. */
const LINE_INVOICE_KEPT_MS = 30_000

/** Each line's invoice read, by line id; one read fills every line of its invoice. */
const lineInvoices = new Map<string, { at: number; invoice: Promise<InvoiceDetail | null> }>()

/** Drops every kept `readLineInvoice` answer: an amend changes the lines' costs. */
export const forgetLineInvoices = () => lineInvoices.clear()

/**
 * `getLineInvoice`, kept for `LINE_INVOICE_KEPT_MS`, or `null` for no such line (404). Only this tab's
 * `amendInvoice` clears it: an amend in another tab or by the agent shows here once the read expires.
 */
export function readLineInvoice(lineId: string): Promise<InvoiceDetail | null> {
  const kept = lineInvoices.get(lineId)
  if (kept && Date.now() - kept.at <= LINE_INVOICE_KEPT_MS) return kept.invoice
  const at = Date.now()
  const invoice = getLineInvoice(lineId).then(
    (found) => {
      for (const line of found.lines) if (!lineInvoices.has(line.id) || lineInvoices.get(line.id)!.at < at) lineInvoices.set(line.id, { at, invoice: Promise.resolve(found) })
      return found
    },
    (error: unknown) => {
      lineInvoices.delete(lineId)
      if (error instanceof ApiError && error.status === 404) return null
      throw error
    },
  )
  lineInvoices.set(lineId, { at, invoice })
  return invoice
}

/** 409 with `existing_invoice_id` when the supplier has an invoice with the number (`invoiceConflictId`). */
export const createInvoice = (body: InvoiceCreate) => write<InvoiceDetail>(`${BASE}/invoices`, json('POST', body))

/** A confirmed invoice takes only `note`. */
export const patchInvoice = (id: string, body: InvoicePatch) => write<InvoiceDetail>(`${BASE}/invoices/${seg(id)}`, json('PATCH', body))

/** The whole list of a draft's lines, in order. */
export const putInvoiceLines = (id: string, lines: InvoiceLineIn[]) => write<InvoiceDetail>(`${BASE}/invoices/${seg(id)}/lines`, json('PUT', { lines }))

/** A draft only. */
export const deleteInvoice = (id: string) => write<void>(`${BASE}/invoices/${seg(id)}`, { method: 'DELETE' })

/** Per line (by `position`): the items it could be, and the lots, units and spools it could adopt. */
export const getCandidates = (id: string) => request<{ candidates: LineCandidates[] }>(`${BASE}/invoices/${seg(id)}/candidates`).then((body) => body.candidates)

/** A PDF or a photo, as one multipart `file` part; a second upload replaces the first. */
export function uploadInvoiceFile(id: string, file: File): Promise<FileRef> {
  const body = new FormData()
  body.append('file', file)
  return write<FileRef>(`${BASE}/invoices/${seg(id)}/file`, { method: 'POST', body })
}

/** The file's address under the API (`API_BASE`), for a link or an `<img>`: no host in it. */
export const invoiceFileUrl = (id: string) => `${API_BASE}${BASE}/invoices/${seg(id)}/file`

/** The file's bytes, for `downloadBlob`: the app may run in a sandboxed frame, where an anchor's `download` is dropped. */
export async function getInvoiceFileBlob(id: string): Promise<Blob> {
  const response = await fetch(invoiceFileUrl(id))
  if (!response.ok) throw new Error('The file could not be loaded. Try again.')
  return response.blob()
}

/** Receives a draft's stock in one transaction; a refusal, with nothing written, names the line. */
export const confirmInvoice = (id: string) => write<InvoiceDetail>(`${BASE}/invoices/${seg(id)}/confirm`, { method: 'POST' })

/** Adds lines to a confirmed invoice and sets its header; `respread` allocates every line again. */
/** `key`: a retry after a failure passes the failed attempt's, so a lost answer is not amended twice. */
export const amendInvoice = (id: string, body: InvoiceAmend, key?: string) =>
  write<InvoiceAmended>(`${BASE}/invoices/${seg(id)}/amend`, json('POST', body), key).then((amended) => {
    forgetLineInvoices()
    return amended
  })

/** The entities a line is linked to. */
export const getLineLinks = (lineId: string) => request<{ links: LineLink[] }>(`${BASE}/invoice-lines/${seg(lineId)}/links`).then((body) => body.links)

/** The line's links are these, in order; a confirmed expense line writes its consumer rows again. */
export const putLineLinks = (lineId: string, links: LineLinkIn[]) => write<{ links: LineLink[] }>(`${BASE}/invoice-lines/${seg(lineId)}/links`, json('PUT', { links })).then((body) => body.links)

/** The invoice lines that name the entity `kind:ref`, newest invoice first. */
export const entityInvoiceLines = (ref: string) => request<{ lines: EntityLine[] }>(`${BASE}/entities/${seg(ref).replace('%3A', ':')}/invoice-lines`).then((body) => body.lines)

/**
 * #6267 — starts the assistant session that reads an invoice's file and fills its draft (the
 * agent's `POST /api/v1/ai/filament/invoice-import`). The refusals are `ApiError`s: 409 with
 * `type: 'import_running'` and the `session_id` that already does it, 409 `confirmed`, 422 (no
 * file, or one it cannot read: `detail` is the sentence for the person) and 502 `upstream_error`.
 */
export const startInvoiceImport = (invoiceId: string) =>
  request<{ session_id: string }>('/ai/filament/invoice-import', json('POST', { invoice_id: invoiceId }))

/** The session an `import_running` 409 names, else `null`. */
export function runningImportId(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const { type, session_id } = error.problem as { type?: string; session_id?: unknown }
  return type === 'import_running' && typeof session_id === 'string' ? session_id : null
}

/**
 * The invoice that has the number a create or a change named: the 409's
 * `existing_invoice_id` (absent on a confirmed invoice's 409), else `null`.
 */
export function invoiceConflictId(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const id = (error.problem as Partial<InvoiceConflict>).existing_invoice_id
  return typeof id === 'string' ? id : null
}

// -- the shopping list ----------------------------------------------------------------

export const listShopping = (options: { status?: ShoppingStatus } = {}) =>
  request<{ items: ShoppingItem[] }>(`${BASE}/shopping-list${query({ status: options.status })}`).then((body) => body.items)

/** By `item_id`, by `offer_id`, or by `text` alone. */
export const addShopping = (body: ShoppingItemCreate) => write<ShoppingItem>(`${BASE}/shopping-list`, json('POST', body))

export const patchShopping = (id: string, body: ShoppingItemPatch) => write<ShoppingItem>(`${BASE}/shopping-list/${seg(id)}`, json('PATCH', body))

export const removeShopping = (id: string) => write<void>(`${BASE}/shopping-list/${seg(id)}`, { method: 'DELETE' })

/** Every row, or only the purchased ones. */
export const clearShopping = (options: { purchasedOnly?: boolean } = {}) =>
  write<{ removed: number }>(`${BASE}/shopping-list${query({ purchased_only: options.purchasedOnly || undefined })}`, { method: 'DELETE' })

// -- metrics --------------------------------------------------------------------------

/** Price per unit and spend, from `since` to `until` (both `YYYY-MM-DD`, both included). */
export const getPurchasingMetrics = (range: { since?: string | null; until?: string | null }) => request<PurchasingMetrics>(`${BASE}/metrics/purchasing${query(range)}`)
