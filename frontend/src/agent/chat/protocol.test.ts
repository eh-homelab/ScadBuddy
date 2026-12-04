import {
  PROTOCOL_VERSION,
  clientMessage,
  isDone,
  isDoneSummary,
  parseClientMessage,
  parseServerEvent,
  TAG_SCANS_MAX,
  type ServerEvent,
} from './protocol'

const owner = { kind: 'browser', id: 'browser', label: 'You' } as const

const valid: ServerEvent[] = [
  { v: 1, type: 'sessions.snapshot', sessions: [{ sessionId: 's1', title: 't', origin: 'mcp', owner, status: 'idle' }] },
  { v: 1, type: 'session.started', sessionId: 's1', origin: 'chat', owner },
  { v: 1, type: 'session.owner', sessionId: 's1', owner },
  { v: 1, type: 'user.turn', sessionId: 's1', turnId: 'u1', text: 'hi', author: owner },
  // #6267: an invoice PDF, and a server-built image, name the file with no preview.
  {
    v: 1,
    type: 'user.turn',
    sessionId: 's1',
    turnId: 'u2',
    text: 'import',
    author: owner,
    images: [
      { name: `${'a'.repeat(64)}.pdf`, mediaType: 'application/pdf' },
      { name: `${'b'.repeat(64)}.png`, mediaType: 'image/png' },
    ],
  },
  { v: 1, type: 'assistant.text.delta', sessionId: 's1', messageId: 'm1', delta: 'Hel' },
  { v: 1, type: 'assistant.text.done', sessionId: 's1', messageId: 'm1' },
  { v: 1, type: 'tool.call', sessionId: 's1', id: 't1', name: 'mcp__scadbuddy__render_model', input: { slug: 'x' }, risk: 'write' },
  {
    v: 1,
    type: 'tool.result',
    sessionId: 's1',
    id: 't1',
    ok: true,
    summary: 'ok',
    sources: [{ title: 'Manual', url: 'https://example.org' }],
    version: { slug: 'x', revision: 'abc' },
  },
  { v: 1, type: 'approval.required', sessionId: 's1', id: 'a1', tool: 't2', summary: 'Send?', risk: 'outward' },
  { v: 1, type: 'approval.resolved', sessionId: 's1', id: 'a1', approved: true, by: owner },
  { v: 1, type: 'session.status', sessionId: 's1', status: 'waiting_approval' },
  { v: 1, type: 'session.result', sessionId: 's1', costUsd: 0.02, turns: 3 },
  { v: 1, type: 'error', message: 'boom' },
  { v: 1, type: 'memory', sessionId: 's1', turnId: 'u1', action: 'recall', bank: 'b', outcome: 'ok', count: 3 },
]

describe('parseServerEvent', () => {
  it.each(valid.map((e) => [e.type, e] as const))('accepts %s', (_type, event) => {
    expect(parseServerEvent(event)).toEqual({ ok: true, value: event })
  })

  it('accepts a JSON text frame', () => {
    const event = valid[4]
    expect(parseServerEvent(JSON.stringify(event))).toEqual({ ok: true, value: event })
  })

  it.each([
    ['not JSON', '{nope'],
    ['not an object', 42],
    ['null', null],
    ['an unknown type', { v: 1, type: 'session.explode', sessionId: 's1' }],
    ['a missing version', { type: 'session.status', sessionId: 's1', status: 'idle' }],
    ['a future version', { v: 2, type: 'session.status', sessionId: 's1', status: 'idle' }],
    ['an unknown status', { v: 1, type: 'session.status', sessionId: 's1', status: 'sleeping' }],
    ['a delta without a message id', { v: 1, type: 'assistant.text.delta', sessionId: 's1', delta: 'x' }],
    ['a tool call with an unknown risk', { v: 1, type: 'tool.call', sessionId: 's1', id: 't', name: 'n', input: {}, risk: 'spicy' }],
    ['a tool call whose input is not an object', { v: 1, type: 'tool.call', sessionId: 's1', id: 't', name: 'n', input: 'rm -rf', risk: 'read' }],
    // §8.2: only outward steps pause for approval.
    ['an approval for a write step', { v: 1, type: 'approval.required', sessionId: 's1', id: 'a', tool: 't', summary: 's', risk: 'write' }],
    ['an approval without a summary', { v: 1, type: 'approval.required', sessionId: 's1', id: 'a', tool: 't', summary: '', risk: 'outward' }],
    ['a memory event with an unknown action', { v: 1, type: 'memory', sessionId: 's1', turnId: 'u1', action: 'forget', bank: 'b', outcome: 'ok' }],
    ['a negative cost', { v: 1, type: 'session.result', sessionId: 's1', costUsd: -1, turns: 1 }],
    ['an unknown origin', { v: 1, type: 'session.started', sessionId: 's1', origin: 'email', owner }],
    ['an empty session id', { v: 1, type: 'session.status', sessionId: '', status: 'idle' }],
  ])('rejects %s', (_label, raw) => {
    const result = parseServerEvent(raw)
    expect(result.ok).toBe(false)
  })

  // #7323: an older agent still sends the retired session mode; the panel drops it, never the frame.
  it.each([
    ['session.started', { v: 1, type: 'session.started', sessionId: 's1', origin: 'chat', owner, mode: 'classic', modeFallback: 'Temporal did not answer' }],
    ['sessions.snapshot', { v: 1, type: 'sessions.snapshot', sessions: [{ sessionId: 's1', title: 't', origin: 'mcp', owner, status: 'idle', mode: 'durable' }] }],
  ])("accepts %s with an older agent's mode, and drops it", (_type, raw) => {
    const result = parseServerEvent(raw)
    expect(result.ok).toBe(true)
    expect(JSON.stringify(result.ok && result.value)).not.toMatch(/"mode/)
  })

  it('names the version it refuses', () => {
    expect(parseServerEvent({ v: 7, type: 'error', message: 'x' })).toEqual({
      ok: false,
      error: 'unsupported protocol version 7',
    })
  })
})

describe('client messages', () => {
  it('stamps the protocol version', () => {
    const message = clientMessage({ type: 'session.interrupt', sessionId: 's1' })
    expect(message.v).toBe(PROTOCOL_VERSION)
    expect(parseClientMessage(message).ok).toBe(true)
  })

  it('takes a user message with a W3C traceparent, and refuses a malformed one', () => {
    const base = { v: 1, type: 'user.message', text: 'hi', context: { route: '/' } }
    const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'
    expect(parseClientMessage({ ...base, traceparent })).toEqual({ ok: true, value: { ...base, traceparent } })
    expect(parseClientMessage({ ...base, traceparent: 'not-a-traceparent' }).ok).toBe(false)
  })

  it('rejects an empty user message', () => {
    expect(
      parseClientMessage({ v: 1, type: 'user.message', text: '', context: { route: '/' } }).ok,
    ).toBe(false)
  })

  it('takes up to TAG_SCANS_MAX tag scans on a user message, and no more (#7905)', () => {
    const scans = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'tag_read' as const, id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }))
    const message = (n: number) => clientMessage({ type: 'user.message', text: 'hi', context: { route: '/' }, tagScans: scans(n) })
    expect(parseClientMessage(message(TAG_SCANS_MAX))).toEqual({ ok: true, value: message(TAG_SCANS_MAX) })
    expect(parseClientMessage(message(TAG_SCANS_MAX + 1)).ok).toBe(false)
    expect(parseClientMessage(message(0)).ok).toBe(false)
    expect(parseClientMessage({ ...message(1), tagScans: [{ kind: 'tag_read', id: 'not-a-uuid' }] }).ok).toBe(false)
    expect(parseClientMessage({ ...message(1), tagScans: [{ kind: 'attachment', id: scans(1)[0]!.id }] }).ok).toBe(false)
  })
})

describe('tag scans on a turn (#7905)', () => {
  const scan = { kind: 'tag_read', id: '00000000-0000-4000-8000-000000000001' } as const

  it('takes a user.turn with tagScans, and keeps them', () => {
    const turn = { v: 1, type: 'user.turn', sessionId: 's1', turnId: 'u1', text: 'what is this?', author: owner, tagScans: [scan] }
    expect(parseServerEvent(turn)).toEqual({ ok: true, value: turn })
  })

  it('takes a queued entry with tagScans, and keeps them', () => {
    const queued = { v: 1, type: 'session.queue', sessionId: 's1', version: 1, queue: [{ id: 'q1', text: 'and this', author: owner, tagScans: [scan], queuedAt: '2026-12-02T00:00:00.000Z' }] }
    expect(parseServerEvent(queued)).toEqual({ ok: true, value: queued })
  })
})

describe('the done-summary rule (#1383)', () => {
  it('is reason `done` with no timer, on the socket and on the badge', () => {
    expect(isDoneSummary('done', false)).toBe(true)
    // An older replica's timed done row is an attention request its turn is parked on.
    expect(isDoneSummary('done', true)).toBe(false)
    expect(isDoneSummary('blocked', false)).toBe(false)
    expect(isDone({ reason: 'done', summary: '- x' })).toBe(true)
    expect(isDone({ reason: 'done', onTimeout: 'proceed', expiresAt: '2026-10-09T00:00:00Z' })).toBe(false)
    expect(isDone(undefined)).toBe(false)
  })
})
