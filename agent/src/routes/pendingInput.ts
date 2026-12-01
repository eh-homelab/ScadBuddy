import { type Span, SpanKind } from '@opentelemetry/api'
import type { Hono } from 'hono'
import { z } from 'zod'
import { ApprovalError, conflictReason } from '../approvals/service.js'
import { BACK_REPLIES } from '../harness/attention.js'
import { ANSWER_MAX } from '../harness/questions.js'
import { parseRequestId, type RequestId } from '../gate/ids.js'
import { WorkflowNotFoundError } from '@temporalio/common'
import { REFUSAL_STATUS, RESPONSE_MAX, RespondRefusal, validateRespond } from '../gate/validate.js'
import type { OriginPolicy } from '../http/origins.js'
import { QuestionError } from '../gate/questions.js'
import type { SessionManager } from '../sessions/manager.js'
import { canSee, type InputOutcome, type Owner, PROTOCOL_VERSION } from '../sessions/protocol.js'
import { approvalEntry, questionEntry } from '../gate/projection.js'
import { responseHash } from '../gate/canonical.js'
import { DurableUnavailable } from '../gate/durable.js'
import type { PendingInputEntry } from '../gate/projection.js'
import { roleOf } from '../gate/role.js'
import { isUuid } from '../harness/stateDirs.js'
import { BROWSER_USER } from './approvals.js'
import { browserUser } from '../auth/browserSession.js'
import { jsonBodyLimit, type RemoteAddress, uiReadProblem, uiRequestProblem } from './guard.js'
import { ready, type RouteModule } from './module.js'
import { linkTo, recordFailure, traceparentOf, tracer } from '../telemetry/trace.js'
import { streamSSE } from 'hono/streaming'
import type { PendingChanges } from '../gate/changes.js'
import { SSE_KEEPALIVE_MS } from './sessions.js'

// GET /api/v1/ai/pending-input (#815; durable-agents spec §6.6, PR #1070): every
// tool call parked on a person that the browser user may answer, in one shape,
// for the Assistant badge. One Postgres read of the union of the pending rows of
// `ai_approvals` (kind `approval`: MCP prepares, which have no session), of
// `ai_questions` (kind `answer`: questions, #940, and attention requests, #815),
// and of `ai_pending_input`, durable sessions' projection, never a Query per
// workflow. A durable entry past its timer whose worker has not resolved it yet is
// listed `expiring`, and the badge does not count it.
//
// GET /api/v1/ai/sessions/{id}/pending-input answers for one session: the same read
// narrowed to it, from the same rows, never a Query of its workflow (#7311: a closed
// workflow, archived after Temporal's retention, cannot be queried).
//
// Both are reads, behind guard.ts `uiReadProblem` like the approvals list. An
// approval carries its scrubbed summary and input hash, never its input; an answer
// carries its prompt (the question or the attention message), which the gate
// stored with the turn's secrets redacted. Other principals read through the
// `pending_input_list` and `sessions_pending_input` tools (tools/pendingInput.ts).
//
// POST /api/v1/ai/pending-input/{request_id} is §6.6's `respond`: one route
// that answers any entry the reads list, dispatching on the id's prefix: an
// `approval:` or `question:` id to its store, after the gate's shared validator
// (gate/validate.ts); a `durable:` id to the session's workflow as the `respond`
// Update, whose validator is the same. A `flow:` id, or any other, is stale until
// flows exist (plan 5b ruling 2). The body names the entry's kind, and the route
// refuses, in this order, an unknown id (404, stale), an entry no longer pending
// (409, whatever the body's kind), and a body that does not match the entry (400):
//
//   approval  {"kind": "approval", "decision": "approve" | "deny", "input_hash"?: "<64 hex>"}
//   question  {"kind": "answer", "answers": {"<question>": "…" | ["…", …]}}
//             (a list only for a multi-select, its picks joined with ", ", so no pick may contain ", ")
//   attention {"kind": "answer", "choice": "<one of its options>"} or {"kind": "answer", "text": "…"}
//
// It is a write from the UI, so it passes guard.ts `uiRequestProblem` and acts
// as the browser user, like the approval decisions. Those routes
// (/api/v1/ai/approvals/:id/approve|deny, `ai_approvals` ids only) and
// `sessions_approve` / `sessions_deny` (any approval id, `durable:` included) stay
// as aliases for the `approval` kind (§6.6, "Classic sessions"). The chat socket's
// old `approval.decision` and `question.answer` are gone (#7323).

export type { PendingInputEntry }

export type PendingInputRouteDeps = {
  sessions: SessionManager | undefined
  ready: () => Promise<boolean>
  /**
   * Whether this process holds the input-hash key too (api/dataHealth.ts `ready`): an answer is
   * audited with its input's hash (gate/questions.ts), so a respond waits for it. `ready` when absent.
   */
  keyReady?: () => Promise<boolean>
  remoteAddress: RemoteAddress
  origins: OriginPolicy
  /** The pending tables' change ticks (gate/changes.ts); without them the changes stream is 503. */
  changes?: PendingChanges | undefined
  /** Ends the changes streams when the app closes. */
  shutdown?: AbortSignal | undefined
}

/**
 * GET /api/v1/ai/pending-input/changes (#815): an event stream that sends `changed`, with no
 * data, when it opens and whenever anything parked on a person may have opened or closed
 * (gate/changes.ts), so the badge re-reads `GET /pending-input` at once rather than on its
 * 15 s poll, which a background tab's throttled timers stretch. It names no entry, so it
 * tells nobody anything a read would not; it is a read behind the same guard.
 */
export const PENDING_CHANGES_PATH = '/api/v1/ai/pending-input/changes'

declare module '../app.js' {
  interface AppDeps {
    /** The pending tables' change ticks (gate/changes.ts); left out without the event bus. */
    pendingChanges?: PendingChanges | undefined
  }
}

const NOT_CONFIGURED = 'AI features are not set up in this process'
const NOT_READY = "AI unavailable: the API does not serve the agent's CRUD areas yet"
const NO_KEY = 'AI unavailable: the API has not released the input-hash key yet; try again'

/**
 * The response body. `summaries_truncated`: more undismissed `done` summaries
 * are pending than are listed (gate/questions.ts PENDING_CAP), so a count
 * of them is a lower bound.
 */
export type PendingInputPage = { entries: PendingInputEntry[]; summaries_truncated: boolean }

/**
 * Every entry `principal` may see (plan 5b ruling 10): for the browser user, all of
 * them. For anyone else, the approvals it may see (all of them with the approval
 * grant; else its own sessions' and its own MCP prepares), and the answers of the
 * sessions it owns. `sessionId` narrows it to one session; `grant` is whether `principal`
 * holds the approval grant, where the caller has read it already; `browserAnswers` `all` lists that
 * session's parked answers to a browser user who does not own it.
 */
export async function pendingInput(
  sessions: SessionManager,
  principal: Owner = BROWSER_USER,
  filter: { sessionId?: string; runs?: boolean; grant?: boolean; browserAnswers?: 'own' | 'all' } = {},
): Promise<PendingInputPage> {
  const browser = principal.kind === 'browser'
  const grant = !browser && (filter.grant ?? (await sessions.approvals.holdsGrant(principal)))
  // A flow run's own parked calls are the person's (#2482, spec 2026-10-11 §4.5): in the
  // browser user's aggregate read, the badge's, and in no other principal's.
  const withRuns = browser && filter.runs === true && filter.sessionId === undefined
  const [approvals, { questions: answers, summariesTruncated }, durable, own] = await Promise.all([
    // Each list is capped, so one session's read asks for that session's rows only. An approval
    // is an MCP prepare, which no session has. Its list checks the principal's access (and its
    // grant) itself, on purpose: `grant` here only shapes the projection's filter.
    filter.sessionId === undefined ? sessions.approvals.listVisiblePending(principal) : Promise.resolve([]),
    sessions.questions.listPending(principal, filter.sessionId),
    sessions.projection.entries({
      ...(filter.sessionId === undefined ? {} : { sessionId: filter.sessionId }),
      ...(browser ? { ownAnswers: filter.browserAnswers !== 'all' } : { ownedBy: principal, allApprovals: grant }),
    }),
    withRuns ? sessions.queue.ownEntries() : Promise.resolve([]),
  ])
  const runEntries: PendingInputEntry[] = own.map(({ run, starter_session, entry }) => ({
    id: entry.id,
    kind: entry.kind,
    session_id: null,
    tool: entry.fn,
    summary: '',
    input_hash: null,
    prompt: entry.kind === 'answer' ? (entry.prompt ?? '') : '',
    requested_by: null,
    responders: ['browser'],
    // An entry with no `since` of its own sorts by when its run last moved, not first.
    created_at: entry.since ?? run.updated_at,
    expires_at: null,
    run: { id: run.id, name: run.name, hop: entry.hop, reason: entry.reason, starter_session },
  }))
  const inSession = (e: PendingInputEntry) => filter.sessionId === undefined || e.session_id === filter.sessionId
  const entries: PendingInputEntry[] = [
    ...approvals.map(approvalEntry),
    ...answers.map(questionEntry).filter(inSession),
    ...durable,
    ...runEntries,
  ]
  return { entries: entries.sort((a, b) => a.created_at.localeCompare(b.created_at)), summaries_truncated: summariesTruncated }
}

/**
 * One session's entries, as `principal` may see them: the aggregate read narrowed to the
 * session, so both lists read the record (`ai_pending_input`, R5) and filter alike. A
 * decided entry's row is gone from the record, and a session whose workflow closed, or that
 * Temporal no longer has (archived after its retention), lists what its record holds, never
 * asking Temporal (#7311). The session's creator sees its parked calls as its owner does.
 * Undefined when there is no such session for the principal, before the read or after it.
 */
export async function sessionPendingInput(
  sessions: SessionManager,
  principal: Owner,
  sessionId: string,
): Promise<PendingInputPage | undefined> {
  if (!isUuid(sessionId)) return undefined
  const access = await sessionAccess(sessions, principal, sessionId)
  if (!access) return undefined
  const page = await pendingInput(sessions, principal, { sessionId, ...access })
  // Again, over what was read: the session may have been forgotten or handed off, or the grant
  // revoked, since the first check.
  return (await sessionAccess(sessions, principal, sessionId)) ? page : undefined
}

/** How `principal` may read one session's entries; undefined when it may not, or there is no such session. */
async function sessionAccess(
  sessions: SessionManager,
  principal: Owner,
  sessionId: string,
): Promise<{ grant: boolean; browserAnswers: 'own' | 'all' } | undefined> {
  const session = await sessions.projection.session(sessionId)
  if (!session) return undefined
  const grant = principal.kind !== 'browser' && (await sessions.approvals.holdsGrant(principal))
  const own = canSee(principal, { owner: session.owner, creator: session.creator, offer: null })
  if (principal.kind !== 'browser' && !grant && !own) return undefined
  return { grant, browserAnswers: session.creator.kind === 'browser' ? 'all' : 'own' }
}

/** A response's cap (gate/validate.ts, plan 5b ruling 1). */
export { RESPONSE_MAX }

const answerText = z.string().min(1).max(ANSWER_MAX)

/** The body of a respond; which answer shape applies is the entry's, checked in `respond`. */
export const RespondBody = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('approval'),
    decision: z.enum(['approve', 'deny']),
    input_hash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('answer'),
    answers: z.record(z.string(), z.union([answerText, z.array(answerText).min(1)])).optional(),
    choice: answerText.optional(),
    text: answerText.optional(),
  }),
])
export type RespondBody = z.infer<typeof RespondBody>

export type RespondResult = { id: string; kind: PendingInputEntry['kind']; outcome: InputOutcome }

/**
 * A refused respond, with the HTTP status the route answers. A 409's `reason` says
 * how the entry ended, as a clause the panel shows ("it was already answered"), so it
 * never has to guess one (#1400).
 */
export class RespondError extends Error {
  override name = 'RespondError'
  readonly status: 400 | 403 | 404 | 409 | 410 | 413 | 503
  readonly reason: string | undefined
  /** A 409 from an entry shown to have ended; any other 409 may come from an entry that still waits. */
  readonly ended: boolean
  constructor(status: 400 | 403 | 404 | 409 | 410 | 413 | 503, message: string, reason?: string, ended = false) {
    super(message)
    this.status = status
    this.reason = reason
    this.ended = ended
  }
}

/** How a question that is no longer pending ended, as a clause. */
function endedReason(entry: { outcome: 'answered' | 'cancelled' | 'timed_out' | 'reconnected' | null; reason: string | null }): string {
  if (entry.outcome === 'answered') return 'it was already answered'
  if (entry.outcome === 'reconnected') return entry.reason ?? 'the ScadBuddy tab is connected again'
  return entry.reason ?? (entry.outcome === 'timed_out' ? 'nobody replied in time' : 'it was cancelled')
}

const QUESTION_STATUS = { not_found: 404, forbidden: 403, conflict: 409, invalid: 400 } as const

/** A validator refusal as the route answers it; `reason` says how an ended entry ended. */
function refused(err: RespondRefusal, reason?: string): RespondError {
  return new RespondError(REFUSAL_STATUS[err.code], err.message, err.code === 'resolved' ? reason : undefined, err.code === 'resolved')
}

/**
 * §6.6 `respond` for the classic stores: answers the entry `requestId` names as
 * `principal`. The entry is read, then checked with the gate's shared validator
 * (gate/validate.ts), which refuses an entry no longer pending, a body whose kind is
 * not the entry's, and an answer that does not fit it: a question needs one answer
 * per question, keyed by its text; an attention request one of its options as
 * `choice`, or its own words as `text`. An unknown or stale id is refused first.
 */
export async function respond(
  sessions: SessionManager,
  principal: Owner,
  requestId: string,
  body: RespondBody,
  where: { clientIp?: string | undefined } = {},
): Promise<RespondResult> {
  const parsed = parseRequestId(requestId)
  const stale = new RespondError(404, `no pending input ${requestId}: it is stale or was never asked`)
  if (parsed?.store === 'durable') return respondDurable(sessions, principal, parsed, requestId, body, stale, where)
  if (parsed?.store !== 'approval' && parsed?.store !== 'question') throw stale
  // The classic stores authorize other principals themselves (sessions_approve calls them directly).
  if (principal.kind !== 'browser') throw new RespondError(403, 'only the user in the ScadBuddy panel responds through this route')
  const rowId = parsed.rowId
  const request = { requestId, response: body, responder: principal, role: 'browser' as const }

  if (parsed.store === 'approval') {
    try {
      // Read first, as a question is: an unknown id is stale whatever the body names
      // (#1358), and one already decided is a 409 before its kind is checked (#1479).
      const approval = await sessions.approvals.get(rowId, principal)
      let decision: 'approve' | 'deny'
      try {
        const valid = validateRespond(
          {
            id: requestId,
            kind: 'approval',
            state: approval.decision === null ? 'pending' : 'resolved',
            inputHash: approval.inputHash,
            requestedBy: approval.requestedBy,
            sessionOwner: null,
            sessionCreator: null,
          },
          request,
        )
        decision = 'decision' in valid ? valid.decision : 'deny'
      } catch (err) {
        if (err instanceof RespondRefusal) throw refused(err, conflictReason(approval))
        throw err
      }
      const decided = await sessions.approvals.decide(principal, rowId, decision === 'approve', {
        ...(body.kind === 'approval' && body.input_hash !== undefined ? { inputHash: body.input_hash } : {}),
        clientIp: where.clientIp,
      })
      return { id: requestId, kind: 'approval', outcome: decided.decision === 'approved' ? 'approved' : 'denied' }
    } catch (err) {
      if (err instanceof ApprovalError) throw new RespondError(err.status, err.message, err.reason, err.code === 'conflict')
      throw err
    }
  }

  const entry = await sessions.questions.entry(rowId)
  if (!entry) throw stale
  const ended = (now: NonNullable<typeof entry>) => new RespondError(409, `${requestId} is no longer waiting for an answer`, endedReason(now), true)
  // #815 §2: "I'm back" to a request the tab's return already ended is the service's
  // no-op success, not a conflict: let it through for answer() to take (#1538).
  const backAfterReconnect =
    body.kind === 'answer' &&
    entry.kind === 'attention' &&
    entry.outcome === 'reconnected' &&
    BACK_REPLIES.includes(body.choice ?? body.text ?? '')
  let answers: string[]
  try {
    const valid = validateRespond(
      {
        id: requestId,
        kind: 'answer',
        state: entry.pending || backAfterReconnect ? 'pending' : 'resolved',
        inputHash: null,
        requestedBy: null,
        sessionOwner: null,
        sessionCreator: null,
        ...(entry.kind === 'attention'
          ? { options: entry.questions[0]?.options.map((o) => o.label) ?? [] }
          : { questions: entry.questions.map((q) => ({ question: q.question, multiSelect: q.multiSelect })) }),
      },
      request,
    )
    answers = 'answers' in valid ? valid.answers : []
  } catch (err) {
    if (err instanceof RespondRefusal) throw err.code === 'resolved' ? ended(entry) : refused(err)
    throw err
  }
  try {
    await sessions.questions.answer(
      principal,
      { v: PROTOCOL_VERSION, type: 'question.answer', sessionId: entry.sessionId, id: rowId, answers },
      { clientIp: where.clientIp },
    )
  } catch (err) {
    if (err instanceof QuestionError && err.code === 'conflict') {
      // It ended between the read above and the answer: say how.
      // A failed re-read must not turn the 409 into a 500: fall through without a reason.
      const now = await sessions.questions.entry(rowId).catch(() => undefined)
      if (now && !now.pending) throw ended(now)
    }
    if (err instanceof QuestionError) throw new RespondError(QUESTION_STATUS[err.code], err.message)
    throw err
  }
  return { id: requestId, kind: 'answer', outcome: 'answered' }
}

/**
 * `respond` for a person's answer to the entry's task (#9275, gate/pendingTasks.ts): `taken`;
 * `retry` for a 503, as the panel would try it again; `ended` for a 409 whose entry is no longer
 * waiting (answered in the panel at the same time); `refused` for any other refusal.
 */
export async function respondFromTask(
  sessions: SessionManager,
  principal: Owner,
  requestId: string,
  body: RespondBody,
): Promise<'taken' | 'refused' | 'ended' | 'retry'> {
  try {
    await respond(sessions, principal, requestId, body)
    return 'taken'
  } catch (err) {
    if (!(err instanceof RespondError)) throw err
    if (err.status === 503) return 'retry'
    // A durable entry in `resolving` (the panel's answer is being written,
    // temporal/session/gate.ts `SessionGate` `#resolve`) is a 409 that is not `ended`, so it is
    // `refused`: a resolve that fails puts the entry back to `pending`, and its task must open
    // again. The cost is a short window: a pass that reads the entries before the resolve's row
    // write lands opens the task again, and the phone is notified once more.
    return err.status === 409 && err.ended ? 'ended' : 'refused'
  }
}

/**
 * `respond` for a durable session's entry: the session must be durable; the route
 * decides the role (gate/role.ts). An entry whose row is its record (R5, plan Step 9.7) is
 * validated and decided in that row's transaction, and its workflow is then woken
 * (DurableGate.respond); any other entry is validated and resolved by the workflow's
 * `respond` Update (spec §6.6). Its refusals keep their status; a workflow that is gone is
 * stale, and one whose worker does not answer is a 503 the caller may retry.
 */
async function respondDurable(
  sessions: SessionManager,
  principal: Owner,
  parsed: Extract<RequestId, { store: 'durable' }>,
  requestId: string,
  body: RespondBody,
  stale: RespondError,
  where: { clientIp?: string | undefined },
): Promise<RespondResult> {
  const session = await sessions.projection.session(parsed.sessionId)
  if (!session) throw stale
  const grant = principal.kind !== 'browser' && (await sessions.approvals.holdsGrant(principal))
  const role = roleOf(principal, session, grant)
  // A flow run's calls are the person's (#2482, spec 2026-10-11 §4.2): no approval grant
  // decides one. The workflow's validator refuses it too; this answers before asking it.
  if (role === 'grant' && (await sessions.projection.inRun(requestId))) {
    throw new RespondError(403, "a flow run's calls are decided by the person in the ScadBuddy UI, never by an approval grant")
  }
  if (!sessions.durable) throw new RespondError(503, 'durable sessions need Temporal, and this agent service has none configured')
  if (!role) {
    throw new RespondError(
      403,
      `${principal.label} may not respond: outward actions need a human approval in the ScadBuddy UI, ` +
        'and another agent needs a per-token approval grant (spec §6, §8.2)',
    )
  }
  // No kind accepts `owner` (gate/validate.ts), so it is refused here, with no Update sent.
  if (role === 'owner') {
    throw new RespondError(
      403,
      "an approval grant is for approving another agent's outward actions, never your own; ask the user in the ScadBuddy UI",
    )
  }
  // The decision's own trace, as a classic one's (approvals/service.ts `decisionSpan`): a child
  // of the request that made it, linked to the parked call's span (#5041).
  const decision = body.kind === 'approval' ? await decisionSpan(sessions, requestId, parsed.sessionId, principal) : undefined
  try {
    // An entry that has ended is answered from its response row (resolve_input writes it in the
    // transaction that removes the entry), never by asking its workflow, which may have gone
    // on or be gone: the same decision again by the same responder is that decision's outcome
    // (#3717), anything else a 409 saying how (#1400, #1479).
    if (await sessions.projection.recorded(requestId)) {
      const done = await repeated(sessions, requestId, body, principal)
      if (done) {
        decision?.setAttribute('scadbuddy.outcome', done.outcome)
        return done
      }
      const ended = await endedConflict(sessions, requestId)
      if (ended) throw ended
    }
    const out = await sessions.durable.respond(parsed.sessionId, { request_id: requestId, response: body, responder: principal, role })
    decision?.setAttribute('scadbuddy.outcome', out.outcome)
    // An answer's audit row, as classic's (#1075); best effort, as classic's `audited` is.
    if (out.outcome === 'answered') await sessions.questions.auditGateAnswer(principal, requestId, where).catch(() => {})
    return { id: requestId, kind: out.kind, outcome: out.outcome }
  } catch (err) {
    if (err instanceof RespondRefusal) {
      // A retry after the run continued as new (#3717): the Update ID is per run, so the
      // new run refuses a decision the old one took. The same decision by the same
      // responder is that decision's outcome, read from the record, not a refusal, and
      // its span says so, with no error (#5045).
      if (err.code === 'resolved' || err.code === 'stale') {
        const done = await repeated(sessions, requestId, body, principal)
        if (done) {
          decision?.setAttribute('scadbuddy.outcome', done.outcome)
          return done
        }
      }
    }
    if (decision) recordFailure(decision, err)
    if (err instanceof RespondRefusal) {
      if (err.code === 'resolved' || err.code === 'stale') throw (await endedConflict(sessions, requestId)) ?? refused(err)
      throw refused(err)
    }
    if (err instanceof WorkflowNotFoundError) throw (await endedConflict(sessions, requestId)) ?? stale
    if (err instanceof DurableUnavailable) throw new RespondError(503, err.message)
    throw err
  } finally {
    decision?.end()
  }
}

/**
 * An approval decision's `agent.approval` span, its context written on the entry (#5041); undefined
 * when the entry is gone. A write that fails leaves the turn's resume a root, never the decision.
 */
async function decisionSpan(sessions: SessionManager, requestId: string, sessionId: string, by: Owner): Promise<Span | undefined> {
  const parked = await sessions.projection.parkTrace(requestId).catch(() => undefined)
  if (!parked) return undefined
  const link = linkTo(parked.traceparent)
  const span = tracer().startSpan('agent.approval', {
    kind: SpanKind.INTERNAL,
    ...(link ? { links: [link] } : {}),
    attributes: {
      'scadbuddy.approval_id': requestId,
      'scadbuddy.tool': parked.tool,
      // Every parked approval is outward: only a call `decide` finds `needs_approval` parks,
      // and that decision's tier is always outward (harness/permissions.ts, #5045).
      'scadbuddy.tier': 'outward',
      'scadbuddy.outcome': 'unknown',
      'scadbuddy.wait_seconds': Math.max((Date.now() - parked.createdAt.getTime()) / 1000, 0),
      'scadbuddy.session_id': sessionId,
      'scadbuddy.decided_by_kind': by.kind,
    },
  })
  const traceparent = traceparentOf(span)
  if (traceparent) await sessions.projection.markDecision(requestId, traceparent).catch(() => {})
  return span
}

/**
 * An AgentSession entry that has ended, as classic answers one (#1400, #1479): a 409 saying how,
 * whatever kind the body names, from its response row; undefined when it has none (never asked).
 */
async function endedConflict(sessions: SessionManager, requestId: string): Promise<RespondError | undefined> {
  const done = await sessions.projection.recorded(requestId).catch(() => undefined)
  if (!done) return undefined
  const reconnected = done.outcome === 'cancelled' && (done.response as { reconnected?: unknown } | null)?.reconnected === true
  const how =
    done.kind === 'approval'
      ? done.outcome === 'approved' || done.outcome === 'denied'
        ? `it was already ${done.outcome}`
        : (done.reason ?? (done.outcome === 'expired' ? 'nobody decided before it expired' : 'it was cancelled'))
      : endedReason({ outcome: reconnected ? 'reconnected' : done.outcome === 'expired' ? 'timed_out' : (done.outcome as 'answered' | 'cancelled' | 'timed_out'), reason: done.reason })
  const what = done.kind === 'approval' ? 'an approval' : 'an answer'
  return new RespondError(409, `${requestId} is no longer waiting for ${what}`, how, true)
}

/**
 * A request already decided exactly as `body` says, by `principal`: its recorded outcome. An
 * approval is the same when its decision is; an answer when the hash of the response
 * the person sent (`ai_input_responses.response_hash`, #3724) is.
 */
async function repeated(sessions: SessionManager, requestId: string, body: RespondBody, principal: Owner): Promise<RespondResult | undefined> {
  const done = await sessions.projection.recorded(requestId)
  if (!done || done.kind !== body.kind) return undefined
  // #815 §2: "I'm back" to a tab wait the tab's return already ended (an AgentSession's, #5003)
  // is the no-op success a classic one's is (#1538).
  const reconnected = done.outcome === 'cancelled' && (done.response as { reconnected?: unknown } | null)?.reconnected === true
  if (reconnected && body.kind === 'answer' && BACK_REPLIES.includes(body.choice ?? body.text ?? '')) return { id: requestId, kind: 'answer', outcome: 'answered' }
  // `role` is left out on purpose, though respondUpdateId hashes it: the recorded
  // responder must be this principal, and one principal answers a request in one role.
  if (done.responder.kind !== principal.kind || done.responder.id !== principal.id) return undefined
  const same =
    body.kind === 'approval'
      ? (done.response as { decision?: string } | null)?.decision === body.decision
      : done.responseHash !== null && done.responseHash === responseHash(body)
  return same ? { id: requestId, kind: done.kind, outcome: done.outcome } : undefined
}

export function registerPendingInputRoutes(app: Hono, deps: PendingInputRouteDeps): void {
  app.get(PENDING_CHANGES_PATH, (c) => {
    const problem = uiReadProblem(c, deps.origins, deps.remoteAddress, 'pending input reads')
    if (problem) return c.json({ detail: problem }, 403)
    const changes = deps.changes
    if (!changes) return c.json({ detail: 'the event bus is not running, so changes are not streamed; poll /api/v1/ai/pending-input' }, 503)
    c.header('X-Accel-Buffering', 'no')
    c.header('Cache-Control', 'no-cache')
    return streamSSE(c, async (stream) => {
      const done = new AbortController()
      const end = () => done.abort()
      stream.onAbort(end)
      deps.shutdown?.addEventListener('abort', end, { once: true })
      if (deps.shutdown?.aborted) end()
      // One write at a time, and at most one waiting behind it: ticks carry nothing, so a
      // burst while a write is open is one more tick.
      let writing: Promise<void> | undefined
      let again = false
      const tick = () => {
        if (writing) {
          again = true
          return
        }
        writing = stream
          .writeSSE({ event: 'changed', data: '' })
          .catch(end)
          .finally(() => {
            writing = undefined
            if (again) {
              again = false
              tick()
            }
          })
      }
      const off = changes.subscribe(tick)
      const keepalive = setInterval(() => void stream.write(': keepalive\n\n').catch(end), SSE_KEEPALIVE_MS)
      try {
        tick()
        if (!done.signal.aborted) await new Promise((resolve) => done.signal.addEventListener('abort', resolve, { once: true }))
      } finally {
        off()
        clearInterval(keepalive)
        deps.shutdown?.removeEventListener('abort', end)
      }
    })
  })

  app.get('/api/v1/ai/pending-input', async (c) => {
    const problem = uiReadProblem(c, deps.origins, deps.remoteAddress, 'pending input reads')
    if (problem) return c.json({ detail: problem }, 403)
    if (!deps.sessions) return c.json({ detail: NOT_CONFIGURED }, 503)
    if (!(await deps.ready())) return c.json({ detail: NOT_READY }, 503)
    return c.json(await pendingInput(deps.sessions, browserUser(c), { runs: true }))
  })

  app.get('/api/v1/ai/sessions/:id/pending-input', async (c) => {
    const problem = uiReadProblem(c, deps.origins, deps.remoteAddress, 'pending input reads')
    if (problem) return c.json({ detail: problem }, 403)
    if (!deps.sessions) return c.json({ detail: NOT_CONFIGURED }, 503)
    if (!(await deps.ready())) return c.json({ detail: NOT_READY }, 503)
    const page = await sessionPendingInput(deps.sessions, browserUser(c), c.req.param('id'))
    return page ? c.json(page) : c.json({ detail: `no session ${c.req.param('id')}` }, 404)
  })

  // Anything over the cap is 413 unread.
  app.post('/api/v1/ai/pending-input/:id', jsonBodyLimit(RESPONSE_MAX), async (c) => {
    const problem = uiRequestProblem(c, deps.origins, deps.remoteAddress, 'responses to the assistant')
    if (problem) return c.json({ detail: problem }, 403)
    if (!deps.sessions) return c.json({ detail: NOT_CONFIGURED }, 503)
    if (!(await deps.ready())) return c.json({ detail: NOT_READY }, 503)
    if (deps.keyReady && !(await deps.keyReady())) return c.json({ detail: NO_KEY, retry: true }, 503)
    const type = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (type !== 'application/json') return c.json({ detail: 'request body must be application/json' }, 415)
    let body: RespondBody
    try {
      body = RespondBody.parse(JSON.parse(await c.req.text()))
    } catch (err) {
      const detail =
        err instanceof z.ZodError
          ? err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')
          : 'body is not valid JSON'
      return c.json({ detail }, 400)
    }
    try {
      return c.json(await respond(deps.sessions, browserUser(c), c.req.param('id'), body, { clientIp: deps.remoteAddress(c) }))
    } catch (err) {
      if (err instanceof RespondError) {
        // `stale` marks the agent's own 404, so the panel can tell it from one a proxy or
        // an older replica without this route answers: only this one closes the card.
        return c.json(
          {
            detail: err.message,
            ...(err.reason === undefined ? {} : { reason: err.reason }),
            ...(err.status === 404 ? { stale: true } : {}),
            ...(err.status === 503 ? { retry: true } : {}),
          },
          err.status,
        )
      }
      throw err
    }
  })
}

/** The pending-input read and its respond route (#815). */
export const route: RouteModule = {
  register(app, deps, shutdown) {
    registerPendingInputRoutes(app, {
      sessions: deps.sessions,
      ready: ready(deps),
      keyReady: () => deps.database.ready(),
      remoteAddress: deps.remoteAddress,
      origins: deps.origins,
      changes: deps.pendingChanges,
      shutdown,
    })
  },
}
