import type { Context, Hono } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { z } from 'zod'
import { browserUser } from '../auth/browserSession.js'
import { scanBatchPrompt } from '../filament/scanBatchPrompt.js'
import type { OriginPolicy } from '../http/origins.js'
import { SessionError, type SessionManager } from '../sessions/manager.js'
import { jsonBodyLimit, type RemoteAddress, uiRequestProblem } from './guard.js'
import { ready, type RouteModule } from './module.js'

// Hand the scan page's batch to the assistant (#9484, spec
// docs/superpowers/specs/2026-12-02-batch-scan-design.md, "Ask the assistant").
//
//   POST /api/v1/ai/scan/batch   {rows: [...]} → {session_id}
//
// It starts one assistant session as the browser user, as routes/invoiceImport.ts does, and sends
// it the rows as its first message (filament/scanBatchPrompt.ts), as data. The page then opens
// the session.
//
//   403  not the UI's origin
//   422  the body is not 1 to MAX_ROWS rows of the strict shape
//   503  the assistant is not set up, or its CRUD areas are not ready
//   429, 503  a refused session start (rate limit, not ready), with a sentence that says when to try again
//   502  the session could not start or take its first message; a session that started is put away

const MAX_ROWS = 200
const Row = z.strictObject({
  code: z.string().max(64).nullable(),
  spool_id: z.string().uuid().nullable(),
  tag_uids: z.array(z.string().max(64)).max(4),
  summary: z.string().max(500),
  tag: z.record(z.string(), z.unknown()).nullable(),
})
const Body = z.strictObject({ rows: z.array(Row).min(1).max(MAX_ROWS) })

const NOT_CONFIGURED = 'AI features are not set up in this process'
const NOT_READY = "AI unavailable: the API does not serve the agent's CRUD areas yet"
/** What a refused session start tells the person: the reason, and when to try again. */
const REFUSED: Partial<Record<string, string>> = {
  rate_limited: 'You have started many sessions in a short time. Wait a minute, then try again.',
  unavailable: 'The assistant is not ready yet. Wait a moment, then try again.',
}

export type ScanBatchDeps = {
  sessions: SessionManager | undefined
  ready: () => Promise<boolean>
  remoteAddress: RemoteAddress
  origins: OriginPolicy
}

export function registerScanBatchRoutes(app: Hono, deps: ScanBatchDeps): void {
  app.post('/api/v1/ai/scan/batch', jsonBodyLimit(), async (c: Context) => {
    const problem = uiRequestProblem(c, deps.origins, deps.remoteAddress, 'a scan batch')
    if (problem) return c.json({ detail: problem }, 403)
    if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return c.json({ detail: 'request body must be application/json' }, 400)
    }
    const body = Body.safeParse(await c.req.json().catch(() => undefined))
    if (!body.success) {
      return c.json({ detail: body.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') }, 422)
    }
    if (!deps.sessions) return c.json({ detail: NOT_CONFIGURED }, 503)
    if (!(await deps.ready())) return c.json({ detail: NOT_READY }, 503)
    const sessions = deps.sessions
    const owner = browserUser(c)
    const { rows } = body.data
    let started: string | null = null
    try {
      const { session } = await sessions.start(owner, { origin: 'chat', title: `Scan batch of ${rows.length} ${rows.length === 1 ? 'item' : 'items'}` })
      started = session.id
      await sessions.send(session.id, owner, scanBatchPrompt(rows))
      return c.json({ session_id: session.id }, 200)
    } catch (err) {
      console.error(`scan batch: the session could not start: ${String(err)}`)
      if (started) {
        await sessions.edits.update(started, owner, { archived: true }).catch((cause: unknown) => {
          console.error(`scan batch: could not archive the unused session ${started}: ${String(cause)}`)
        })
      }
      const why = err instanceof SessionError ? REFUSED[err.code] : undefined
      if (why !== undefined) return c.json({ detail: why, type: 'session_refused' }, (err as SessionError).status as ContentfulStatusCode)
      return c.json({ detail: 'The assistant could not start. Try again.', type: 'upstream_error' }, 502)
    }
  })
}

export const route: RouteModule = {
  register(app, deps) {
    registerScanBatchRoutes(app, {
      sessions: deps.sessions,
      ready: ready(deps),
      remoteAddress: deps.remoteAddress,
      origins: deps.origins,
    })
  },
}
