import { api } from '../api/client'
import type { FlowGrantSpec, FlowRun, FlowVersion } from '../api/types'

/**
 * #9484 — the scan page's intake: the open run a person goes on with, and a new run's start.
 */

/** The built-in flow's name (`backend/scadbuddy/filament/intake_flow.py` `NAME`). */
export const INTAKE = 'intake'
/**
 * The tools the built-in intake script writes with: its run's grant lets each one run without a
 * question. `test-fixtures/flows/intake-writes.json` holds the same list, and the backend's
 * `tests/flows/test_intake_flow.py` checks it against the script's calls.
 */
export const INTAKE_WRITES = ['filament_spool_upsert', 'filament_spool_bind_tag', 'invoice_upsert', 'filament_spool_move', 'filament_spools_bulk_update', 'label_print']
/**
 * How long the grant of a new intake run holds, in days. An open run is opened again, not
 * started again, so its grant is never renewed: a box left for later must still be granted.
 */
export const GRANT_DAYS = 7

/** The statuses of a run that still waits on the person or works. */
export const OPEN: FlowRun['status'][] = ['starting', 'running', 'waiting']

/** The open intake run this person started, or null: a page opens it again instead of a new one. */
export async function openIntakeRun(): Promise<string | null> {
  const [runs, me] = await Promise.all([
    api.listFlowRuns({ limit: 50 }),
    api.getAuthSession().then(
      (session) => session.user?.principal ?? null,
      () => null,
    ),
  ])
  const mine = runs.find(
    (run) => run.name === INTAKE && OPEN.includes(run.status) && run.started_by['kind'] === 'browser' && ((run.started_by['principal'] as string | undefined) ?? null) === me,
  )
  return mine?.id ?? null
}

/** Whether a flow version is the one the build registered, not an edit by a person or an agent. */
const isBuiltin = (version: FlowVersion) => version.created_by['kind'] === 'builtin' && version.created_by['name'] === INTAKE

/**
 * Starts a run of the newest intake version, by its version id. Only the built-in's version
 * gets the grant for its writes: an edited script gets no grant, so each of its writes asks
 * on the run's page (`IntakePanel` says so).
 */
export async function startIntake(): Promise<string> {
  const newest = (await api.listFlowVersions(INTAKE).catch(() => []))[0]
  if (!newest) throw new Error('this server has no intake flow yet')
  if (!isBuiltin(newest)) return (await api.startFlowRun(newest.id)).id
  const grant: FlowGrantSpec = {
    expires_at: new Date(Date.now() + GRANT_DAYS * 86_400_000).toISOString(),
    sessions: false,
    ask_starter_session: true,
    rules: INTAKE_WRITES.map((tool) => ({ fn: 'tool', tool })),
  }
  return (await api.startFlowRun(newest.id, undefined, { grant })).id
}
