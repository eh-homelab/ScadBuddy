import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createSdkMcpServer, type SDKMessage, tool } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { startCredentialGateway, stopCredentialGateway } from '../src/gateway/server.js'
import { bundledCliPath } from '../src/harness/cliVersion.js'
import {
  type AttemptOutcome,
  CONTINUE_PROMPT,
  DEFAULT_TRANSIENT_RETRIES,
  type PooledCredential,
  runWithFallback,
} from '../src/harness/fallback.js'
import { PROBE_FALLBACK_MODEL } from '../src/harness/credentialErrors.js'
import type { HarnessRun } from '../src/harness/run.js'
import { ensureStateDirs } from '../src/harness/stateDirs.js'
import { createMemoryHooks, HindsightClient, type MemoryActivity } from '../src/memory/hindsight.js'
import {
  displayUpdates,
  type FakeAnthropic,
  type RecordedRequest,
  type Reply,
  startFakeAnthropic,
  tokenCount,
} from './support/fakeAnthropic.js'
import { startFakeHindsight } from './support/fakeHindsight.js'

// #1093 end to end: runWithFallback over the real SDK and its bundled Claude
// Code binary, against one fake Anthropic endpoint that answers each
// credential differently (by its bearer token). Nothing reaches Anthropic.
// These are also the measurements credentialErrors.ts and fallback.ts cite.

let cliMissing: string | undefined
try {
  bundledCliPath()
} catch (err) {
  cliMissing = (err as Error).message
}

const TOKEN_A = 'gw-fallback-first-token-aaaa'
const TOKEN_B = 'gw-fallback-second-token-bbbb'
const OAUTH_A = 'sk-ant-oat01-fallback-first-token-aaaa'
/** A wall-clock step tolerated between two Date.now() reads (#1485). */
const WALL_CLOCK_SLACK_MS = 60_000

describe.skipIf(cliMissing !== undefined)(`credential fallback against a fake endpoint${cliMissing ? ` (skipped: ${cliMissing})` : ''}`, () => {
  let fake: FakeAnthropic
  let forA: (r: RecordedRequest) => Reply
  let forB: (r: RecordedRequest) => Reply
  let stateDir: string
  let handled: string[]

  beforeEach(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), 'fallback-'))
    await ensureStateDirs({ stateDir })
    handled = []
    fake = await startFakeAnthropic((r) =>
      r.headers.authorization === `Bearer ${TOKEN_A}` || r.headers.authorization === `Bearer ${OAUTH_A}` ? forA(r) : forB(r),
    )
  })
  afterEach(async () => {
    await fake.close()
  })

  const pooled = (id: string, secret: string): PooledCredential => ({
    id,
    epoch: 0,
    label: `credential ${id}`,
    credential: { kind: 'gateway', baseUrl: fake.url, secret },
  })
  const callsWith = (token: string) => fake.messageCalls().filter((c) => c.headers.authorization === `Bearer ${token}`)
  const lastContent = (r: RecordedRequest) => JSON.stringify(r.body?.messages?.at(-1)?.content ?? '')

  async function turn(extra: Partial<HarnessRun> = {}) {
    const reports: { id: string; outcome: AttemptOutcome; next: string | undefined }[] = []
    const messages: SDKMessage[] = []
    let error: unknown
    try {
      for await (const m of runWithFallback(
        { paths: { stateDir }, prompt: 'Make a box', model: 'claude-sonnet-4-5', maxTurns: 4, sessionId: randomUUID(), ...extra },
        {
          candidates: [pooled('a', TOKEN_A), pooled('b', TOKEN_B)],
          report: (attempt, outcome, next) => {
            reports.push({ id: attempt.id, outcome, next: next?.id })
            return Promise.resolve()
          },
        },
      )) {
        messages.push(m)
      }
    } catch (err) {
      error = err
    }
    return { reports, messages, error, result: messages.find((m) => m.type === 'result') }
  }

  it('falls back from a revoked key at its first retry and disables it', async () => {
    forA = () => ({ error: { status: 401, type: 'authentication_error', message: `invalid token ${TOKEN_A}` } })
    forB = () => ({ text: 'Box made.' })
    const { result, reports, messages, error } = await turn()
    expect(error).toBeUndefined()
    expect(result).toMatchObject({ subtype: 'success', is_error: false, result: 'Box made.' })
    // Stopped at the first retry: the SDK then gives Claude Code 2 s to exit
    // before SIGTERM, in which it may make its (bounded) retries, no more;
    // then one probe confirmed the refusal before the key was disabled.
    expect(callsWith(TOKEN_A).length).toBeLessThanOrEqual(2 + DEFAULT_TRANSIENT_RETRIES)
    expect(callsWith(TOKEN_A).at(-1)?.body).toMatchObject({ max_tokens: 1 })
    expect(reports.map((r) => [r.id, r.outcome.class, r.next])).toEqual([
      ['a', 'permanent', 'b'],
      ['b', 'ok', undefined],
    ])
    // The second credential resumed the session: the model saw the prompt once, then the continuation.
    const texts = JSON.stringify(callsWith(TOKEN_B).at(-1)?.body?.messages)
    expect(texts.split('Make a box').length - 1).toBe(1)
    expect(texts).toContain(CONTINUE_PROMPT)
    expect(JSON.stringify(messages)).not.toContain(TOKEN_A)
    expect(JSON.stringify(messages)).not.toMatch(/Not logged in|API Error/)
  }, 60_000)

  it('recalls memory once for the user’s message when the turn falls back and resumes (#1896)', async () => {
    const hindsight = await startFakeHindsight()
    try {
      hindsight.memories = ['The user prints boxes in PETG.']
      const activity: MemoryActivity[] = []
      const memory = createMemoryHooks({
        client: new HindsightClient({ apiBase: `http://hindsight.invalid:${hindsight.port}`, bankId: 'b', address: '127.0.0.1' }),
        secrets: [TOKEN_A, TOKEN_B],
        log: () => {},
        // As the session manager sets it: the user's words, whatever the attempt's prompt.
        hookConfig: { autoRetain: false, recallQuery: 'Make a box' },
        onActivity: (a) => {
          activity.push(a)
        },
      })
      forA = () => ({ error: { status: 401, type: 'authentication_error', message: 'invalid token' } })
      forB = () => ({ text: 'Box made.' })
      const { result, reports } = await turn({ memoryHooks: memory.hooks })
      await memory.settled()
      expect(result).toMatchObject({ subtype: 'success', is_error: false, result: 'Box made.' })
      expect(reports.map((r) => [r.id, r.outcome.class])).toEqual([
        ['a', 'permanent'],
        ['b', 'ok'],
      ])
      // One recall for the one user message: the resumed attempt's continuation is not a new message.
      expect(hindsight.recalls()).toHaveLength(1)
      expect(activity.filter((a) => a.action === 'recall')).toHaveLength(1)
      // The resumed request carries the memories once, from the first attempt's transcript.
      const sent = JSON.stringify(callsWith(TOKEN_B).at(-1)?.body?.messages)
      expect(sent).toContain(CONTINUE_PROMPT)
      expect(sent.split('The user prints boxes in PETG.').length - 1).toBe(1)
    } finally {
      await hindsight.close()
    }
  }, 60_000)

  it('cools a rate-limited key down until the time the endpoint names', async () => {
    // A long retry-after: Claude Code does not retry and reports no time, so the
    // time comes from asking the endpoint again (credentialErrors.ts probeCredential).
    forA = () => ({
      error: {
        status: 429,
        type: 'rate_limit_error',
        message: 'Number of requests has exceeded your rate limit',
        headers: {
          'retry-after': '600',
          'anthropic-ratelimit-requests-remaining': '0',
          'anthropic-ratelimit-requests-reset': new Date(Date.now() + 600_000).toISOString(),
        },
      },
    })
    forB = () => ({ text: 'Box made.' })
    const started = Date.now()
    const { result, reports } = await turn()
    expect(result).toMatchObject({ subtype: 'success', is_error: false })
    // Recorded at once with the default, then replaced by the probe's answer.
    expect(reports[0]).toMatchObject({ id: 'a', outcome: { class: 'rate_limited' }, next: 'b' })
    const cooled = reports.find((r) => r.id === 'a' && 'replacing' in r.outcome)?.outcome
    expect(cooled).toMatchObject({ class: 'rate_limited' })
    const until = cooled && 'until' in cooled ? cooled.until.getTime() : 0
    // `until` is a stored wall-clock time, read against the wall clock here at other
    // moments; the slack absorbs a clock step between them (WSL steps ~11 s, #1485)
    // and still tells the endpoint's 600 s from the 60 s default.
    expect(until).toBeGreaterThanOrEqual(started + 600_000 - WALL_CLOCK_SLACK_MS)
    expect(until).toBeLessThan(Date.now() + 601_000 + WALL_CLOCK_SLACK_MS)
    // The probe was one more request with that key, for one token.
    expect(callsWith(TOKEN_A).at(-1)?.body).toMatchObject({ max_tokens: 1, model: 'claude-sonnet-4-5' })
  }, 60_000)

  it('cools a subscription key down until the reset its limit text names (#4107)', async () => {
    // A subscription (OAuth) key's 429 as Anthropic's unified limiter answers it. Claude
    // Code turns these headers into "You've hit your 5-hour limit · resets 6:35pm (UTC)",
    // in the zone it runs in (TZ, options.ts), and the probe asks an OAuth key nothing,
    // so that text's reset is the cooldown.
    const reset = Math.floor(Date.now() / 60_000) * 60_000 + 5 * 3_600_000
    const seconds = String(reset / 1000)
    forA = () => ({
      error: {
        status: 429,
        type: 'rate_limit_error',
        message: 'Rate limited',
        headers: {
          'anthropic-ratelimit-unified-status': 'rejected',
          'anthropic-ratelimit-unified-reset': seconds,
          'anthropic-ratelimit-unified-representative-claim': 'five_hour',
          'anthropic-ratelimit-unified-5h-status': 'rejected',
          'anthropic-ratelimit-unified-5h-reset': seconds,
        },
      },
    })
    forB = () => ({ text: 'Box made.' })
    const subscription: PooledCredential = {
      id: 'a',
      epoch: 0,
      label: 'credential a',
      credential: { kind: 'claude_oauth_token', secret: OAUTH_A },
    }
    const reports: { id: string; outcome: AttemptOutcome; next: string | undefined }[] = []
    const messages: SDKMessage[] = []
    // An OAuth key's requests go to api.anthropic.com; the credential gateway sends them to the fake.
    await stopCredentialGateway()
    await startCredentialGateway({ anthropicUrl: fake.url })
    try {
      for await (const m of runWithFallback(
        {
          paths: { stateDir },
          prompt: 'Make a box',
          model: 'claude-sonnet-4-5',
          maxTurns: 4,
          sessionId: randomUUID(),
        },
        {
          candidates: [subscription, pooled('b', TOKEN_B)],
          report: (attempt, outcome, next) => {
            reports.push({ id: attempt.id, outcome, next: next?.id })
            return Promise.resolve()
          },
        },
      )) {
        messages.push(m)
      }
    } finally {
      await stopCredentialGateway()
      await startCredentialGateway()
    }
    expect(messages.find((m) => m.type === 'result')).toMatchObject({ subtype: 'success', is_error: false, result: 'Box made.' })
    expect(callsWith(OAUTH_A)).toHaveLength(1)
    // The probe's `unknown` leaves the named reset standing: one report for the key.
    expect(reports.map((r) => [r.id, r.outcome.class, r.next])).toEqual([
      ['a', 'rate_limited', 'b'],
      ['b', 'ok', undefined],
    ])
    const cooled = reports[0]!.outcome
    // The canary for the bundled CLI's limit wording (2.1.314; "session limit" as of
    // 2.1.296): if an SDK bump fails here, rateLimitResetFromText (and agent-durable's
    // rate_limit_reset) need the new text.
    expect(cooled).toMatchObject({ reason: expect.stringMatching(/^You've hit your 5-hour limit · resets \d{1,2}(:\d{2})?[ap]m \(UTC\)$/) })
    expect(cooled.class === 'rate_limited' ? cooled.until.getTime() : 0).toBe(reset)
  }, 60_000)

  it('retries an overloaded endpoint a bounded number of times, then falls back for this turn only', async () => {
    forA = () => ({ error: { status: 529, type: 'overloaded_error', message: 'Overloaded' } })
    forB = () => ({ text: 'Box made.' })
    const { result, reports } = await turn()
    expect(result).toMatchObject({ subtype: 'success', is_error: false })
    // The first request and DEFAULT_TRANSIENT_RETRIES (2) retries, all on the first key.
    expect(callsWith(TOKEN_A)).toHaveLength(3)
    expect(reports[0]).toMatchObject({ id: 'a', outcome: { class: 'transient' }, next: 'b' })
  }, 60_000)

  it('does not fall back on a bad request: the next key would fail the same way', async () => {
    forA = () => ({ error: { status: 400, type: 'invalid_request_error', message: 'messages: bad' } })
    forB = () => ({ text: 'never' })
    const { result, error, reports, messages } = await turn()
    expect(result).toMatchObject({ is_error: true, api_error_status: 400, num_turns: 1, total_cost_usd: 0 })
    expect(error).toBeInstanceOf(Error)
    expect(callsWith(TOKEN_B)).toHaveLength(0)
    expect(reports.map((r) => r.outcome.class)).toEqual(['ok'])
    // Claude Code 2.1.352 sends it twice more on the same credential, first as it
    // was, then with its optional betas off (the token-count and display betas among
    // them), and its messages do not show it: no `api_retry`.
    expect(callsWith(TOKEN_A).map((c) => [tokenCount(c), displayUpdates(c)])).toEqual([
      [true, true],
      [true, true],
      [false, false],
    ])
    expect(messages.filter((m) => m.type === 'system' && m.subtype === 'api_retry')).toEqual([])
  }, 60_000)

  it('disables nothing when every key is refused the turn’s model but the probe is answered', async () => {
    // A 403 scoped to a model or a permission, not to the key: the probe asks
    // on its own model (PROBE_FALLBACK_MODEL), is answered, and the turn ends
    // with the error instead of disabling the chain.
    const scoped = (r: RecordedRequest): Reply =>
      r.body?.max_tokens === 1
        ? { text: 'ok' }
        : { error: { status: 403, type: 'permission_error', message: 'Your organization does not have access to this model' } }
    forA = scoped
    forB = scoped
    const { error, reports } = await turn()
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('403 Your organization does not have access to this model')
    expect(reports.filter((r) => r.outcome.class === 'permanent')).toEqual([])
    expect(callsWith(TOKEN_B)).toHaveLength(0)
    expect(callsWith(TOKEN_A).at(-1)?.body).toMatchObject({ max_tokens: 1, model: PROBE_FALLBACK_MODEL })
  }, 60_000)

  it('falls back on a billing refusal and disables the key', async () => {
    forA = () => ({
      error: { status: 400, type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' },
    })
    forB = () => ({ text: 'Box made.' })
    const { result, reports } = await turn()
    expect(result).toMatchObject({ subtype: 'success', is_error: false })
    expect(reports[0]).toMatchObject({ id: 'a', outcome: { class: 'permanent' }, next: 'b' })
    // Claude Code knows a billing refusal is the account's and does not send it
    // again without either beta; A's only other request is the probe.
    expect(callsWith(TOKEN_A).filter((c) => c.body?.model !== PROBE_FALLBACK_MODEL).map((c) => [tokenCount(c), displayUpdates(c)])).toEqual([[true, true]])
  }, 60_000)

  it('resumes a turn that is rate limited after a tool ran, without running the tool again', async () => {
    const echo = tool('echo', 'Echo text back', { text: z.string() }, (args) => {
      handled.push(args.text)
      return Promise.resolve({ content: [{ type: 'text' as const, text: `echo:${args.text}` }] })
    })
    forA = (r) =>
      lastContent(r).includes('tool_result')
        ? { error: { status: 429, type: 'rate_limit_error', message: 'slow down', headers: { 'retry-after': '600' } } }
        : { toolUse: { name: 'mcp__stub__echo', input: { text: 'hi' } } }
    forB = () => ({ text: 'The tool said echo:hi.' })
    const { result, reports, messages } = await turn({
      mcpServers: { stub: createSdkMcpServer({ name: 'stub', tools: [echo] }) },
      tierOf: () => 'read',
    })
    expect(result).toMatchObject({ subtype: 'success', result: 'The tool said echo:hi.' })
    expect(handled).toEqual(['hi'])
    // A's cooldown, B's success, and A's cooldown again once the probe answered.
    expect(reports.map((r) => [r.id, r.outcome.class]).sort()).toEqual([
      ['a', 'rate_limited'],
      ['a', 'rate_limited'],
      ['b', 'ok'],
    ])
    // The caller saw the tool call and its result once, and one init.
    expect(messages.filter((m) => m.type === 'system' && m.subtype === 'init')).toHaveLength(1)
    const sent = callsWith(TOKEN_B).at(-1)?.body?.messages ?? []
    expect(JSON.stringify(sent)).toContain('tool_result')
    expect(JSON.stringify(sent)).toContain(CONTINUE_PROMPT)
    // The cost is what the endpoint billed, once: two answered requests (A's
    // tool call, B's reply), each priced as one plain reply is. The resumed
    // attempt's total already held A's (fallback.ts `Spend`), and the rejected
    // requests (the 429 and the probe) cost nothing.
    forA = () => ({ text: 'One reply.' })
    const reference = await turn({ sessionId: randomUUID() })
    const one = reference.result?.type === 'result' ? reference.result.total_cost_usd : NaN
    expect(one).toBeGreaterThan(0)
    expect(result?.type === 'result' ? result.total_cost_usd : NaN).toBeCloseTo(2 * one, 12)
    // A's tool call and B's reply; A's refused request is not a turn (#1101).
    expect(result).toMatchObject({ num_turns: 2 })
  }, 60_000)
})
