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

/**
 * 409 with `existing_invoice_id` when the supplier has an invoice with the number (`invoiceConflictId`).
 * `key`: a retry after a failure passes the failed attempt's, so a create whose answer was lost makes one draft.
 */
export const createInvoice = (body: InvoiceCreate, key?: string) => write<InvoiceDetail>(`${BASE}/invoices`, json('POST', body), key)

/** A confirmed invoice takes only `note`. */
export const patchInvoice = (id: string, body: InvoicePatch) => write<InvoiceDetail>(`${BASE}/invoices/${seg(id)}`, json('PATCH', body))

/** The whole list of a draft's lines, in order. */
export const putInvoiceLines = (id: string, lines: InvoiceLineIn[]) => write<InvoiceDetail>(`${BASE}/invoices/${seg(id)}/lines`, json('PUT', { lines }))

export type LineKindIn = Schemas['LineKindInput']

/**
 * A confirmed line's new kind. An expense line becomes personal, or a personal line an expense
 * again (#9290): the line keeps its amounts. An expense line becomes stock or asset of the
 * `item_id` it names (#9291): it receives its stock, or adopts the `adopt_ids` given, on
 * `received_at` (today when absent), at its own cost. 409 `line_linked` for a line with links,
 * `line_made_stock` for a stock or asset line made personal, `line_not_expense` for any line
 * but an expense one made stock.
 */
export const setInvoiceLineKind = (id: string, lineId: string, body: LineKindIn) =>
  write<InvoiceDetail>(`${BASE}/invoices/${seg(id)}/lines/${seg(lineId)}/kind`, json('POST', body))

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

/**
 * A presigned PUT of an invoice's file to the blob store (#9283), as core's
 * `POST /inventory/invoices/{id}/file/uploads` answers it (`tools/go/core/internal/invoicefiles`
 * `uploads.go`). Core's route: the OpenAPI spec does not have it.
 */
export interface InvoiceFileUpload {
  upload_id: string
  url: string
  headers: Record<string, string>
  expires_at: string
}

/** The types core's upload takes; any other photo goes to the API's multipart route. */
export const PRESIGNED_INVOICE_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp']

/** The most bytes core's upload takes (`invoicefiles` `FileMax`); a larger file goes to the API's multipart route. */
export const PRESIGNED_INVOICE_MAX = 32 * 1024 * 1024

/** How often a lost PUT or commit is sent again, and the pause between two sends (a test shortens it). */
export const invoiceFileRetry = { attempts: 4, intervalMs: 1000 }

/**
 * What a "Try again" of one file keeps: its upload, so a retry PUTs the bytes to the same URL
 * and commits the same upload, which core records once. A refusal that the same upload can only
 * answer again (a 4xx PUT, or a commit refused as expired, unknown or other bytes) drops it.
 */
export interface InvoiceFileSend {
  upload?: InvoiceFileUpload
}

const hexOf = (digest: ArrayBuffer) => Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const expired = (upload: InvoiceFileUpload) => Date.parse(upload.expires_at) <= Date.now()
/** A 404 with no reason: the route is not served (core does not run the area), as `librarySearch.ts` reads it. */
const unserved = (cause: unknown) => cause instanceof ApiError && cause.status === 404 && cause.problem.reason === undefined
/** A PUT the store did not answer, or answered with a 5xx: a 4xx refusal fails the same way again. */
const putAgain = (cause: unknown) => cause instanceof ApiError && (cause.status === 0 || cause.status >= 500)
/** No answer, or an answer that says to send the commit again. */
const sendAgain = (cause: unknown) =>
  cause instanceof ApiError && (cause.status === 0 || [502, 503, 504, 524].includes(cause.status)) && cause.problem.reason !== 'store_unavailable'

/** One PUT of the bytes to the store, with exactly the headers core signed. */
async function putInvoiceFile(upload: InvoiceFileUpload, bytes: ArrayBuffer): Promise<void> {
  let put: Response
  try {
    // No credentials: the store is another origin, and the URL's signature is the grant.
    put = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: bytes, credentials: 'omit' })
  } catch {
    throw new ApiError(0, 'The file did not reach the store. Check your connection and try again.')
  }
  if (!put.ok) throw new ApiError({ title: 'Upload refused', status: put.status, detail: `The store refused the file (HTTP ${put.status}). Try again.`, reason: 'store_refused' })
}

/** The commit refusals that the same upload can only answer again. */
const FRESH_UPLOAD = ['upload_expired', 'upload_not_found', 'upload_mismatch']

/** `attempt`, sent again while it fails and `again` allows, at most `invoiceFileRetry.attempts` times. */
async function retried<T>(attempt: () => Promise<T>, again: (cause: unknown) => boolean): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await attempt()
    } catch (cause) {
      if (tries >= invoiceFileRetry.attempts || !again(cause)) throw cause
      await pause(invoiceFileRetry.intervalMs * tries)
    }
  }
}

/**
 * Keeps an invoice's file (#9283): asks core for a presigned PUT of its name, size, type and
 * SHA-256, PUTs the bytes to the store, then commits the upload, which reads the type from the
 * bytes and records the file. A PUT the store did not answer, or answered with a 5xx, is sent
 * again on the same URL until it expires; after a 4xx refusal the next attempt asks for another
 * upload. A commit whose answer was lost is sent again: core answers it as it answered the first.
 * `send` keeps the upload for a later "Try again". Where core does not serve the route (a 404
 * with no reason), and for a photo type core does not take, the file goes to the API's
 * multipart route (`uploadInvoiceFile`).
 */
export async function storeInvoiceFile(id: string, file: File, send: InvoiceFileSend = {}): Promise<FileRef> {
  if (!PRESIGNED_INVOICE_TYPES.includes(file.type) || file.size > PRESIGNED_INVOICE_MAX) return uploadInvoiceFile(id, file)
  const bytes = await file.arrayBuffer()
  const begin = async () => {
    try {
      send.upload = await request<InvoiceFileUpload>(`${BASE}/invoices/${seg(id)}/file/uploads`, {
        method: 'POST',
        body: JSON.stringify({ name: file.name || 'invoice', size: bytes.byteLength, sha256: hexOf(await crypto.subtle.digest('SHA-256', bytes)), media_type: file.type }),
      })
    } catch (cause) {
      if (unserved(cause)) return false
      throw cause
    }
    return true
  }
  if ((!send.upload || expired(send.upload)) && !(await begin())) return uploadInvoiceFile(id, file)
  const put = () => retried(() => putInvoiceFile(send.upload!, bytes), (cause) => putAgain(cause) && !expired(send.upload!))
  const commit = () => retried(() => request<FileRef>(`${BASE}/invoices/${seg(id)}/file/uploads/${seg(send.upload!.upload_id)}/commit`, { method: 'POST' }), sendAgain)
  try {
    await put()
  } catch (cause) {
    // The store refused the PUT with a 4xx: the same signed URL is refused again, so the next attempt asks for another.
    if (cause instanceof ApiError && cause.problem.reason === 'store_refused' && !putAgain(cause)) send.upload = undefined
    throw cause
  }
  try {
    return await commit()
  } catch (cause) {
    // The upload expired, is unknown, or holds other bytes: the next attempt asks for another.
    if (cause instanceof ApiError && FRESH_UPLOAD.includes(String(cause.problem.reason))) send.upload = undefined
    // The bytes are not the type the file was sent as: the API's multipart route reads the type from the bytes.
    if (cause instanceof ApiError && cause.problem.reason === 'file_not_supported') {
      send.upload = undefined
      return uploadInvoiceFile(id, file)
    }
    throw cause
  }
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

/** The flow run an `import_running` 409 names (`holder` `run`), else `null`. */
export function runningImportRun(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const { type, holder, run_id } = error.problem as { type?: string; holder?: unknown; run_id?: unknown }
  return type === 'import_running' && holder === 'run' && typeof run_id === 'string' ? run_id : null
}

/** #8774 — the built-in flow that imports a draft from its PDF (`backend/scadbuddy/inventory/invoice_import_flow.py` `NAME`). */
export const INVOICE_IMPORT_FLOW = 'invoice-import'

/**
 * Whether a flow version is the built-in's as the build wrote it: its `created_by` is the
 * `BuiltinFlow.author` the build registers (Ruling T8-4). Only such a version gets the import's
 * grant; the API refuses such a grant to any other: a run's at a start, an approval or an
 * inherit from its parent run, and a trigger's standing grant (`api/flows.py`
 * `BUILTIN_GRANT_TOOLS`, #9866).
 */
export function isBuiltinImportFlow(createdBy: Record<string, unknown>): boolean {
  return Object.keys(createdBy).length === 2 && createdBy['kind'] === 'builtin' && createdBy['name'] === INVOICE_IMPORT_FLOW
}

/**
 * How long the import's grant lasts: a minute under `MAX_EXPIRY` (`backend/scadbuddy/flows/grants.py`,
 * seven days), which the API checks on its own clock, so a browser clock a little ahead of the API's
 * still gets the grant (Ruling T8-2).
 */
const GRANT_MS = 7 * 24 * 3_600_000 - 60_000

/**
 * #8774 — the grant an import run starts with: one `invoice_confirm` of this invoice, which the
 * flow sends after a person says yes on its confirm task, and (#8778, plan Rulings T4-6, T5-14)
 * `invoice_receive_owed` of this invoice, which its receive mode sends per line after a person
 * says yes on its summary task; core refuses a receive of more than a line owes. No call goes to
 * a session first, and the sessions the run starts get nothing.
 */
export function invoiceImportGrant(invoiceId: string, now: Date): FlowGrantSpec {
  return {
    expires_at: new Date(now.getTime() + GRANT_MS).toISOString(),
    sessions: false,
    ask_starter_session: false,
    rules: [
      { fn: 'tool', tool: 'invoice_confirm', args: [{ path: '/invoice_id', in: [invoiceId] }], max_calls: 1 },
      { fn: 'tool', tool: 'invoice_receive_owed', args: [{ path: '/invoice_id', in: [invoiceId] }] },
    ],
  }
}

export type InvoiceImportOutcome = 'confirmed' | 'left_as_draft' | 'assistant' | 'duplicate' | 'import_running' | 'received'
const OUTCOMES: readonly string[] = ['confirmed', 'left_as_draft', 'assistant', 'duplicate', 'import_running', 'received'] satisfies InvoiceImportOutcome[]

/** Tags read against the lines a tag can match, as `{matched, expected}` spools. */
export type ReceiveTally = { matched: number; expected: number }

/**
 * #8778 — what a run in receive mode (input `receive`) adds to its end (`invoice_import_flow.py`
 * `result`): the tags put on spools, the tags that were not (each with its tray UUID, the spool it
 * was for or `null`, and why), the new spools with no tag, what each line still owes (`null` when
 * the run could not read the lines again), core's tally of the scan (`scan`), and the run's own
 * tally of this delivery's reads in owed mode (`counted`, Ruling T5-19; `null` otherwise).
 */
export type InvoiceReceiveEnd = {
  bound: { spool_id: string; tray_uuid: string }[]
  unbound: { tray_uuid: string; spool_id: string | null; reason: string }[]
  label_spool_ids: string[]
  owed: { position: number; owed_units: string }[] | null
  scan: ReceiveTally | null
  counted: ReceiveTally | null
}

/**
 * How an import run ended. `run_id` and `session_id` name an `import_running` end's holder; both
 * may be null (Ruling T6-1). `receive` is a receive run's own fields, `null` for an import run's.
 */
export type InvoiceImportEnd = {
  outcome: InvoiceImportOutcome
  reason: string | null
  existing_invoice_id: string | null
  run_id: string | null
  session_id: string | null
  receive: InvoiceReceiveEnd | null
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const records = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isRecord) : [])
const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null)

function tallyOf(value: unknown): ReceiveTally | null {
  if (!isRecord(value) || typeof value['matched'] !== 'number' || typeof value['expected'] !== 'number') return null
  return { matched: value['matched'], expected: value['expected'] }
}

/** A receive run's fields; `null` when the end has none (an import run's end, Ruling T5-12). */
function receiveEndOf(fields: Record<string, unknown>): InvoiceReceiveEnd | null {
  if (!Array.isArray(fields['bound']) || !Array.isArray(fields['unbound'])) return null
  return {
    bound: records(fields['bound']).flatMap((one) => {
      const spool = textOf(one['spool_id'])
      const tray = textOf(one['tray_uuid'])
      return spool && tray ? [{ spool_id: spool, tray_uuid: tray }] : []
    }),
    unbound: records(fields['unbound']).map((one) => ({ tray_uuid: textOf(one['tray_uuid']) ?? '', spool_id: textOf(one['spool_id']), reason: textOf(one['reason']) ?? '' })),
    label_spool_ids: Array.isArray(fields['label_spool_ids']) ? fields['label_spool_ids'].filter((one): one is string => typeof one === 'string') : [],
    owed: Array.isArray(fields['owed'])
      ? records(fields['owed']).flatMap((one) => (typeof one['position'] === 'number' && textOf(one['owed_units']) ? [{ position: one['position'], owed_units: textOf(one['owed_units'])! }] : []))
      : null,
    scan: tallyOf(fields['scan']),
    counted: tallyOf(fields['counted']),
  }
}

/**
 * The end of an import run, from the run's `result_value`: the value the flow's script ended
 * with (`invoice_import_flow.py` `result`), which the run keeps as data (Ruling T8-1). `null`
 * for a value that is not an import's end, or none (a value past the API's cap).
 */
export function invoiceImportEnd(value: unknown): InvoiceImportEnd | null {
  if (!isRecord(value)) return null
  const outcome = value['outcome']
  if (typeof outcome !== 'string' || !OUTCOMES.includes(outcome)) return null
  const text = (name: string) => (typeof value[name] === 'string' ? (value[name] as string) : null)
  return {
    outcome: outcome as InvoiceImportOutcome,
    reason: text('reason'),
    existing_invoice_id: text('existing_invoice_id'),
    run_id: text('run_id'),
    session_id: text('session_id'),
    receive: receiveEndOf(value),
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
