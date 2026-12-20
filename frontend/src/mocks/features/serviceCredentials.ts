import { HttpResponse, http } from 'msw'
import type { ServiceCaller, ServiceCallerView, ServiceCredentialView } from '../../api/types'

/** #4975 phase 4 — the services' credentials: one live per caller by default. */

let counter = 0

/** `auth/service_credentials.py` `SCOPES`, sorted as the API stores them. */
const SCOPES: Record<ServiceCaller, string[]> = {
  agent: ['api', 'internal.workspace'],
  print: ['crud.print', 'internal.library', 'internal.outputs'],
  projects: ['crud.projects', 'flow.host'],
  render: ['crud.render'],
  storefront: ['crud.storefront'],
  intake: ['crud.intake'],
  'profile-fetch': ['crud.profile-fetch'],
  camera: ['crud.camera'],
  'camera-relay': ['crud.camera-relay'],
  fleet: ['crud.fleet'],
  inventory: ['crud.inventory'],
  'fleet-rotator': ['crud.fleet-rotator'],
}

/** The callers that read a sealed credential; the rest exchange a proof (#5298). */
const SEALED: ServiceCaller[] = ['agent']

function credential(caller: ServiceCaller): ServiceCredentialView {
  counter += 1
  return {
    id: counter.toString(16).padStart(16, '0'),
    caller,
    scopes: SCOPES[caller],
    created_at: '2026-11-01T12:00:00Z',
    expires_at: '2026-12-01T12:00:00Z',
    revoked_at: null,
    last_used_at: caller === 'agent' ? '2026-11-01T12:30:00Z' : null,
    proof: SEALED.includes(caller) ? 'legacy' : 'k8s',
    pod_name: SEALED.includes(caller) ? null : `scadbuddy-${caller}-0`,
    pod_uid: SEALED.includes(caller) ? null : `0000000${counter}-0000-4000-8000-000000000000`,
    machine: null,
    live: true,
  }
}

let rows: ServiceCredentialView[] = []
/** The suspended callers (#5499), as `auth/service_credentials.py` `suspensions` keeps them. */
let suspended = new Map<ServiceCaller, { at: string; by: string }>()

const revoke = (row: ServiceCredentialView): ServiceCredentialView => ({
  ...row,
  live: false,
  revoked_at: '2026-11-02T00:00:00Z',
})

/** `api/service_credentials.py` `_callers`: every caller, in `SCOPES` order. */
const callers = (): ServiceCallerView[] =>
  (Object.keys(SCOPES) as ServiceCaller[]).map((caller) => ({
    caller,
    suspended_at: suspended.get(caller)?.at ?? null,
    suspended_by: suspended.get(caller)?.by ?? null,
  }))

export function reset(): void {
  counter = 0
  rows = (['agent', 'print', 'projects'] as const).map(credential)
  suspended = new Map()
}
reset()

export const handlers = [
  http.get('/api/v1/auth/service-credentials', () => HttpResponse.json(rows)),
  http.delete('/api/v1/auth/service-credentials/pods/:podUid', ({ params }) => {
    const ended = rows.filter((r) => r.live && r.pod_uid === params.podUid)
    if (ended.length === 0) {
      return HttpResponse.json({ detail: 'No live credential is bound to that pod' }, { status: 404 })
    }
    rows = rows.map((r) => (ended.includes(r) ? revoke(r) : r))
    return HttpResponse.json(rows)
  }),
  http.get('/api/v1/auth/service-callers', () => HttpResponse.json(callers())),
  http.put('/api/v1/auth/service-callers/:caller/suspension', ({ params }) => {
    const caller = params.caller as ServiceCaller
    if (!suspended.has(caller)) suspended.set(caller, { at: '2026-11-02T00:00:00Z', by: 'person:mock' })
    rows = rows.map((r) => (r.caller === caller && r.live ? revoke(r) : r))
    return HttpResponse.json(callers())
  }),
  http.delete('/api/v1/auth/service-callers/:caller/suspension', ({ params }) => {
    const caller = params.caller as ServiceCaller
    suspended.delete(caller)
    // A sealed caller gets one minted now; an exchanging caller at its next exchange.
    if (SEALED.includes(caller) && !rows.some((r) => r.caller === caller && r.live)) {
      rows = [credential(caller), ...rows]
    }
    return HttpResponse.json(callers())
  }),
  http.post('/api/v1/auth/service-credentials/rotate', async ({ request }) => {
    const { caller } = (await request.json()) as { caller: ServiceCaller }
    rows = [credential(caller), ...rows]
    return HttpResponse.json(rows)
  }),
  http.delete('/api/v1/auth/service-credentials/:id', ({ params }) => {
    const row = rows.find((r) => r.id === params.id && r.live)
    if (!row) return HttpResponse.json({ detail: 'No live credential has that id' }, { status: 404 })
    rows = rows.map((r) => (r === row ? revoke(r) : r))
    // An exchanging caller gets its next one at its next exchange, not here.
    if (SEALED.includes(row.caller) && !rows.some((r) => r.caller === row.caller && r.live)) {
      rows = [credential(row.caller), ...rows]
    }
    return HttpResponse.json(rows)
  }),
]
