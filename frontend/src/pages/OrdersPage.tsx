import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon, Loader2Icon } from 'lucide-react'
import { api } from '../api/client'
import type { OrderRow, OrderStatus } from '../api/types'
import { CustomerPicker } from '../components/orders/CustomerPicker'
import { NEW_CUSTOMER, useCustomerPicker } from '../components/orders/useCustomerPicker'
import { NEXT_SORT, sortByMargin, type MarginSort } from '../components/orders/marginSort'
import { marginTint } from '../components/orders/OrderCosts'
import { OrderStatusBadge } from '../components/orders/OrderStatusBadge'
import { OrdersTabs } from '../components/orders/OrdersTabs'
import { refusalText } from '../components/orders/refusal'
import { DataTable, type Column } from '../components/records/DataTable'
import { fixed, withCurrent } from '../components/search/fields'
import { ListSearch } from '../components/search/ListSearch'
import type { QueryField } from '../components/search/QueryBox'
import { TimeRangePicker } from '../components/search/TimeRangePicker'
import { useQueryText } from '../components/search/useQueryText'
import { statusLabel } from '../components/prints/status'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { dueAt, formatDueDate, timeAgo } from '../lib/format'
import { formatMoney } from '../lib/money'
import { DEFAULT_ORDERS_QUERY, type FLAGS, isOrdersFiltered, isReportFiltered, LOSS_OR_THIN, parseOrdersQuery, REPORT_KEYS, statusesOf, toOrdersParams, type OrdersQuery } from '../lib/ordersQuery'
import { readQueryText, writeQueryText } from '../lib/queryTokens'
import { applyView, endedSince, HIDE_DAYS, ORDER_VIEWS, readOrdersMemory, storeOrdersMemory, viewOf } from '../lib/orderViews'
import { useAsync } from '../lib/useAsync'
import { inventoryPaths, PART_KINDS, PARTS_KIND } from '../lib/inventoryLinks'
import { inventoryApi, type Item } from './inventory/api'

const PAGE = 50
const STATUSES: OrderStatus[] = ['draft', 'quoted', 'accepted', 'in_production', 'ready', 'shipped', 'closed', 'cancelled']
/** #5282: where an order was made. A storefront order is a cart until it is submitted. */
const SOURCES = [
  { value: 'back_office', label: 'Back office' },
  { value: 'storefront', label: 'Storefront' },
]
/**
 * The yes-or-no filters as `is:` values: an order that owes money (#6334), the storefront's
 * unsubmitted carts (#5282), and a customer's own models and things to buy (#6133, spec
 * 2026-11-13 §11).
 */
const IS_VALUES: { value: (typeof FLAGS)[number]; label: string }[] = [
  { value: 'owing', label: 'Owes money' },
  { value: 'unsubmitted', label: 'Unsubmitted carts' },
  { value: 'own_model', label: 'Own model' },
  { value: 'purchase_pending', label: 'Purchase pending' },
  { value: 'import_stuck', label: 'Import stuck' },
]
/** The query box's keys. Free text is the API's `q`; the time range is `from` and `to`. */
const KEYS = new Set(['status', 'customer', 'is', 'margin', 'source'])

/** The box's text for the list's filters: the statuses, customer, `is:` flags, margin and source, then the search. */
function ordersText(query: OrdersQuery): string {
  return writeQueryText(
    [
      ...statusesOf(query).map((s) => ['status', s] as const),
      ['customer', query.customer],
      ...IS_VALUES.filter((f) => query[f.value]).map((f) => ['is', f.value] as const),
      ['margin', query.margin],
      ['source', query.source],
    ],
    query.q,
  )
}

/**
 * The query the box's text means, on top of `base` (the range, `old` and a profit report
 * row's filters stay). A value the key does not know filters nothing: it is being typed.
 * Statuses keep the list's order, so a view's statuses read as that view.
 */
function queryFromText(text: string, base: OrdersQuery, customerIds: ReadonlySet<string>): OrdersQuery {
  const { values, free } = readQueryText(text, KEYS)
  const of = (key: string) => values.get(key) ?? []
  const typed = new Set(of('status'))
  const is = new Set(of('is'))
  const source = of('source').at(-1) ?? ''
  const customer = of('customer').at(-1) ?? ''
  return {
    ...base,
    q: free,
    status: STATUSES.filter((s) => typed.has(s)).join(','),
    customer: customer === base.customer || customerIds.has(customer) ? customer : '',
    margin: of('margin').includes(LOSS_OR_THIN) ? LOSS_OR_THIN : '',
    source: SOURCES.some((s) => s.value === source) ? source : '',
    ...Object.fromEntries(IS_VALUES.map((f) => [f.value, is.has(f.value)])),
  }
}

/**
 * #5327 (job cost spec §6.2): the margin as a percent, the money in the tooltip; `≈` when a
 * part is estimated, "—" with no charged figure. A job charged nothing shows its money.
 */
function MarginCell({ order }: { order: OrderRow }) {
  if (order.margin_minor == null) return <span className="text-muted-foreground">—</span>
  const money = formatMoney(order.margin_minor, order.currency, order.minor_exponent)
  const approx = order.margin_estimated ? '≈ ' : ''
  const incomplete = order.margin_state === 'unknown' ? ' Some costs are unknown.' : ''
  return (
    <span title={`Margin ${approx}${money}.${incomplete}`} data-testid="order-margin">
      {approx}
      {order.margin_percent != null ? `${order.margin_percent}%` : money}
      {order.margin_state === 'unknown' && <span className="ml-1 text-warn">(incomplete)</span>}
    </span>
  )
}

/** #5329 — the profit report row's filters, in words. */
function reportFilterText(query: OrdersQuery): string {
  const parts: string[] = []
  if (query.product === 'custom') parts.push('custom items with no SKU')
  else if (query.product.startsWith('sku:')) parts.push(`SKU ${query.product.slice(4)}`)
  else if (query.product.startsWith('model:')) parts.push(`model ${query.product.slice(6)}`)
  else if (query.product) parts.push(query.product)
  // The `total` row has no product: its link lists every order in the currency (#5546).
  else parts.push('every order')
  if (query.accepted_from || query.accepted_to) {
    // The report's bounds are the browser's local midnights (#5546): its days are local ones.
    const from = query.accepted_from ? new Date(query.accepted_from).toLocaleDateString() : 'any time'
    const to = query.accepted_to ? new Date(Date.parse(query.accepted_to) - 1).toLocaleDateString() : 'now'
    parts.push(`accepted ${from} to ${to}`)
  }
  if (query.currency) parts.push(`in ${query.currency}`)
  return parts.join(', ')
}

/** #5543, job cost spec §11: the parts (the items under `PART_KINDS`, #7067, R-P2-39) at or below their low-stock level, each linked to its page. */
function LowStock({ items }: { items: Item[] }) {
  if (items.length === 0) return null
  return (
    <p role="status" data-testid="low-stock" className="rounded-md border border-warn/40 p-2 text-[13px] text-warn">
      Low stock:{' '}
      {items.map((item, at) => (
        <span key={item.id}>
          {at > 0 && ', '}
          <Link to={inventoryPaths.item(item.id)} className="underline-offset-4 hover:underline">
            {item.name}
          </Link>{' '}
          ({item.on_hand} {item.uom})
        </span>
      ))}
      .{' '}
      <Link to={`${inventoryPaths.kind(PARTS_KIND)}&low=true`} className="underline underline-offset-4">
        Inventory
      </Link>
    </p>
  )
}

/**
 * The query this browser remembers: the URL's, less the search; null for a profit report
 * row's query, which is a visit of its own and never replaces the remembered view.
 */
function remembered(query: OrdersQuery): string | null {
  if (isReportFiltered(query)) return null
  const params = toOrdersParams(query)
  params.delete('q')
  return params.toString()
}

/**
 * #6334 — the views above the list, one row that scrolls sideways on a phone, and under
 * them what the view lists and the closed orders it hides after N days.
 */
function OrderViews({ query, hideDays, onChange, onHideDays }: { query: OrdersQuery; hideDays: number; onChange: (next: OrdersQuery) => void; onHideDays: (days: number) => void }) {
  const active = viewOf(query)
  return (
    <div className="flex flex-col gap-2">
      <nav aria-label="Order views" className="-mx-4 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:px-0">
        <ul className="flex w-max gap-1 border-b border-border sm:w-full">
          {ORDER_VIEWS.map((view) => {
            const on = active?.key === view.key
            return (
              <li key={view.key}>
                <button
                  type="button"
                  aria-pressed={on}
                  data-testid={`order-view-${view.key}`}
                  onClick={() => onChange(applyView(query, view))}
                  className={`-mb-px border-b-2 px-3 py-2 text-[13px] whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-ring ${on ? 'border-primary font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
                >
                  {view.label}
                </button>
              </li>
            )
          })}
        </ul>
      </nav>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted-foreground" data-testid="order-view-rule">
        <span>{active ? active.rule : 'Your own filters.'}</span>
        {isReportFiltered(query) ? null : query.old ? (
          <span className="flex items-center gap-1">
            Showing closed and cancelled orders of any age.
            <Button variant="link" size="sm" className="h-auto p-0 text-[12px]" onClick={() => onChange({ ...query, old: false })}>
              Hide the old ones
            </Button>
          </span>
        ) : (
          <span className="flex flex-wrap items-center gap-1" data-testid="orders-hidden-note">
            Closed and cancelled orders older than
            <Select value={String(hideDays)} onValueChange={(days) => onHideDays(Number(days))}>
              <SelectTrigger size="sm" aria-label="Hide closed orders after" className="h-6 px-1.5 text-[12px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" align="start">
                {HIDE_DAYS.map((days) => (
                  <SelectItem key={days} value={String(days)}>
                    {days} days
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            are hidden.
            <Button variant="link" size="sm" className="h-auto p-0 text-[12px]" onClick={() => onChange({ ...query, old: true })}>
              Show them
            </Button>
          </span>
        )}
      </div>
    </div>
  )
}

/** `/orders` (spec 2026-10-18 §9): the list with its filters, newest first, paged by cursor. */
export function OrdersPage() {
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  // #6334: what this browser remembers. A visit with no query opens the remembered view.
  const [memory, setMemory] = useState(readOrdersMemory)
  const [restore, setRestore] = useState(() => (params.size === 0 && memory.remember && memory.query ? memory.query : null))
  const shown = restore !== null && params.size === 0 ? new URLSearchParams(restore) : params
  useEffect(() => {
    if (restore === null) return
    setRestore(null)
    if (params.size === 0) setParams(new URLSearchParams(restore), { replace: true })
  }, [restore, params, setParams])
  const urlQuery = parseOrdersQuery(shown)
  // A profit report row's orders are its accepted ones over a period, mostly closed long
  // ago: its link lists them all, so the N-day rule does not apply to it.
  const query: OrdersQuery = { ...urlQuery, ended_since: urlQuery.old || isReportFiltered(urlQuery) ? '' : endedSince(memory.hideDays) }
  const key = `${toOrdersParams(query).toString()}#${query.ended_since}`
  // Null on a profit report row's link (`remembered`), so the effect stores nothing.
  const keep = memory.remember ? remembered(query) : null
  useEffect(() => {
    if (keep !== null && restore === null) setMemory(storeOrdersMemory({ query: keep }))
  }, [keep, restore])
  const customers = useAsync(() => api.customers({ includeArchived: true, limit: 500 }), [])
  const list = useAsync(() => api.orders(query, { limit: PAGE }), [key], ['orders'])
  // #5543: a fulfilment takes parts out of stock, so the low parts are read again on an order's change.
  // R-P2-39: the parts an order uses are the items under `PART_KINDS`. The list takes one kind, so one read per kind.
  const lowItems = useAsync(
    () => Promise.all(PART_KINDS.map((kind) => inventoryApi.items({ kind, low: true }))).then((lists) => lists.flat().sort((a, b) => a.name.localeCompare(b.name))),
    [],
    ['orders'],
  )
  const [older, setOlder] = useState<{ key: string; items: OrderRow[]; cursor: string | null } | null>(null)
  const [sort, setSort] = useState<MarginSort>('none')
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreFailed, setMoreFailed] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const picker = useCustomerPicker(customers.data)
  const [newNotes, setNewNotes] = useState('')
  const [newDue, setNewDue] = useState('')
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  // A customer was made in the dialog now open.
  const madeCustomer = useRef(false)

  const onChange = useCallback(
    (next: OrdersQuery, options?: { typing?: boolean }) => setParams(toOrdersParams({ ...next, ended_since: '' }), { replace: options?.typing === true }),
    [setParams],
  )
  const box = useQueryText(toOrdersParams(urlQuery).toString(), ordersText(urlQuery))
  /** A change made outside the box (a view, Show all, Clear filters, the report's link): the box shows it. */
  const setQuery = (next: OrdersQuery) => {
    box.reset()
    onChange(next)
  }
  function onText(text: string, { typing }: { typing: boolean }) {
    const next = queryFromText(text, urlQuery, new Set((customers.data ?? []).map((c) => c.id)))
    box.typed(text, toOrdersParams(next).toString())
    onChange(next, { typing })
  }
  // Memoized: the box re-reads an open list when its fields change identity.
  const fields = useMemo<QueryField[]>(
    () => [
      { key: 'status', label: 'Status', values: fixed(STATUSES.map((s) => ({ value: s, label: statusLabel(s) }))) },
      {
        key: 'customer',
        label: 'Customer',
        values: fixed(withCurrent((customers.data ?? []).map((c) => ({ value: c.id, label: c.display_name })), urlQuery.customer)),
      },
      { key: 'is', label: 'Is', values: fixed(IS_VALUES) },
      { key: 'margin', label: 'Margin', values: fixed([{ value: LOSS_OR_THIN, label: 'Loss or thin' }]) },
      { key: 'source', label: 'Source', values: fixed(SOURCES) },
    ],
    [customers.data, urlQuery.customer],
  )
  const held = older?.key === key ? older : null
  const base = list.data?.items ?? []
  // Sorting by margin orders the rows loaded so far; "Load more" adds the next page.
  const rows = sortByMargin([...base, ...(held?.items ?? []).filter((o) => !base.some((b) => b.id === o.id))], sort)
  const cursor = held ? held.cursor : (list.data?.next_cursor ?? null)
  const names = new Map((customers.data ?? []).map((c) => [c.id, c.display_name]))

  function loadMore() {
    if (!cursor) return
    setLoadingMore(true)
    setMoreFailed(null)
    const before = held
    api.orders(query, { cursor, limit: PAGE }).then(
      (page) => {
        setOlder({ key, items: [...(before?.items ?? []), ...page.items], cursor: page.next_cursor })
        setLoadingMore(false)
      },
      () => {
        setLoadingMore(false)
        setMoreFailed(key)
      },
    )
  }

  function closeCreate() {
    setCreating(false)
    // The list's names and Customer filter read `customers`: take in a customer made in
    // the dialog once it closes, never under it (the picker already offers the new one).
    if (madeCustomer.current) {
      madeCustomer.current = false
      customers.reload()
    }
  }

  async function create() {
    setCreateBusy(true)
    setCreateError(null)
    try {
      // A customer made here stays picked when the order then fails, so a retry reuses it.
      const making = picker.value === NEW_CUSTOMER
      const customerId = await picker.resolve()
      if (making) madeCustomer.current = true
      const order = await api.createOrder({ customer_id: customerId, notes: newNotes, due_at: newDue ? dueAt(newDue) : null })
      closeCreate()
      void navigate(`/orders/${order.id}`)
    } catch (err) {
      setCreateError(refusalText(err))
    } finally {
      setCreateBusy(false)
    }
  }

  const SortIcon = sort === 'ascending' ? ArrowUpIcon : sort === 'descending' ? ArrowDownIcon : ArrowUpDownIcon
  const columns: Column<OrderRow>[] = [
    {
      key: 'number',
      header: 'Order',
      className: 'whitespace-nowrap',
      cell: (order) => (
        <Link to={`/orders/${order.id}`} className="font-medium text-foreground underline-offset-4 hover:underline">
          {order.number ?? 'Cart'}
        </Link>
      ),
    },
    {
      key: 'customer',
      header: 'Customer',
      className: 'break-words',
      // #5282: a storefront cart has no customer until it is submitted.
      cell: (order) => (order.customer_id ? (names.get(order.customer_id) ?? order.customer_id) : <span className="text-muted-foreground">Visitor</span>),
    },
    { key: 'status', header: 'Status', cell: (order) => <OrderStatusBadge status={order.status} onHold={order.on_hold} /> },
    { key: 'created', header: 'Made', className: 'whitespace-nowrap text-muted-foreground', cell: (order) => timeAgo(order.submitted_at ?? order.created_at) },
    { key: 'due', header: 'Due', className: 'whitespace-nowrap text-muted-foreground', cell: (order) => (order.due_at ? formatDueDate(order.due_at) : '') },
    {
      key: 'margin',
      header: (
        <button type="button" className="inline-flex items-center gap-1 hover:text-foreground" onClick={() => setSort(NEXT_SORT[sort])}>
          Margin
          <SortIcon className="size-3" aria-hidden />
        </button>
      ),
      sort,
      className: 'whitespace-nowrap text-right tabular-nums',
      headerClassName: 'text-right',
      cell: (order) => <MarginCell order={order} />,
    },
  ]

  return (
    <div className="h-full overflow-y-auto" data-testid="orders-page">
      <div className="mx-auto flex max-w-page flex-col gap-4 px-4 py-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-xl font-semibold tracking-tight">Orders</h1>
            <OrdersTabs />
          </div>
          <Button
            onClick={() => {
              // Each New order starts empty: a cancelled attempt's choices do not carry over.
              picker.reset()
              setNewDue('')
              setNewNotes('')
              setCreateError(null)
              setCreating(true)
            }}
          >
            New order
          </Button>
        </div>
        <LowStock items={lowItems.data ?? []} />
        <OrderViews
          query={query}
          hideDays={memory.hideDays}
          onChange={setQuery}
          onHideDays={(hideDays) => setMemory(storeOrdersMemory({ hideDays }))}
        />
        <ListSearch
          label="Order filters"
          boxLabel="Search orders"
          value={box.text}
          fields={fields}
          onChange={onText}
          filtered={isOrdersFiltered(urlQuery)}
          onClear={() => setQuery(DEFAULT_ORDERS_QUERY)}
        >
          <TimeRangePicker
            anyTime
            value={{ from: query.from, to: query.to }}
            onChange={(range) => {
              const next = { ...urlQuery, ...range }
              box.keep(toOrdersParams(next).toString())
              onChange(next)
            }}
          />
          {viewOf(query)?.key !== 'all' && (
            <Button variant="ghost" size="sm" onClick={() => setQuery({ ...DEFAULT_ORDERS_QUERY, old: query.old })}>
              Show all
            </Button>
          )}
          <label className="ml-auto flex items-center gap-2 text-[12px] text-muted-foreground">
            <Switch
              size="sm"
              checked={memory.remember}
              onCheckedChange={(remember) => setMemory(storeOrdersMemory({ remember, query: remember ? (remembered(query) ?? memory.query) : '' }))}
            />
            Remember my view
          </label>
        </ListSearch>
        {isReportFiltered(query) && (
          <div role="status" data-testid="orders-report-filter" className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-[13px]">
            <span>The orders behind a profit report row: {reportFilterText(query)}.</span>
            <Button variant="link" size="sm" className="h-auto p-0" onClick={() => setQuery({ ...query, ...Object.fromEntries(REPORT_KEYS.map((k) => [k, ''])) })}>
              Show every order
            </Button>
          </div>
        )}
        {list.error ? (
          <p role="alert" className="text-[13px] text-warn">
            Could not load orders: {list.error.message}
          </p>
        ) : list.loading ? (
          <div role="status" aria-label="Loading orders" className="flex flex-col gap-2">
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : (
          <DataTable
            label="Orders"
            columns={columns}
            rows={rows}
            rowKey={(o) => o.id}
            rowTestId={(o) => `order-row-${o.id}`}
            rowClassName={(o) => marginTint(o.margin_state)}
            // #5515: a margin filter reads a bounded number of orders a request, so a page
            // can be empty while older orders are still to search.
            empty={cursor ? 'No matches yet. Load more to search older orders.' : 'No orders match.'}
          />
        )}
        {moreFailed === key && (
          <p role="alert" className="text-[13px] text-warn">
            Could not load more. Try again.
          </p>
        )}
        {cursor && (
          <div className="flex justify-center">
            <Button variant="outline" onClick={loadMore} disabled={loadingMore}>
              {loadingMore && <Loader2Icon className="animate-spin" />}
              Load more
            </Button>
          </div>
        )}
      </div>
      <Dialog open={creating} onOpenChange={(open) => !open && !createBusy && closeCreate()}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>New order</DialogTitle>
          </DialogHeader>
          <CustomerPicker picker={picker} id="new-order-customer" label="Customer for the new order" loading={customers.loading} disabled={createBusy} />
          <div className="flex flex-col gap-1">
            <Label htmlFor="new-order-due">Due</Label>
            <Input id="new-order-due" type="date" className="w-40" disabled={createBusy} value={newDue} onChange={(e) => setNewDue(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="new-order-notes">Notes</Label>
            <Textarea id="new-order-notes" rows={2} disabled={createBusy} value={newNotes} onChange={(e) => setNewNotes(e.target.value)} />
          </div>
          {createError && (
            <p role="alert" className="text-[13px] text-warn">
              {createError}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={createBusy} onClick={closeCreate}>
              Cancel
            </Button>
            <Button disabled={createBusy} onClick={() => void create()}>
              {createBusy && <Loader2Icon className="animate-spin" />}
              Create order
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
