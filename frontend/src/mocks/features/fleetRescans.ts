import { HttpResponse, http } from 'msw'
import type { FleetRescan } from '../../api/fleetRescan'
import { BUILDER, LAPTOP } from './fleet'

/**
 * #9297 — core's rescan routes (`tools/go/core/internal/fleet/rescan.go`). A request moves the
 * machine's `seq` on, or joins a pending one. The mock's fleetd never runs one: a test calls
 * `ranFleetRescan` for that. `refuseFleetRescans()` answers 403 `rescan-not-allowed`, as core does
 * for another person's machine while the setting `fleet_rescan_any_machine` is off.
 */

const machines = new Map([LAPTOP, BUILDER].map((machine) => [machine.id, machine.hostname]))
let rescans = new Map<string, FleetRescan>()
let refuse = false

export function reset() {
  rescans = new Map()
  refuse = false
}

export function refuseFleetRescans() {
  refuse = true
}

/** fleetd ran the machine's pending rescan. */
export function ranFleetRescan(machineId: string) {
  const known = rescans.get(machineId)
  if (!known) return
  rescans.set(machineId, { ...known, done_seq: known.seq, ran_at: new Date().toISOString(), pending: false })
}

const problem = (status: number, detail: string, reason: string) =>
  HttpResponse.json({ status, detail, reason }, { status, headers: { 'Content-Type': 'application/problem+json' } })

export const handlers = [
  http.post('/api/v1/fleet/machines/:machineId/rescan', ({ params }) => {
    const id = String(params.machineId)
    const hostname = machines.get(id)
    if (!hostname) return problem(404, 'no fleet machine has that id', 'unknown-machine')
    if (refuse)
      return problem(
        403,
        'your token did not register that machine: only its person asks it for a rescan, unless the setting fleet_rescan_any_machine is on',
        'rescan-not-allowed',
      )
    const known = rescans.get(id)
    if (known?.pending) return HttpResponse.json(known)
    const next: FleetRescan = {
      machine_id: id,
      hostname,
      seq: (known?.seq ?? 0) + 1,
      done_seq: known?.done_seq ?? 0,
      requested_at: new Date().toISOString(),
      ran_at: known?.ran_at ?? null,
      pending: true,
    }
    rescans.set(id, next)
    return HttpResponse.json(next)
  }),

  http.get('/api/v1/fleet/rescans', () => HttpResponse.json({ rescans: [...rescans.values()] })),
]
