import { HttpResponse, http } from 'msw'
import type { CostEntry, Order, Payment, PaymentDetails, PaymentRequestView, ProviderConnect, ProviderPayload, ProviderStatus, WebhookCheck } from '../../api/types'
import { newId, now, problem, state } from './orders/state'
import { closeBalance, lock, settleRequest } from './orders/orders'

/**
 * #4957 — the payment providers (`api/payments.py`) with one provider, `fake`, and the
 * events a provider sends (`Lifecycle.record_provider_event`). A secret goes in and never
 * comes out: the mock keeps no secret at all, only that the shop connected the provider.
 */

const PROBLEMS = 'https://scadbuddy.dev/problems/payments/'

const FAKE = {
  id: 'fake',
  label: 'Fake',
  // The backend's fake captures an approval, as PayPal does (`Payments._reapprovable`).
  reapprovable: true,
  fields: [
    { name: 'account', label: 'Account', secret: false },
    { name: 'signing_secret', label: 'Signing secret', secret: true },
  ],
  /** As `payments/fake.py`: its account takes any currency (#5666). */
  reports_currency: false,
}
/** The mocked provider, for tests that read what it declares. */
export const FAKE_PROVIDER = FAKE

/** Whether `SCADBUDDY_SECRET_KEY_FILE` is set (`KekMissingError`). */
let kek = true
export const setMockKek = (present: boolean) => {
  kek = present
}
/** #8676: where the mock's shop expects webhooks, and where the provider sends them. */
const EXPECTED_WEBHOOK = 'https://shop.example/api/v1/payments/webhooks/fake'
let registeredWebhook: string | null = EXPECTED_WEBHOOK
/** The webhook URL the mocked provider holds (null: it could not be read). */
export function setMockRegisteredWebhook(url: string | null): void {
  registeredWebhook = url
}
/** #8685 — what the mocked provider says of a payment it records (`PaymentDetails`). */
export const MOCK_PAYMENT_DETAILS: PaymentDetails = {
  transaction_id: '3C679366HH908993F',
  order_id: '5O190127TN364715T',
  payer_id: 'QYR5Z8XDVJNXQ',
  payer_email: 'customer@example.com',
  payer_name: 'John Doe',
  status: 'COMPLETED',
  gross_minor: 700,
  fee_minor: 69,
  net_minor: 631,
  currency: 'USD',
  created_at: '2026-11-28T19:57:00Z',
  updated_at: '2026-11-28T19:57:02Z',
  invoice_id: 'ORD-2026-26-req-1',
  custom_id: 'req-1',
  receipt_url: 'https://pay.stripe.com/receipts/payment/mock-receipt',
}
/** Whether the payloads route refuses the caller, as it refuses an agent (`person_only`). */
let payloadsRefused = false
export function setMockPayloadsRefused(refused: boolean): void {
  payloadsRefused = refused
}
export function reset(): void {
  kek = true
  FAKE.reports_currency = false
  registeredWebhook = EXPECTED_WEBHOOK
  payloadsRefused = false
}

/** #8685 — the capture answer and the webhook behind a provider payment, masked as the route masks them. */
function payloadsOf(payment: Payment): ProviderPayload[] {
  const at = payment.created_at
  return [
    {
      source: 'capture',
      id: 'a1',
      provider: payment.provider ?? 'fake',
      at,
      status: 201,
      answer: 'captured',
      signature: null,
      event_id: null,
      headers: [
        ['Content-Type', 'application/json'],
        ['PayPal-Debug-Id', 'f1d2'],
        ['Set-Cookie', '(masked)'],
      ],
      body: { id: MOCK_PAYMENT_DETAILS.order_id, status: 'COMPLETED', payer: { email_address: 'customer@example.com' } },
      body_text: null,
      unavailable: null,
    },
    {
      source: 'webhook',
      id: 'd1',
      provider: payment.provider ?? 'fake',
      at,
      status: 200,
      answer: 'recorded',
      signature: 'valid',
      event_id: 'WH-3F562076HD293871E',
      headers: [
        ['content-type', 'application/json'],
        ['paypal-transmission-sig', '(masked)'],
      ],
      body: { id: 'WH-3F562076HD293871E', event_type: 'PAYMENT.CAPTURE.COMPLETED' },
      body_text: null,
      unavailable: null,
    },
    {
      source: 'webhook',
      id: 'd2',
      provider: payment.provider ?? 'fake',
      at,
      status: 200,
      answer: 'replayed',
      signature: 'valid',
      event_id: 'WH-3F562076HD293871E',
      headers: [],
      body: null,
      body_text: null,
      unavailable: 'no_store',
    },
  ]
}

function statusOf(id: string): ProviderStatus {
  const connected = state.providers.find((p) => p.id === id)
  return {
    ...FAKE,
    connected: connected !== undefined,
    account_label: connected?.account_label ?? null,
    is_default: connected?.is_default ?? false,
    connected_at: connected?.connected_at ?? null,
    last_webhook_at: connected?.last_webhook_at ?? null,
    last_webhook_error: connected?.last_webhook_error ?? null,
    last_webhook_error_at: connected?.last_webhook_error_at ?? null,
    currency: connected?.currency ?? null,
    reports_currency: connected?.reports_currency ?? FAKE.reports_currency,
  }
}

const unknown = (request: Request, id: string) => problem(request, 404, `no connected payment provider '${id}'`, PROBLEMS + 'provider_not_found')

export const handlers = [
  http.get('/api/v1/payments/providers', () => HttpResponse.json([statusOf(FAKE.id)])),
  http.put('/api/v1/payments/providers/:id', async ({ request, params }) => {
    const id = String(params.id)
    if (id !== FAKE.id) return unknown(request, id)
    const body = (await request.json()) as ProviderConnect
    for (const field of FAKE.fields) {
      const given = (field.secret ? body.secrets : body.settings)?.[field.name]
      if (!given) {
        return problem(request, 422, `${field.name}: Field required`, 'about:blank', { errors: [{ loc: ['body', field.secret ? 'secrets' : 'settings', field.name], msg: 'Field required' }] })
      }
    }
    if (!kek) return problem(request, 409, 'payment credentials need SCADBUDDY_SECRET_KEY_FILE', PROBLEMS + 'kek_missing')
    // The first provider connected is the default (`is_default`, at most one row).
    const was = state.providers.find((p) => p.id === id)
    const row = { id, account_label: `Fake account ${body.settings.account}`, is_default: was?.is_default ?? state.providers.length === 0, connected_at: now(), last_webhook_at: was?.last_webhook_at ?? null, last_webhook_error: null, last_webhook_error_at: null, currency: null, reports_currency: FAKE.reports_currency }
    state.providers = [...state.providers.filter((p) => p.id !== id), row]
    return HttpResponse.json(statusOf(id))
  }),
  http.delete('/api/v1/payments/providers/:id', ({ request, params }) => {
    const id = String(params.id)
    if (!state.providers.some((p) => p.id === id)) return unknown(request, id)
    // A pending request (#4958) still needs the provider's webhook secret, and a failed one's page can
    // still be approved (#4959), as `has_open_requests` says.
    if (state.paymentRequests.some((r) => r.provider === id && ['open', 'pending', 'failed'].includes(r.status))) {
      return problem(request, 409, `payment provider ${id} has open payment requests`, PROBLEMS + 'provider_has_open_requests')
    }
    state.providers = state.providers.filter((p) => p.id !== id)
    return new HttpResponse(null, { status: 204 })
  }),
  http.get('/api/v1/payments/order-payments/:id/payloads', ({ request, params }) => {
    if (payloadsRefused) return problem(request, 403, 'Only a person reads payment webhook deliveries.', PROBLEMS + 'person_only')
    const payment = state.payments.find((p) => p.id === params.id)
    if (!payment) return problem(request, 404, `no order payment ${String(params.id)}`, PROBLEMS + 'payment_not_found')
    return HttpResponse.json(payment.provider ? payloadsOf(payment) : [])
  }),
  http.get('/api/v1/payments/providers/:id/webhook', ({ request, params }) => {
    const id = String(params.id)
    if (!state.providers.some((p) => p.id === id)) return unknown(request, id)
    const answer: WebhookCheck = registeredWebhook
      ? { expected_url: EXPECTED_WEBHOOK, registered_url: registeredWebhook, checked: true, matches: registeredWebhook === EXPECTED_WEBHOOK, error: null }
      : { expected_url: EXPECTED_WEBHOOK, registered_url: null, checked: false, matches: null, error: 'PayPal did not answer' }
    return HttpResponse.json(answer)
  }),
  http.post('/api/v1/payments/providers/:id/default', ({ request, params }) => {
    const id = String(params.id)
    if (!state.providers.some((p) => p.id === id)) return unknown(request, id)
    for (const p of state.providers) p.is_default = p.id === id
    return new HttpResponse(null, { status: 204 })
  }),
]

/** Connect the fake provider as the settings form would, for a test's setup. */
export function mockConnectProvider(account = 'a', currency: string | null = null, reportsCurrency = false) {
  state.providers = [{ id: FAKE.id, account_label: `Fake account ${account}`, is_default: true, connected_at: now(), last_webhook_at: null, last_webhook_error: null, last_webhook_error_at: null, currency, reports_currency: reportsCurrency }]
}

/** #5684 — the fake provider's last webhook failed with `error` (connect it first). */
export function setMockWebhookError(error: NonNullable<ProviderStatus['last_webhook_error']>) {
  const provider = state.providers.find((p) => p.id === FAKE.id)
  if (!provider) throw new Error('connect the fake provider first')
  Object.assign(provider, { last_webhook_error: error, last_webhook_error_at: now() })
}

/** The fee the fake provider charges on a payment, in minor units. */
export const FAKE_FEE_MINOR = 30

/**
 * A provider's event on a request, as `Lifecycle._apply_event` records it: `paid` writes a
 * payment and the request's `paid`, closes the open and failed balance requests once the
 * balance is clear and writes the provider's fee entry; `refunded` writes a negative payment and
 * closes nothing; `expired` ends an open request. `pending` makes an open request pending
 * and `failed` ends an open or pending one (#4958); neither writes money. It is recorded on
 * a cancelled order too.
 */
/** `method` (#4960): the method a provider names, as `ProviderEvent.method` (a PayPal capture funded by Venmo). */
export function mockPaymentEvent(orderId: string, requestId: string, kind: 'paid' | 'pending' | 'failed' | 'refunded' | 'expired', method?: 'venmo'): void {
  const order: Order = lock(orderId)
  const found: PaymentRequestView | undefined = state.paymentRequests.find((r) => r.id === requestId && r.order_id === orderId)
  if (!found?.provider) throw new Error(`no provider request ${requestId}`)
  const provider = state.providers.find((p) => p.id === found.provider)
  // A webhook that is recorded clears the last failure (`Payments.handle_webhook`, #5684).
  if (provider) Object.assign(provider, { last_webhook_at: now(), last_webhook_error: null, last_webhook_error_at: null })
  const by = { kind: 'provider' as const, principal: `payment:${found.provider}`, session: null }
  if (kind === 'pending' || kind === 'failed') {
    if (found.status === 'open' || (kind === 'failed' && found.status === 'pending')) {
      settleRequest(found, kind)
      state.events.push({ id: state.events.length + 1, order_id: order.id, at: now(), by, kind: `payment_request.${kind}`, detail: { request_id: found.id } })
    }
    return
  }
  if (kind === 'expired') {
    if (found.status === 'open') {
      settleRequest(found, 'expired')
      state.events.push({ id: state.events.length + 1, order_id: order.id, at: now(), by, kind: 'payment_request.expired', detail: { request_id: found.id } })
    }
    return
  }
  const paidBy = found.status === 'paid' && state.payments.some((p) => p.id === found.payment_id && p.provider === found.provider && p.reference === found.provider_ref)
  if (kind === 'paid' && paidBy) return
  const payment: Payment = {
    id: newId('p'),
    order_id: order.id,
    amount_minor: kind === 'paid' ? found.amount_minor : -found.amount_minor,
    method: method ?? found.provider,
    reference: found.provider_ref,
    received_at: null,
    notes: '',
    created_at: now(),
    payment_request_id: found.id,
    provider: found.provider,
    provider_details: kind === 'paid' ? MOCK_PAYMENT_DETAILS : { refund_id: '1JU08902781691411', status: 'COMPLETED' },
  }
  state.payments.push(payment)
  state.events.push({ id: state.events.length + 1, order_id: order.id, at: now(), by, kind: 'payment.added', detail: { payment_id: payment.id, payment_request_id: found.id, provider: found.provider } })
  if (kind === 'refunded') return
  // A request already paid keeps the payment that paid it first.
  if (found.status !== 'paid') settleRequest(found, 'paid', payment.id)
  closeBalance(order, payment)
  const fee: CostEntry = {
    id: newId('ce'),
    order_id: order.id,
    order_item_id: null,
    kind: 'payment_fee',
    amount_minor: FAKE_FEE_MINOR,
    note: `${found.provider} fee`,
    source: `payment:${payment.id}`,
    created_by: by,
    created_at: now(),
  }
  state.costEntries.push(fee)
  state.events.push({ id: state.events.length + 1, order_id: order.id, at: now(), by, kind: 'cost.added', detail: { entry_id: fee.id, item_id: null, entry_kind: fee.kind, amount_minor: fee.amount_minor } })
}
