import { describe, expect, it } from 'vitest'
import { CrudReadError } from '../src/api/crudRead.js'
import { CrudPending } from '../src/gate/crudPending.js'
import {
  type EntryRecord,
  type HeldAnswer,
  type PendingTaskRoutes,
  PendingTasks,
  type PendingTaskSources,
  CrudPendingTasks,
  type Relayed,
  respondOf,
  type RespondShape,
  type TaskForm,
  taskOf,
  wakesPass,
} from '../src/gate/pendingTasks.js'
import type { PendingInputEntry } from '../src/gate/projection.js'
import type { Owner } from '../src/sessions/protocol.js'
import type { SessionManager } from '../src/sessions/manager.js'
import { respondFromTask } from '../src/routes/pendingInput.js'
import { RespondRefusal } from '../src/gate/validate.js'

// #9275: each entry parked on a person is a task too. The forms the agent sends to core's area
// `pending-tasks`, the answers it hands back through the one respond path, and what a pass sends
// (core's own tests, tools/go/core/internal/pendingtasks, cover the writes).

const SID = '11111111-1111-4111-8111-111111111111'
const HASH = 'a'.repeat(64)
const PERSON: Owner = { kind: 'browser', id: 'user:i#me', label: 'You' }

const entry = (over: Partial<PendingInputEntry>): PendingInputEntry => ({
  id: `durable:${SID}:run-1:toolu_1`,
  kind: 'approval',
  session_id: SID,
  tool: 'print_output',
  summary: 'plate 1',
  input_hash: HASH,
  prompt: '',
  requested_by: null,
  responders: ['browser', 'grant'],
  created_at: '2026-12-01T10:00:00.000Z',
  expires_at: '2026-12-01T10:10:00.000Z',
  ...over,
})

const question = entry({ kind: 'answer', tool: 'AskUserQuestion', input_hash: null, prompt: 'Which colour?\nHow many?', responders: ['browser'] })
const questions: EntryRecord = { questions: [{ question: 'Which colour?', multiSelect: false }, { question: 'How many?' }] }
const attention = entry({
  kind: 'answer',
  tool: 'request_user_attention',
  input_hash: null,
  prompt: 'The print is ready',
  attention: { reason: 'question', on_timeout: 'proceed' },
})

describe('an entry as a task', () => {
  it('asks an approval as approve or deny, with its input hash kept', () => {
    const task = taskOf(entry({}), null, PERSON)
    expect(task).toEqual({
      request_id: `durable:${SID}:run-1:toolu_1`,
      title: 'Approve print_output?',
      schema: {
        type: 'object',
        properties: { decision: { type: 'string', title: 'Decision', enum: ['approve', 'deny'] } },
        required: ['decision'],
      },
      context: [{ Tool: 'print_output', Input: 'plate 1' }],
      assignee: 'user:i#me',
      expires_at: '2026-12-01T10:10:00.000Z',
      input_hash: HASH,
    })
  })

  it('asks a question as one field per question, titled with its text', () => {
    const task = taskOf(question, questions, PERSON)
    expect(task?.title).toBe('Which colour?')
    expect(task?.schema).toEqual({
      type: 'object',
      properties: {
        q1: { type: 'string', title: 'Which colour?', minLength: 1, maxLength: 20_000 },
        q2: { type: 'string', title: 'How many?', minLength: 1, maxLength: 20_000 },
      },
      required: ['q1', 'q2'],
    })
  })

  it("asks an attention request as one of its options", () => {
    const task = taskOf(attention, { options: ["I'm here", 'Carry on without me'] }, PERSON)
    expect(task?.schema).toEqual({
      type: 'object',
      properties: { reply: { type: 'string', title: 'The print is ready', enum: ["I'm here", 'Carry on without me'] } },
      required: ['reply'],
    })
  })

  it('makes no task of an entry that waits for no person', () => {
    expect(taskOf(entry({ expiring: true }), null, PERSON)).toBeUndefined()
    expect(taskOf(entry({ run: { id: 'r', hop: 'parent', reason: null } }), null, PERSON)).toBeUndefined()
    expect(taskOf({ ...attention, attention: { reason: 'done', on_timeout: null } }, { options: ['Dismiss'] }, PERSON)).toBeUndefined()
    // Its record is the workflow's: the questions are not known here.
    expect(taskOf(question, null, PERSON)).toBeUndefined()
    expect(taskOf(entry({ id: 'flow:r:w:c' }), null, PERSON)).toBeUndefined()
  })

  it('assigns it to the person who owns the session, and an MCP approval to nobody', () => {
    expect(taskOf(entry({}), null, { kind: 'bearer', id: 'tok', label: 'MCP' })?.assignee).toBeNull()
    expect(taskOf(entry({ id: 'approval:7c1f0000-0000-4000-8000-000000000001', session_id: null }), null, undefined)?.assignee).toBeNull()
  })
})

const held = (answer: Record<string, unknown>, schema: HeldAnswer['schema'] = {}): HeldAnswer => ({
  task_id: '22222222-2222-8222-8222-222222222222',
  request_id: `durable:${SID}:run-1:toolu_1`,
  answer,
  schema,
  responder: 'user:i#me',
  input_hash: HASH,
})

describe("a task's answer as a respond", () => {
  it('decides an approval for the hash it showed', () => {
    expect(respondOf(held({ decision: 'deny' }))).toEqual({ kind: 'approval', decision: 'deny', input_hash: HASH })
    expect(respondOf(held({ decision: 'maybe' }))).toBeUndefined()
  })

  it('answers each question keyed by its text, and an attention request by its choice', () => {
    const schema = taskOf(question, questions, PERSON)?.schema as HeldAnswer['schema']
    expect(respondOf(held({ q1: 'Red', q2: '3' }, schema))).toEqual({ kind: 'answer', answers: { 'Which colour?': 'Red', 'How many?': '3' } })
    expect(respondOf(held({ q1: 'Red' }, schema))).toBeUndefined()
    expect(respondOf(held({ reply: "I'm here" }))).toEqual({ kind: 'answer', choice: "I'm here" })
  })
})

class FakeRoutes implements PendingTaskRoutes {
  synced: { tasks: readonly TaskForm[]; complete: boolean; readAfter: string }[] = []
  readAt = '2026-12-01T10:00:00.000001Z'
  held: HeldAnswer[] = []
  relayedCalls: [string, Relayed][] = []
  relayedFails = new Set<string>()
  fail: Error | undefined
  async sync(tasks: readonly TaskForm[], complete: boolean, readAfter: string): Promise<void> {
    if (this.fail) throw this.fail
    this.synced.push({ tasks, complete, readAfter })
  }
  async answers(): Promise<{ answers: HeldAnswer[]; readAt: string }> {
    if (this.fail) throw this.fail
    return { answers: this.held.splice(0), readAt: this.readAt }
  }
  async relayed(taskId: string, outcome: Relayed): Promise<void> {
    if (this.relayedFails.has(taskId)) throw new CrudReadError('ended is not known', 422)
    this.relayedCalls.push([taskId, outcome])
  }
}

function sources(over: Partial<PendingTaskSources> = {}): PendingTaskSources & { responded: [Owner, string, RespondShape][] } {
  const responded: [Owner, string, RespondShape][] = []
  return {
    responded,
    entries: async () => ({ rows: [{ entry: entry({}), record: null }, { entry: question, record: questions }], whole: true }),
    approvals: async () => ({ entries: [entry({ id: 'approval:7c1f0000-0000-4000-8000-000000000001', session_id: null })], whole: true }),
    session: async () => ({ owner: PERSON, creator: { kind: 'browser', id: 'user:i#me' } }),
    respond: async (who, id, body) => {
      responded.push([who, id, body])
      return 'taken'
    },
    ...over,
  }
}

describe('a pass', () => {
  it('sends every open entry as a task, the list whole', async () => {
    const routes = new FakeRoutes()
    await new PendingTasks(routes, sources()).pass()
    expect(routes.synced).toHaveLength(1)
    expect(routes.synced[0]?.complete).toBe(true)
    // The fence is core's time from the answers read, taken before the entries were read.
    expect(routes.synced[0]?.readAfter).toBe(routes.readAt)
    expect(routes.synced[0]?.tasks.map((t) => t.request_id)).toEqual([`durable:${SID}:run-1:toolu_1`, question.id, 'approval:7c1f0000-0000-4000-8000-000000000001'])
  })

  it('closes nothing when a list was cut', async () => {
    const routes = new FakeRoutes()
    await new PendingTasks(routes, sources({ approvals: async () => ({ entries: [], whole: false }) })).pass()
    expect(routes.synced[0]?.complete).toBe(false)
  })

  it('hands each answer to the respond path as the person who gave it, and says whether it was taken', async () => {
    const routes = new FakeRoutes()
    routes.held = [
      held({ decision: 'approve' }),
      { ...held({ decision: 'deny' }), task_id: 'refused' },
      { ...held({ decision: 'deny' }), task_id: 'ended' },
      { ...held({ decision: 'deny' }), task_id: 'later' },
    ]
    const outcomes = ['taken', 'refused', 'ended', 'retry'] as const
    const src = sources({
      respond: async (who, id, body) => {
        src.responded.push([who, id, body])
        return outcomes[src.responded.length - 1] ?? 'retry'
      },
    })
    await new PendingTasks(routes, src).pass()
    expect(src.responded[0]).toEqual([{ kind: 'browser', id: 'user:i#me', label: 'You' }, `durable:${SID}:run-1:toolu_1`, { kind: 'approval', decision: 'approve', input_hash: HASH }])
    // A 503 is tried again on the next pass: nothing is said of it. An entry that had already
    // ended (answered in the panel at the same time) is said as such, so its task stays closed.
    expect(routes.relayedCalls).toEqual([
      ['22222222-2222-8222-8222-222222222222', 'taken'],
      ['refused', 'refused'],
      ['ended', 'ended'],
    ])
  })

  it("goes on to the sync when one answer's hand-over fails", async () => {
    // An older core refuses `ended` with a 422 during a rollout; any other failure is the same.
    const routes = new FakeRoutes()
    routes.held = [{ ...held({ decision: 'deny' }), task_id: 'fails' }, { ...held({ decision: 'approve' }), task_id: 'next' }]
    routes.relayedFails.add('fails')
    const lines: string[] = []
    await new PendingTasks(routes, sources(), (m) => lines.push(m)).pass()
    expect(routes.relayedCalls).toEqual([['next', 'taken']])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^pending-input tasks: a hand-over failed/)
    expect(routes.synced).toHaveLength(1)
    expect(routes.synced[0]?.tasks.map((t) => t.request_id)).toEqual([`durable:${SID}:run-1:toolu_1`, question.id, 'approval:7c1f0000-0000-4000-8000-000000000001'])
  })

  it('hands a failed answer over again on the next pass, and relays it then', async () => {
    const routes = new FakeRoutes()
    const failed = { ...held({ decision: 'deny' }), task_id: 'fails' }
    routes.held = [failed, { ...held({ decision: 'approve' }), task_id: 'next' }]
    routes.relayedFails.add('fails')
    const src = sources()
    const tasks = new PendingTasks(routes, src, () => {})
    await tasks.pass()
    expect(routes.relayedCalls).toEqual([['next', 'taken']])
    // The relay did not land, so core still holds the answer on its task.
    routes.held = [failed]
    routes.relayedFails.clear()
    await tasks.pass()
    expect(src.responded.map(([, , body]) => body)).toEqual([
      { kind: 'approval', decision: 'deny', input_hash: HASH },
      { kind: 'approval', decision: 'approve', input_hash: HASH },
      { kind: 'approval', decision: 'deny', input_hash: HASH },
    ])
    expect(routes.relayedCalls).toEqual([['next', 'taken'], ['fails', 'taken']])
    expect(routes.synced).toHaveLength(2)
  })

  it('refuses an answer that is not the form it asked, without asking the entry', async () => {
    const routes = new FakeRoutes()
    routes.held = [held({ something: 'else' })]
    const src = sources()
    await new PendingTasks(routes, src).pass()
    expect(src.responded).toEqual([])
    expect(routes.relayedCalls).toEqual([['22222222-2222-8222-8222-222222222222', 'refused']])
  })

  it('starts at once on a refused answer, so its task opens again without waiting for the interval', async () => {
    // A refusal cancels the task (core's relayed), and its task.changed starts the pass whose sync
    // opens the task again while the entry waits.
    expect(wakesPass({ id: '1', kind: 'task.changed', task_id: 't', run_id: null, state: 'cancelled' })).toBe(true)
    expect(wakesPass({ id: '2', kind: 'task.changed', task_id: 't', run_id: null, state: 'answered' })).toBe(true)
    // A flow run's task, an open task, and other kinds start nothing.
    expect(wakesPass({ id: '3', kind: 'task.changed', task_id: 't', run_id: 'r', state: 'cancelled' })).toBe(false)
    expect(wakesPass({ id: '4', kind: 'task.changed', task_id: 't', run_id: null, state: 'open' })).toBe(false)
    expect(wakesPass({ id: '5', kind: 'job.changed', run_id: null, state: 'cancelled' })).toBe(false)
  })

  it('logs once while core does not serve the area', async () => {
    const routes = new FakeRoutes()
    routes.fail = new CrudReadError('not served', 404)
    const lines: string[] = []
    const tasks = new PendingTasks(routes, sources(), (m) => lines.push(m))
    await tasks.wake()
    await tasks.wake()
    expect(lines).toEqual(['pending-input tasks: the API does not serve the area pending-tasks yet'])
  })
})

describe('the entries with their records', () => {
  it('reads every entry with its record, and says whether the read was whole', async () => {
    const answers = [{ entries: [{ request_id: question.id, kind: 'answer', session_id: SID, tool: 'AskUserQuestion', summary: '', input_hash: null, prompt: 'Which colour?', requested_by: null, responders: ['browser'], attention: null, flow_run_id: null, hop: null, outside_reason: null, created_at: '2026-12-01T10:00:00Z', expires_at: '2026-12-01T10:10:00Z', expiring: false, gate: questions }] }]
    const seen: unknown[] = []
    const fetch: typeof globalThis.fetch = (_input, init) => {
      seen.push(JSON.parse(String(init?.body)))
      return Promise.resolve(new Response(JSON.stringify(answers.shift()), { status: 200, headers: { 'content-type': 'application/json', 'x-scadbuddy-crud': '1' } }))
    }
    const { rows, whole } = await new CrudPending({ baseUrl: 'http://api:8080', fetch }).withRecords()
    expect(seen).toEqual([{ session_id: null, owned_by: null, all_approvals: false, own_answers: false }])
    expect(whole).toBe(true)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.record).toEqual(questions)
    expect(rows[0]?.entry.id).toBe(question.id)
  })
})

describe('respondFromTask', () => {
  const person: Owner = { kind: 'browser', id: 'user:i#me', label: 'You' }
  const body = { kind: 'approval', decision: 'approve' } as const

  it('is refused for a refusal of the real respond: an unknown id is stale', async () => {
    expect(await respondFromTask({} as SessionManager, person, 'nothing:here', body)).toBe('refused')
  })

  it('is retry for its 503: a durable entry on an agent with no Temporal', async () => {
    const sessions = {
      projection: { session: async () => ({ owner: person, creator: person, offer: null }) },
      durable: undefined,
    } as unknown as SessionManager
    expect(await respondFromTask(sessions, person, `durable:${SID}:run-1:toolu_1`, body)).toBe('retry')
  })

  const approvals = (decision: 'approved' | null) =>
    ({
      approvals: {
        get: async () => ({ decision, inputHash: HASH, requestedBy: { kind: 'session', id: SID, label: 'A session' }, revokedAt: null, reason: null }),
      },
    }) as unknown as SessionManager

  it('is ended for a 409 of an entry already answered: in the panel at the same time', async () => {
    expect(await respondFromTask(approvals('approved'), person, 'approval:7c1f0000-0000-4000-8000-000000000001', body)).toBe('ended')
  })

  it('is refused for the 409 of a durable entry in resolving: a failed resolve puts it back to pending', async () => {
    const sessions = {
      projection: {
        session: async () => ({ owner: person, creator: person, offer: null }),
        parkTrace: async () => undefined,
        recorded: async () => undefined,
      },
      durable: {
        respond: async () => {
          throw new RespondRefusal('resolving', 'the entry is being answered')
        },
      },
    } as unknown as SessionManager
    expect(await respondFromTask(sessions, person, `durable:${SID}:run-1:toolu_1`, body)).toBe('refused')
  })

  it('is refused for the 409 of an approval decided on another input: the entry still waits', async () => {
    expect(await respondFromTask(approvals(null), person, 'approval:7c1f0000-0000-4000-8000-000000000001', { ...body, input_hash: 'b'.repeat(64) })).toBe('refused')
  })
})

describe('the hand-over route', () => {
  it('says ended only for an entry that had already ended', async () => {
    const seen: unknown[] = []
    const fetch: typeof globalThis.fetch = (_input, init) => {
      seen.push(JSON.parse(String(init?.body)))
      return Promise.resolve(new Response(JSON.stringify({ task_id: 't', state: 'cancelled' }), { status: 200, headers: { 'content-type': 'application/json', 'x-scadbuddy-crud': '1' } }))
    }
    const routes = new CrudPendingTasks({ baseUrl: 'http://api:8080', fetch })
    await routes.relayed('t1', 'taken')
    await routes.relayed('t2', 'refused')
    await routes.relayed('t3', 'ended')
    expect(seen).toEqual([
      { task_id: 't1', taken: true },
      { task_id: 't2', taken: false },
      { task_id: 't3', taken: false, ended: true },
    ])
  })
})
