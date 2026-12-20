import { HttpResponse } from 'msw'
import type {
  Customer,
  CustomerAddress,
  Filament,
  Fulfilment,
  Order,
  OrderCharge,
  CostEntry,
  TimeEntry,
  OrderEvent,
  OrderAttachment,
  OrderItem,
  OrderItemSource,
  ModelRequestColours,
  OrderProject,
  Payment,
  PaymentRequestView,
  ProviderStatus,
  Quote,
  Revision,
  Shipment,
} from '../../../api/types'
import { versionIds } from '../../fixtures'

/**
 * The in-memory store the orders mocks share (#4249): customers, orders, items, quotes,
 * attempts, shipments, charges, payments and the audit line, as the backend's tables
 * hold them (`orders/store.py`), with the lifecycle's own derivation and refusals
 * (`orders/lifecycle.py`) mirrored by `orders.ts`. `reset` puts the fixtures back.
 *
 * Every `.ts` under `features/` is loaded as a mock feature and must export `handlers`
 * (`mocks/features.ts`): this one answers no route of its own.
 */
export const handlers = []

export type Problem = { status: number; type: string; detail: string; extensions?: Record<string, unknown> }

export const PROBLEMS = 'https://scadbuddy.dev/problems/orders/'
export const UNKNOWN_PARAMETER = 'https://scadbuddy.dev/problems/unknown-parameter'
export const BAD_CURSOR = 'https://scadbuddy.dev/problems/bad-cursor'
const TITLES: Record<number, string> = { 400: 'Bad Request', 404: 'Not Found', 409: 'Conflict', 422: 'Unprocessable Content' }

/** An RFC 9457 problem, as the backend answers every error. */
export function problem(request: Request, status: number, detail: string, type = 'about:blank', extensions: Record<string, unknown> = {}) {
  return HttpResponse.json(
    { type, title: TITLES[status] ?? 'Error', status, detail, instance: new URL(request.url).pathname, ...extensions },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  )
}

/** A field refusal, as FastAPI's `_validation_error` and the orders routes shape one. */
export function fieldProblem(request: Request, field: string, msg: string) {
  return problem(request, 422, `${field}: ${msg}`, 'about:blank', { errors: [{ loc: ['body', field], msg }] })
}

/** The lifecycle's refusal (`LifecycleError`), typed by its slug with the ids in the way. */
export class Refused extends Error {
  readonly slug: string
  readonly items: string[]
  readonly notFound: boolean
  /** The shipments in the way (`order_item_shipped`), as the backend's `shipments`. */
  readonly shipments: string[]
  constructor(slug: string, message: string, items: string[] = [], notFound = false, shipments: string[] = []) {
    super(message)
    this.slug = slug
    this.items = items
    this.notFound = notFound
    this.shipments = shipments
  }
}

/** What the mock keeps of a connected provider: no secret, only that it was sent. */
export type ConnectedProvider = {
  id: string
  account_label: string
  is_default: boolean
  connected_at: string
  last_webhook_at: string | null
  /** #5684 — the last webhook failure's category and time, cleared by the next success. */
  last_webhook_error: ProviderStatus['last_webhook_error']
  last_webhook_error_at: string | null
  /** #5666 — the one currency the account takes, when it has one (a Square location's). */
  currency: string | null
  /** #5666 — the provider's account takes one currency (`ProviderStatus.reports_currency`). */
  reports_currency: boolean
}

export type State = {
  customers: Customer[]
  orders: Order[]
  items: OrderItem[]
  quotes: Quote[]
  fulfilments: Fulfilment[]
  /** #5280 — `order_item_revisions`: each item's designs, numbered per item. */
  revisions: Revision[]
  shipments: Shipment[]
  charges: OrderCharge[]
  payments: Payment[]
  /** #4957 — `payment_requests`, oldest first. */
  paymentRequests: PaymentRequestView[]
  /** #4957 — the providers the shop connected (`payments/credentials.py`); never a secret. */
  providers: ConnectedProvider[]
  events: OrderEvent[]
  /** The year's last number (`order_numbers`). */
  numbers: Record<string, number>
  /** The price book's filament records (#4250), archived ones included. */
  filaments: Filament[]
  /** An order's files and its items' (#4251), with each one's bytes. */
  attachments: OrderAttachment[]
  /** #4253 §8.1 — `order_projects`: the Bambuddy projects of each order and its items. */
  projects: (OrderProject & { order_id: string })[]
  files: Record<string, Blob>
  /** #5326 — `order_time_entries` and `order_cost_entries`. */
  timeEntries: TimeEntry[]
  costEntries: CostEntry[]
  /** #6133 — `order_item_sources`: a storefront customer's files and links, and the
   * preview bytes a checked file has (`has_preview`), by source id. */
  sources: OrderItemSource[]
  /** #6133 — `order_item_model_requests`: the colours each own-model request asked for. */
  modelRequests: ModelRequestColours[]
}

let counter = 0
export const newId = (prefix: string) => `${prefix}-${(++counter).toString(16).padStart(8, '0')}`
export const now = () => new Date().toISOString()

/** The API's `orders/tracking.py` `tracking_url` for the mocks: UPS by name or by its `1Z` form. */
export function trackingUrl(carrier: string | null, tracking: string | null): string | null {
  const number = (tracking ?? '').replace(/\s+/g, '').toUpperCase()
  if (!number) return null
  if ((carrier ?? '').trim().toLowerCase() === 'ups' || /^1Z[0-9A-Z]{16}$/.test(number)) return `https://www.ups.com/track?tracknum=${encodeURIComponent(number)}`
  return null
}
export const BROWSER = { kind: 'browser' as const, principal: null, session: null }

export const CUSTOMER_ADA = 'c1a00000-0000-4000-8000-000000000001'
export const CUSTOMER_BOB = 'c1a00000-0000-4000-8000-000000000002'
export const ADDRESS_ADA = 'a1a00000-0000-4000-8000-000000000001'
export const ORDER_DRAFT = '0e5a3c1e-1111-4222-8333-944455556661'
export const ORDER_ACCEPTED = '0e5a3c1e-1111-4222-8333-944455556662'
export const ORDER_CLOSED = '0e5a3c1e-1111-4222-8333-944455556663'
export const ITEM_DRAFT = '7b1c2d3e-4f50-4617-8829-aabbccddee01'
export const ITEM_APPROVED = '7b1c2d3e-4f50-4617-8829-aabbccddee02'
export const ITEM_CLOSED = '7b1c2d3e-4f50-4617-8829-aabbccddee03'
/** #6133 — a sent storefront order with a customer's own models and a thing to buy. */
export const ORDER_MODELS = '0e5a3c1e-1111-4222-8333-944455556664'
export const ITEM_MODELS = '7b1c2d3e-4f50-4617-8829-aabbccddee04'
/** #6133 — the fixture's sources, by what each shows. */
export const SOURCE_READY = '5c000000-0000-4000-8000-000000000001'
export const SOURCE_FAILED = '5c000000-0000-4000-8000-000000000002'
export const SOURCE_STUCK = '5c000000-0000-4000-8000-000000000003'
export const SOURCE_MAKERWORLD = '5c000000-0000-4000-8000-000000000004'
export const SOURCE_MANUAL = '5c000000-0000-4000-8000-000000000005'
export const SOURCE_PURCHASE = '5c000000-0000-4000-8000-000000000006'
/** The import-stuck reason (backend `orders/models.py` `IMPORT_STUCK`). */
export const IMPORT_STUCK = 'The import has not finished an hour after the order was sent.'
export const QUOTE_ACCEPTED = 'q0000000-0000-4000-8000-000000000002'
/** The fixture output "Reagan" of name-keychain, which the draft item was made from. */
export const OUTPUT_REAGAN = 'a'.repeat(32)
/** The fixtures' revision 1 of an item (#5280). */
export const firstRevisionId = (itemId: string) => `r1-${itemId}`

function address(id: string, customerId: string): CustomerAddress {
  void customerId
  return {
    id,
    label: 'home',
    recipient: 'Ada Lovelace',
    lines: ['1 Analytical Way'],
    locality: 'London',
    region: null,
    postal_code: 'N1 1AA',
    country: 'GB',
    phone: null,
    default_shipping: true,
    default_billing: true,
    position: 0,
  }
}

/**
 * The minor unit's decimal places of a currency, as the backend's table has them (ISO 4217,
 * `backend/scadbuddy/orders/currency.py`); the mock answers `minor_exponent` from it, and the
 * pages take what they are answered, as they do from the backend.
 */
export function minorExponent(currency: string): number {
  if (['BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV', 'XAF', 'XOF', 'XPF'].includes(currency)) return 0
  if (['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'].includes(currency)) return 3
  if (['CLF', 'UYW'].includes(currency)) return 4
  return 2
}

export const FILAMENT_PLA = 'f1a00000-0000-4000-8000-000000000001'
export const FILAMENT_PETG = 'f1a00000-0000-4000-8000-000000000002'

function filament(id: string, material: string, colour: string, colourName: string, cost: string): Filament {
  return {
    id,
    material,
    subtype: 'Basic',
    brand: 'Bambu',
    colour_name: colourName,
    colour,
    alpha: 255,
    extra_colours: [],
    effect: null,
    colour_source: 'manual',
    cost_source: 'import',
    spool_linked: false,
    cost_per_kg: cost,
    density_g_cm3: '1.24',
    density_profile: null,
    archived_at: null,
    created_at: '2026-10-18T10:00:00Z',
    updated_at: '2026-10-18T10:00:00Z',
  }
}

function order(id: string, number: string, customerId: string, status: Order['status'], at: string, extra: Partial<Order> = {}): Order {
  return {
    id,
    number,
    customer_id: customerId,
    status,
    currency: 'USD',
    minor_exponent: 2,
    on_hold: false,
    shipping_address_id: customerId === CUSTOMER_ADA ? ADDRESS_ADA : null,
    billing_address_id: null,
    shipping_address: null,
    billing_address: null,
    notes: '',
    due_at: null,
    accepted_at: null,
    closed_at: null,
    cancelled_at: null,
    created_at: at,
    updated_at: at,
    created_by: BROWSER,
    source: 'back_office',
    submitted_at: null,
    storefront_visitor_id: null,
    ...extra,
  }
}

export function item(id: string, orderId: string, status: OrderItem['status'], extra: Partial<OrderItem> = {}): OrderItem {
  return {
    id,
    order_id: orderId,
    position: 0,
    status,
    quantity: 1,
    title: 'Name Keychain',
    notes: '',
    kind: 'model',
    requires_printing: true,
    sku: null,
    reference: {
      slug: 'name-keychain',
      commit: versionIds.added,
      inputs: { params: { name: 'Reagan' }, v: 1 },
      libraries: [],
      template_name: 'Name Keychain',
      render_key: 'c'.repeat(64),
    },
    colours: [
      { slot: 0, colour: '#f9d72c', filament_id: null },
      { slot: 1, colour: '#1e1e1e', filament_id: null },
    ],
    output_id: OUTPUT_REAGAN,
    approval: 'together',
    revised_after_acceptance: false,
    current_revision_id: firstRevisionId(id),
    created_at: '2026-10-19T09:00:00Z',
    updated_at: '2026-10-19T09:00:00Z',
    ...extra,
  }
}

/** An item's revisions, oldest first (`OrderStore.revisions`). */
export const revisionsOf = (itemId: string) => state.revisions.filter((r) => r.item_id === itemId).sort((a, b) => a.number - b.number)

function firstRevision(of: OrderItem): Revision {
  return {
    id: firstRevisionId(of.id),
    item_id: of.id,
    number: 1,
    note: '',
    reference: of.reference!,
    colours: of.colours,
    created_at: of.created_at,
    created_by: BROWSER,
    answer: null,
    answer_note: null,
    answered_at: null,
    answered_by: null,
    sent_at: null,
  }
}

/** #6133 — one source of the fixture's own-model request, with its defaults. */
function source(id: string, position: number, extra: Partial<OrderItemSource>): OrderItemSource {
  return {
    id,
    order_id: ORDER_MODELS,
    item_id: ITEM_MODELS,
    position,
    kind: 'file',
    purpose: 'print',
    filename: null,
    size: null,
    media_type: null,
    url: null,
    link_type: null,
    canonical: null,
    note: '',
    check_status: null,
    check_reason: null,
    facts: null,
    sha256: null,
    has_preview: false,
    staged: false,
    status: 'open',
    status_reason: null,
    import_stuck: false,
    library_file_id: null,
    result_item_id: null,
    amount_minor: null,
    cost_kind: null,
    shop_note: '',
    ...extra,
  }
}

const CUBE_FACTS = {
  format: '3mf',
  plates: [{ index: 1, triangles: 1200, size_mm: [40, 30, 12.5], colours: ['#F9D72C'] }],
  triangles: 1200,
}

function modelSources(): OrderItemSource[] {
  return [
    source(SOURCE_READY, 0, { filename: 'cube.3mf', size: 2_400_000, media_type: 'model/3mf', check_status: 'ready', facts: CUBE_FACTS, sha256: 'a'.repeat(64), has_preview: true, staged: true }),
    source(SOURCE_FAILED, 1, { filename: 'lid.stl', size: 84_084, media_type: 'model/stl', check_status: 'failed', check_reason: 'The check timed out.', staged: true }),
    source(SOURCE_STUCK, 2, { filename: 'base.stl', size: 120_084, media_type: 'model/stl', check_status: 'ready', has_preview: true, staged: true, status_reason: IMPORT_STUCK, import_stuck: true }),
    source(SOURCE_MAKERWORLD, 3, { kind: 'link', url: 'https://makerworld.com/en/models/123-cube', link_type: 'makerworld', canonical: '123' }),
    source(SOURCE_MANUAL, 4, { kind: 'link', url: 'https://www.printables.com/model/77-lid?<b>x</b>', link_type: 'printables', canonical: '77', status: 'manual', note: 'The lid only' }),
    source(SOURCE_PURCHASE, 5, { kind: 'link', purpose: 'purchase', url: 'https://parts.example.com/magnets', link_type: 'manual', note: 'The 6 mm magnets, 20 of them', status: 'pending' }),
  ]
}

function fixtures(): State {
  const items = [
    item(ITEM_CLOSED, ORDER_CLOSED, 'fulfilled', { output_id: null }),
    item(ITEM_APPROVED, ORDER_ACCEPTED, 'approved', { quantity: 2 }),
    item(ITEM_DRAFT, ORDER_DRAFT, 'draft', { quantity: 2 }),
  ]
  // #6133: a request item has no design yet, so it has no revision 1.
  const requestItem = item(ITEM_MODELS, ORDER_MODELS, 'draft', {
    title: 'Your models',
    notes: 'Two of the base, one of the lid.',
    kind: 'request',
    reference: null,
    colours: [],
    output_id: null,
    current_revision_id: null,
    created_at: '2026-10-20T09:00:00Z',
    updated_at: '2026-10-20T09:00:00Z',
  })
  const { id: _a, ...adaAddress } = address(ADDRESS_ADA, CUSTOMER_ADA)
  const snapshot = { ...adaAddress, id: ADDRESS_ADA }
  delete (snapshot as { position?: number }).position
  return {
    customers: [
      {
        id: CUSTOMER_ADA,
        display_name: 'Ada Lovelace',
        company: 'Analytical Engines',
        notes: 'prefers email',
        tags: ['vip'],
        created_at: '2026-10-18T10:00:00Z',
        updated_at: '2026-10-18T10:00:00Z',
        archived_at: null,
        contacts: [
          { id: 'k1a00000-0000-4000-8000-000000000001', kind: 'email', value: 'ada@example.test', label: null, primary: true, position: 0 },
          { id: 'k1a00000-0000-4000-8000-000000000002', kind: 'phone', value: '+44 20 0000 0001', label: 'work', primary: true, position: 1 },
        ],
        addresses: [address(ADDRESS_ADA, CUSTOMER_ADA)],
      },
      {
        id: CUSTOMER_BOB,
        display_name: 'Bob Builder',
        company: null,
        notes: '',
        tags: [],
        created_at: '2026-10-18T11:00:00Z',
        updated_at: '2026-10-18T11:00:00Z',
        archived_at: null,
        contacts: [{ id: 'k1a00000-0000-4000-8000-000000000003', kind: 'instagram', value: '@bob', label: null, primary: false, position: 0 }],
        addresses: [],
      },
    ],
    orders: [
      order(ORDER_CLOSED, 'ORD-2026-1', CUSTOMER_BOB, 'closed', '2026-10-17T09:00:00Z', {
        accepted_at: '2026-10-17T10:00:00Z',
        closed_at: '2026-10-18T10:00:00Z',
      }),
      order(ORDER_ACCEPTED, 'ORD-2026-2', CUSTOMER_ADA, 'accepted', '2026-10-18T12:00:00Z', {
        accepted_at: '2026-10-18T13:00:00Z',
        shipping_address: snapshot,
        notes: 'Gift wrap, please.',
      }),
      order(ORDER_DRAFT, 'ORD-2026-3', CUSTOMER_ADA, 'draft', '2026-10-19T09:00:00Z'),
      order(ORDER_MODELS, 'ORD-2026-4', CUSTOMER_BOB, 'draft', '2026-10-16T09:00:00Z', {
        source: 'storefront',
        submitted_at: '2026-10-16T09:00:00Z',
        storefront_visitor_id: 'v-models',
      }),
    ],
    items: [...items, requestItem],
    revisions: items.map(firstRevision),
    quotes: [
      {
        id: QUOTE_ACCEPTED,
        order_item_id: ITEM_APPROVED,
        revision_id: firstRevisionId(ITEM_APPROVED),
        created_at: '2026-10-18T12:30:00Z',
        source: 'manual',
        accepted: true,
        sliced_sha256: null,
        sliced_blob_key: null,
        plates: [],
        lines: [{ kind: 'manual', label: 'Quoted by hand', quantity: 1, unit_minor: 1500, amount_minor: 1500 }],
        unit_cost_minor: 1500,
        unit_price_minor: 1500,
        quantity: 2,
        total_minor: 3000,
        created_by: BROWSER,
      },
      {
        id: 'q0000000-0000-4000-8000-000000000001',
        order_item_id: ITEM_CLOSED,
        revision_id: firstRevisionId(ITEM_CLOSED),
        created_at: '2026-10-17T09:30:00Z',
        source: 'manual',
        accepted: true,
        sliced_sha256: null,
        sliced_blob_key: null,
        plates: [],
        lines: [{ kind: 'manual', label: 'Quoted by hand', quantity: 1, unit_minor: 900, amount_minor: 900 }],
        unit_cost_minor: 900,
        unit_price_minor: 900,
        quantity: 1,
        total_minor: 900,
        created_by: BROWSER,
      },
    ],
    fulfilments: [
      {
        id: 'f0000000-0000-4000-8000-000000000001',
        order_item_id: ITEM_CLOSED,
        purpose: 'production',
        revision_id: firstRevisionId(ITEM_CLOSED),
        attempt: 1,
        quantity: 1,
        outcome: 'succeeded',
        failure_reason: null,
        started_at: null,
        finished_at: null,
        notes: '',
        accepted_at: '2026-10-17T18:00:00Z',
        created_by: BROWSER,
        created_at: '2026-10-17T17:00:00Z',
      },
      // #5774: two attempts priced at today's machine rate of their printer (`costs.ts`
      // `TODAYS_PRINTER_RATES`): the H2C's, partly from actuals, and the Garage's estimate.
      {
        id: 'f0000000-0000-4000-8000-000000000002',
        order_item_id: ITEM_CLOSED,
        purpose: 'test',
        revision_id: firstRevisionId(ITEM_CLOSED),
        attempt: 2,
        quantity: 1,
        outcome: 'succeeded',
        failure_reason: null,
        started_at: null,
        finished_at: null,
        notes: '',
        accepted_at: null,
        created_by: BROWSER,
        created_at: '2026-10-17T19:00:00Z',
        printer: '00000000-0000-4000-8000-000000000001',
        actual_seconds: 3600,
      },
      {
        id: 'f0000000-0000-4000-8000-000000000003',
        order_item_id: ITEM_CLOSED,
        purpose: 'test',
        revision_id: firstRevisionId(ITEM_CLOSED),
        attempt: 3,
        quantity: 1,
        outcome: 'failed',
        failure_reason: null,
        started_at: null,
        finished_at: null,
        notes: '',
        accepted_at: null,
        created_by: BROWSER,
        created_at: '2026-10-17T20:00:00Z',
        printer: '00000000-0000-4000-8000-0000000000aa',
        actual_seconds: 1800,
      },
    ],
    shipments: [
      {
        id: 's0000000-0000-4000-8000-000000000001',
        order_id: ORDER_CLOSED,
        carrier: 'Post',
        service: null,
        tracking: 'T-1',
        tracking_url: null,
        shipped_at: '2026-10-18T09:00:00Z',
        address: null,
        cost_minor: 500,
        notes: '',
        created_at: '2026-10-18T09:00:00Z',
        items: [{ order_item_id: ITEM_CLOSED, quantity: 1 }],
      },
    ],
    charges: [{ id: 'h0000000-0000-4000-8000-000000000001', order_id: ORDER_ACCEPTED, kind: 'shipping', label: 'Post', amount_minor: 500, position: 0, auto: false }],
    payments: [],
    paymentRequests: [],
    providers: [],
    events: [
      { id: 1, order_id: ORDER_DRAFT, at: '2026-10-19T09:00:00Z', by: BROWSER, kind: 'order.created', detail: {} },
      { id: 2, order_id: ORDER_ACCEPTED, at: '2026-10-18T12:00:00Z', by: BROWSER, kind: 'order.created', detail: {} },
      { id: 3, order_id: ORDER_ACCEPTED, at: '2026-10-18T13:00:00Z', by: BROWSER, kind: 'order.status', detail: { from_status: 'quoted', to: 'accepted' } },
    ],
    numbers: { '2026': 4 },
    filaments: [
      filament(FILAMENT_PLA, 'PLA', '#F9D72C', 'Sunflower Yellow', '25.5'),
      filament(FILAMENT_PETG, 'PETG', '#1E1E1E', 'Black', '30'),
    ],
    attachments: [],
    projects: [],
    files: {},
    timeEntries: [],
    costEntries: [],
    sources: modelSources(),
    modelRequests: [{ item_id: ITEM_MODELS, shop_choice: false, filaments: [FILAMENT_PLA] }],
  }
}

export let state: State = fixtures()

export function reset(): void {
  state = fixtures()
  counter = 0
}

/** `GET /orders` filters and the pages' tests seed from here. */
export function seedOrders(next: Partial<State>): void {
  state = { ...state, ...next }
}

/** #5282: a storefront visitor's cart, with no number and no customer until it is submitted. */
export function seedCart(): Order {
  const at = now()
  const cart: Order = {
    ...order(newId('o'), '', '', 'draft', at),
    number: null,
    customer_id: null,
    source: 'storefront',
    storefront_visitor_id: newId('v'),
    created_by: { kind: 'visitor', principal: 'storefront_visitor:v', session: null },
  }
  state.orders.push(cart)
  return cart
}
