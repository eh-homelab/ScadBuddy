import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useParams, useSearchParams } from 'react-router'
import { api } from '../api/client'
import type { ItemPartRow, OrderDetail, OrderItemDetail, OrderItemPatch } from '../api/types'
import { RevisionsPanel } from '../components/orders/RevisionsPanel'
import { CustomerModels } from '../components/orders/CustomerModels'
import { AddItemDialog } from '../components/orders/AddItemDialog'
import { addMode, isCart, itemOpen, OPEN_FOR_EDITS, priceOpen, settingsRequoteOpen, TAKES_ITEMS } from '../components/orders/afterAcceptance'
import { ChargesEditor } from '../components/orders/ChargesEditor'
import { DepositControls } from '../components/orders/DepositControls'
import { ShippingOptionPicker } from '../components/orders/ShippingOptionPicker'
import { OrderSummary } from '../components/orders/OrderSummary'
import { BambuddyProject } from '../components/orders/BambuddyProject'
import { FulfilmentForm } from '../components/orders/FulfilmentForm'
import { ItemPicture } from '../components/orders/ItemPicture'
import { ArrangedPlates } from '../components/ArrangedPlates'
import { editPath } from '../lib/deeplink'
import { DepositSuggestions } from '../components/orders/DepositSuggestions'
import { PaymentRequests } from '../components/orders/PaymentRequests'
import { ProviderPaymentDetails } from '../components/orders/ProviderPayment'
import { useAdvanced } from '../lib/advanced'
import { OrderAttachments } from '../components/orders/OrderAttachments'
import { OrderFlowRuns } from '../components/orders/OrderFlowRuns'
import { OrderMessages } from '../components/orders/OrderMessages'
import { CustomerLink } from '../components/orders/CustomerLink'
import { CustomerMail } from '../components/orders/CustomerMail'
import { MarginBadge, OrderCosts } from '../components/orders/OrderCosts'
import { ItemStatusBadge, OrderStatusBadge } from '../components/orders/OrderStatusBadge'
import { itemAnchor } from '../components/orders/itemLink'
import { OrderItemsTable } from '../components/orders/OrderItemsTable'
import { itemPrice, parseUnitPrice, UNIT_PRICE_HINT, unitPrice } from '../components/orders/price'
import { QUANTITY_HINT, parseQuantity } from '../components/orders/quantity'
import { PrintItem } from '../components/orders/PrintItem'
import { CUSTOMER_CONTACT_ANCHOR } from '../components/orders/requote'
import { QuoteEditor } from '../components/orders/QuoteEditor'
import { ItemPartsEditor, PartsShort } from '../components/orders/ItemParts'
import { refusalItems, refusalText } from '../components/orders/refusal'
import { ShipmentForm } from '../components/orders/ShipmentForm'
import { UnfulfilDialog } from '../components/orders/Unfulfil'
import { offersUnfulfil, UNFULFIL_OFF, UNFULFIL_SETTING, unfulfilBlock } from '../components/orders/unfulfilRules'
import { useSliceQuotes } from '../components/orders/useSliceQuotes'
import type { ItemSection } from '../components/orders/itemActions'
import { RecordDrawer } from '../components/records/RecordDrawer'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { dueAt, dueDay, timeAgo } from '../lib/format'
import { formatMoney, toMajor, toMinor } from '../lib/money'
import { useAsync } from '../lib/useAsync'
import { flowRunPath } from '../lib/flows'

const ENDED = new Set(['closed', 'cancelled'])
const IN_PRODUCTION = new Set(['accepted', 'in_production', 'ready', 'shipped'])
const NONE = '__none__'
/** #8685 — remembered per viewer: whether the order page shows its advanced detail. */
const ORDER_ADVANCED_KEY = 'scadbuddy.order.advanced'
/** The "For request" select's value for a payment that answers no request. */
const NO_REQUEST = '__no_request__'
/** #4960 — the methods a payment received by hand can name, stored as the value. */
const MANUAL_METHODS = [
  { value: 'cash', label: 'Cash' },
  { value: 'check', label: 'Check' },
  { value: 'bank_transfer', label: 'Bank transfer' },
  { value: 'venmo', label: 'Venmo' },
  { value: 'zelle', label: 'Zelle' },
] as const
const OTHER_METHOD = '__other__'
const methodLabel = (method: string) => MANUAL_METHODS.find((m) => m.value === method)?.label ?? method
/** #4693 — the search parameter naming the open line item: `/orders/<id>?item=<item id>`. */
const ITEM_PARAM = 'item'
const ITEM_HASH = `#${itemAnchor('')}`

/** A hash's item id; a malformed escape names no item rather than failing the page. */
function decoded(text: string): string | null {
  try {
    return decodeURIComponent(text)
  } catch {
    return null
  }
}

/**
 * `/orders/:id` (spec 2026-10-18 §9): the order whole, its items in a drawer, and its audit
 * line. The open item is `?item=<id>` (#4693), so a link opens the order with that row
 * marked, scrolled to and open; `#item-<id>` is taken as the same.
 */
export function OrderPage() {
  const { id = '' } = useParams()
  // #5282 — the draft sweep tells a cart is deleted. The background read that follows
  // is a 404, which `useAsync` keeps the stale order over, so the frame itself is read.
  const [sweptId, setSwept] = useState<string | null>(null)
  const view = useAsync(
    () => api.order(id),
    [id],
    [`order:${id}`],
    (signal) => {
      if (signal !== 'resync' && signal.data.deleted === true) setSwept(id)
      return true
    },
  )
  const events = useAsync(() => api.orderEvents(id), [id], [`order:${id}`])
  // #5326 — the money view, and the header's loss or thin-margin badge.
  const costs = useAsync(() => api.orderCosts(id), [id], [`order:${id}`])
  // #5543 — each item's parts, and what the open items are short of.
  const orderParts = useAsync(() => api.orderParts(id), [id], [`order:${id}`])
  // #4953 — `orders_allow_unfulfil`; on until the settings answer, as the backend's default.
  const settings = useAsync(() => api.getSettings(), []).data
  const unfulfilAllowed = settings?.orders_allow_unfulfil ?? true
  // #5281 — the shop's shipping options, for the order's picker.
  const shippingOptions = settings?.storefront_shipping_options ?? []
  const detail = view.data
  // #5282: a storefront cart has no customer until it is submitted.
  const customerId = detail?.order.customer_id
  const customer = useAsync(() => (customerId ? api.customer(customerId) : Promise.resolve(undefined)), [customerId])
  // #5283: moves when the shop sends or revokes the customer link, which the mail list re-reads.
  const [linkVersion, setLinkVersion] = useState(0)
  const [refusal, setRefusal] = useState<{ text: string; items: string[] } | null>(null)
  const [busy, setBusy] = useState(false)
  const [search, setSearch] = useSearchParams()
  const location = useLocation()
  const hashItem = location.hash.startsWith(ITEM_HASH) ? decoded(location.hash.slice(ITEM_HASH.length)) : null
  const openItem = search.get(ITEM_PARAM) || hashItem || null
  // Scrolled to once per item a link names, when its row first renders: not on every
  // reload, and not for a row clicked here, which is already in view.
  const scrolled = useRef<string | null>(null)
  function setOpenItem(itemId: string | null) {
    scrolled.current = itemId
    const next = new URLSearchParams(search)
    if (itemId) next.set(ITEM_PARAM, itemId)
    else next.delete(ITEM_PARAM)
    // Replaced, so the hash form becomes the search form and Back leaves the order.
    setSearch(next, { replace: true })
  }
  const slices = useSliceQuotes(id, view.data?.items, readOrder)
  const loaded = view.data !== undefined
  // A link to an item the order does not have names nothing: it leaves the address bar.
  const dead = openItem !== null && view.data !== undefined && !view.data.items.some((i) => i.id === openItem)
  useEffect(() => {
    if (!dead) return
    setSearch(
      (before) => {
        const next = new URLSearchParams(before)
        next.delete(ITEM_PARAM)
        return next
      },
      { replace: true },
    )
  }, [dead, setSearch])
  useEffect(() => {
    if (!loaded || !openItem || scrolled.current === openItem) return
    const row = document.getElementById(itemAnchor(openItem))
    if (!row) return
    scrolled.current = openItem
    row.scrollIntoView?.({ block: 'center' })
  }, [loaded, openItem])
  const [adding, setAdding] = useState(false)
  // #4955 — the drawer section a row's ⋯ action opened an item at, scrolled to once. Kept
  // with the item's id, so it never reaches another item's drawer. `n` counts the clicks, so
  // a second Quote from a slice… of the open item opens its dialog again (#4673).
  const [section, setSection] = useState<{ item: string; at: ItemSection; n: number } | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [reason, setReason] = useState('')
  const [notes, setNotes] = useState<string | null>(null)
  const [due, setDue] = useState<string | null>(null)
  const providers = useAsync(() => api.paymentProviders(), []).data
  const providerLabel = (id: string) => (providers ?? []).find((p) => p.id === id)?.label ?? id
  const [payment, setPayment] = useState({ amount: '', method: NONE, other: '', request: NO_REQUEST })
  const [advanced, toggleAdvanced] = useAdvanced(ORDER_ADVANCED_KEY)
  const paymentMethod = payment.method === OTHER_METHOD ? payment.other.trim() || 'other' : payment.method === NONE ? null : payment.method
  // #5281 — the charges editor's unsaved rows hold the shipping option picker, which writes
  // the same list: a save of stale rows would undo the option.
  const [chargesDirty, setChargesDirty] = useState(false)
  // …and a shipping option write in flight, until its reload lands, locks the editor's rows.
  const [pickerBusy, setPickerBusy] = useState(false)

  function reload() {
    readOrder()
  }

  /** `failed` hears a failed read of the order (a landed render then stops holding Quote from a slice…). */
  function readOrder(failed?: () => void) {
    view.refresh(undefined, failed)
    events.refresh()
    costs.refresh()
    orderParts.refresh()
  }

  async function act(action: () => Promise<unknown>) {
    setBusy(true)
    setRefusal(null)
    try {
      await action()
      reload()
    } catch (err) {
      setRefusal({ text: refusalText(err), items: refusalItems(err) })
    } finally {
      setBusy(false)
    }
  }

  if (sweptId === id) {
    return (
      <div className="mx-auto max-w-page px-4 py-6">
        <h1 className="text-xl font-semibold tracking-tight">Order</h1>
        <p role="alert" className="mt-2 text-[13px] text-warn">
          This order was not found. It was deleted.
        </p>
      </div>
    )
  }
  if (view.error) {
    return (
      <div className="mx-auto max-w-page px-4 py-6">
        <h1 className="text-xl font-semibold tracking-tight">Order</h1>
        <p role="alert" className="mt-2 text-[13px] text-warn">
          Could not load this order: {view.error.message}
        </p>
      </div>
    )
  }
  if (!detail) {
    return (
      <div className="mx-auto max-w-page px-4 py-6" role="status" aria-label="Loading order">
        <h1 className="text-xl font-semibold tracking-tight">Order</h1>
        <Skeleton className="mt-3 h-6 w-1/3" />
        <Skeleton className="mt-2 h-24 w-full" />
      </div>
    )
  }
  const { order, items, totals, charges, payments, shipments, attachments } = detail
  const requests = detail.payment_requests ?? []
  const openRequests = requests.filter((r) => r.status === 'open')
  // A request closed elsewhere leaves the list: the select falls back to none.
  const chosenRequest = openRequests.some((r) => r.id === payment.request) ? payment.request : NO_REQUEST
  const editable = OPEN_FOR_EDITS.has(order.status)
  // #5349: `after_acceptance` on an accepted, in-production or ready order not on hold.
  const adds = addMode(order)
  const ended = ENDED.has(order.status)
  const cart = isCart(order)
  const titles = new Map(items.map((i) => [i.id, i.title]))
  const current = items.find((i) => i.id === openItem)
  const addresses = customer.data?.addresses ?? []
  const orderProject = detail.projects?.find((p) => p.item_id == null)

  const pendingPurchases = (detail.sources ?? []).filter((s) => s.purpose === 'purchase' && s.status === 'pending').length
  return (
    <div className="h-full overflow-y-auto" data-testid="order-page">
      <div className="mx-auto flex max-w-page flex-col gap-4 px-4 py-6">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-semibold tracking-tight">{order.number ?? 'Cart'}</h1>
          <OrderStatusBadge status={order.status} onHold={order.on_hold} />
          {pendingPurchases > 0 && (
            <Badge variant="outline" className="border-warn/40 text-warn">
              Purchase pending ({pendingPurchases})
            </Badge>
          )}
          <MarginBadge state={costs.data?.order_id === order.id ? costs.data.margin_state : null} />
          <span className="text-sm text-muted-foreground">
            for{' '}
            {order.customer_id ? (
              <Link to={`/customers/${order.customer_id}`} className="text-primary underline-offset-4 hover:underline">
                {customer.data?.display_name ?? 'the customer'}
              </Link>
            ) : (
              'a storefront visitor'
            )}
            , made {timeAgo(order.created_at)}
          </span>
          {orderProject && <BambuddyProject projectId={orderProject.project_id} label="Bambuddy project" />}
        </div>

        {ended && (
          <div className="flex flex-wrap items-center gap-2" aria-label="Order actions">
            <Button variant="outline" disabled={busy} onClick={() => void act(() => api.reopenOrder(order.id))}>
              Reopen order
            </Button>
          </div>
        )}
        {cart && (
          <p role="status" data-testid="order-cart" className="rounded-md border border-border bg-muted/40 px-3 py-2 text-[13px]">
            A storefront cart the visitor has not submitted. Nothing on it can be quoted, accepted, held, cancelled or printed.
          </p>
        )}
        {!ended && !cart && (
          <div className="flex flex-wrap items-center gap-2" aria-label="Order actions">
            {editable && (
              <Button disabled={busy} onClick={() => void act(() => api.acceptOrder(order.id))}>
                Accept order
              </Button>
            )}
            {order.status === 'shipped' && (
              <Button disabled={busy} onClick={() => void act(() => api.closeOrder(order.id))}>
                Close order
              </Button>
            )}
            {IN_PRODUCTION.has(order.status) && order.status !== 'shipped' && (
              <Button variant="outline" disabled={busy} onClick={() => void act(() => api.closeOrder(order.id))}>
                Close order
              </Button>
            )}
            <Button variant="outline" disabled={busy} onClick={() => void act(() => (order.on_hold ? api.releaseOrder(order.id) : api.holdOrder(order.id)))}>
              {order.on_hold ? 'Release hold' : 'Put on hold'}
            </Button>
            {order.status !== 'shipped' && (
              <Button variant="ghost" disabled={busy} onClick={() => setCancelling(true)}>
                Cancel order…
              </Button>
            )}
          </div>
        )}
        {cancelling && (
          <form
            className="flex flex-wrap items-end gap-2 rounded-lg border p-3"
            onSubmit={(event) => {
              event.preventDefault()
              setCancelling(false)
              void act(() => api.cancelOrder(order.id, reason.trim() || undefined))
            }}
          >
            <div className="flex flex-col gap-1">
              <Label htmlFor="cancel-reason">Why cancel {order.number ?? 'this cart'}?</Label>
              <Input id="cancel-reason" className="w-64" value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>
            <Button type="submit" variant="destructive" size="sm">
              Cancel the order
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setCancelling(false)}>
              Keep it
            </Button>
          </form>
        )}
        {refusal && (
          <p role="alert" className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[13px] text-warn" data-testid="order-refusal">
            {refusal.text}
            {refusal.items.length > 0 && <span> ({refusal.items.map((i) => titles.get(i) ?? i).join(', ')})</span>}
          </p>
        )}

        <OrderItemsTable
          orderId={order.id}
          orderStatus={order.status}
          order={order}
          items={items}
          attachments={attachments}
          currency={order.currency}
          exponent={order.minor_exponent}
          onOpen={(item) => {
            setSection(null)
            setOpenItem(item.id)
          }}
          onChanged={reload}
          addTo={adds && { mode: adds, number: order.number ?? 'Cart' }}
          selected={current?.id ?? null}
          quoting={slices.runs}
          shipments={shipments}
          unfulfilAllowed={unfulfilAllowed}
          onAdd={() => setAdding(true)}
          onSection={(item, at) => {
            setSection((was) => ({ item: item.id, at, n: (was?.n ?? 0) + 1 }))
            setOpenItem(item.id)
          }}
          busy={busy}
          onWriting={setBusy}
          onAct={(action) => void act(action)}
          costs={costs.data?.order_id === order.id ? costs.data : undefined}
        />

        <div className="grid gap-4 md:grid-cols-2">
          <Card size="sm">
            <CardContent className="flex flex-col gap-3">
              <h2 className="text-sm font-medium">Details</h2>
              <form
                className="flex flex-col gap-2"
                onSubmit={(event) => {
                  event.preventDefault()
                  void act(() =>
                    api.updateOrder(order.id, {
                      ...(notes !== null ? { notes } : {}),
                      ...(due !== null ? { due_at: due ? dueAt(due) : null } : {}),
                    }),
                  ).then(() => {
                    setNotes(null)
                    setDue(null)
                  })
                }}
              >
                <div className="flex flex-col gap-1">
                  <Label htmlFor="order-notes">Notes</Label>
                  <Textarea id="order-notes" rows={2} disabled={ended} value={notes ?? order.notes} onChange={(e) => setNotes(e.target.value)} />
                </div>
                <div className="flex flex-wrap items-end gap-2">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="order-due">Due</Label>
                    <Input id="order-due" type="date" className="w-40" disabled={ended} value={due ?? (order.due_at ? dueDay(order.due_at) : '')} onChange={(e) => setDue(e.target.value)} />
                  </div>
                  <Button type="submit" size="sm" variant="outline" disabled={busy || ended || (notes === null && due === null)}>
                    Save details
                  </Button>
                </div>
              </form>
              <div className="flex flex-col gap-1 text-[13px]">
                <span className="text-xs text-muted-foreground">Ship to</span>
                {editable ? (
                  <Select
                    value={order.shipping_address_id ?? NONE}
                    onValueChange={(value) => void act(() => api.updateOrder(order.id, { shipping_address_id: value === NONE ? null : value }))}
                  >
                    <SelectTrigger aria-label="Shipping address" className="w-full">
                      <SelectValue placeholder="No address" />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      <SelectItem value={NONE}>No address</SelectItem>
                      {addresses.map((a) => (
                        <SelectItem key={a.id} value={a.id}>
                          {a.label ? `${a.label}: ` : ''}
                          {a.recipient}, {[...(a.lines ?? []), a.locality].filter(Boolean).join(', ')}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                ) : order.shipping_address ? (
                  <span>
                    {order.shipping_address.recipient}, {[...(order.shipping_address.lines ?? []), order.shipping_address.locality, order.shipping_address.postal_code, order.shipping_address.country].filter(Boolean).join(', ')}
                  </span>
                ) : (
                  <span className="text-muted-foreground">No address.</span>
                )}
              </div>
            </CardContent>
          </Card>

          <Card size="sm">
            <CardContent className="flex flex-col gap-3">
              {/* #4955 step 4 — the summary: subtotal, each charge, total, paid and balance. */}
              <h2 className="text-sm font-medium">Summary</h2>
              {/* #5281 — the shipping option writes the order's one shipping charge. */}
              <ShippingOptionPicker order={order} charges={charges} options={shippingOptions} disabled={chargesDirty} onBusyChange={setPickerBusy} onChanged={reload} />
              <ChargesEditor order={order} charges={charges} mode={adds} onChanged={reload} onDirtyChange={setChargesDirty} locked={pickerBusy} />
              <OrderSummary
                currency={order.currency}
                exponent={order.minor_exponent}
                totals={totals}
                charges={charges}
                chargeBadge={(c) => (c.auto ? <Badge variant="secondary">auto</Badge> : null)}
              />
              {(totals.unpriced_items ?? []).length > 0 && (
                <p className="text-xs text-warn" data-testid="order-unpriced">
                  Not in the total, with no price yet: {(totals.unpriced_items ?? []).map((id) => titles.get(id) ?? id).join(', ')}
                </p>
              )}
              {payments.length > 0 && (
                <div className="flex flex-col gap-1">
                  {/* #8685 — Advanced shows each provider payment's raw payloads. */}
                  {payments.some((p) => p.provider) && (
                    <Label className="self-end text-xs font-normal text-muted-foreground hover:text-foreground">
                      <Switch size="sm" checked={advanced} onCheckedChange={toggleAdvanced} />
                      Advanced
                    </Label>
                  )}
                  <ul className="flex flex-col gap-0.5 text-[13px]" aria-label="Payments">
                    {payments.map((p) => (
                      <li key={p.id} className="flex flex-col gap-0.5">
                        <div className="flex justify-between gap-2">
                          <span>
                            {p.provider ? (p.method && p.method !== p.provider ? `Paid by ${methodLabel(p.method)} via ${providerLabel(p.provider)}` : `Paid by ${providerLabel(p.provider)}`) : p.method ? methodLabel(p.method) : 'Payment'} {p.reference ? `(${p.reference})` : ''} · {timeAgo(p.created_at)}
                          </span>
                          <span className="sb-num">{formatMoney(p.amount_minor, order.currency, order.minor_exponent)}</span>
                        </div>
                        <ProviderPaymentDetails payment={p} exponent={order.minor_exponent} advanced={advanced} />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <DepositControls order={order} totals={totals} requests={requests} onChanged={reload} />
              <PaymentRequests order={order} requests={requests} balanceMinor={totals.balance_minor} onChanged={reload} />
              <DepositSuggestions order={order} onChanged={reload} />
              {order.status !== 'cancelled' && (
                <form
                  className="flex flex-wrap items-end gap-2"
                  onSubmit={(event) => {
                    event.preventDefault()
                    const minor = toMinor(payment.amount, order.minor_exponent)
                    if (minor === null) {
                      setRefusal({ text: 'Enter the amount received, such as 12.50.', items: [] })
                      return
                    }
                    void act(() => api.addPayment(order.id, { amount_minor: minor, method: paymentMethod, ...(chosenRequest === NO_REQUEST ? {} : { payment_request_id: chosenRequest }) })).then(() => setPayment({ amount: '', method: NONE, other: '', request: NO_REQUEST }))
                  }}
                >
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="payment-amount">Received ({order.currency})</Label>
                    <Input id="payment-amount" inputMode="decimal" className="w-28" value={payment.amount} onChange={(e) => setPayment({ ...payment, amount: e.target.value })} />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="payment-method">Method</Label>
                    <Select value={payment.method} onValueChange={(method) => setPayment({ ...payment, method })}>
                      <SelectTrigger id="payment-method" aria-label="Method" className="w-36">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent position="popper">
                        <SelectItem value={NONE}>Not given</SelectItem>
                        {MANUAL_METHODS.map((m) => (
                          <SelectItem key={m.value} value={m.value}>
                            {m.label}
                          </SelectItem>
                        ))}
                        <SelectItem value={OTHER_METHOD}>Other</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {payment.method === OTHER_METHOD && (
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="payment-other">Other method</Label>
                      <Input id="payment-other" className="w-28" value={payment.other} onChange={(e) => setPayment({ ...payment, other: e.target.value })} />
                    </div>
                  )}
                  {openRequests.length > 0 && (
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="payment-request">For request</Label>
                      <Select value={chosenRequest} onValueChange={(request) => setPayment({ ...payment, request })}>
                        <SelectTrigger id="payment-request" aria-label="For request" className="w-52">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent position="popper">
                          <SelectItem value={NO_REQUEST}>No request</SelectItem>
                          {openRequests.map((r) => (
                            <SelectItem key={r.id} value={r.id}>
                              {`${r.kind === 'deposit' ? 'Deposit' : 'Balance'} ${formatMoney(r.amount_minor, order.currency, order.minor_exponent)}`}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                  <Button type="submit" size="sm" variant="outline" disabled={busy}>
                    Record payment
                  </Button>
                </form>
              )}
            </CardContent>
          </Card>
        </div>

        <Card size="sm">
          <CardContent>
            <OrderAttachments orderId={order.id} attachments={attachments.filter((a) => a.item_id === null)} onChanged={reload} />
          </CardContent>
        </Card>

        <Card size="sm">
          <CardContent>
            <ShipmentForm orderId={order.id} currency={order.currency} exponent={order.minor_exponent} items={items} shipments={shipments} enabled={IN_PRODUCTION.has(order.status) && !order.on_hold} shippingHeld={totals.shipping_held} onChanged={reload} />
          </CardContent>
        </Card>

        {orderParts.data?.order_id === order.id && <PartsShort parts={orderParts.data} />}
        {costs.data?.order_id === order.id ? (
          <Card size="sm">
            <CardContent>
              <OrderCosts costs={costs.data} onChanged={reload} />
            </CardContent>
          </Card>
        ) : (
          costs.error && (
            <Card size="sm">
              <CardContent className="flex flex-col gap-2" aria-label="Cost">
                <h2 className="text-sm font-medium">Cost and margin</h2>
                <p role="alert" className="text-[13px] text-destructive">
                  The order's cost could not be read: {costs.error.message}
                </p>
                <Button size="sm" variant="outline" className="self-start" onClick={() => costs.refresh()}>
                  Try again
                </Button>
              </CardContent>
            </Card>
          )
        )}

        {!isCart(order) && (
          <Card size="sm">
            <CardContent>
              <div className="flex flex-col gap-4" id={CUSTOMER_CONTACT_ANCHOR}>
                <CustomerLink
                  key={`link-${order.id}`}
                  orderId={order.id}
                  onChanged={() => {
                    setLinkVersion((v) => v + 1)
                    reload()
                  }}
                />
                <CustomerMail key={`mail-${order.id}`} orderId={order.id} version={linkVersion} />
              </div>
            </CardContent>
          </Card>
        )}

        <OrderMessages key={order.id} orderId={order.id} />

        <OrderFlowRuns orderId={order.id} />

        <section className="flex flex-col gap-1" aria-label="Audit line">
          <h2 className="text-sm font-medium">History</h2>
          {events.data && events.data.length > 0 ? (
            <ol className="flex flex-col gap-0.5 text-[13px] text-muted-foreground">
              {[...events.data].reverse().map((e) => (
                <li key={e.id}>
                  <span className="text-foreground">{e.kind}</span>
                  {typeof e.detail.to === 'string' ? ` → ${e.detail.to}` : ''} · {timeAgo(e.at)} · {e.by.kind === 'agent' ? (e.by.principal ?? 'agent') : e.by.kind === 'provider' ? `${providerLabel((e.by.principal ?? '').replace(/^payment:/, ''))} (provider)` : e.by.kind === 'customer' ? 'customer' : e.by.kind === 'visitor' ? 'storefront visitor' : 'browser'}
                  {/* #4252 (§7.4): what a flow did, under which run. */}
                  {e.by.run_id && (
                    <>
                      {' · '}
                      <Link to={flowRunPath(e.by.run_id)} className="text-primary hover:underline">
                        flow run
                      </Link>
                    </>
                  )}
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-[13px] text-muted-foreground">Nothing yet.</p>
          )}
        </section>
      </div>
      {adds && <AddItemDialog open={adding} orderId={order.id} mode={adds} order={order} onAdded={reload} onClose={() => setAdding(false)} />}
      {current && (
        <ItemDrawer
          key={current.id}
          detail={detail}
          item={current}
          parts={orderParts.data?.order_id === order.id ? (orderParts.data.items.find((i) => i.item_id === current.id)?.parts ?? []) : undefined}
          slices={slices}
          unfulfilAllowed={unfulfilAllowed}
          section={section?.item === current.id ? section.at : null}
          sliceAsked={section?.item === current.id && section.at === 'slice' ? section.n : 0}
          // Once its dialog opened, a slice request is the quote's section only (#5797 review); only
          // this item's (#5832). The item match is defensive: the drawer is keyed by its item and
          // calls this from its own dialog, so no sequence in the UI today makes a call for
          // another item's request.
          onSliceOpened={() => setSection((was) => (was?.item === current.id && was.at === 'slice' ? { ...was, at: 'quote' } : was))}
          onClose={() => {
            setSection(null)
            setOpenItem(null)
          }}
          onChanged={reload}
        />
      )}
    </div>
  )
}

function ItemDrawer({
  detail,
  item,
  parts,
  slices,
  unfulfilAllowed,
  section = null,
  sliceAsked = 0,
  onSliceOpened,
  onClose,
  onChanged,
}: {
  detail: OrderDetail
  item: OrderItemDetail
  /** #5543 — the item's parts per unit; undefined until read. */
  parts: ItemPartRow[] | undefined
  slices: Pick<ReturnType<typeof useSliceQuotes>, 'runs' | 'start' | 'render' | 'dismiss'>
  /** #4953 — `orders_allow_unfulfil`. */
  unfulfilAllowed: boolean
  /** #4955 — the section a row's ⋯ action opened the drawer at: scrolled into view. */
  section?: ItemSection | null
  /** #4673 — each row Quote from a slice… of this item, counted: a new count opens the slice dialog. */
  sliceAsked?: number
  onSliceOpened?: () => void
  onClose: () => void
  onChanged: () => void
}) {
  const { order } = detail
  // The item's own price decides past `quoted` (#5349): one added after acceptance is quoted here.
  // It gates only the quantity and a custom item's price, which stay pinned once a quote is accepted.
  const editable = itemOpen(order, item.quotes)
  // #5350: an item revised after acceptance takes a quote of its new design, and that quote's acceptance.
  // The design and filament edits follow it (#5582): the quote's filaments here, revisions in `RevisionsPanel` (`reviseMode`).
  const quotable = priceOpen(order, item, item.quotes)
  const settled = item.status === 'fulfilled' || item.status === 'cancelled'
  // #9091: an accepted item takes a slice quote of other slicer settings, and its acceptance.
  const settingsRequote = !quotable && settingsRequoteOpen(order, item, item.quotes, item.fulfilments)
  const [error, setError] = useState<string | null>(null)
  const [unfulfilling, setUnfulfilling] = useState(false)
  const unfulfilBlocked = unfulfilAllowed ? unfulfilBlock(order, detail.shipments, item) : UNFULFIL_OFF
  const custom = item.kind === 'custom'
  // The order read lists test prints too (#5280); only production attempts make the item.
  const production = item.fulfilments.filter((f) => f.purpose === 'production')
  const itemProject = detail.projects?.find((p) => p.item_id === item.id)
  const unit = unitPrice(item)
  const unitText = unit ? toMajor(unit.minor, order.minor_exponent) : ''
  const [quantity, setQuantity] = useState(String(item.quantity))
  const [title, setTitle] = useState(item.title)
  const [sku, setSku] = useState(item.sku ?? '')
  const [notes, setNotes] = useState(item.notes)
  const [typedPrice, setTypedPrice] = useState(unitText)
  const [printing, setPrinting] = useState(item.requires_printing)
  // The chosen section's wrapper, set when it attaches (the drawer's content mounts in a portal,
  // after this component's own effects run), and scrolled to; another section's attaches in its
  // place, so a second ⋯ section for this item scrolls again.
  const [target, setTarget] = useState<HTMLDivElement | null>(null)
  // Quote from a slice… (#4673) opens the quote's section with its dialog.
  const sectionRef = (name: ItemSection) => (name === section || (name === 'quote' && section === 'slice') ? setTarget : undefined)
  useEffect(() => {
    target?.scrollIntoView?.({ block: 'start' })
  }, [target])
  useEffect(() => {
    setQuantity(String(item.quantity))
    setTitle(item.title)
    setSku(item.sku ?? '')
    setNotes(item.notes)
    setTypedPrice(unitText)
    setPrinting(item.requires_printing)
  }, [item.quantity, item.title, item.sku, item.notes, unitText, item.requires_printing])
  const price = itemPrice(item)
  const changed =
    quantity !== String(item.quantity) ||
    title !== item.title ||
    sku !== (item.sku ?? '') ||
    notes !== item.notes ||
    (custom && (typedPrice !== unitText || printing !== item.requires_printing))

  /** Only the fields that changed: a quantity or price sent again would reprice the item. */
  function patch(): OrderItemPatch | string {
    const count = parseQuantity(quantity)
    if (count === null) return QUANTITY_HINT
    const body: OrderItemPatch = {}
    if (count !== item.quantity) body.quantity = count
    if (title.trim() !== item.title) body.title = title.trim()
    if (sku.trim() !== (item.sku ?? '')) body.sku = sku.trim() || null
    if (notes !== item.notes) body.notes = notes
    if (custom) {
      if (typedPrice !== unitText) {
        const minor = parseUnitPrice(typedPrice, order.minor_exponent)
        if (minor === null) return UNIT_PRICE_HINT
        body.unit_price_minor = minor
      }
      if (printing !== item.requires_printing) body.requires_printing = printing
    }
    return body
  }

  async function run(action: () => Promise<unknown>, close = false) {
    setError(null)
    try {
      await action()
      onChanged()
      if (close) onClose()
    } catch (err) {
      setError(refusalText(err))
    }
  }

  return (
    <RecordDrawer
      title={item.title}
      onClose={onClose}
      actions={
        <>
          <ItemStatusBadge status={item.status} />
          {item.reference ? (
            <span className="text-xs text-muted-foreground">
              {item.reference.slug} @ {item.reference.commit.slice(0, 7)}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">Custom item{item.requires_printing ? ', requires printing' : ''}</span>
          )}
          {item.output_id && item.reference && (
            <Link to={`/m/${item.reference.slug}/history`} className="ml-auto text-xs text-primary underline-offset-4 hover:underline">
              From an output
            </Link>
          )}
        </>
      }
      footer={
        offersUnfulfil(order, item) ? (
          <>
            <Button variant="outline" disabled={unfulfilBlocked !== null} onClick={() => setUnfulfilling(true)}>
              Unfulfil…
            </Button>
            {unfulfilBlocked && (
              <p className="text-xs text-muted-foreground" data-testid="unfulfil-blocked">
                {unfulfilBlocked}
                {!unfulfilAllowed && (
                  <>
                    {' '}
                    <Link to={UNFULFIL_SETTING} className="text-primary underline-offset-4 hover:underline">
                      Open Settings
                    </Link>
                  </>
                )}
              </p>
            )}
            <UnfulfilDialog orderId={order.id} item={item} open={unfulfilling} onOpenChange={setUnfulfilling} onChanged={onChanged} />
          </>
        ) : item.status === 'cancelled' && !ENDED.has(order.status) ? (
          OPEN_FOR_EDITS.has(order.status) || TAKES_ITEMS.has(order.status) || item.quotes.some((q) => q.accepted) ? (
            <Button variant="outline" onClick={() => void run(() => api.reopenOrderItem(order.id, item.id))}>
              Reopen item
            </Button>
          ) : (
            // `item_not_priced`: a shipped order takes back a priced item only (#5349).
            <p className="text-xs text-muted-foreground" data-testid="reopen-unpriced">
              This item had no accepted price, so it can't come back into a shipped order.
            </p>
          )
        ) : (
          !settled &&
          !ENDED.has(order.status) && (
          <>
            {item.status === 'draft' ? (
              <Button variant="ghost" onClick={() => void run(() => api.deleteOrderItem(order.id, item.id), true)}>
                Delete item
              </Button>
            ) : (
              <Button variant="ghost" onClick={() => void run(() => api.cancelOrderItem(order.id, item.id))}>
                Cancel item
              </Button>
            )}
          </>
          )
        )
      }
    >
      <ItemPicture orderId={order.id} item={item} attachments={detail.attachments} size="lg" />
      {/* #8481: what the customer ordered: the render's page, and its plates. */}
      {item.output_id && (
        <div className="flex flex-col gap-1" data-testid="item-output">
          <Link to={editPath(item.output_id)} className="w-fit text-[13px] text-primary hover:underline">
            Open the ordered design
          </Link>
          <ArrangedPlates outputId={item.output_id} size="sm" />
        </div>
      )}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          const body = patch()
          if (typeof body === 'string') {
            setError(body)
            return
          }
          void run(() => api.updateOrderItem(order.id, item.id, body))
        }}
      >
        <div className="flex flex-col gap-1">
          <Label htmlFor="item-title">Title</Label>
          <Input id="item-title" className="w-56" disabled={settled || ENDED.has(order.status)} value={title} onChange={(e) => setTitle(e.target.value)} />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="item-quantity">Quantity</Label>
          <Input id="item-quantity" inputMode="numeric" className="w-20" disabled={!editable || settled} value={quantity} onChange={(e) => setQuantity(e.target.value)} />
        </div>
        {custom && (
          <div className="flex flex-col gap-1">
            <Label htmlFor="item-price">Price per unit ({order.currency})</Label>
            <Input id="item-price" inputMode="decimal" className="w-28" disabled={!editable || settled} value={typedPrice} onChange={(e) => setTypedPrice(e.target.value)} />
          </div>
        )}
        <div className="flex flex-col gap-1">
          <Label htmlFor="item-sku">SKU</Label>
          <Input id="item-sku" className="w-28" disabled={settled || ENDED.has(order.status)} value={sku} onChange={(e) => setSku(e.target.value)} />
        </div>
        <div className="flex w-full flex-col gap-1">
          <Label htmlFor="item-notes">Notes</Label>
          <Textarea id="item-notes" rows={2} disabled={settled || ENDED.has(order.status)} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        {custom && (
          <label className="flex items-center gap-2 text-[13px]">
            <Checkbox checked={printing} disabled={settled || ENDED.has(order.status)} onCheckedChange={(next) => setPrinting(next === true)} />
            Requires printing
          </label>
        )}
        <Button type="submit" size="sm" variant="outline" disabled={settled || ENDED.has(order.status) || !changed}>
          Save item
        </Button>
      </form>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-[13px]">
        <dt className="text-muted-foreground">Price</dt>
        <dd className="sb-num">
          {price === null ? 'Not priced' : formatMoney(price.amount, order.currency, order.minor_exponent)}
          {price && !price.accepted && <span className="ml-1 text-xs text-muted-foreground">(not accepted)</span>}
        </dd>
        {item.reference && (
          <>
            <dt className="text-muted-foreground">Inputs</dt>
            <dd className="break-all font-mono text-xs">{JSON.stringify((item.reference.inputs as { params?: unknown }).params ?? {})}</dd>
          </>
        )}
        {item.colours.length > 0 && (
          <>
            <dt className="text-muted-foreground">Colours</dt>
            <dd className="flex flex-wrap gap-1">
              {item.colours.map((c) => (
                <span key={c.slot} className="inline-flex items-center gap-1 text-xs">
                  <span aria-hidden="true" className="inline-block size-3 rounded-sm border" style={{ background: c.colour }} />
                  {c.colour}
                </span>
              ))}
            </dd>
          </>
        )}
      </dl>
      <CustomerModels detail={detail} itemId={item.id} onChanged={onChanged} />
      <RevisionsPanel order={order} item={item} attachments={detail.attachments.filter((a) => a.item_id === item.id)} onChanged={onChanged} />
      {parts && <ItemPartsEditor orderId={order.id} item={item} rows={parts} editable={!ENDED.has(order.status) && item.status !== 'fulfilled'} onChanged={onChanged} />}
      {/* A visitor's cart (#5282) has no price or print section, so no menu action opens one. */}
      {!isCart(order) && (
      <div id="item-section-quote" data-testid="item-section-quote" ref={sectionRef('quote')}>
      {custom ? (
        // #4954 — a custom item's price is the field above: nothing is recorded here. A price
        // left `quoted` (added after acceptance, or by the agent) is accepted here, unless the order is on hold (#5541).
        <QuoteEditor orderId={order.id} itemId={item.id} currency={order.currency} exponent={order.minor_exponent} quotes={item.quotes} editable={false} acceptPending={editable && !settled && !order.on_hold} onChanged={onChanged} storefront={order.source === 'storefront'} />
      ) : (
        <QuoteEditor orderId={order.id} itemId={item.id} currency={order.currency} exponent={order.minor_exponent} quotes={item.quotes} editable={quotable && !settled} settingsRequote={settingsRequote} onChanged={onChanged} item={item} parts={(parts ?? []).map((p) => `${p.part_id}:${p.per_unit}`).join(',')} slice={{ run: slices.runs.get(item.id), start: (body) => slices.start(item.id, body, item.quotes.map((q) => q.id)), render: () => slices.render(item.id, item.quotes.map((q) => q.id)), dismiss: () => slices.dismiss(item.id) }} startSlicing={sliceAsked} onSliceOpened={onSliceOpened} storefront={order.source === 'storefront'} />
      )}
      </div>
      )}
      {itemProject && <BambuddyProject projectId={itemProject.project_id} label="The item's Bambuddy project" />}
      {!isCart(order) && (
        <div id="item-section-print" data-testid="item-section-print" ref={sectionRef('print')}>
          <PrintItem order={order} item={item} onChanged={onChanged} renderFirst={{ run: slices.runs.get(item.id), start: () => slices.render(item.id, item.quotes.map((q) => q.id)) }} requote={settingsRequote ? (body) => slices.start(item.id, body, item.quotes.map((q) => q.id)) : undefined} />
        </div>
      )}
      <div id="item-section-fulfil" data-testid="item-section-fulfil" ref={sectionRef('fulfil')}>
      <FulfilmentForm orderId={order.id} itemId={item.id} quantity={item.quantity} attempts={production} enabled={IN_PRODUCTION.has(order.status) && !order.on_hold && !settled} onChanged={onChanged} markDone={custom && !item.requires_printing} />
      </div>
      <OrderAttachments
        orderId={order.id}
        itemId={item.id}
        attachments={detail.attachments.filter((a) => a.item_id === item.id && !a.revision_id)}
        deliveredId={item.delivered_attachment_id ?? null}
        attempts={production}
        onChanged={onChanged}
      />
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
    </RecordDrawer>
  )
}
