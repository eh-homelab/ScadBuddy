import { ApiError, request } from './client'

/**
 * #10757 — the cost of filament uses, each an SB spool's number and its grams. Go serves it
 * (`tools/go/core/internal/usecost`, area `filament-use-costs`), so `pnpm gen:api`, which
 * exports Python's OpenAPI only, has no types for it; these are written from the route's JSON.
 */

export interface FilamentUse {
  /** The SB spool's number. */
  spool: number
  /** A plain decimal. */
  grams: string
}

export interface FilamentUseCost {
  spool: number
  grams: string
  cost_per_kg: string | null
  cost: string | null
  /** `spool`, `type`, `default`, `none`, or `missing` for a number no spool has. */
  source: string
}

export interface FilamentUseCosts {
  currency: string
  minor_exponent: number
  /** The priced uses' costs summed, 4 places; null when none is priced. */
  total: string | null
  /** The uses with no cost. */
  unpriced: number
  uses: FilamentUseCost[]
}

/** The most uses one request prices (`internal/usecost` `UsesMax`). */
export const USES_MAX = 64

/**
 * The uses' cost, or null when core does not serve the area (a 404 with no reason): the
 * caller then shows no cost.
 */
export async function priceFilamentUses(uses: FilamentUse[], signal?: AbortSignal): Promise<FilamentUseCosts | null> {
  try {
    return await request<FilamentUseCosts>('/filament/use-costs', {
      method: 'POST',
      body: JSON.stringify({ uses }),
      signal,
    })
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404 && cause.problem.reason === undefined) return null
    throw cause
  }
}
