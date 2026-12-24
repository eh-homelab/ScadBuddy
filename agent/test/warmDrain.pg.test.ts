import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from './support/database.js'
import { userMessage } from '../src/harness/inbox.js'
import { TranscriptStore } from '../src/sessions/store.js'
import type { AssembledTurn } from '../src/sessions/turnRunner.js'
import { createTurnSlot } from '../src/sessions/turnSlot.js'
import { WarmSessions } from '../src/sessions/warm.js'
import { TEST_DATABASE_URL, TEST_DATABASE_URL_ENV, throwawayDatabase } from './support/postgres.js'
import { scriptedRunner, tempPaths } from './support/sessions.js'
import { nextResult } from './support/warm.js'
import { testPayloadKeys } from './support/payloadKeys.js'
import { PgTranscriptRows } from './support/sql/transcriptRows.js'

// How the cache closes a process (sessions/warm.ts `drop`): a live one is let
// end on its own, so what Claude Code writes as it exits (`last-prompt`,
// `cost-state`; measured, DRAIN_MS) lands before the next process loads the
// transcript; a dead or aborted one is closed at once. Over the scripted
// process, which writes those on stdin EOF and nothing after `close()`, as the
// real one. The real Claude Code is test/warm.pg.test.ts.

const credential = { kind: 'anthropic_api_key' as const, secret: 'sk-ant-test' }

describe.skipIf(!TEST_DATABASE_URL)(`closing a warm process${TEST_DATABASE_URL ? '' : ` (skipped: ${TEST_DATABASE_URL_ENV} is not set)`}`, () => {
  let db: Database
  let drop: () => Promise<void>
  let warm: WarmSessions | undefined
  let store: TranscriptStore
  let scripted: ReturnType<typeof scriptedRunner>

  beforeEach(async () => {
    ;({ db, drop } = await throwawayDatabase())
    expect(await db.ready()).toBe(true)
    store = new TranscriptStore(new PgTranscriptRows(db.sql, testPayloadKeys(db.sql)))
    scripted = scriptedRunner(() => ({ reply: 'ok', costUsd: 0.02 }))
    warm = new WarmSessions({ store, maxEntries: 8, idleMs: 600_000, start: scripted.runner })
  })
  afterEach(async () => {
    await warm?.close()
    await drop()
  })

  async function assembled(): Promise<AssembledTurn> {
    return {
      run: { paths: await tempPaths(), sessionStore: store, maxTurns: 5 },
      candidates: [],
      fingerprintParts: {
        credentialId: 'c1',
        credentialUpdatedAt: '1',
        model: null,
        ownPlugin: null,
        plugins: [],
        packageHashes: [],
        allowedPackageHashes: [],
        tiers: null,
        owner: 'user:alice',
        systemAppend: '',
        systemPromptBase: 'claude_code',
        toolSearch: 'off',
        toolLoadings: [],
        disabledTools: [],
        raisedTiers: [],
        httpRequest: false,
        toolsAsActivities: false,
        httpTier: null,
        builtinTools: [],
        nativeTools: [],
        recallMaxQueryChars: null,
        recallEnabled: null,
        transientRetries: null,
        servedBuiltins: [],
        backgroundTasks: false,
        effort: null,
        agentType: null,
      },
      slot: createTurnSlot(),
      secrets: [],
      eventTierOf: () => undefined,
      shownTierOf: () => undefined,
      observe: () => Promise.resolve(),
      terminate: vi.fn(async () => {}),
      release: vi.fn(),
    }
  }

  const types = async (id: string) =>
    (await db.sql<{ entry_type: string }[]>`SELECT entry_type FROM ai_session_entries WHERE session_id = ${id} ORDER BY id`).map(
      (r) => r.entry_type,
    )

  /** One turn: acquire, push, read to the result, settle. */
  async function turn(id: string, remainingUsd = 1) {
    const acquired = await warm!.acquire(id, await assembled(), credential, remainingUsd)
    acquired.entry.inbox.push(userMessage('hello'))
    const result = await nextResult(acquired.entry.iterator)
    await warm!.settle(acquired.entry, result)
    return { ...acquired, result }
  }

  /**
   * Settles when `drop` has closed the session's next process and released its assembly (warm.ts
   * `onClosed`). The slot leaves `size()` at once, but `release` waits for the drain (up to DRAIN_MS),
   * so a `vi.waitFor` on it races a loaded runner (#5954).
   */
  function nextClose(id: string): Promise<void> {
    return new Promise((resolve) => {
      const dispose = warm!.onClosed((closed) => {
        if (closed !== id) return
        dispose()
        resolve()
      })
    })
  }

  it('a recycled process ends on its own first: its exit writes land, and the next one carries its total', async () => {
    const id = randomUUID()
    const one = await turn(id)
    expect(one.outcome).toBe('miss')
    // Another write moved the tail: the next turn recycles.
    await store.append({ projectKey: 'elsewhere', sessionId: id }, [{ type: 'user', uuid: randomUUID() }])
    const two = await turn(id, 1 - 0.02)
    expect(two).toMatchObject({ outcome: 'recycle', reason: 'tail' })
    expect(await types(id)).toEqual(['user', 'last-prompt', 'cost-state'])
    expect(two.entry.costAtSpawnUsd).toBeCloseTo(0.02, 10)
    expect(scripted.runs).toHaveLength(2)
  })

  it('an eviction lets the process end on its own, and settles once it is closed', async () => {
    const id = randomUUID()
    const one = await turn(id)
    await warm!.evict(id, 'the test')
    expect(warm!.size()).toBe(0)
    expect(one.entry.turn.release).toHaveBeenCalledTimes(1)
    expect(await types(id)).toEqual(['last-prompt', 'cost-state'])
  })

  it('a process the fallback left for another credential ends on its own; a dead one is closed at once', async () => {
    const left = randomUUID()
    const one = await turn(left)
    await warm!.abandon(one.entry, 'credential', 'drain')
    expect(await types(left)).toEqual(['last-prompt', 'cost-state'])

    const dead = randomUUID()
    const two = await turn(dead)
    await warm!.abandon(two.entry, 'the query threw')
    expect(await types(dead)).toEqual([])
    expect(warm!.size()).toBe(0)
  })

  it('a turn that pushed nothing leaves the entry idle: the next acquire hits', async () => {
    const id = randomUUID()
    const one = await turn(id)
    const held = await warm!.acquire(id, await assembled(), credential, 1 - 0.02)
    expect(held.outcome).toBe('hit')
    warm!.leave(held.entry)
    const next = await turn(id, 1 - 0.02)
    expect(next.outcome).toBe('hit')
    expect(next.entry).toBe(one.entry)
    expect(scripted.runs).toHaveLength(1)
  })

  it('a turn that pushed nothing into an entry evicted meanwhile closes it', async () => {
    const id = randomUUID()
    await turn(id)
    const held = await warm!.acquire(id, await assembled(), credential, 1 - 0.02)
    void warm!.evict(id, 'the credential changed')
    expect(warm!.size()).toBe(1)
    warm!.leave(held.entry)
    expect(warm!.size()).toBe(0)
  })
  describe('resize (warm_max_per_replica, warm_idle_seconds)', () => {
    it('evicts idle entries down to a lowered max, least recently used first', async () => {
      const [a, b] = [randomUUID(), randomUUID()]
      await turn(a)
      await turn(b)
      expect(warm!.size()).toBe(2)
      warm!.resize(1, 600_000)
      await vi.waitFor(() => expect(warm!.size()).toBe(1))
      const kept = await warm!.acquire(b, await assembled(), credential, 1 - 0.02)
      expect(kept.outcome).toBe('hit')
      warm!.leave(kept.entry)
    })

    it('never touches a running turn: with one running and one idle it evicts the idle one', async () => {
      const [idle, running] = [randomUUID(), randomUUID()]
      await turn(idle)
      const held = await warm!.acquire(running, await assembled(), credential, 1)
      held.entry.inbox.push(userMessage('hello'))
      warm!.resize(1, 600_000)
      await vi.waitFor(() => expect(warm!.size()).toBe(1))
      expect((await warm!.acquire(idle, await assembled(), credential, 1)).outcome).toBe('miss')
      const result = await nextResult(held.entry.iterator)
      await warm!.settle(held.entry, result)
      expect(held.entry.turn.release).not.toHaveBeenCalled()
    })

    it('0 evicts every idle entry, and from then on each turn is cold: its process goes when it settles', async () => {
      const id = randomUUID()
      const first = await turn(id)
      const firstClosed = nextClose(id)
      warm!.resize(0, 600_000)
      expect(warm!.size()).toBe(0)
      await firstClosed
      expect(first.entry.turn.release).toHaveBeenCalledTimes(1)
      const twoClosed = nextClose(id)
      const two = await turn(id, 1 - 0.02)
      expect(two.outcome).toBe('miss')
      await twoClosed
      expect(warm!.size()).toBe(0)
      expect(two.entry.turn.release).toHaveBeenCalledTimes(1)
      const three = await turn(id, 1 - 0.04)
      expect(three.outcome).toBe('miss')
      expect(scripted.runs).toHaveLength(3)
    })

    it('a raised max keeps what is there, and a shortened idle time ends an idle entry', async () => {
      const id = randomUUID()
      const one = await turn(id)
      warm!.resize(2, 600_000)
      expect(warm!.size()).toBe(1)
      const closed = nextClose(id)
      warm!.resize(2, 50)
      await closed
      expect(warm!.size()).toBe(0)
      expect(one.entry.turn.release).toHaveBeenCalledTimes(1)
    })
  })
})
