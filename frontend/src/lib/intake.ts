import { api } from '../api/client'
import type { FlowGrantSpec, FlowRun } from '../api/types'

/**
 * #9484 — the scan page's intake: the open run a person goes on with, and a new run's start.
 */

/** The built-in flow's name (`backend/scadbuddy/filament/intake_flow.py` `NAME`). */
export const INTAKE = 'intake'
/** The tools the intake script writes with: its run's grant lets each one run without a question. */
export const INTAKE_WRITES = ['filament_spool_upsert', 'filament_spool_bind_tag', 'invoice_upsert', 'filament_spool_move', 'filament_spools_bulk_update', 'label_print']
/** How long the grant of a new intake run holds, in days. A session may wait for days. */
export const GRANT_DAYS = 30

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

/** Starts a run of the newest intake version, with a grant for its writes that the person who pressed Start gives. */
export async function startIntake(): Promise<string> {
  const flow = (await api.listFlows()).find((one) => one.name === INTAKE)
  if (!flow) throw new Error('this server has no intake flow yet')
  const grant: FlowGrantSpec = {
    expires_at: new Date(Date.now() + GRANT_DAYS * 86_400_000).toISOString(),
    sessions: false,
    ask_starter_session: true,
    rules: INTAKE_WRITES.map((tool) => ({ fn: 'tool', tool })),
  }
  return (await api.startFlowRun(flow.id, undefined, { grant })).id
}
