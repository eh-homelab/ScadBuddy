import { CrudReadError, wellFormed } from '../api/crudRead.js'
import { type CrudTarget, crudOf } from '../api/crudStores.js'
import type { BusEvent } from '../events/bus.js'
import type { Owner } from '../sessions/protocol.js'
import { ANSWER_MAX, cut } from './limits.js'
import type { GateSession, PendingInputEntry } from './projection.js'

// #9275: every entry the assistant parks on a person (an approval, a question, an attention
// request) is also a row of the backend's `tasks`, so the Tasks page and the phone list it, and
// the phone's notifications announce it. This process has no SQL client (#5299): it sends the open
// entries' task forms to core's area `pending-tasks` (tools/go/core/internal/pendingtasks), which
// opens each entry's task once (and again after the entry refused its answer, while the entry still
// waits) and closes the task of an entry that is no longer open (answered in the panel or over MCP,
// expired, denied, cancelled). A person's answer to such a task is kept on
// it by the backend's answer route (backend api/tasks.py `_answer_pending`); this process takes it
// from the same area and gives it to the entry through the one respond path
// (routes/pendingInput.ts `respond`, whose validator is gate/validate.ts), then says whether the
// entry took it. An entry that had already ended (a 409: answered in the panel at the same time)
// closes its task for good, so the phone is not notified again.
//
// A pass runs on each pending-input change (gate/changes.ts), on each `task.changed` of a task with
// no run that is answered (an answer to hand over) or cancelled (a refused answer's task opens
// again at once; `wakesPass`), and every `PASS_INTERVAL_MS`, which also covers what another
// replica's stale list opened. Passes on one replica run one at a time.

/** How often a pass runs with no change heard. */
export const PASS_INTERVAL_MS = 60_000

/** The most entries a list read answers (backend agent_data/pending_input.py `ENTRIES_MAX`, approvals' `LIMIT 500`). */
export const LIST_MAX = 500

/** The longest task title (backend tasks/models.py `TASK_TITLE_MAX`). */
const TITLE_MAX = 500
/** The longest text a context item carries, so a context stays within the task's 16 KiB. */
const CONTEXT_TEXT_MAX = 4_000

/** What `ai_pending_input.gate` keeps that a task form needs (store.ts `GateRecord`). */
export type EntryRecord = {
  questions?: readonly { question: string; multiSelect?: boolean }[]
  options?: readonly string[]
} | null

/** One entry's task, as core's sync takes it. */
export type TaskForm = {
  request_id: string
  title: string
  schema: Record<string, unknown>
  context: Record<string, unknown>[]
  assignee: string | null
  expires_at: string | null
  input_hash: string | null
}

/** An answer a person gave to an entry's task, as core hands it over. */
export type HeldAnswer = {
  task_id: string
  request_id: string
  answer: Record<string, unknown>
  schema: { properties?: Record<string, { title?: string }> }
  responder: string
  input_hash: string | null
}

/** A respond's body (routes/pendingInput.ts `RespondBody`). */
export type RespondShape =
  | { kind: 'approval'; decision: 'approve' | 'deny'; input_hash?: string }
  | { kind: 'answer'; answers?: Record<string, string>; choice?: string; text?: string }

const QUESTION_KEY = /^q([0-9]+)$/

const title = (text: string) => cut(text.trim() || 'The assistant asks', TITLE_MAX)
const firstLine = (text: string) => text.split('\n', 1)[0] ?? ''

/**
 * The task of an open entry, or undefined for one that waits for no person: an entry past its
 * timer (`expiring`), a flow run's call at hop `parent` (it waits for the run's starter session),
 * a `done` summary (it waits for nothing), and a question whose record the workflow holds (its
 * questions are not known here). `owner` is the session's owner, when it has one: the task's
 * assignee when it is a person (`browser`, with the signed-in person's id or `browser`).
 */
export function taskOf(entry: PendingInputEntry, record: EntryRecord, owner: Owner | undefined): TaskForm | undefined {
  if (entry.expiring || entry.run?.hop === 'parent' || entry.attention?.reason === 'done') return undefined
  if (!entry.id.startsWith('durable:') && !entry.id.startsWith('approval:')) return undefined
  const base = {
    request_id: entry.id,
    assignee: owner?.kind === 'browser' ? cut(owner.id, 200) : null,
    expires_at: entry.expires_at,
  }
  if (entry.kind === 'approval') {
    return {
      ...base,
      title: title(`Approve ${entry.tool}?`),
      schema: {
        type: 'object',
        properties: { decision: { type: 'string', title: 'Decision', enum: ['approve', 'deny'] } },
        required: ['decision'],
      },
      // Two keys: drawn as a definition list, as text (frontend ContextBlocks).
      context: [{ Tool: entry.tool, Input: cut(entry.summary, CONTEXT_TEXT_MAX) }],
      input_hash: entry.input_hash,
    }
  }
  if (entry.attention) {
    const options = record?.options ?? []
    if (options.length === 0) return undefined
    return {
      ...base,
      title: title(firstLine(entry.prompt) || 'The assistant needs you'),
      schema: {
        type: 'object',
        properties: { reply: { type: 'string', title: cut(entry.prompt, CONTEXT_TEXT_MAX) || 'Reply', enum: [...options] } },
        required: ['reply'],
      },
      context: [],
      input_hash: null,
    }
  }
  const questions = record?.questions ?? []
  if (questions.length === 0) return undefined
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  questions.forEach((q, i) => {
    const key = `q${i + 1}`
    // The title is the question's own text: the answer goes back keyed by it (`respondOf`).
    properties[key] = { type: 'string', title: q.question, minLength: 1, maxLength: ANSWER_MAX }
    required.push(key)
  })
  return {
    ...base,
    title: title(firstLine(questions[0]?.question ?? entry.prompt)),
    schema: { type: 'object', properties, required },
    context: [],
    input_hash: null,
  }
}

/** The respond body of a task's answer, or undefined when the answer is not one the form asked for. */
export function respondOf(held: HeldAnswer): RespondShape | undefined {
  const a = held.answer
  if (typeof a.decision === 'string') {
    if (a.decision !== 'approve' && a.decision !== 'deny') return undefined
    return { kind: 'approval', decision: a.decision, ...(held.input_hash ? { input_hash: held.input_hash } : {}) }
  }
  if (typeof a.reply === 'string') return { kind: 'answer', choice: a.reply }
  const answers: Record<string, string> = {}
  const properties = held.schema.properties ?? {}
  const keys = Object.keys(properties).filter((k) => QUESTION_KEY.test(k))
  if (keys.length === 0) return undefined
  for (const key of keys) {
    const question = properties[key]?.title
    const value = a[key]
    if (typeof question !== 'string' || typeof value !== 'string') return undefined
    answers[question] = value
  }
  return { kind: 'answer', answers }
}

/** Core's area `pending-tasks`. */
export interface PendingTaskRoutes {
  /**
   * `readAfter`: the `readAt` of the answers read before the list was read. Core closes only the
   * tasks opened before it, so a list from another replica that arrives late closes no newer task.
   */
  sync(tasks: readonly TaskForm[], complete: boolean, readAfter: string): Promise<void>
  /** The answers to hand over, and `readAt`, core's database time before it read them. */
  answers(): Promise<{ answers: HeldAnswer[]; readAt: string }>
  relayed(taskId: string, outcome: Relayed): Promise<void>
}

export class CrudPendingTasks implements PendingTaskRoutes {
  readonly #call: ReturnType<typeof crudOf>

  constructor(target: CrudTarget) {
    this.#call = crudOf(target)
  }

  async sync(tasks: readonly TaskForm[], complete: boolean, readAfter: string): Promise<void> {
    await this.#call('the pending entries’ tasks', '/pending-tasks/sync', {
      body: wellFormed({ tasks, complete, read_after: readAfter }),
    })
  }

  async answers(): Promise<{ answers: HeldAnswer[]; readAt: string }> {
    const { answers, read_at } = await this.#call<{ answers: HeldAnswer[]; read_at: string }>(
      'the answers to the pending entries’ tasks',
      '/pending-tasks/answers',
    )
    return { answers, readAt: read_at }
  }

  async relayed(taskId: string, outcome: Relayed): Promise<void> {
    const body = { task_id: taskId, taken: outcome === 'taken', ...(outcome === 'ended' ? { ended: true } : {}) }
    await this.#call("a task answer's hand-over", '/pending-tasks/relayed', { body })
  }
}

/**
 * A respond's outcome. `retry`: the entry may still take it later (routes/pendingInput.ts
 * `RespondError` 503). `ended`: the entry had already ended (409), so its task must not open again.
 * `refused`: any other refusal.
 */
export type RespondOutcome = 'taken' | 'refused' | 'ended' | 'retry'

/** What the agent tells core of an answer it handed over. */
export type Relayed = Exclude<RespondOutcome, 'retry'>

/**
 * Whether a bus event starts a pass: a `task.changed` of a task with no run (an entry's) that is
 * answered (an answer to hand over) or cancelled (a refused answer, whose task the next sync opens
 * again while its entry waits).
 */
export function wakesPass(event: BusEvent): boolean {
  return event.kind === 'task.changed' && event.run_id == null && (event.state === 'answered' || event.state === 'cancelled')
}

/** What a pass reads and does, outside core's area. */
export type PendingTaskSources = {
  /** The open entries of sessions, each with its record, and whether the read was whole. */
  entries(): Promise<{ rows: { entry: PendingInputEntry; record: EntryRecord }[]; whole: boolean }>
  /** The open MCP approvals (no session), and whether the read was whole. */
  approvals(): Promise<{ entries: PendingInputEntry[]; whole: boolean }>
  session(id: string): Promise<GateSession | undefined>
  /** Gives the answer to the entry as `responder` (a person: the browser owner of that id). */
  respond(responder: Owner, requestId: string, body: RespondShape): Promise<RespondOutcome>
}

export class PendingTasks {
  readonly #routes: PendingTaskRoutes
  readonly #sources: PendingTaskSources
  readonly #log: (message: string) => void
  #running: Promise<void> | undefined
  #again = false
  #offLogged = false

  constructor(routes: PendingTaskRoutes, sources: PendingTaskSources, log: (message: string) => void = (m) => console.warn(m)) {
    this.#routes = routes
    this.#sources = sources
    this.#log = log
  }

  /** Runs a pass now, or once more after the one running. */
  wake(): Promise<void> {
    if (this.#running) {
      this.#again = true
      return this.#running
    }
    this.#running = (async () => {
      do {
        this.#again = false
        await this.pass().catch((err: unknown) => this.#failed(err))
      } while (this.#again)
    })().finally(() => {
      this.#running = undefined
    })
    return this.#running
  }

  #failed(err: unknown): void {
    if (err instanceof CrudReadError && err.status === 404) {
      // A core that does not serve the area yet: nothing to do until it does.
      if (!this.#offLogged) this.#log('pending-input tasks: the API does not serve the area pending-tasks yet')
      this.#offLogged = true
      return
    }
    this.#log(`pending-input tasks: a pass failed (${(err as Error).name}: ${(err as Error).message})`)
  }

  /** Hands over the answers people gave, then sends the open entries' tasks. */
  async pass(): Promise<void> {
    // Read before the entries, so the sync's fence is older than every entry in its list.
    const { answers, readAt } = await this.#routes.answers()
    for (const held of answers) {
      const body = respondOf(held)
      let outcome: RespondOutcome = 'refused'
      try {
        if (body) outcome = await this.#sources.respond({ kind: 'browser', id: held.responder, label: 'You' }, held.request_id, body)
      } catch (err) {
        // Not the entry's refusal (Temporal or the API did not answer): the next pass tries again.
        this.#log(`pending-input tasks: an answer could not be handed over (${(err as Error).name})`)
        outcome = 'retry'
      }
      if (outcome === 'retry') continue
      try {
        await this.#routes.relayed(held.task_id, outcome)
      } catch (err) {
        // One hand-over that fails (a 5xx, a dropped connection, a core that refuses `ended`) does
        // not stop the sync of every other entry. The answer stays on its task: the next pass
        // hands it over again.
        this.#log(`pending-input tasks: a hand-over failed (${(err as Error).name}: ${(err as Error).message})`)
      }
    }
    const [{ rows, whole: sessionsWhole }, { entries: approvals, whole: approvalsWhole }] = await Promise.all([
      this.#sources.entries(),
      this.#sources.approvals(),
    ])
    const owners = new Map<string, Owner | undefined>()
    const tasks: TaskForm[] = []
    for (const { entry, record } of rows) {
      const sid = entry.session_id
      if (sid !== null && !owners.has(sid)) owners.set(sid, (await this.#sources.session(sid))?.owner)
      const task = taskOf(entry, record, sid === null ? undefined : owners.get(sid))
      if (task) tasks.push(task)
    }
    for (const entry of approvals) {
      const task = taskOf(entry, null, undefined)
      if (task) tasks.push(task)
    }
    this.#offLogged = false
    await this.#routes.sync(tasks, sessionsWhole && approvalsWhole, readAt)
  }
}
