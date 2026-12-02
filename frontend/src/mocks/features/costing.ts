/**
 * #9301 — test data that copies Go's `costing` rules (`tools/go/core/internal/costing`). The
 * mocks whose endpoints answer a cost or price Go's `costing` computes use this file.
 *
 * - A spool's cost: its own `cost_per_kg` above 0, else its type's above 0, else the default
 *   cost above 0, else none (`costing.go` `readSpools`).
 * - A group's cost: `average` weights each priced spool's cost by its grams left, the plain
 *   mean when every weight is 0; `newest` is the highest-numbered priced spool's
 *   (`costing.go` `answer`, `average`). Types: the plain mean, or the highest-numbered
 *   type's (`typeAnswer`).
 * - A price per unit and per kg (`prices.go` `PerUnit`, `PerKg`).
 * - The newest price point: by `on_date`, then `created_at`, then `id`, each descending
 *   (`prices.go` `NewestFirst`).
 * - A use: the grams at a spool's cost, per 1000 g (`costing.go` `Costs`, a use query).
 * - Every cost and price rounds once to 4 places, half to even (`costing.go` `Round4`).
 */

/** An exact fraction `n / d`, `d` above 0. */
interface Rat {
  n: bigint
  d: bigint
}

const PLAIN = /^(-?)(\d+)(?:\.(\d+))?$/

function rat(value: string | number): Rat {
  const match = PLAIN.exec(String(value))
  if (!match) throw new RangeError(`not a decimal: ${value}`)
  const fraction = match[3] ?? ''
  const n = BigInt(match[2]! + fraction)
  return { n: match[1] ? -n : n, d: 10n ** BigInt(fraction.length) }
}

const add = (a: Rat, b: Rat): Rat => ({ n: a.n * b.d + b.n * a.d, d: a.d * b.d })
const mul = (a: Rat, b: Rat): Rat => ({ n: a.n * b.n, d: a.d * b.d })
const quo = (a: Rat, b: Rat): Rat => (b.n < 0n ? { n: -a.n * b.d, d: a.d * -b.n } : { n: a.n * b.d, d: a.d * b.n })

/** `value` with `places` places, half to even; a negative one rounds as its absolute value and keeps its sign. */
function roundHalfEven(value: string | number | Rat, places: number): string {
  const r = typeof value === 'object' ? value : rat(value)
  const scale = 10n ** BigInt(places)
  const scaled = (r.n < 0n ? -r.n : r.n) * scale
  let q = scaled / r.d
  const twice = 2n * (scaled % r.d)
  if (twice > r.d || (twice === r.d && q % 2n === 1n)) q += 1n
  const digits = q.toString().padStart(places + 1, '0')
  const sign = r.n < 0n && q > 0n ? '-' : ''
  return places === 0 ? `${sign}${digits}` : `${sign}${digits.slice(0, -places)}.${digits.slice(-places)}`
}

/** A decimal string with no trailing zeros, as Python's spool import writes Go's cost (`orders/spool_import.py` `_text`). */
export function normalized(value: string): string {
  const match = PLAIN.exec(value)
  if (!match) throw new RangeError(`not a decimal: ${value}`)
  const fraction = (match[3] ?? '').replace(/0+$/, '')
  const whole = match[2]!.replace(/^0+(?=\d)/, '')
  const sign = match[1] && /[1-9]/.test(whole + fraction) ? '-' : ''
  return fraction ? `${sign}${whole}.${fraction}` : `${sign}${whole}`
}

/** Go's `Round4`: 4 places, half to even. */
export const round4 = (value: string | number | Rat) => roundHalfEven(value, 4)

/** A value to the cent, half to even, as Python's `Decimal.quantize` writes the values it sums from Go's costs (`filament/metrics_store.py` `_money`). */
export const cents = (value: string) => roundHalfEven(value, 2)

/** Go's cost of a use query: `grams` at `costPerKg`, per 1000 g, 4 places. */
export const costOfUse = (costPerKg: string, grams: number) => round4(quo(mul(rat(costPerKg), rat(String(grams))), rat(1000)))

/** Go's `PerUnit`: the price of one unit of a pack of `pack` units. */
export const perUnit = (price: string, pack: string) => round4(quo(rat(price), rat(pack)))

/** Go's `PerKg`: the price per kg of a pack of `pack` spools of `labelG` grams each. */
export const perKg = (price: string, pack: string, labelG: number) => round4(quo(mul(rat(price), rat(1000)), mul(rat(pack), rat(labelG))))

/** A decimal string above 0, else null. */
const positive = (value: string | null | undefined) => (value != null && rat(value).n > 0n ? value : null)

export type CostSource = 'spool' | 'type' | 'default'

/** A spool's cost per kg as Go reads it, and where it came from; `null` with none. */
export function spoolCost(own: string | null | undefined, type: string | null | undefined, fallback: string | null | undefined): { cost: string; source: CostSource } | null {
  const mine = positive(own)
  if (mine) return { cost: mine, source: 'spool' }
  const typed = positive(type)
  if (typed) return { cost: typed, source: 'type' }
  const other = positive(fallback)
  return other ? { cost: other, source: 'default' } : null
}

export type Method = 'average' | 'newest'

/** One priced spool of a group: its number, its cost per kg and its grams left. */
export interface PricedSpool {
  number: number
  cost: string
  grams: number | null
}

/** Go's cost of a group of priced spools, 4 places; `null` with none. */
export function groupCost(spools: PricedSpool[], method: Method): string | null {
  if (spools.length === 0) return null
  if (method === 'newest') return round4(spools.reduce((a, b) => (b.number > a.number ? b : a)).cost)
  const weight = (spool: PricedSpool) => rat(spool.grams != null && spool.grams > 0 ? String(spool.grams) : '0')
  const weights = spools.reduce((sum, spool) => add(sum, weight(spool)), rat(0))
  if (weights.n > 0n) return round4(quo(spools.reduce((sum, spool) => add(sum, mul(rat(spool.cost), weight(spool))), rat(0)), weights))
  return round4(quo(spools.reduce((sum, spool) => add(sum, rat(spool.cost)), rat(0)), rat(spools.length)))
}

/** Go's cost of a price book row only spool types hold: their costs above 0 by the method, else the default, else none. */
export function typesCost(types: { number: number; cost: string | null }[], method: Method, fallback: string | null | undefined): string | null {
  const priced = types.flatMap((type) => {
    const cost = positive(type.cost)
    return cost ? [{ number: type.number, cost }] : []
  })
  if (priced.length === 0) return positive(fallback) ? round4(fallback!) : null
  if (method === 'newest') return round4(priced.reduce((a, b) => (b.number > a.number ? b : a)).cost)
  return round4(quo(priced.reduce((sum, type) => add(sum, rat(type.cost)), rat(0)), rat(priced.length)))
}

/** Go's `NewestFirst` as a sort comparator: the newest price point first. */
export function newestFirst(a: { on_date: string; created_at: string; id: string }, b: { on_date: string; created_at: string; id: string }): number {
  return b.on_date.localeCompare(a.on_date) || Date.parse(b.created_at) - Date.parse(a.created_at) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0)
}

/** Every `.ts` under `features/` is loaded as a mock feature and must export `handlers`; this file has none. */
export const handlers = []
