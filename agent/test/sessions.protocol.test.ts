import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'
import { HTTP_TOOL_NAME, httpTierOf } from '../src/harness/httpRequest.js'
import { event, type ServerEvent, type ServerEventType } from '../src/sessions/protocol.js'
import { QUEUE_MAX } from '../src/temporal/session/models.js'
import { INPUT_MAX, REDACTED, scrubForLog, SdkEventMapper, SUMMARY_MAX } from '../src/sessions/sdkEvents.js'
import {
  ANSWER_MAX,
  OPTIONS_MAX,
  OPTIONS_MIN,
  PREVIEW_MAX,
  QUESTION_TEXT_MAX,
  QUESTIONS_MAX,
} from '../src/harness/questions.js'
import { MESSAGE_MAX, parseClientFrame } from '../src/sessions/clientProtocol.js'
import { TAG_SCANS_MAX, type TagScanRef } from '../src/sessions/tagScans.js'
import { expectPanelAccepts, frontendClientMessages, frontendParseServerEvent } from './support/frontendProtocol.js'

const S = '11111111-2222-4333-8444-555555555555'
const tiers = (name: string) => (name === 'mcp__scadbuddy__catalogue_list' ? ('read' as const) : undefined)

const stream = (e: Record<string, unknown>, parent: string | null = null) =>
  ({ type: 'stream_event', event: e, parent_tool_use_id: parent, uuid: 'u', session_id: S }) as unknown as SDKMessage
const assistant = (id: string, content: unknown[], parent: string | null = null) =>
  ({ type: 'assistant', message: { id, content }, parent_tool_use_id: parent, session_id: S, uuid: 'a' }) as unknown as SDKMessage
const user = (content: unknown, extra: Record<string, unknown> = {}) =>
  ({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: S, ...extra }) as unknown as SDKMessage

function mapAll(messages: SDKMessage[]): ServerEvent[] {
  const mapper = new SdkEventMapper(S, tiers)
  return messages.flatMap((m) => mapper.map(m))
}

describe('SdkEventMapper', () => {
  it('shows an http_request call at the tier its method gets (#827)', () => {
    const mapper = new SdkEventMapper(S, httpTierOf)
    const risks = mapper
      .map(
        assistant('msg_h', [
          { type: 'tool_use', id: 'toolu_get', name: HTTP_TOOL_NAME, input: { method: 'GET', url: 'http://x/' } },
          { type: 'tool_use', id: 'toolu_post', name: HTTP_TOOL_NAME, input: { method: 'POST', url: 'http://x/' } },
        ]),
      )
      .flatMap((e) => (e.type === 'tool.call' ? [[e.id, e.risk]] : []))
    expect(risks).toEqual([
      ['toolu_get', 'read'],
      ['toolu_post', 'outward'],
    ])
  })

  it('maps streamed text to deltas and done, in the order the SDK yields it', () => {
    // The order measured on SDK 0.3.283 and 0.3.287: the complete assistant message comes
    // before its content_block_stop.
    const events = mapAll([
      { type: 'system', subtype: 'init', session_id: S } as unknown as SDKMessage,
      stream({ type: 'message_start', message: { id: 'msg_1' } }),
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } }),
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }),
      assistant('msg_1', [{ type: 'text', text: 'Hello' }]),
      stream({ type: 'content_block_stop', index: 0 }),
      stream({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
      stream({ type: 'message_stop' }),
      { type: 'result', subtype: 'success', total_cost_usd: 0.1, num_turns: 1 } as unknown as SDKMessage,
    ])
    expect(events).toEqual([
      event({ type: 'assistant.text.delta', sessionId: S, messageId: 'msg_1:0', delta: 'Hel' }),
      event({ type: 'assistant.text.delta', sessionId: S, messageId: 'msg_1:0', delta: 'lo' }),
      event({ type: 'assistant.text.done', sessionId: S, messageId: 'msg_1:0' }),
    ])
  })

  it('falls back to the complete message’s text when nothing was streamed', () => {
    expect(mapAll([assistant('msg_2', [{ type: 'text', text: 'Whole' }])])).toEqual([
      event({ type: 'assistant.text.delta', sessionId: S, messageId: 'msg_2:0', delta: 'Whole' }),
      event({ type: 'assistant.text.done', sessionId: S, messageId: 'msg_2:0' }),
    ])
  })

  it('maps tool_use to tool.call with its tier, unknown tools as outward, once per id', () => {
    const events = mapAll([
      stream({ type: 'message_start', message: { id: 'msg_3' } }),
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'x' } }),
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } }),
      assistant('msg_3', [{ type: 'tool_use', id: 't1', name: 'mcp__scadbuddy__catalogue_list', input: { q: 'box' } }]),
      assistant('msg_3', [{ type: 'tool_use', id: 't1', name: 'mcp__scadbuddy__catalogue_list', input: { q: 'box' } }]),
      stream({ type: 'content_block_stop', index: 0 }),
      assistant('msg_4', [{ type: 'tool_use', id: 't2', name: 'mcp__plugin__mystery', input: {} }]),
    ])
    expect(events).toEqual([
      event({ type: 'tool.call', sessionId: S, id: 't1', name: 'mcp__scadbuddy__catalogue_list', input: { q: 'box' }, risk: 'read' }),
      event({ type: 'tool.call', sessionId: S, id: 't2', name: 'mcp__plugin__mystery', input: {}, risk: 'outward' }),
    ])
  })

  it('maps tool_result to tool.result with a bounded summary, skipping replays and subagents', () => {
    const long = 'x'.repeat(SUMMARY_MAX + 50)
    const events = mapAll([
      user([{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'three models' }] }]),
      user([{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'needs approval' }]),
      user([{ type: 'tool_result', tool_use_id: 't3', content: long }]),
      user([{ type: 'tool_result', tool_use_id: 't4', content: 'old' }], { isReplay: true }),
      user('a plain prompt'),
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'sub' } }, 'toolu_parent'),
    ])
    expect(events.map((e) => (e.type === 'tool.result' ? [e.id, e.ok, e.summary.length] : e.type))).toEqual([
      ['t1', true, 'three models'.length],
      ['t2', false, 'needs approval'.length],
      ['t3', true, SUMMARY_MAX],
    ])
  })

  it('maps a subagent’s tool calls and results, tagged with the Agent call that spawned it, but not its text (#1108)', async () => {
    const sub = (content: unknown) =>
      ({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: 'toolu_agent', session_id: S }) as unknown as SDKMessage
    const events = mapAll([
      assistant('msg_a', [{ type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { prompt: 'look' } }]),
      stream({ type: 'message_start', message: { id: 'msg_s' } }, 'toolu_agent'),
      stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'toolu_agent'),
      stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'sub' } }, 'toolu_agent'),
      assistant(
        'msg_s',
        [
          { type: 'text', text: 'subagent text' },
          { type: 'tool_use', id: 'toolu_sub', name: 'mcp__scadbuddy__catalogue_list', input: { q: 'box' } },
        ],
        'toolu_agent',
      ),
      stream({ type: 'content_block_stop', index: 0 }, 'toolu_agent'),
      sub([{ type: 'tool_result', tool_use_id: 'toolu_sub', content: 'three models' }]),
      sub('the subagent’s prompt'),
      user([{ type: 'tool_result', tool_use_id: 'toolu_agent', content: 'found three' }]),
    ])
    expect(events).toEqual([
      event({ type: 'tool.call', sessionId: S, id: 'toolu_agent', name: 'Agent', input: { prompt: 'look' }, risk: 'outward' }),
      event({
        type: 'tool.call',
        sessionId: S,
        id: 'toolu_sub',
        name: 'mcp__scadbuddy__catalogue_list',
        input: { q: 'box' },
        risk: 'read',
        parent: 'toolu_agent',
      }),
      event({ type: 'tool.result', sessionId: S, id: 'toolu_sub', ok: true, summary: 'three models' }),
      event({ type: 'tool.result', sessionId: S, id: 'toolu_agent', ok: true, summary: 'found three' }),
    ])
    // The panel keeps `parent`: zod drops a key its schema does not name.
    const parse = await frontendParseServerEvent()
    for (const e of events) expect(parse(e)).toEqual({ ok: true, value: e })
  })

  it('takes a result from the block the model was sent, not from tool_use_result (#1540)', () => {
    // SDK 0.3.287 leaves an MCP tool's structuredContent over 1,048,576 JSON
    // characters out of `tool_use_result` and sets `structuredContentOmitted`.
    // Neither ok nor the summary may come from what is left there.
    const omitted = { tool_use_result: { structuredContentOmitted: true } }
    const events = mapAll([
      user([{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'found 3' }] }], omitted),
      user([{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'refused' }], omitted),
    ])
    expect(events.map((e) => (e.type === 'tool.result' ? [e.id, e.ok, e.summary] : e.type))).toEqual([
      ['t1', true, 'found 3'],
      ['t2', false, 'refused'],
    ])
  })
})

describe('scrubForLog', () => {
  const SECRET = 'sk-ant-api03-scrub-test-0000'

  it('blanks the names in sensitive-keys.json, which agent-durable reads too (#4340 review C1)', () => {
    const fixture = JSON.parse(
      readFileSync(new URL('./fixtures/sensitive-keys.json', import.meta.url), 'utf8'),
    ) as { blanked: Record<string, string>; kept: Record<string, string> }
    const call = event({
      type: 'tool.call',
      sessionId: S,
      id: 't0',
      name: 'mcp__x__any',
      input: { ...fixture.blanked, ...fixture.kept },
      risk: 'outward',
    })
    const logged = scrubForLog(call, [])
    expect(logged.type === 'tool.call' && logged.input).toEqual({
      ...Object.fromEntries(Object.keys(fixture.blanked).map((key) => [key, REDACTED])),
      ...fixture.kept,
    })
  })

  it('blanks secret-named arguments at any depth and redacts the credential everywhere', () => {
    const call = event({
      type: 'tool.call',
      sessionId: S,
      id: 't1',
      name: 'mcp__x__login',
      input: {
        user: 'me',
        password: 'hunter2',
        nested: { apiKey: 'k1', api_key: 'k2', headers: [{ Authorization: 'Bearer abc' }] },
        note: `uses ${SECRET}`,
        author: 'kept',
      },
      risk: 'outward',
    })
    expect(scrubForLog(call, [SECRET])).toEqual({
      ...call,
      input: {
        user: 'me',
        password: REDACTED,
        nested: { apiKey: REDACTED, api_key: REDACTED, headers: [{ Authorization: REDACTED }] },
        note: 'uses [redacted]',
        author: 'kept',
      },
    })
    // The event itself is not mutated.
    expect(call.type === 'tool.call' && call.input.password).toBe('hunter2')
  })

  it('cuts an oversized input to a preview', () => {
    const call = event({ type: 'tool.call', sessionId: S, id: 't', name: 'n', input: { blob: 'x'.repeat(INPUT_MAX * 2) }, risk: 'read' })
    const out = scrubForLog(call, [])
    if (out.type !== 'tool.call') throw new Error('unreachable')
    expect(out.input.truncated).toBe(true)
    expect(String(out.input.preview)).toHaveLength(INPUT_MAX)
  })

  it('redacts the credential from results, text and errors, and leaves ids alone', () => {
    const events = [
      event({ type: 'tool.result', sessionId: S, id: 't', ok: false, summary: `rejected ${SECRET}` }),
      event({ type: 'assistant.text.delta', sessionId: S, messageId: 'm:0', delta: SECRET }),
      event({ type: 'error', sessionId: S, message: `bad ${SECRET}` }),
    ]
    expect(JSON.stringify(events.map((e) => scrubForLog(e, [SECRET])))).not.toContain(SECRET)
    expect(scrubForLog(events[0]!, [SECRET])).toMatchObject({ sessionId: S, id: 't', summary: 'rejected [redacted]' })
  })
})

describe('the agent’s protocol mirror', () => {
  const sample: ServerEvent[] = [
    event({ type: 'sessions.snapshot', sessions: [{ sessionId: S, title: 't', origin: 'mcp', owner: { kind: 'bearer', id: 'token:a', label: 'A' }, status: 'idle', parentId: null, updatedAt: '2026-10-09T00:00:00.000Z', costUsd: 0.25, budgetUsd: 1, offer: { to: { kind: 'browser', id: 'browser', label: 'You' }, until: '2026-10-09T01:00:00.000Z' } }] }),
    event({ type: 'session.started', sessionId: S, origin: 'chat', owner: { kind: 'browser', id: 'browser', label: 'You' }, title: '', budgetUsd: 1 }),
    event({ type: 'session.owner', sessionId: S, owner: { kind: 'browser', id: 'browser', label: 'You' } }),
    event({ type: 'user.turn', sessionId: S, turnId: 't', text: 'hi', author: { kind: 'flow', id: 'analyzer', label: 'Analyzer' } }),
    event({ type: 'assistant.text.delta', sessionId: S, messageId: 'm:0', delta: 'x' }),
    event({ type: 'assistant.text.done', sessionId: S, messageId: 'm:0' }),
    event({ type: 'tool.call', sessionId: S, id: 't1', name: 'n', input: {}, risk: 'write' }),
    event({ type: 'tool.result', sessionId: S, id: 't1', ok: true, summary: '' }),
    // #782: a call's title, and a result's images by name.
    event({ type: 'tool.call', sessionId: S, id: 't3', name: 'mcp__scadbuddy__render_model', input: { slug: 'x' }, risk: 'write', title: 'Render x' }),
    event({ type: 'tool.result', sessionId: S, id: 't3', ok: true, summary: 'done', images: [{ name: `${'a'.repeat(64)}.png`, mediaType: 'image/png' }] }),
    event({ type: 'approval.required', sessionId: S, id: 'a1', tool: 't1', summary: 'print box.3mf', risk: 'outward' }),
    event({ type: 'approval.resolved', sessionId: S, id: 'a1', approved: true, decision: 'approved', by: { kind: 'browser', id: 'browser', label: 'You' } }),
    event({ type: 'approval.resolved', sessionId: S, id: 'a2', approved: false, decision: 'expired', reason: 'no decision before it expired' }),
    event({ type: 'approval.resolved', sessionId: S, id: 'a3', approved: false, decision: 'cancelled', reason: 'interrupted by You' }),
    event({
      type: 'question.asked',
      sessionId: S,
      id: 'q1',
      tool: 't2',
      questions: [
        {
          question: 'Approve the draft?',
          header: 'Draft',
          multiSelect: false,
          options: [
            { label: 'Approve', description: 'File it', preview: '## Title' },
            { label: 'Cancel', description: 'Do not' },
          ],
        },
      ],
    }),
    event({ type: 'question.resolved', sessionId: S, id: 'q1', answered: true, answers: ['Approve'], by: { kind: 'browser', id: 'browser', label: 'You' } }),
    event({ type: 'question.resolved', sessionId: S, id: 'q2', answered: false, reason: 'the turn ended' }),
    event({ type: 'session.status', sessionId: S, status: 'waiting_input' }),
    event({ type: 'session.status', sessionId: S, status: 'waiting_approval' }),
    event({ type: 'session.result', sessionId: S, costUsd: 0.5, turns: 3, budgetUsd: 1 }),
    event({ type: 'session.budget', sessionId: S, costUsd: 1.02, budgetUsd: 2 }),
    // #2329: a file uploaded into, or deleted from, the session's workspace.
    event({ type: 'workspace.file', sessionId: S, path: 'uploads/part.stl', change: 'uploaded', by: { kind: 'browser', id: 'browser', label: 'You' }, size: 12, mediaType: 'model/stl', sha256: 'a'.repeat(64) }),
    event({ type: 'workspace.file', sessionId: S, path: 'uploads/part.stl', change: 'deleted', by: { kind: 'browser', id: 'browser', label: 'You' } }),
    event({ type: 'error', sessionId: S, code: 'interrupted', message: 'the turn was interrupted' }),
    event({ type: 'error', sessionId: S, code: 'conflict', message: 'no longer queued', queuedId: 'q1' }),
    // #5772: the same text with the credential's name, which the panel shows in place of `message`.
    event({
      type: 'error',
      sessionId: S,
      code: 'turn_failed',
      message: 'the Claude credential (credential 1 (API key …abcd)) was refused: HTTP 401',
      shown: 'the Claude credential (credential 1 "Work" (API key …abcd)) was refused: HTTP 401',
    }),
    // #5772: the turn moved to another credential, both named for the person.
    event({ type: 'credential.fallback', sessionId: S, from: 'credential 1 "Work" (API key …abcd)', to: 'credential 2 (OAuth token …wxyz)', outcome: 'rate_limited', until: '2026-10-09T01:00:00.000Z' }),
    event({ type: 'credential.fallback', sessionId: S, from: 'credential 1 (API key …abcd)', to: 'credential 2 (OAuth token …wxyz)', outcome: 'refused' }),
    event({ type: 'memory', sessionId: S, turnId: S, action: 'recall', bank: 'b', outcome: 'ok', count: 3 }),
    // #6386: the queue after a change, an entry with a sent image by name.
    event({
      type: 'session.queue',
      sessionId: S,
      version: 2,
      queue: [
        {
          id: 'q1',
          text: 'and a lid',
          author: { kind: 'browser', id: 'browser', label: 'You' },
          images: [{ name: `${'a'.repeat(64)}.png`, mediaType: 'image/png', preview: { name: `${'b'.repeat(64)}.webp`, mediaType: 'image/webp' } }],
          queuedAt: '2026-11-15T00:00:00.000Z',
        },
      ],
    }),
    event({ type: 'memory', sessionId: S, turnId: S, action: 'retain', bank: 'b', outcome: 'timeout', detail: 'timed out' }),
  ]

  it('produces events the panel’s own schema accepts', async () => {
    await expectPanelAccepts(sample)
    // …and that schema is really in force: a bad status is dropped.
    const parse = await frontendParseServerEvent()
    expect(parse({ v: 1, type: 'session.status', sessionId: S, status: 'paused' }).ok).toBe(false)
  })

  it('bounds questions and answers in the panel exactly where the agent does (#940)', async () => {
    const panel = (await frontendClientMessages()) as unknown as Record<string, number>
    expect({
      ANSWER_MAX: panel.ANSWER_MAX,
      QUESTIONS_MAX: panel.QUESTIONS_MAX,
      OPTIONS_MIN: panel.OPTIONS_MIN,
      OPTIONS_MAX: panel.OPTIONS_MAX,
      QUESTION_TEXT_MAX: panel.QUESTION_TEXT_MAX,
      PREVIEW_MAX: panel.PREVIEW_MAX,
      QUEUE_MAX: panel.QUEUE_MAX,
    }).toEqual({ ANSWER_MAX, QUESTIONS_MAX, OPTIONS_MIN, OPTIONS_MAX, QUESTION_TEXT_MAX, PREVIEW_MAX, QUEUE_MAX })
  })

  it('bounds a queued message\'s edit in the panel exactly where the agent does (#6386)', async () => {
    const panel = (await frontendClientMessages()) as unknown as Record<string, number>
    expect(panel.MESSAGE_MAX).toBe(MESSAGE_MAX)
  })

  it('carries tag scans both ways as the panel builds and parses them (#7905)', async () => {
    const scans = Array.from({ length: TAG_SCANS_MAX }, (_, i) => ({ kind: 'tag_read', id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }))
    const panel = await frontendClientMessages()
    expect((panel as unknown as Record<string, number>).TAG_SCANS_MAX).toBe(TAG_SCANS_MAX)
    const built = panel.clientMessage({ type: 'user.message', text: 'what is this?', context: { route: '/' }, tagScans: scans })
    expect(parseClientFrame(JSON.stringify(built))).toEqual({ ok: true, value: built })
    // What the agent logs for that turn, and for a queued one, the panel parses with the scans kept.
    const parse = await frontendParseServerEvent()
    const owner = { kind: 'browser' as const, id: 'browser', label: 'You' }
    const turn = event({ type: 'user.turn', sessionId: S, turnId: 't', text: 'what is this?', author: owner, tagScans: [scans[0]] as TagScanRef[] })
    expect(parse(turn)).toEqual({ ok: true, value: turn })
    const queued = event({ type: 'session.queue', sessionId: S, version: 1, queue: [{ id: 'q1', text: 'and this', author: owner, tagScans: [scans[1]] as TagScanRef[], queuedAt: '2026-12-02T00:00:00.000Z' }] })
    expect(parse(queued)).toEqual({ ok: true, value: queued })
  })

  it('covers every server event type the panel declares', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const source = await readFile(path.resolve(here, '../../frontend/src/agent/chat/protocol.ts'), 'utf8')
    const serverPart = source.slice(source.indexOf('ServerEventSchema'), source.indexOf('ClientMessageSchema'))
    const declared = [...serverPart.matchAll(/type: z\.literal\('([^']+)'\)/g)].map((m) => m[1])
    const mirrored: ServerEventType[] = sample.map((e) => e.type)
    expect(declared.filter((t) => !mirrored.includes(t as ServerEventType))).toEqual([])
  })
})
