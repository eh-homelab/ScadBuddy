import { HttpResponse, http } from 'msw'
import type { RenderCheck, RenderCheckView } from '../../api/types'
import { mockOutput, problem } from '../handlers'
import { announceNeedsYou } from '../realtime'
import { meshReport } from './analyzers'

/**
 * #10216 — `/api/v1/render-checks…` for vitest and the mocked e2e run: the background mesh
 * check of a saved output (`backend/scadbuddy/api/render_checks.py`). The report is the
 * analyzers mock's mesh finding with its stored decisions (`features/analyzers.ts`
 * `meshReport`).
 */

const base = '/api/v1/render-checks'

/**
 * Empty until a test or a scenario asks for a check (`seedMeshCheck`): a check that waits
 * adds one to every "Needs you" count and to the mocked app's tab title, which other tests pin.
 */
let checks: RenderCheck[] = []

/** A Playwright test puts the check before the page loads: `"1"` under this `sessionStorage` key. */
export const MESH_CHECK_SEED_KEY = 'scadbuddy.mock.mesh-check'

/** The output the seeded check is of (Reagan, `fixtures.ts` `outputs`). */
export const MESH_CHECK_OUTPUT_ID = 'a'.repeat(32)

function seeded(state: RenderCheck['state'] = 'open'): RenderCheck {
  const output = mockOutput(MESH_CHECK_OUTPUT_ID)
  return {
    sha256: 'c'.repeat(64),
    output_id: MESH_CHECK_OUTPUT_ID,
    slug: output?.slug ?? 'keychain',
    name: output?.name ?? null,
    state,
    severity: state === 'pending' ? null : 'warning',
    errors: 0,
    warnings: state === 'pending' ? 0 : 1,
    suggestions: state === 'pending' ? 0 : 1,
    plate: 1,
    detail: null,
    created_at: '2026-12-10T09:00:00.000000Z',
    checked_at: state === 'pending' ? null : '2026-12-10T09:00:05.000000Z',
    older_analysis: false,
  }
}

// Read at load, made at the first request: the outputs it names are not there yet at load.
let seedAsked = false
try {
  seedAsked = typeof sessionStorage !== 'undefined' && sessionStorage.getItem(MESH_CHECK_SEED_KEY) === '1'
} catch {
  // Nothing seeded.
}

function rows(): RenderCheck[] {
  if (seedAsked) {
    seedAsked = false
    checks = [seeded()]
  }
  return checks
}

export function reset() {
  checks = []
  seedAsked = false
}

/** Puts the one check (the Reagan output, one suggestion) in the mock, and announces the list. */
export function seedMeshCheck(state: RenderCheck['state'] = 'open'): RenderCheck {
  seedAsked = false
  checks = [seeded(state)]
  announceNeedsYou('mesh_checks')
  return checks[0]!
}

export const handlers = [
  http.get(base, () => HttpResponse.json({ checks: rows().filter((row) => row.state === 'open') })),

  http.get(`${base}/:outputId`, ({ params }) => {
    const output = mockOutput(String(params['outputId']))
    if (!output) return problem(404, 'Not Found', 'No such output.')
    const check = rows().find((row) => row.output_id === output.id) ?? null
    const view: RenderCheckView = {
      enabled: true,
      check,
      plate: check?.plate ?? 1,
      report:
        check && (check.state === 'pending' || check.state === 'failed' || check.older_analysis) ? null : meshReport(output),
    }
    return HttpResponse.json(view)
  }),

  http.post(`${base}/:outputId/dismiss`, ({ params }) => {
    const output = mockOutput(String(params['outputId']))
    if (!output) return problem(404, 'Not Found', 'No such output.')
    const waits = rows().some((row) => row.output_id === output.id && row.state === 'open')
    checks = checks.map((row) => (row.output_id === output.id && row.state === 'open' ? { ...row, state: 'dismissed' } : row))
    if (waits) announceNeedsYou('mesh_checks')
    return HttpResponse.json({ dismissed: waits })
  }),
]
