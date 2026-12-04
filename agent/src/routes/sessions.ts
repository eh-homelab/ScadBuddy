import type { Context, Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import type { OriginPolicy } from '../http/origins.js'
import { MESSAGE_MAX } from '../sessions/clientProtocol.js'
import {
  MAX_SESSION_BUDGET_USD,
  type SessionManager,
  SessionError,
  type SessionRecord,
} from '../sessions/manager.js'
import { type Owner, ownerSeenBy, SESSION_STATUSES, sameOwner, type SeenOwner } from '../sessions/protocol.js'
import { MESSAGE_ID_MAX } from '../sessions/forkPoint.js'
import { ID_MAX, LOOKUP_TYPES, type LookupType, type ResourceRef } from '../sessions/touched.js'
import { SessionBrowserInput } from '../sessions/browserOptions.js'
import { TagScanRefsSchema, uniqueScans } from '../sessions/tagScans.js'
import { browserUser } from '../auth/browserSession.js'
import { jsonBodyLimit, type RemoteAddress, uiReadProblem, uiRequestProblem } from './guard.js'
import { ready, type RouteModule } from './module.js'

// /api/v1/ai/sessions (#300): the same sessions as the chat socket
// (routes/chat.ts), over plain HTTP, for anything that is not the panel: a
// script on the pod, a test, a future Settings view. Every route acts as the
// browser user, guarded like the approval routes (guard.ts): writes need the
// UI's origin through the HTTPS ingress, reads the UI's origin as far as a
// same-origin GET shows it. Approvals are decided through
// /api/v1/ai/approvals (routes/approvals.ts, #258).
//
//   GET  /api/v1/ai/sessions[?status=&limit=&resource_type=&resource_id=&archived=]
//                                                 list, newest first; with both resource_*
//                                                 only the sessions that touched it (#931);
//                                                 archived ones only with `archived=true` (the
//                                                 panel's archive view, #1885) or
//                                                 `archived=include`, never by default
//   GET  /api/v1/ai/resources/:type/:id/sessions[?status=&limit=]
//                                                 {sessions}: the same list, of the sessions
//                                                 whose tool calls touched that resource (#931,
//                                                 sessions/touched.ts ResourceRef: a `model`
//                                                 matches anything of the model)
//   POST /api/v1/ai/sessions                      {title?, prompt?, browser?, tagScans?} → 201
//                                                 {session, turn_id?}; `tagScans` as the send
//                                                 route's, only with `prompt` (400 without);
//                                                 429 past the owner's new-session limit
//                                                 (sessions/manager.ts MAX_NEW_SESSIONS); 422
//                                                 `invalid_browser` for browser options the API
//                                                 refused (#7027)
//   GET  /api/v1/ai/sessions/:id                  one session, with `queue`: the messages queued to
//                                                 run after its turn, oldest first (#6386)
//   GET  /api/v1/ai/sessions/:id/resources        {resources}: what its tool calls created,
//                                                 changed or deleted, oldest first (#931,
//                                                 sessions/touched.ts)
//   GET  /api/v1/ai/sessions/:id/blobs/:name      an image one of its tool results carried (#782,
//                                                 sessions/blobs.ts), or one the user sent, by the
//                                                 name its tool.result or user.turn event gives;
//                                                 404 for any other name. Never a path:
//                                                 the name is looked up in ai_session_blobs
//   POST /api/v1/ai/sessions/:id/messages         {text, tagScans?} → 202 {turn_id, queued?, position?};
//                                                 while a turn runs the message is queued to run
//                                                 after it (#6386; `position` 1 is next); 409
//                                                 `queue_full` past the queue's cap. `tagScans`:
//                                                 tag scan refs (#7905, sessions/tagScans.ts),
//                                                 each read id once
//   GET  /api/v1/ai/sessions/:id/queue            {version, queue}: the queued messages (#6386)
//   DELETE /api/v1/ai/sessions/:id/queue/:entry   → {version, queue}: remove a queued message before it
//                                                 starts; owner-only (403); 409 `not_queued` once it
//                                                 started or went
//   PATCH /api/v1/ai/sessions/:id/queue/:entry    {text} → {version, queue}: new words for a queued
//                                                 message before it starts; as DELETE
//   GET  /api/v1/ai/sessions/:id/events           Server-Sent Events: the panel-protocol
//                                                 events, replayed from `Last-Event-ID`
//                                                 (a reconnect) or else `?after=`, then
//                                                 live (400 when either is not a seq);
//                                                 `id:` is the seq,
//                                                 and every event is an unnamed `message`
//                                                 (its `type` is in the JSON)
//   POST /api/v1/ai/sessions/:id/interrupt        {interrupted}
//   POST /api/v1/ai/sessions/:id/handoff          take the session over as the browser user
//   DELETE /api/v1/ai/sessions/:id/handoff        → {cancelled, session}: withdraw the live handoff
//                                                 offer of a session the browser user owns (#1284;
//                                                 manager.ts `cancelHandoff`, as MCP's
//                                                 sessions_cancel_handoff); 403 for anyone else's.
//                                                 Nothing is ever offered *to* the browser user: a
//                                                 handoff to it transfers at once, so the manager's
//                                                 target-declines branch serves MCP callers only. `cancelled` is
//                                                 false when there was none (it expired, or was accepted)
//   PATCH /api/v1/ai/sessions/:id                 {title?, done?: true, archived?} → {session}: rename
//                                                 it, mark it done (#795), or archive or unarchive it
//                                                 (#1885; sessions/edits.ts). Owner-only (403); done is
//                                                 refused while a turn runs and on a durable session,
//                                                 and archiving while a turn runs or anything is parked
//                                                 on the user (409). A send or a handoff to an archived
//                                                 session is refused (409, `archived`)
//   POST /api/v1/ai/sessions/:id/fork             {title?, up_to?} → 201 {session}: a new session with the
//                                                 transcript so far, or (`up_to`, a reply's panel message
//                                                 id, #793) through that reply, and a fresh budget,
//                                                 owned by the browser user; counted against the
//                                                 new-session limit (429); 409 with no transcript yet.
//                                                 The panel's Fork, "Fork from here" and "Continue in
//                                                 a new chat" (#790, #794). A `resource` audit row.
//   POST /api/v1/ai/sessions/:id/budget           {add_usd} → {session}: adds to that session's
//                                                 budget (#790). User-only and owner-only
//                                                 (manager.ts raiseBudget): no tool reaches it.
//                                                 Audited, refusals included.
//
// Error bodies are `{ detail }`, the backend's FastAPI shape; a SessionError's
// status is used as it is (404, 403, 409, 422, 429, 400).

export type SessionRouteDeps = {
  sessions: SessionManager | undefined
  ready: () => Promise<boolean>
  remoteAddress: RemoteAddress
  origins: OriginPolicy
  /** Aborted by the app's `close()`: every open event stream ends, so shutdown does not wait on it. */
  shutdown: AbortSignal
}

export type SessionView = {
  id: string
  title: string
  origin: SessionRecord['origin']
  owner: SeenOwner
  /** A live handoff offer (sessions/manager.ts `handoff`): to whom, until when. */
  offer: { to: SeenOwner; until: string } | null
  /** The session is offered to the viewer, who may accept or decline it. */
  offered_to_you: boolean
  status: SessionRecord['status']
  parent_id: string | null
  /** What its browser reports (#7027): its own options or its parent's; null for the defaults. */
  browser: SessionRecord['browser']
  turns: number
  cost_usd: number
  budget_usd: number
  running: boolean
  created_at: string
  updated_at: string
  /** Archived by its owner (#1885): out of the panel's list, and read-only until unarchived. */
  archived: boolean
  archived_at: string | null
}

/**
 * A session as `viewer` is shown it. The browser user (these routes, the
 * panel) sees every principal's id; an MCP caller (tools/sessions.ts) sees
 * only its own, and anyone else by kind and a label that does not name them
 * (sessions/protocol.ts `ownerSeenBy`, PR #715 review).
 */
export function sessionView(s: SessionRecord, viewer: Pick<Owner, 'kind' | 'id'>): SessionView {
  return {
    id: s.id,
    title: s.title,
    origin: s.origin,
    owner: ownerSeenBy(viewer, s.owner),
    offer: s.offer ? { to: ownerSeenBy(viewer, s.offer.to), until: s.offer.until } : null,
    offered_to_you: s.offer !== null && sameOwner(viewer, s.offer.to),
    status: s.status,
    parent_id: s.parentId,
    browser: s.browser,
    turns: s.turns,
    cost_usd: s.costUsd,
    budget_usd: s.budgetUsd,
    running: s.turnActive,
    created_at: s.createdAt,
    updated_at: s.updatedAt,
    archived: s.archivedAt !== null,
    archived_at: s.archivedAt,
  }
}

/** Not strict: a key it does not name is dropped, so an earlier client that still sends `mode` (#7323) is not refused. */
const StartBody = z.object({
  title: z.string().max(200).optional(),
  prompt: z.string().min(1).max(MESSAGE_MAX).optional(),
  /** Its browser options (#7027): the shape here, the bounds the API's (422 `invalid_browser`). */
  browser: SessionBrowserInput.optional(),
  /** Tag scans the person attached to the prompt (#7905), as SendBody's. */
  tagScans: TagScanRefsSchema.optional(),
})
const SendBody = z.strictObject({
  text: z.string().min(1).max(MESSAGE_MAX),
  /** Tag scans the person attached (#7905): refs only; the turn's model reads them with filament_tag_reads. */
  tagScans: TagScanRefsSchema.optional(),
})
/** A queued message's new words (#6386). */
const EditQueuedBody = z.strictObject({ text: z.string().min(1).max(MESSAGE_MAX) })
/** `up_to`: a reply's panel message id (`assistant.text.done`'s `messageId`), #793. */
const ForkBody = z.strictObject({
  title: z.string().max(200).optional(),
  up_to: z.string().min(1).max(MESSAGE_ID_MAX).optional(),
})
const UpdateBody = z
  .strictObject({
    title: z.string().trim().min(1).max(200).optional(),
    done: z.literal(true).optional(),
    archived: z.boolean().optional(),
  })
  .refine((b) => b.title !== undefined || b.done !== undefined || b.archived !== undefined, {
    message: 'name a title, done: true, or archived',
  })

/** `?archived=` on a list (#1885): `true` lists only archived sessions, `include` both, `false` (the default) none. */
const ARCHIVED_QUERY = { true: 'only', include: 'include', false: 'exclude' } as const
const BudgetBody = z.strictObject({ add_usd: z.number().min(0.01).max(MAX_SESSION_BUDGET_USD) })

const NOT_CONFIGURED = 'AI features are not set up in this process'
const NOT_READY = "AI unavailable: the API does not serve the agent's CRUD areas yet"

/** The most sessions one list returns (manager.ts listQuery clamps to the same). */
export const LIST_LIMIT_MAX = 500

/** How long an idle event stream waits between SSE comments, so proxies keep it open. */
export const SSE_KEEPALIVE_MS = 20_000

type Parsed<T> = { ok: true; value: T } | { ok: false; response: Response }

async function jsonBody<T>(c: Context, schema: z.ZodType<T>, empty: T | undefined): Promise<Parsed<T>> {
  const raw = await c.req.text()
  if (raw.trim() === '' && empty !== undefined) return { ok: true, value: empty }
  const type = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase()
  if (type !== 'application/json') {
    return { ok: false, response: c.json({ detail: 'request body must be application/json' }, 415) }
  }
  try {
    return { ok: true, value: schema.parse(JSON.parse(raw)) }
  } catch (err) {
    const detail =
      err instanceof z.ZodError
        ? err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')
        : 'body is not valid JSON'
    return { ok: false, response: c.json({ detail }, 400) }
  }
}

/** The `:id` path parameter; '' (not a session: 404) if a route ever lacks one. */
function idOf(c: Context): string {
  return c.req.param('id') ?? ''
}

function seqFrom(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d{1,15}$/.test(value.trim())) return undefined
  return Number(value.trim())
}

/** A resource to look sessions up by, or why the request's is not one. */
function resourceRef(type: string, id: string): { ok: true; ref: ResourceRef } | { ok: false; detail: string } {
  if (!(LOOKUP_TYPES as readonly string[]).includes(type)) {
    return { ok: false, detail: `resource type must be one of ${LOOKUP_TYPES.join(', ')}` }
  }
  if (id === '' || id.length > ID_MAX) {
    return { ok: false, detail: `resource id must be 1 to ${ID_MAX} characters` }
  }
  return { ok: true, ref: { type: type as LookupType, id } }
}

export function registerSessionRoutes(app: Hono, deps: SessionRouteDeps): void {
  const base = '/api/v1/ai/sessions'

  async function manager(): Promise<SessionManager | string> {
    if (!deps.sessions) return NOT_CONFIGURED
    return (await deps.ready()) ? deps.sessions : NOT_READY
  }

  /** Guard, then the manager, then `fn`; SessionErrors become their status. */
  function route(kind: 'read' | 'write', fn: (c: Context, sessions: SessionManager) => Promise<Response>) {
    return async (c: Context) => {
      const problem =
        kind === 'read'
          ? uiReadProblem(c, deps.origins, deps.remoteAddress, 'session reads')
          : uiRequestProblem(c, deps.origins, deps.remoteAddress, 'session changes')
      if (problem) return c.json({ detail: problem }, 403)
      const sessions = await manager()
      if (typeof sessions === 'string') return c.json({ detail: sessions }, 503)
      try {
        return await fn(c, sessions)
      } catch (err) {
        if (err instanceof SessionError) return c.json({ detail: err.message }, err.status)
        throw err
      }
    }
  }

  /** GET's list, filtered by `?status=&limit=` and `resource`; a bad query is a 400. */
  async function listed(c: Context, sessions: SessionManager, resource: ResourceRef | undefined): Promise<Response> {
    const status = c.req.query('status')
    if (status !== undefined && !(SESSION_STATUSES as readonly string[]).includes(status)) {
      return c.json({ detail: `status must be one of ${SESSION_STATUSES.join(', ')}` }, 400)
    }
    const rawLimit = c.req.query('limit')
    const limit = rawLimit === undefined ? undefined : seqFrom(rawLimit)
    // Refused like a bad status, rather than silently replaced by the default.
    if (rawLimit !== undefined && (limit === undefined || limit < 1 || limit > LIST_LIMIT_MAX)) {
      return c.json({ detail: `limit must be an integer from 1 to ${LIST_LIMIT_MAX}` }, 400)
    }
    const rawArchived = c.req.query('archived')
    if (rawArchived !== undefined && !Object.hasOwn(ARCHIVED_QUERY, rawArchived)) {
      return c.json({ detail: `archived must be one of ${Object.keys(ARCHIVED_QUERY).join(', ')}` }, 400)
    }
    const list = await sessions.list(browserUser(c), {
      ...(rawArchived ? { archived: ARCHIVED_QUERY[rawArchived as keyof typeof ARCHIVED_QUERY] } : {}),
      ...(status ? { status: status as SessionRecord['status'] } : {}),
      ...(limit ? { limit } : {}),
      ...(resource ? { resource } : {}),
    })
    return c.json({ sessions: list.map((one) => sessionView(one, browserUser(c))) })
  }

  app.get(
    base,
    route('read', async (c, sessions) => {
      const type = c.req.query('resource_type')
      const id = c.req.query('resource_id')
      if ((type === undefined) !== (id === undefined)) {
        return c.json({ detail: 'resource_type and resource_id go together' }, 400)
      }
      if (type === undefined) return listed(c, sessions, undefined)
      const resource = resourceRef(type, id ?? '')
      if (!resource.ok) return c.json({ detail: resource.detail }, 400)
      return listed(c, sessions, resource.ref)
    }),
  )

  app.get(
    '/api/v1/ai/resources/:type/:id/sessions',
    route('read', async (c, sessions) => {
      const resource = resourceRef(c.req.param('type') ?? '', c.req.param('id') ?? '')
      if (!resource.ok) return c.json({ detail: resource.detail }, 400)
      return listed(c, sessions, resource.ref)
    }),
  )

  // Bodies are capped before they are read (guard.ts JSON_BODY_MAX): 413.
  const limit = jsonBodyLimit()

  app.post(
    base,
    limit,
    route('write', async (c, sessions) => {
      const body = await jsonBody(c, StartBody, {})
      if (!body.ok) return body.response
      if (body.value.tagScans && !body.value.prompt?.trim()) return c.json({ detail: 'tag scans are sent with a prompt: give the prompt too' }, 400)
      const { session, turn } = await sessions.start(browserUser(c), {
        origin: 'chat',
        ...(body.value.title ? { title: body.value.title } : {}),
        ...(body.value.prompt ? { prompt: body.value.prompt } : {}),
        ...(body.value.tagScans ? { tagScans: uniqueScans(body.value.tagScans) } : {}),
        ...(body.value.browser ? { browser: body.value.browser } : {}),
      })
      return c.json(
        {
          session: sessionView(session, browserUser(c)),
          ...(turn ? { turn_id: turn.turnId } : {}),
        },
        201,
      )
    }),
  )

  app.get(
    `${base}/:id`,
    // With the messages queued to run after its turn (#6386).
    route('read', async (c, sessions) => {
      const session = await sessions.get(idOf(c), browserUser(c))
      return c.json({ ...sessionView(session, browserUser(c)), queue: (await sessions.queued(session.id, browserUser(c))).queue })
    }),
  )

  app.get(
    `${base}/:id/resources`,
    route('read', async (c, sessions) => c.json({ resources: await sessions.resources(idOf(c), browserUser(c)) })),
  )

  app.get(
    `${base}/:id/blobs/:name`,
    route('read', async (c, sessions) => {
      const blob = await sessions.blob(idOf(c), c.req.param('name') ?? '', browserUser(c))
      return c.body(new Uint8Array(blob.bytes), 200, {
        'Content-Type': blob.mediaType,
        'X-Content-Type-Options': 'nosniff',
        // An image, shown by an <img> on the UI's page: nothing in it may run,
        // and no other site may embed it.
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'same-origin',
        // A PDF is untrusted bytes on the app's origin (#6267): never shown in the page, so it
        // downloads. `Content-Security-Policy: sandbox` would also stop the browser's PDF viewer,
        // and `attachment` keeps the chat's link working (it opens in a new tab and saves).
        'Content-Disposition': blob.mediaType === 'application/pdf' ? 'attachment; filename="document.pdf"' : 'inline',
        // The name is the bytes' hash: what it names never changes.
        'Cache-Control': 'private, max-age=31536000, immutable',
      })
    }),
  )

  app.get(
    `${base}/:id/http/:saved`,
    route('read', async (c, sessions) => {
      const { id: saved, meta, bytes } = await sessions.httpBody(idOf(c), c.req.param('saved') ?? '', browserUser(c))
      // Untrusted bytes from whatever server answered (#1292). Plain text and JSON
      // are shown as text; everything else, HTML and SVG included, only downloads.
      // Nothing in either may run, and no other site may embed it.
      const viewable = /^(text\/plain|application\/(?:[\w.+-]+\+)?json)\b/i.test(meta.content_type ?? '')
      return c.body(new Uint8Array(bytes), 200, {
        'Content-Type': viewable ? 'text/plain; charset=utf-8' : 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Disposition': `${viewable ? 'inline' : 'attachment'}; filename="response-${saved.slice(0, 8)}.${viewable ? 'txt' : 'bin'}"`,
        'Cache-Control': 'private, no-store',
      })
    }),
  )

  app.post(
    `${base}/:id/messages`,
    limit,
    route('write', async (c, sessions) => {
      const body = await jsonBody(c, SendBody, undefined)
      if (!body.ok) return body.response
      const tagScans = body.value.tagScans ? { tagScans: uniqueScans(body.value.tagScans) } : {}
      // While a turn runs, the message waits in the session's queue (#6386).
      const turn = await sessions.send(idOf(c), browserUser(c), body.value.text, { ...tagScans, queue: true })
      return c.json({ turn_id: turn.turnId, ...(turn.queued ? { queued: true, position: turn.queued.position } : {}) }, 202)
    }),
  )

  // The session's queue (#6386): what waits to run after its turn, removed or edited until it starts.
  app.get(
    `${base}/:id/queue`,
    route('read', async (c, sessions) => c.json(await sessions.queued(idOf(c), browserUser(c)))),
  )

  app.delete(
    `${base}/:id/queue/:entry`,
    limit,
    route('write', async (c, sessions) => c.json(await sessions.removeQueued(idOf(c), browserUser(c), c.req.param('entry') ?? ''))),
  )

  app.patch(
    `${base}/:id/queue/:entry`,
    limit,
    route('write', async (c, sessions) => {
      const body = await jsonBody(c, EditQueuedBody, undefined)
      if (!body.ok) return body.response
      return c.json(await sessions.editQueued(idOf(c), browserUser(c), c.req.param('entry') ?? '', body.value.text))
    }),
  )

  app.post(
    `${base}/:id/interrupt`,
    limit,
    route('write', async (c, sessions) =>
      c.json({ interrupted: await sessions.interrupt(idOf(c), browserUser(c)) }),
    ),
  )

  app.post(
    `${base}/:id/handoff`,
    limit,
    route('write', async (c, sessions) =>
      c.json(sessionView(await sessions.handoff(idOf(c), browserUser(c), browserUser(c)), browserUser(c))),
    ),
  )

  app.delete(
    `${base}/:id/handoff`,
    limit,
    route('write', async (c, sessions) => {
      const cancelled = await sessions.cancelHandoff(idOf(c), browserUser(c))
      return c.json({ cancelled, session: sessionView(await sessions.get(idOf(c), browserUser(c)), browserUser(c)) })
    }),
  )

  app.post(
    `${base}/:id/fork`,
    limit,
    route('write', async (c, sessions) => {
      const body = await jsonBody(c, ForkBody, {})
      if (!body.ok) return body.response
      const child = await sessions.fork(idOf(c), browserUser(c), {
        ...(body.value.title ? { title: body.value.title } : {}),
        ...(body.value.up_to === undefined ? {} : { upTo: body.value.up_to }),
        audit: { surface: 'http', clientIp: deps.remoteAddress(c) },
        rateLimited: true,
        // A budget of its own is the user's to give, like a raise (#823).
        freshBudget: true,
      })
      return c.json({ session: sessionView(child, browserUser(c)) }, 201)
    }),
  )

  app.patch(
    `${base}/:id`,
    limit,
    route('write', async (c, sessions) => {
      const body = await jsonBody(c, UpdateBody, undefined)
      if (!body.ok) return body.response
      const session = await sessions.edits.update(idOf(c), browserUser(c), {
        ...(body.value.title === undefined ? {} : { title: body.value.title }),
        ...(body.value.done ? { done: true as const } : {}),
        ...(body.value.archived === undefined ? {} : { archived: body.value.archived }),
      }, { surface: 'http', clientIp: deps.remoteAddress(c) })
      return c.json({ session: sessionView(session, browserUser(c)) })
    }),
  )

  app.post(
    `${base}/:id/budget`,
    limit,
    route('write', async (c, sessions) => {
      const body = await jsonBody(c, BudgetBody, undefined)
      if (!body.ok) return body.response
      const session = await sessions.raiseBudget(idOf(c), browserUser(c), body.value.add_usd, {
        surface: 'http',
        clientIp: deps.remoteAddress(c),
      })
      return c.json({ session: sessionView(session, browserUser(c)) })
    }),
  )

  app.get(
    `${base}/:id/events`,
    route('read', async (c, sessions) => {
      const id = idOf(c)
      // Last-Event-ID first: an EventSource reconnects to the same URL, `?after=`
      // included, and adds the last seq it got, which is where to resume. One
      // that is not a seq is refused like a bad `limit`, not replayed from 0.
      let after = 0
      for (const [name, raw] of [
        ['Last-Event-ID', c.req.header('last-event-id')],
        ['after', c.req.query('after')],
      ] as const) {
        if (raw === undefined) continue
        const seq = seqFrom(raw)
        if (seq === undefined) return c.json({ detail: `${name} must be a non-negative integer` }, 400)
        after = seq
        break
      }
      // Checks visibility before the stream starts, so an unknown id is a 404, not an empty stream.
      await sessions.get(id, browserUser(c))
      // No proxy in the path may buffer this (spec §8.4); X-Accel-Buffering
      // asks nginx-based ingresses not to.
      c.header('X-Accel-Buffering', 'no')
      c.header('Cache-Control', 'no-cache')
      return streamSSE(c, async (stream) => {
        const controller = new AbortController()
        stream.onAbort(() => controller.abort())
        const onShutdown = () => controller.abort()
        deps.shutdown.addEventListener('abort', onShutdown, { once: true })
        if (deps.shutdown.aborted) controller.abort()
        const keepalive = setInterval(() => {
          void stream.write(': keepalive\n\n').catch(() => controller.abort())
        }, SSE_KEEPALIVE_MS)
        try {
          const events = await sessions.attach(id, browserUser(c), { afterSeq: after, signal: controller.signal })
          for await (const { seq, event } of events) {
            await stream.writeSSE({ id: String(seq), data: JSON.stringify(event) })
          }
        } finally {
          clearInterval(keepalive)
          deps.shutdown.removeEventListener('abort', onShutdown)
          controller.abort()
        }
      })
    }),
  )
}

/** The session routes (#300); their event streams end when the app closes. */
export const route: RouteModule = {
  register(app, deps, shutdown) {
    registerSessionRoutes(app, {
      sessions: deps.sessions,
      ready: ready(deps),
      remoteAddress: deps.remoteAddress,
      origins: deps.origins,
      shutdown,
    })
  },
}
