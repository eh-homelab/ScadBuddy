import { describe, expect, it } from 'vitest'
import { DurableTurns } from '../src/sessions/durable.js'
import type { EventLog } from '../src/sessions/eventLog.js'
import type { UserAttachment } from '../src/sessions/images.js'
import { SessionManager, type SessionManagerDeps, type SendOptions } from '../src/sessions/manager.js'
import type { ServerEvent } from '../src/sessions/protocol.js'
import type { SessionRow } from '../src/sessions/rows.js'
import { type TagScanRef, withScanNote } from '../src/sessions/tagScans.js'
import type { TurnRows } from '../src/sessions/turnRows.js'
import { sessionFinishActivities } from '../src/temporal/session/finishActivity.js'
import type { QueuedMessage } from '../src/temporal/session/models.js'
import { SESSION_BEGIN_TURN_ACTIVITY } from '../src/temporal/session/names.js'
import { queuedView } from '../src/temporal/session/workflow.js'

// #7905: a message's tag scans reach its turn. The manager and DurableTurns over fakes, so no
// Postgres or Temporal: what the model gets (`text`, the scans' note before the page context),
// what `user.turn` lists, and the same for a message that waits in the queue.

const SESSION = '0b0e7c55-6a3e-4a37-9d3c-4b1a1f0e2a10'
const A = '8d6f3c1e-0000-4000-8000-0000000061b2'
const B = '8d6f3c1e-0000-4000-8000-0000000061b3'
const ref = (id: string): TagScanRef => ({ kind: 'tag_read', id })
const BROWSER = { kind: 'browser' as const, id: 'browser', label: 'You' }
const CONTEXT = '<page_context>\n{"route":"/filament"}\n</page_context>'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')

const row: SessionRow = {
  id: SESSION,
  origin: 'chat',
  owner_kind: 'browser',
  owner_id: 'browser',
  owner_label: 'You',
  creator_kind: 'browser',
  creator_id: 'browser',
  offer_kind: null,
  offer_id: null,
  offer_label: null,
  offer_until: null,
  status: 'idle',
  title: 'spools',
  tags: [],
  scope: {},
  browser: null,
  parent_id: null,
  runtime: 'unified',
  max_turns: 50,
  budget_usd: 5,
  cost_usd: 0,
  pool_cost_usd: 0,
  turns: 0,
  turn_active: false,
  created_at: new Date(0),
  updated_at: new Date(0),
  archived_at: null,
}

/** A manager whose turns go to a DurableTurns over fakes; `claimed` false finds a turn running, so the message queues. */
function harness(claimed: boolean) {
  const logged: ServerEvent[] = []
  const sent: { text: string; words: string }[] = []
  const queued: QueuedMessage[] = []
  const turns = {
    sendClaim: async () => (claimed ? { prior_status: 'idle', runtime: 'unified' } : undefined),
    queueable: async () => 0,
  } as unknown as TurnRows
  const client = {
    withDeadline: (_deadline: number, fn: () => Promise<unknown>) => fn(),
    workflow: {
      executeUpdateWithStart: async (_name: string, update: { args: [{ text: string; words: string }] }) => {
        sent.push(update.args[0])
        return { accepted: true, turn_id: '' }
      },
      getHandle: () => ({
        executeUpdate: async (_name: string, update: { args: [QueuedMessage] }) => {
          queued.push(update.args[0])
          return { id: update.args[0].turn_id, position: 1, version: 1 }
        },
      }),
    },
  }
  const durable = new DurableTurns({
    client: client as never,
    blobs: { put: async () => undefined, putMade: async () => [] } as never,
    pendingRoutes: {} as never,
    events: {
      append: async (_id: string, events: ServerEvent[]) => {
        logged.push(...events)
        return events.map((_, i) => i + 1)
      },
    } as unknown as EventLog,
    turns,
  })
  const manager = new SessionManager({ rows: { get: async () => row } } as unknown as SessionManagerDeps)
  manager.durableTurns = durable
  const send = (options: SendOptions) => manager.send(SESSION, BROWSER, '  what is this spool?  ', options)
  return { logged, sent, queued, send }
}

describe('a message with tag scans', () => {
  it('gives the turn the scans note before the page context, and lists the scans once on user.turn', async () => {
    const { logged, sent, send } = harness(true)
    await send({ context: CONTEXT, tagScans: [ref(A), ref(A.toUpperCase()), ref(B)] })
    const scans = [ref(A), ref(B)]
    const context = withScanNote(CONTEXT, scans)
    expect(context?.startsWith('The person attached tag scans')).toBe(true)
    expect(sent).toEqual([expect.objectContaining({ text: `what is this spool?\n\n${context}`, words: 'what is this spool?' })])
    const turn = logged.find((e) => e.type === 'user.turn')
    expect(turn).toMatchObject({ type: 'user.turn', text: 'what is this spool?', tagScans: scans })
  })

  it('leaves a message with images and no scans as it was', async () => {
    const { logged, sent, send } = harness(true)
    const image = { mediaType: 'image/png', bytes: PNG } as UserAttachment
    await send({ context: CONTEXT, images: [image] })
    expect(sent).toEqual([expect.objectContaining({ text: `what is this spool?\n\n${CONTEXT}` })])
    const turn = logged.find((e) => e.type === 'user.turn')
    expect(turn).toMatchObject({ type: 'user.turn', text: 'what is this spool?', images: [expect.objectContaining({ mediaType: 'image/png' })] })
    expect(turn && 'tagScans' in turn).toBe(false)
  })

  it('keeps the scans with a queued message: its text, its view and the user.turn it starts with', async () => {
    const { queued, send } = harness(false)
    const turn = await send({ context: CONTEXT, tagScans: [ref(B), ref(B)], queue: true })
    expect(turn.queued).toEqual({ position: 1 })
    const scans = [ref(B)]
    const [message] = queued
    expect(message).toMatchObject({ words: 'what is this spool?', context: withScanNote(CONTEXT, scans), tag_scans: scans })
    expect(message!.text).toBe(`what is this spool?\n\n${withScanNote(CONTEXT, scans)}`)
    expect(queuedView(message!)).toMatchObject({ text: 'what is this spool?', tagScans: scans })

    let started: ServerEvent[] = []
    const rows = {
      begin: async (_id: string, claim: { started: ServerEvent[] }) => {
        started = claim.started
        return { outcome: 'started' }
      },
    } as unknown as TurnRows
    const begin = sessionFinishActivities(rows, { committed: () => undefined } as unknown as EventLog)[SESSION_BEGIN_TURN_ACTIVITY]
    await begin({ sessionId: SESSION, next: message! })
    expect(started.find((e) => e.type === 'user.turn')).toMatchObject({ text: 'what is this spool?', tagScans: scans })
  })
})
