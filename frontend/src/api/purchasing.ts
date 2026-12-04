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
import type { FlowGrantSpec } from './types'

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
export type ZeroCostValue = Schemas['ZeroCostValue']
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
/** The most line ids one batch read takes: the API's `LINE_INVOICES_MAX`. */
export const LINE_INVOICES_MAX = 200
/** The most line ids one read sends. It stays under the route's id bound, `LINE_INVOICES_MAX`, and it keeps the URL short. */
export const LINE_INVOICES_PER_READ = 100

/** Each line's invoice, by line id: the invoice with its lines, or `null` for a line that no invoice holds. */
export type LineInvoices = ReadonlyMap<string, InvoiceDetail | null>

/**
 * The invoices that hold the lines, in one `GET /inventory/invoice-lines/invoices` for each
 * `LINE_INVOICES_PER_READ` distinct ids. No ids reads nothing.
 */
export async function readLineInvoices(lineIds: readonly string[]): Promise<LineInvoices> {
  const ids = [...new Set(lineIds)]
  const chunks: string[][] = []
  for (let at = 0; at < ids.length; at += LINE_INVOICES_PER_READ) chunks.push(ids.slice(at, at + LINE_INVOICES_PER_READ))
  const answers = await Promise.all(
    chunks.map((chunk) => {
      const search = new URLSearchParams(chunk.map((id) => ['ids', id]))
      return request<{ lines: { line_id: string; invoice: InvoiceDetail | null }[] }>(`${BASE}/invoice-lines/invoices?${search}`)
    }),
  )
  return new Map(answers.flatMap((answer) => answer.lines.map((line) => [line.line_id, line.invoice] as const)))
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

export type NewCandidateLine = Schemas['NewCandidateLine']

/** The candidates of lines an amend will add (#9277), by the positions the amend gives them: after the invoice's last line. A read. */
export const getNewLineCandidates = (id: string, lines: NewCandidateLine[]) =>
  request<{ candidates: LineCandidates[] }>(`${BASE}/invoices/${seg(id)}/candidates`, { method: 'POST', body: JSON.stringify({ lines }) }).then((body) => body.candidates)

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

/**
 * Receives a draft's stock in one transaction; a refusal, with nothing written, names the line.
 * `zeroCost` holds the values of each line that costs 0 (#9301): without them the confirm is
 * 409 `zero_cost_line_needs_value` (`zeroCostRefusal`).
 */
export const confirmInvoice = (id: string, zeroCost: ZeroCostValue[] = []) =>
  write<InvoiceDetail>(`${BASE}/invoices/${seg(id)}/confirm`, zeroCost.length ? json('POST', { zero_cost: zeroCost }) : { method: 'POST' })

/** The lines a 409 `zero_cost_line_needs_value` names, and those of them that need a type cost per kg; `null` for any other error. */
export function zeroCostRefusal(cause: unknown): { positions: number[]; typeCost: number[] } | null {
  if (!(cause instanceof ApiError) || cause.status !== 409 || cause.problem.code !== 'zero_cost_line_needs_value') return null
  const { positions, type_cost_positions: typeCost } = cause.problem as { positions?: unknown; type_cost_positions?: unknown }
  const numbers = (value: unknown) => (Array.isArray(value) ? value.filter((one): one is number => typeof one === 'number') : [])
  return { positions: numbers(positions), typeCost: numbers(typeCost) }
}

/** Adds lines to a confirmed invoice and sets its header; `respread` allocates every line again. */
/** `key`: a retry after a failure passes the failed attempt's, so a lost answer is not amended twice. */
export const amendInvoice = (id: string, body: InvoiceAmend, key?: string) =>
  write<InvoiceAmended>(`${BASE}/invoices/${seg(id)}/amend`, json('POST', body), key)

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

/** #8774 — the built-in flow that imports a draft from its PDF (`backend/scadbuddy/inventory/invoice_import_flow.py` `NAME`). */
export const INVOICE_IMPORT_FLOW = 'invoice-import'

/** How long a run grant may last (`backend/scadbuddy/flows/grants.py` `MAX_EXPIRY`). */
const GRANT_MAX_MS = 7 * 24 * 3_600_000

/**
 * #8774 — the grant an import run starts with: one `invoice_confirm` of this invoice, which the
 * flow sends after a person says yes on its confirm task. No call goes to a session first, and
 * the sessions the run starts get nothing.
 */
export function invoiceImportGrant(invoiceId: string, now: Date): FlowGrantSpec {
  return {
    expires_at: new Date(now.getTime() + GRANT_MAX_MS).toISOString(),
    sessions: false,
    ask_starter_session: false,
    rules: [{ fn: 'tool', tool: 'invoice_confirm', args: [{ path: '/invoice_id', in: [invoiceId] }], max_calls: 1 }],
  }
}

export type InvoiceImportOutcome = 'confirmed' | 'left_as_draft' | 'assistant' | 'duplicate' | 'import_running'
const OUTCOMES: readonly string[] = ['confirmed', 'left_as_draft', 'assistant', 'duplicate', 'import_running'] satisfies InvoiceImportOutcome[]

/** How an import run ended, from its result. `run_id` and `session_id` name an `import_running` end's holder; both may be null (Ruling T6-1). */
export type InvoiceImportEnd = {
  outcome: InvoiceImportOutcome
  reason: string | null
  existing_invoice_id: string | null
  run_id: string | null
  session_id: string | null
}

/**
 * The end of an import run, from the run's `result`: the harness writes the script's value as
 * `result: ` and its Python `repr` (temporal_agent_harness `code_mode/driver.py`), and the row
 * keeps its first `RESULT_MAX` characters (`flows/store.py`). The fields read here come before
 * the result's `lines`, so a cut list still reads. `null` for a result that is not an import's end.
 */
export function invoiceImportEnd(result: string | null | undefined): InvoiceImportEnd | null {
  if (!result) return null
  const at = result.startsWith('result: ') ? 0 : result.lastIndexOf('\nresult: ') + 1
  if (at === 0 && !result.startsWith('result: ')) return null
  const fields = pythonDictHead(result.slice(at + 'result: '.length))
  if (!fields || typeof fields['outcome'] !== 'string' || !OUTCOMES.includes(fields['outcome'])) return null
  const text = (name: string) => (typeof fields[name] === 'string' ? (fields[name] as string) : null)
  return {
    outcome: fields['outcome'] as InvoiceImportOutcome,
    reason: text('reason'),
    existing_invoice_id: text('existing_invoice_id'),
    run_id: text('run_id'),
    session_id: text('session_id'),
  }
}

/** The text ran out inside a value. */
class Cut extends Error {}

/**
 * The entries of a Python dict `repr` of JSON data, read from the start: every entry whose
 * value ends before the text does. `null` when the text is not a dict.
 */
function pythonDictHead(text: string): Record<string, unknown> | null {
  let at = 0
  const blank = () => {
    while (at < text.length && /\s/.test(text[at]!)) at++
  }
  const next = () => {
    if (at >= text.length) throw new Cut()
    return text[at]!
  }
  const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', f: '\f', v: '\v', '0': '\0' }
  function string(): string {
    const quote = next()
    if (quote !== "'" && quote !== '"') throw new Error('not a string')
    at++
    let out = ''
    for (;;) {
      const char = next()
      at++
      if (char === quote) return out
      if (char !== '\\') {
        out += char
        continue
      }
      const kind = next()
      at++
      const width = kind === 'x' ? 2 : kind === 'u' ? 4 : kind === 'U' ? 8 : 0
      if (width > 0) {
        if (at + width > text.length) throw new Cut()
        out += String.fromCodePoint(parseInt(text.slice(at, at + width), 16))
        at += width
      } else {
        out += ESCAPES[kind] ?? `\\${kind}`
      }
    }
  }
  function value(): unknown {
    blank()
    const char = next()
    if (char === "'" || char === '"') return string()
    if (char === '{' || char === '[') return many(char === '{' ? '}' : ']')
    for (const [word, meaning] of [['None', null], ['True', true], ['False', false]] as const) {
      if (text.startsWith(word, at)) {
        at += word.length
        return meaning
      }
      if (word.startsWith(text.slice(at))) throw new Cut()
    }
    const number = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(at))
    if (!number) throw new Error('not a value')
    at += number[0].length
    if (at >= text.length) throw new Cut()
    return Number(number[0])
  }
  /** A list's items or a dict's entries, to the closing mark. */
  function many(close: '}' | ']'): unknown {
    at++
    const items: unknown[] = []
    const entries: Record<string, unknown> = {}
    for (;;) {
      blank()
      if (next() === close) {
        at++
        return close === '}' ? entries : items
      }
      if (close === '}') {
        const key = string()
        blank()
        if (next() !== ':') throw new Error('no colon')
        at++
        entries[key] = value()
      } else {
        items.push(value())
      }
      blank()
      if (next() === ',') at++
    }
  }
  blank()
  if (text[at] !== '{') return null
  at++
  const head: Record<string, unknown> = {}
  try {
    for (;;) {
      blank()
      if (next() === '}') return head
      const key = string()
      blank()
      if (next() !== ':') return null
      at++
      const read = value()
      head[key] = read
      blank()
      if (next() === ',') at++
    }
  } catch (cause) {
    if (cause instanceof Cut) return head
    return null
  }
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
