/**
 * #9297 — a person asks a fleet machine's fleetd to check its config dirs' Claude logins again,
 * with no restart: core's `POST /api/v1/fleet/machines/{machine_id}/rescan` and
 * `GET /api/v1/fleet/rescans` (`tools/go/core/internal/fleet/rescan.go`). Python does not serve
 * them, so they are not in `schema.d.ts`. They take the class `person`: a person signed in
 * themselves, a caller the setting `person_routes_also_allow` names, or an anonymous caller while
 * `allow_anonymous` names `fleet` or `all`.
 * fleetd reads a request within its scan interval and says when it ran it.
 */
import { request } from './client'

/** Where a machine's rescan stands. */
export interface FleetRescan {
  machine_id: string
  hostname: string
  /** The last request's number, and the last one fleetd ran. */
  seq: number
  done_seq: number
  requested_at: string | null
  ran_at: string | null
  /** A request that fleetd did not run yet. */
  pending: boolean
}

/** Asks the machine for a rescan. A request while one is pending joins it. */
export function requestFleetRescan(machineId: string): Promise<FleetRescan> {
  return request(`/fleet/machines/${encodeURIComponent(machineId)}/rescan`, { method: 'POST' })
}

/** Every machine that was asked for a rescan. */
export function readFleetRescans(signal?: AbortSignal): Promise<{ rescans: FleetRescan[] }> {
  return request('/fleet/rescans', { signal })
}
