import { HttpResponse, http } from 'msw'
import type { FilamentUse, FilamentUseCost, FilamentUseCosts } from '../../api/useCosts'

/**
 * #10757 — Go core's `POST /filament/use-costs` (`internal/usecost`): each use at its spool's
 * cost per kg. The mock prices every spool at `COST_PER_KG` but the ones `setUnpricedSpools`
 * names, which have no cost, and answers 404 with no body while `setUseCostsServed(false)`.
 */

const base = '/api/v1'

/** The cost per kg of every mocked spool with a price. */
export const COST_PER_KG = '25.0000'

let served = true
let unpriced = new Set<number>()

export function setUseCostsServed(value: boolean): void {
  served = value
}

export function setUnpricedSpools(numbers: number[]): void {
  unpriced = new Set(numbers)
}

export function reset(): void {
  served = true
  unpriced = new Set()
}

const fixed4 = (value: number) => value.toFixed(4)

export const handlers = [
  http.post(`${base}/filament/use-costs`, async ({ request }) => {
    if (!served) return new HttpResponse(null, { status: 404 })
    const body = (await request.json()) as { uses?: FilamentUse[] }
    const uses = body.uses ?? []
    if (uses.length === 0 || uses.some((use) => !/^[0-9]+(\.[0-9]+)?$/.test(use.grams) || use.spool < 1)) {
      return HttpResponse.json(
        { detail: [{ loc: ['body', 'uses'], msg: 'Input should be a list of uses', type: 'value_error' }] },
        { status: 422 },
      )
    }
    const answered: FilamentUseCost[] = uses.map((use) => {
      if (unpriced.has(use.spool)) {
        return { spool: use.spool, grams: use.grams, cost_per_kg: null, cost: null, source: 'none' }
      }
      const cost = (Number(use.grams) * Number(COST_PER_KG)) / 1000
      return { spool: use.spool, grams: use.grams, cost_per_kg: COST_PER_KG, cost: fixed4(cost), source: 'spool' }
    })
    const priced = answered.filter((use) => use.cost !== null)
    const total = priced.reduce((sum, use) => sum + Number(use.cost), 0)
    const answer: FilamentUseCosts = {
      currency: 'USD',
      minor_exponent: 2,
      total: priced.length === 0 ? null : fixed4(total),
      unpriced: answered.filter((use) => use.cost === null).length,
      uses: answered,
    }
    return HttpResponse.json(answer)
  }),
]
