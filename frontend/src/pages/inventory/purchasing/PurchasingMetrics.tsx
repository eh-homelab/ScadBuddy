import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router'
import { ApiError } from '../../../api/client'
import { getPurchasingMetrics, type PurchasingMetrics as Metrics } from '../../../api/purchasing'
import { LineChart } from '../../../components/filament/charts/LineChart'
import { tickDecimal } from '../../../components/filament/charts/scale'
import { EntityLink } from '../../../components/filament/EntityLink'
import { dayText } from '../../../components/filament/forecastText'
import { TD, TH } from '../../../components/filament/formClasses'
import { metricsRange, RANGES, rangeDays, type MetricsRange } from '../../../components/filament/metricsQuery'
import { Money } from '../../../components/inventory/purchasing/Money'
import { useMoney } from '../../../components/inventory/purchasing/useMoney'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { addDecimals } from '../../../lib/decimal'
import { filamentLinks } from '../../../lib/filamentLinks'
import { inventoryPaths } from '../../../lib/inventoryLinks'
import { inventoryApi } from '../api'

const DEFAULT_RANGE: MetricsRange = '365d'
const message = (cause: unknown) => (cause instanceof ApiError ? cause.detail : 'The prices and spend could not be loaded. Try again.')
const priceDayText = (at: number) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
const priceDayTitle = (at: number) => dayText(new Date(at).toISOString().slice(0, 10))
const monthTitle = (month: string) => new Date(`${month}T00:00:00Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' })

function Section({ id, title, note, children }: { id: string; title: string; note: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="flex flex-col gap-3">
      <div>
        <h2 id={`${id}-title`} className="text-sm font-semibold tracking-tight">
          {title}
        </h2>
        <p className="text-[12px] text-muted-foreground">{note}</p>
      </div>
      {children}
    </section>
  )
}

/**
 * #6269, #9006 K3 — the purchasing metrics for every item at `/inventory/metrics/purchasing`:
 * each item's price at each supplier over time (per kg for filament, per unit for the rest), the
 * spend per supplier and month, and that spend by kind. The range is in the address (`range`).
 * Money stays in the currency it was paid in: nothing is converted.
 */
export function PurchasingMetrics() {
  const [params, setParams] = useSearchParams()
  const money = useMoney()
  const raw = params.get('range')
  const range: MetricsRange = RANGES.includes(raw as MetricsRange) ? (raw as MetricsRange) : DEFAULT_RANGE
  const [data, setData] = useState<Metrics | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Kind ids to names, archived kinds included; a failed read shows the ids.
  const [kindNames, setKindNames] = useState<ReadonlyMap<string, string>>(new Map())
  const dates = metricsRange({ range, bucket: 'month', dimension: 'material' })

  useEffect(() => {
    let live = true
    setData(null)
    setError(null)
    getPurchasingMetrics(metricsRange({ range, bucket: 'month', dimension: 'material' })).then(
      (found) => {
        if (!live) return
        setData(found)
        setError(null)
      },
      (cause) => live && setError(message(cause)),
    )
    return () => {
      live = false
    }
  }, [range])

  useEffect(() => {
    let live = true
    inventoryApi.kinds(true).then(
      (kinds) => live && setKindNames(new Map(kinds.map((kind) => [kind.id, kind.name]))),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [])

  const spend = useMemo(() => [...(data?.spend ?? [])].sort((a, b) => b.month.localeCompare(a.month) || a.supplier_name.localeCompare(b.supplier_name) || a.currency.localeCompare(b.currency)), [data])
  const totals = useMemo(() => {
    const sums = new Map<string, string>()
    for (const row of spend) sums.set(row.currency, sums.has(row.currency) ? addDecimals(sums.get(row.currency)!, row.total) : row.total)
    return [...sums.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [spend])
  const byKind = useMemo(() => {
    const sums = new Map<string, { kind: string; currency: string; total: string; lines: number }>()
    for (const row of data?.spend_by_kind ?? []) {
      const kind = row.kind_id == null ? 'No item' : (kindNames.get(row.kind_id) ?? row.kind_id)
      const key = `${kind}|${row.currency}`
      const had = sums.get(key)
      sums.set(key, had ? { ...had, total: addDecimals(had.total, row.total), lines: had.lines + row.lines } : { kind, currency: row.currency, total: row.total, lines: row.lines })
    }
    return [...sums.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.currency.localeCompare(b.currency))
  }, [data, kindNames])
  const until = Date.parse(`${dates.until}T00:00:00Z`)
  const span = `${dayText(dates.since)} to ${dayText(dates.until)}`
  const loading = !data && !error && <p className="text-[13px] text-muted-foreground">Loading…</p>

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-center gap-2 text-[13px]">
        <span className="text-muted-foreground">Range</span>
        <Select value={range} onValueChange={(next) => setParams(next === DEFAULT_RANGE ? {} : { range: next }, { replace: true })}>
          <SelectTrigger size="sm" aria-label="Range" className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {RANGES.map((one) => (
              <SelectItem key={one} value={one}>
                Last {rangeDays(one)} days
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}

      <Section id="purchasing-prices" title="Prices" note={`The price of each item at each supplier, ${span}: per kg for filament, per unit for the rest, in the currency it was paid in.`}>
        {data &&
          (data.prices.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No prices were recorded in this range.</p>
          ) : (
            <ul aria-label="Prices over time" className="grid grid-cols-[repeat(auto-fill,minmax(min(22rem,100%),1fr))] gap-x-8 gap-y-5">
              {data.prices.map((series) => {
                const kg = series.type_id !== null
                const value = (point: (typeof series.points)[number]) => (kg ? (point.price_per_kg ?? point.price_per_unit) : point.price_per_unit)
                const rounded = (point: (typeof series.points)[number]) => (kg && point.price_per_kg != null ? point.price_per_kg_rounded : point.price_per_unit_rounded)
                const unit = kg ? '/kg' : series.pack_uom === 'each' ? ' each' : ` per ${series.pack_uom}`
                const first = series.points[0]!
                const last = series.points[series.points.length - 1]!
                const label = series.type_label ?? series.item_name
                const name = `${label} at ${series.supplier_name}`
                return (
                  <li key={`${series.item_id}|${series.supplier_id}|${series.currency}|${series.pack_uom}`} className="flex min-w-0 flex-col gap-1">
                    <div className="flex items-baseline justify-between gap-3 text-[13px]">
                      <span className="min-w-0 truncate" title={name}>
                        <EntityLink to={series.type_id ? filamentLinks.type(series.type_id) : inventoryPaths.item(series.item_id)}>{label}</EntityLink>
                        <span className="block truncate text-[12px] text-muted-foreground">
                          <EntityLink to={inventoryPaths.supplier(series.supplier_id)}>{series.supplier_name}</EntityLink>
                        </span>
                      </span>
                      <span className="shrink-0 font-medium tabular-nums">
                        <Money text={money.format(value(last), series.currency)} exact={money.exact(value(last), series.currency)} rounded={rounded(last)} />
                        {unit}
                      </span>
                    </div>
                    <LineChart
                      points={series.points.map((point) => ({ at: Date.parse(`${point.on_date}T00:00:00Z`), value: Number(value(point)), text: `${money.format(value(point), series.currency)}${unit}` }))}
                      label={`${name}: ${money.format(value(first), series.currency)}${unit} on ${dayText(first.on_date)}${series.points.length > 1 ? ` to ${money.format(value(last), series.currency)}${unit} on ${dayText(last.on_date)}` : ''}`}
                      formatValue={(tick) => money.format(tickDecimal(tick), series.currency)}
                      formatTime={priceDayText}
                      formatPointTime={priceDayTitle}
                      step
                      until={until}
                      width={320}
                      height={90}
                    />
                  </li>
                )
              })}
            </ul>
          ))}
        {loading}
      </Section>

      <Section id="purchasing-spend" title="Spend" note={`Confirmed invoices, ${span}, per supplier and month. Each currency stays apart; nothing is converted.`}>
        {data &&
          (spend.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No confirmed invoices in this range.</p>
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <table aria-label="Spend by supplier and month" className="w-full min-w-[28rem] text-[13px]">
                <thead className="bg-muted/40 text-left text-[12px] text-muted-foreground">
                  <tr>
                    <th className={TH}>Month</th>
                    <th className={TH}>Supplier</th>
                    <th className={`${TH} text-right`}>Invoices</th>
                    <th className={`${TH} text-right`}>Total</th>
                  </tr>
                </thead>
                <tbody>
                  {spend.map((row) => (
                    <tr key={`${row.month}|${row.supplier_id}|${row.currency}`} data-currency={row.currency} className="border-t">
                      <td className={TD}>{monthTitle(row.month)}</td>
                      <td className={TD}>
                        <EntityLink to={inventoryPaths.supplier(row.supplier_id)}>{row.supplier_name}</EntityLink>
                      </td>
                      <td className={`${TD} text-right tabular-nums`}>
                        <EntityLink to={inventoryPaths.supplierInvoices(row.supplier_id)}>{row.invoices}</EntityLink>
                      </td>
                      <td className={`${TD} text-right tabular-nums`}>{money.format(row.total, row.currency)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  {totals.map(([currency, total]) => (
                    <tr key={currency} className="border-t font-medium">
                      <td className={TD} colSpan={3}>
                        Total in {currency}
                      </td>
                      <td className={`${TD} text-right tabular-nums`}>{money.format(total, currency)}</td>
                    </tr>
                  ))}
                </tfoot>
              </table>
            </div>
          ))}
        {loading}
      </Section>

      <Section id="purchasing-kinds" title="Spend by kind" note={`What the confirmed lines cost, ${span}, by the kind of item each one bought, with tax and shipping in.`}>
        {data &&
          (byKind.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No confirmed lines in this range.</p>
          ) : (
            <div className="overflow-x-auto rounded-md border">
              <table aria-label="Spend by kind" className="w-full min-w-[24rem] text-[13px]">
                <thead className="bg-muted/40 text-left text-[12px] text-muted-foreground">
                  <tr>
                    <th className={TH}>Kind</th>
                    <th className={`${TH} text-right`}>Lines</th>
                    <th className={`${TH} text-right`}>Total</th>
                  </tr>
                </thead>
                <tbody>
                  {byKind.map((row) => (
                    <tr key={`${row.kind}|${row.currency}`} className="border-t">
                      <td className={TD}>{row.kind}</td>
                      <td className={`${TD} text-right tabular-nums`}>{row.lines}</td>
                      <td className={`${TD} text-right tabular-nums`}>{money.format(row.total, row.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
        {loading}
      </Section>
    </div>
  )
}
