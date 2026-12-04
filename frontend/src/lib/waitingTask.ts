import { api } from '../api/client'
import type { Resolved } from '../api/filament'

/** #8550 — the code of a spool or a place that a read named, which a task may wait for; null for any other thing. */
export const waitedCode = (resolved: Pick<Resolved, 'kind' | 'code'> | null | undefined): string | null =>
  resolved && (resolved.kind === 'spool' || resolved.kind === 'location') ? resolved.code : null

/** `/x/<code>`: `CodePage`, the address a label's QR holds. */
export const codePath = (code: string) => `/x/${encodeURIComponent(code)}`

/**
 * #8550 — `/x/<code>` when an open task waits for the code (`GET /tasks?code=`), where
 * `CodePage` shows that task first; else null. A failed read is logged and opens nothing, so the
 * scan page acts as it did before.
 */
export async function waitingTaskPath(code: string): Promise<string | null> {
  try {
    const tasks = await api.listTasks({ code, limit: 1 })
    return tasks.length > 0 ? codePath(code) : null
  } catch (cause) {
    console.warn('scan: could not read the tasks that wait for the code', cause)
    return null
  }
}
