import type { BackendClient } from '../api/backend.js'
import { SessionError, sessionEnded, type SessionManager } from '../sessions/manager.js'
import type { Owner } from '../sessions/protocol.js'
import { ok } from '../tools/call.js'

// Who holds an invoice's import (#8774): the invoice's `import_run_id` names the assistant's
// import session (routes/invoiceImport.ts) or a flow run that claimed it (tools/purchasing.ts
// invoice_import_claim). Both callers judge the holder here, by one rule.

/** A flow run that has ended (backend flows/models.py `TERMINAL`); a run in any other status is live (Ruling I7). */
const RUN_ENDED: ReadonlySet<string> = new Set(['succeeded', 'failed', 'terminated'])

/**
 * A live import's holder. A session the caller may not see is named only as a session, never by
 * its id (Ruling T6-1).
 */
export type ImportHolder = { holder: 'session'; session_id: string } | { holder: 'session' } | { holder: 'run'; run_id: string }

/**
 * Who imports an invoice whose `import_run_id` is `id`, while that import is live; undefined once
 * the holder is proved gone or ended, so a new import may take it over.
 *
 * - A session the caller may see (`sessions.get`) is live unless it is done, failed or archived
 *   (`sessionEnded`), and is named by its id.
 * - A session the caller may not see is live unless `sessions.liveness` says it ended. It is
 *   named only as a session (Ruling T6-1: a takeover needs proof that the holder is gone).
 * - With no session row, a flow run whose status is not succeeded, failed or terminated is live,
 *   and is named by its id. A 404 run is gone.
 *
 * Any other failure of a read is thrown, never read as "gone".
 */
export async function liveImportHolder(
  id: string,
  sessions: Pick<SessionManager, 'get' | 'liveness'>,
  owner: Owner,
  backend: BackendClient,
): Promise<ImportHolder | undefined> {
  try {
    const session = await sessions.get(id, owner)
    return sessionEnded(session) ? undefined : { holder: 'session', session_id: id }
  } catch (err) {
    if (!(err instanceof SessionError && err.code === 'not_found')) throw err
  }
  // Not found for this caller: no row, or another principal's session.
  const unseen = await sessions.liveness(id)
  if (unseen === 'live') return { holder: 'session' }
  if (unseen === 'ended') return undefined
  const read = await backend.GET('/api/v1/workflow-runs/{run_id}', { params: { path: { run_id: id } } })
  if (read.response.status === 404) return undefined
  const run = await ok(Promise.resolve(read), `read flow run ${id}`)
  return RUN_ENDED.has(run.status) ? undefined : { holder: 'run', run_id: id }
}
