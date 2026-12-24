import { act, renderHook, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { trace } from '@opentelemetry/api'
import { describe, expect, it, vi } from 'vitest'
import { server } from '../../mocks/server'
import { installTestTracing } from '../../test/tracing'
import { PROTOCOL_VERSION, type ClientMessage } from './protocol'
import type { ChatTransport, SendResult, TransportHandlers } from './transport'
import { requestIdOf, useAgentChat } from './useAgentChat'
import { TAB_ID } from '../tabId'

const owner = { kind: 'browser' as const, id: 'browser', label: 'You' }

/** A transport the test drives: it opens, closes and answers `send` as told. */
function scripted(answer: () => SendResult = () => 'sent') {
  let handlers: TransportHandlers | null = null
  const sent: ClientMessage[] = []
  const transport: ChatTransport = {
    connect: (h) => {
      handlers = h
    },
    send: (m) => {
      const result = answer()
      if (result !== 'refused') sent.push(m)
      return result
    },
    close: () => {},
  }
  return {
    factory: () => transport,
    sent,
    /** What was sent apart from the `tab.bind` that opens every connection. */
    chat: () => sent.filter((m) => m.type !== 'tab.bind'),
    h: () => handlers!,
  }
}

const frame = (body: Record<string, unknown>) => ({ v: PROTOCOL_VERSION, ...body })

/** Answers the respond route (#815) with `status`, keeping what the panel posted. */
function capture(status = 200, detail = '', reason?: string, stale = status === 404) {
  const posted: { id: string; body: unknown }[] = []
  server.use(
    http.post('/api/v1/ai/pending-input/:id', async ({ params, request }) => {
      posted.push({ id: String(params.id), body: await request.json() })
      return status === 200 ? HttpResponse.json({}) : HttpResponse.json({ detail, ...(reason ? { reason } : {}), ...(stale ? { stale } : {}) }, { status })
    }),
  )
  return posted
}

/** A session parked on approval `a1`, as the server would stream it. */
function parked(h: TransportHandlers) {
  h.onFrame(frame({ type: 'session.started', sessionId: 's1', origin: 'chat', owner, title: 't' }))
  h.onFrame(frame({ type: 'tool.call', sessionId: 's1', id: 't1', name: 'mcp__scadbuddy__send', input: {}, risk: 'outward' }))
  h.onFrame(frame({ type: 'approval.required', sessionId: 's1', id: 'a1', tool: 't1', summary: 'Send it?', risk: 'outward' }))
}

const approval = (state: ReturnType<typeof useAgentChat>['state']) =>
  state.sessions.s1?.items.find((i) => i.kind === 'approval')

describe('useAgentChat', () => {
  it('is connected only once the transport opens, and not if it closes first', () => {
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    expect(result.current.state.connected).toBe(false)
    act(() => t.h().onClose?.('Lost the connection to the assistant; reconnecting…'))
    expect(result.current.state.connected).toBe(false)
    expect(result.current.state.notice).toMatch(/reconnecting/)
    act(() => t.h().onOpen?.())
    expect(result.current.state.connected).toBe(true)
    expect(result.current.state.notice).toBeNull()
  })

  it('binds the tab its page is in, and again when that page is reloaded into another (#11491)', () => {
    const t = scripted()
    const binds = () => t.sent.filter((m) => m.type === 'tab.bind').map((m) => m.tabId)
    const { rerender } = renderHook(({ tab }: { tab: string | null }) => useAgentChat(t.factory, tab), {
      initialProps: { tab: 'first' as string | null },
    })
    // Not before the connection is open: onOpen says it.
    expect(binds()).toEqual([])
    act(() => t.h().onOpen?.())
    expect(binds()).toEqual(['first'])
    // The page is gone while it reloads: the chat keeps its connection, and says nothing.
    rerender({ tab: null })
    rerender({ tab: 'second' })
    expect(binds()).toEqual(['first', 'second'])
    act(() => t.h().onClose?.())
    act(() => t.h().onOpen?.())
    expect(binds()).toEqual(['first', 'second', 'second'])
  })

  it('attaches the session on screen again once its page is a new tab, so a turn under way drives it (#11491)', () => {
    const t = scripted()
    const { result, rerender } = renderHook(({ tab }: { tab: string | null }) => useAgentChat(t.factory, tab), {
      initialProps: { tab: 'first' as string | null },
    })
    act(() => t.h().onOpen?.())
    act(() => parked(t.h()))
    act(() => result.current.select('s1'))
    t.sent.length = 0
    // Its page went and came back as it was: nothing to say.
    rerender({ tab: null })
    rerender({ tab: 'first' })
    expect(t.sent).toEqual([])
    rerender({ tab: null })
    rerender({ tab: 'second' })
    expect(t.sent).toEqual([
      { v: PROTOCOL_VERSION, type: 'tab.bind', tabId: 'second' },
      { v: PROTOCOL_VERSION, type: 'session.attach', sessionId: 's1' },
    ])
    // The replay fills the feed from its start, so it was cleared.
    expect(result.current.state.sessions.s1?.items).toEqual([])
  })

  it('does so for a chat whose first turn was still starting, once it has its session (#11491)', () => {
    const t = scripted()
    const { result, rerender } = renderHook(({ tab }: { tab: string | null }) => useAgentChat(t.factory, tab), {
      initialProps: { tab: 'first' as string | null },
    })
    act(() => t.h().onOpen?.())
    act(() => void result.current.send('hello', { route: '/' }))
    rerender({ tab: 'second' })
    const attaches = () => t.sent.filter((m) => m.type === 'session.attach')
    expect(attaches()).toEqual([])
    act(() => t.h().onFrame(frame({ type: 'session.started', sessionId: 's1', origin: 'chat', owner, title: 'hello' })))
    expect(attaches()).toEqual([{ v: PROTOCOL_VERSION, type: 'session.attach', sessionId: 's1' }])
  })

  it('re-attaches the open session when the socket comes back', () => {
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      t.h().onFrame(frame({ type: 'sessions.snapshot', sessions: [{ sessionId: 's1', title: 't', origin: 'chat', owner, status: 'idle' }] }))
    })
    act(() => result.current.select('s1'))
    expect(t.chat()).toEqual([{ v: 1, type: 'session.attach', sessionId: 's1' }])
    act(() => t.h().onClose?.('Lost the connection to the assistant; reconnecting…'))
    act(() => t.h().onOpen?.())
    expect(t.chat()).toEqual([
      { v: 1, type: 'session.attach', sessionId: 's1' },
      { v: 1, type: 'session.attach', sessionId: 's1' },
    ])
    expect(result.current.state.connected).toBe(true)
    expect(result.current.state.activeId).toBe('s1')
  })

  it('sends a decision to the respond route, and shows it decided once the route takes it (#815)', async () => {
    const posted = capture()
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      parked(t.h())
    })
    act(() => result.current.decide('s1', 'a1', true))
    expect(approval(result.current.state)).toMatchObject({ state: 'sent' })
    await waitFor(() => expect(approval(result.current.state)).toMatchObject({ state: 'approved', by: owner }))
    expect(posted).toEqual([{ id: 'approval:a1', body: { kind: 'approval', decision: 'approve' } }])
    // Nothing rides the socket.
    expect(t.chat()).toEqual([])
    // The resolve frame that follows changes nothing.
    act(() => t.h().onFrame(frame({ type: 'approval.resolved', sessionId: 's1', id: 'a1', approved: true, by: owner })))
    expect(approval(result.current.state)).toMatchObject({ state: 'approved' })
  })

  it('keeps a card sending across a reconnect replay while its response is in flight, and applies the 200 when it lands (#1395)', async () => {
    let release!: () => void
    const landed = new Promise<void>((r) => (release = r))
    server.use(
      http.post('/api/v1/ai/pending-input/:id', async () => {
        await landed
        return HttpResponse.json({ id: 'approval:a1', kind: 'approval', outcome: 'approved' })
      }),
    )
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      t.h().onFrame(frame({ type: 'sessions.snapshot', sessions: [{ sessionId: 's1', title: 't', origin: 'chat', owner, status: 'waiting_approval' }] }))
    })
    act(() => result.current.select('s1'))
    act(() => parked(t.h()))
    act(() => result.current.decide('s1', 'a1', true))
    expect(approval(result.current.state)).toMatchObject({ state: 'sent' })

    // The socket drops and comes back before the POST returns: the feed is cleared and replayed.
    act(() => {
      t.h().onClose?.('Lost the connection to the assistant; reconnecting…')
      t.h().onOpen?.()
    })
    expect(result.current.state.sessions.s1?.items).toEqual([])
    act(() => parked(t.h()))
    expect(approval(result.current.state)).toMatchObject({ state: 'sent' })

    release()
    await waitFor(() => expect(approval(result.current.state)).toMatchObject({ state: 'approved', by: owner }))
  })

  it('decides while the socket is down: the route does not need it, and the card does not wait for it', async () => {
    const posted = capture()
    const t = scripted(() => 'queued')
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      parked(t.h())
      t.h().onClose?.('Lost the connection to the assistant; reconnecting…')
    })
    act(() => result.current.decide('s1', 'a1', false))
    await waitFor(() => expect(approval(result.current.state)).toMatchObject({ state: 'denied' }))
    expect(posted).toEqual([{ id: 'approval:a1', body: { kind: 'approval', decision: 'deny' } }])
  })

  it('puts the card back, with the reason, when the route refuses the decision', async () => {
    capture(400, 'approval:a1 is an approval')
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      parked(t.h())
    })
    act(() => result.current.decide('s1', 'a1', true))
    await waitFor(() => expect(approval(result.current.state)).toMatchObject({ state: 'pending' }))
    expect(result.current.state.sessions.s1?.items.at(-1)).toMatchObject({
      kind: 'error',
      message: 'Your decision was not taken: approval:a1 is an approval',
    })
  })

  it('ends the card with the reason when the entry is stale, no longer pending or expired (404/409/410), without waiting on the socket (#1385, #1400, #1403)', async () => {
    for (const [status, given, reason] of [
      // The agent's own account of how it ended, never a guess (#1400).
      [409, 'it was already denied', 'Your decision was not taken: it was already denied.'],
      [409, undefined, 'Your decision was not taken: it is no longer waiting for a response.'],
      // A stale id can only 404 again: the card closes rather than re-arming (#1403).
      [404, undefined, 'Your decision was not taken: the assistant no longer has it waiting.'],
      [410, undefined, 'Your decision was not taken: it expired before your response arrived.'],
    ] as const) {
      capture(status, 'approval a1 is no longer waiting', given)
      const t = scripted(() => 'queued')
      const { result, unmount } = renderHook(() => useAgentChat(t.factory))
      act(() => {
        t.h().onOpen?.()
        parked(t.h())
        // No resolve frame can arrive while the socket is down.
        t.h().onClose?.('Lost the connection to the assistant; reconnecting…')
      })
      const before = result.current.state.sessions.s1?.items.length
      act(() => result.current.decide('s1', 'a1', true))
      await waitFor(() => expect(approval(result.current.state)).toMatchObject({ state: 'closed' }))
      expect(`Your decision was not taken: ${(approval(result.current.state) as { reason?: string }).reason}.`).toBe(reason)
      // The card says it; no separate error row.
      expect(result.current.state.sessions.s1?.items.length).toBe(before)
      // A resolve frame that still arrives says how it really ended.
      act(() => t.h().onFrame(frame({ type: 'approval.resolved', sessionId: 's1', id: 'a1', approved: false, by: owner })))
      expect(approval(result.current.state)).toMatchObject({ state: 'denied' })
      unmount()
    }
  })

  // #1538: only the agent's own 404 is stale. A bare one (a proxy, an older replica) says nothing about the entry.
  it('re-arms the card on a bare 404, and a second decision posts again', async () => {
    const posted = capture(404, 'Not Found', undefined, false)
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      parked(t.h())
    })
    act(() => result.current.decide('s1', 'a1', true))
    await waitFor(() => expect(approval(result.current.state)).toMatchObject({ state: 'pending' }))
    expect(result.current.state.sessions.s1?.items.at(-1)).toMatchObject({ kind: 'error', message: 'Your decision was not taken: Not Found' })
    const again = capture()
    act(() => result.current.decide('s1', 'a1', true))
    await waitFor(() => expect(approval(result.current.state)).toMatchObject({ state: 'approved' }))
    expect(posted).toEqual([{ id: 'approval:a1', body: { kind: 'approval', decision: 'approve' } }])
    expect(again).toEqual([{ id: 'approval:a1', body: { kind: 'approval', decision: 'approve' } }])
  })

  it('posts a decision once however often it is clicked, and not for a card no longer pending (#1403)', async () => {
    const posted = capture()
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      parked(t.h())
    })
    act(() => {
      result.current.decide('s1', 'a1', true)
      result.current.decide('s1', 'a1', false)
    })
    act(() => result.current.decide('s1', 'a1', false))
    await waitFor(() => expect(approval(result.current.state)).toMatchObject({ state: 'approved' }))
    act(() => result.current.decide('s1', 'a1', false))
    await new Promise((r) => setTimeout(r, 20))
    expect(posted).toEqual([{ id: 'approval:a1', body: { kind: 'approval', decision: 'approve' } }])
  })

  it('sends a question\'s answers keyed by question, and an attention request\'s as its choice or text (#815)', async () => {
    const posted = capture()
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    const options = [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }]
    act(() => {
      t.h().onOpen?.()
      t.h().onFrame(frame({ type: 'session.started', sessionId: 's1', origin: 'chat', owner, title: 't' }))
      t.h().onFrame(
        frame({
          type: 'question.asked',
          sessionId: 's1',
          id: 'q1',
          tool: 't2',
          questions: [
            { question: 'Colour?', header: '', multiSelect: false, options },
            { question: 'Parts?', header: '', multiSelect: true, options: [{ label: 'Lid', description: '' }, { label: 'Base', description: '' }] },
          ],
        }),
      )
      t.h().onFrame(
        frame({
          type: 'question.asked',
          sessionId: 's1',
          id: 'q2',
          tool: 't3',
          questions: [{ question: 'Tab closed', header: '', multiSelect: false, options: [{ label: "I'm here", description: '' }, { label: 'Carry on without me', description: '' }] }],
          attention: { reason: 'tab_disconnected', onTimeout: 'proceed', expiresAt: '2026-10-04T10:00:00.000Z' },
        }),
      )
    })
    const question = (id: string) => result.current.state.sessions.s1?.items.find((i) => i.kind === 'question' && i.id === id)
    act(() => result.current.answer('s1', 'q1', ['Blue', 'Lid, Base']))
    expect(question('q1')).toMatchObject({ state: 'sent' })
    act(() => result.current.answer('s1', 'q2', ["I'm here"]))
    await waitFor(() => expect(question('q2')).toMatchObject({ state: 'answered', answers: ["I'm here"] }))
    await waitFor(() => expect(question('q1')).toMatchObject({ state: 'answered', answers: ['Blue', 'Lid, Base'], by: owner }))
    // Two requests in flight at once: the order they reach the server in is the network's.
    expect(posted).toHaveLength(2)
    expect(posted).toEqual(
      expect.arrayContaining([
        { id: 'question:q1', body: { kind: 'answer', answers: { 'Colour?': 'Blue', 'Parts?': 'Lid, Base' } } },
        { id: 'question:q2', body: { kind: 'answer', choice: "I'm here" } },
      ]),
    )
    expect(t.chat()).toEqual([])
  })

  it('puts a question back, with the reason, when the route refuses the answer; own words go as text', async () => {
    const posted = capture(400, '"choice" must be one of ["I\'m here"]')
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      t.h().onFrame(frame({ type: 'session.started', sessionId: 's1', origin: 'chat', owner, title: 't' }))
      t.h().onFrame(
        frame({
          type: 'question.asked',
          sessionId: 's1',
          id: 'q1',
          tool: 't2',
          questions: [{ question: 'Tab closed', header: '', multiSelect: false, options: [{ label: "I'm here", description: '' }, { label: 'Carry on without me', description: '' }] }],
          attention: { reason: 'tab_disconnected', onTimeout: 'proceed', expiresAt: '2026-10-04T10:00:00.000Z' },
        }),
      )
    })
    act(() => result.current.answer('s1', 'q1', ['back in five']))
    const question = () => result.current.state.sessions.s1?.items.find((i) => i.kind === 'question')
    await waitFor(() => expect(question()).toMatchObject({ state: 'pending' }))
    expect(posted).toEqual([{ id: 'question:q1', body: { kind: 'answer', text: 'back in five' } }])
    expect(result.current.state.sessions.s1?.items.at(-1)).toMatchObject({
      kind: 'error',
      message: 'Your answer was not taken: "choice" must be one of ["I\'m here"]',
    })
  })

  // #1479: the agent 409s any reply but "I'm back" to a tab wait the tab's return already
  // ended; the card closes with that reason, and a late resolve frame still settles it.
  it('closes an attention card the tab reconnect already ended, with the reason the route gives', async () => {
    const posted = capture(409, 'question:q1 is no longer waiting for an answer', 'the ScadBuddy tab is connected again', false)
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      t.h().onFrame(frame({ type: 'session.started', sessionId: 's1', origin: 'chat', owner, title: 't' }))
      t.h().onFrame(
        frame({
          type: 'question.asked',
          sessionId: 's1',
          id: 'q1',
          tool: 't2',
          questions: [{ question: 'Tab closed', header: '', multiSelect: false, options: [{ label: "I'm here", description: '' }, { label: 'Carry on without me', description: '' }] }],
          attention: { reason: 'tab_disconnected', onTimeout: 'proceed', expiresAt: '2026-10-04T10:00:00.000Z' },
        }),
      )
    })
    const before = result.current.state.sessions.s1?.items.length
    act(() => result.current.answer('s1', 'q1', ['never mind']))
    const question = () => result.current.state.sessions.s1?.items.find((i) => i.kind === 'question')
    await waitFor(() => expect(question()).toMatchObject({ state: 'closed', reason: 'the ScadBuddy tab is connected again' }))
    expect(posted).toEqual([{ id: 'question:q1', body: { kind: 'answer', text: 'never mind' } }])
    // The card says it; no separate error row.
    expect(result.current.state.sessions.s1?.items.length).toBe(before)
  })

  it('says a message sent while disconnected is queued, keeps waiting for its session, and clears that on reconnect', () => {
    let answer: SendResult = 'queued'
    const t = scripted(() => answer)
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      t.h().onClose?.('Lost the connection to the assistant; reconnecting…')
    })
    act(() => result.current.send('hello', { route: '/' }))
    expect(t.sent).toContainEqual({ v: 1, type: 'user.message', text: 'hello', context: { route: '/' } })
    expect(result.current.state.notice).toMatch(/will be sent once it reconnects/)
    expect(result.current.state.awaitingStart).toBe(true)
    // Back: the transport sends what it held, and the session starts as usual.
    answer = 'sent'
    act(() => t.h().onOpen?.())
    expect(result.current.state.notice).toBeNull()
    act(() => t.h().onFrame(frame({ type: 'session.started', sessionId: 's1', origin: 'chat', owner, title: 'hello' })))
    expect(result.current.state.awaitingStart).toBe(false)
    expect(result.current.state.activeId).toBe('s1')
  })

  it('says whether a message went: sent or held is true, refused or no transport is false (#9658)', () => {
    let answer: SendResult = 'sent'
    const t = scripted(() => answer)
    const { result, unmount } = renderHook(() => useAgentChat(t.factory))
    act(() => t.h().onOpen?.())
    const send = () => result.current.send('hello', { route: '/' })
    expect(send()).toBe(true)
    answer = 'queued'
    expect(send()).toBe(true)
    answer = 'refused'
    expect(send()).toBe(false)
    // Unmounted, the hook holds no transport.
    const { send: unmounted } = result.current
    unmount()
    expect(unmounted('hello', { route: '/' })).toBe(false)
  })

  it('attaches a session picked while disconnected once, on the reconnect', () => {
    const t = scripted(() => 'queued')
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      t.h().onFrame(frame({ type: 'sessions.snapshot', sessions: [{ sessionId: 's1', title: 't', origin: 'chat', owner, status: 'idle' }] }))
      t.h().onClose?.('Lost the connection to the assistant; reconnecting…')
    })
    act(() => result.current.select('s1'))
    expect(t.chat()).toEqual([])
    act(() => t.h().onOpen?.())
    expect(t.chat()).toEqual([{ v: 1, type: 'session.attach', sessionId: 's1' }])
  })

  it('names its tab first on every connection, before it re-attaches (#254)', () => {
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    const bind = { v: 1, type: 'tab.bind', tabId: TAB_ID }
    act(() => {
      t.h().onOpen?.()
      t.h().onFrame(frame({ type: 'sessions.snapshot', sessions: [{ sessionId: 's1', title: 't', origin: 'chat', owner, status: 'idle' }] }))
    })
    expect(t.sent).toEqual([bind])
    act(() => result.current.select('s1'))
    act(() => t.h().onClose?.('Lost the connection to the assistant; reconnecting…'))
    act(() => t.h().onOpen?.())
    expect(t.sent).toEqual([bind, { v: 1, type: 'session.attach', sessionId: 's1' }, bind, { v: 1, type: 'session.attach', sessionId: 's1' }])
  })

  it('keeps waiting for a queued first turn through failed reconnect attempts', () => {
    let answer: SendResult = 'queued'
    const t = scripted(() => answer)
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      t.h().onClose?.('Lost the connection to the assistant; reconnecting…')
    })
    act(() => result.current.send('hello', { route: '/' }))
    // The back-off's next handshake fails too; the message is still queued.
    act(() => t.h().onClose?.('Lost the connection to the assistant; reconnecting…'))
    expect(result.current.state.awaitingStart).toBe(true)
    answer = 'sent'
    act(() => t.h().onOpen?.())
    act(() => t.h().onFrame(frame({ type: 'session.started', sessionId: 's1', origin: 'chat', owner, title: 'hello' })))
    expect(result.current.state.activeId).toBe('s1')
    // Once it went out, a drop before its session starts stops the wait as before.
    act(() => result.current.select(null))
    act(() => result.current.send('again', { route: '/' }))
    act(() => t.h().onClose?.('Lost the connection to the assistant; reconnecting…'))
    expect(result.current.state.awaitingStart).toBe(false)
  })

  it('says a stop or take-over made while disconnected is queued, and clears that on reconnect', () => {
    let answer: SendResult = 'queued'
    const t = scripted(() => answer)
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => {
      t.h().onOpen?.()
      t.h().onClose?.('Lost the connection to the assistant; reconnecting…')
    })
    act(() => result.current.interrupt('s1'))
    expect(t.sent).toContainEqual({ v: 1, type: 'session.interrupt', sessionId: 's1' })
    expect(result.current.state.notice).toMatch(/your stop goes first when it reconnects/)
    act(() => result.current.takeOver('s1'))
    expect(t.sent).toContainEqual({ v: 1, type: 'session.handoff', sessionId: 's1' })
    expect(result.current.state.notice).toMatch(/your take-over will be sent once it reconnects/)
    answer = 'sent'
    act(() => t.h().onOpen?.())
    expect(result.current.state.notice).toBeNull()
  })

  it('says a refused stop or take-over was not sent', () => {
    const t = scripted(() => 'refused')
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => t.h().onOpen?.())
    act(() => result.current.interrupt('s1'))
    expect(result.current.state.notice).toMatch(/try again once it reconnects/)
    act(() => t.h().onOpen?.())
    act(() => result.current.takeOver('s1'))
    expect(result.current.state.notice).toMatch(/try again once it reconnects/)
  })

  it('says a refused message was not sent, and stops waiting for its session', () => {
    const t = scripted(() => 'refused')
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => t.h().onOpen?.())
    act(() => result.current.send('hello', { route: '/' }))
    expect(result.current.state.awaitingStart).toBe(false)
    expect(result.current.state.notice).toMatch(/try again once it reconnects/)
  })

  it('sends each turn with the traceparent of its own assistant.message span once tracing runs', () => {
    const tracing = installTestTracing()
    try {
      const t = scripted()
      const { result } = renderHook(() => useAgentChat(t.factory))
      act(() => t.h().onOpen?.())
      act(() => result.current.send('hello', { route: '/' }))
      act(() => result.current.send('again', { route: '/' }))
      const turns = t.chat().filter((m) => m.type === 'user.message')
      const spans = tracing.exporter.getFinishedSpans()
      expect(spans.map((s) => s.name)).toEqual(['assistant.message', 'assistant.message'])
      expect(turns.map((m) => (m.type === 'user.message' ? m.traceparent : undefined))).toEqual(
        spans.map((s) => `00-${s.spanContext().traceId}-${s.spanContext().spanId}-01`),
      )
      // Each turn is its own trace (§4).
      expect(spans[0]?.spanContext().traceId).not.toBe(spans[1]?.spanContext().traceId)
    } finally {
      tracing.uninstall()
    }
  })

  it('sends a decision and an answer inside an assistant.respond span, so the POST carries its traceparent (#1384)', async () => {
    const tracing = installTestTracing()
    const original = globalThis.fetch.bind(globalThis)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const activeAtFetch: (string | undefined)[] = []
    fetchSpy.mockImplementation((...args: Parameters<typeof fetch>) => {
      activeAtFetch.push(trace.getActiveSpan()?.spanContext().spanId)
      return original(...args)
    })
    try {
      capture()
      const t = scripted()
      const { result } = renderHook(() => useAgentChat(t.factory))
      act(() => {
        t.h().onOpen?.()
        parked(t.h())
        t.h().onFrame(frame({ type: 'question.asked', sessionId: 's1', id: 'q1', tool: 't2', questions: [{ question: 'Which?', header: 'Pick', multiSelect: false, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] }] }))
      })
      act(() => result.current.decide('s1', 'a1', false))
      await waitFor(() => expect(approval(result.current.state)).toMatchObject({ state: 'denied' }))
      act(() => result.current.answer('s1', 'q1', ['A']))
      await waitFor(() => expect(tracing.exporter.getFinishedSpans()).toHaveLength(2))
      const spans = tracing.exporter.getFinishedSpans()
      expect(spans.map((s) => [s.name, s.attributes['scadbuddy.respond_kind']])).toEqual([
        ['assistant.respond', 'approval'],
        ['assistant.respond', 'answer'],
      ])
      expect(activeAtFetch).toEqual(spans.map((s) => s.spanContext().spanId))
    } finally {
      fetchSpy.mockRestore()
      tracing.uninstall()
    }
  })

  it('sends a turn with no traceparent before tracing has loaded', () => {
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => t.h().onOpen?.())
    act(() => result.current.send('hello', { route: '/' }))
    expect(t.chat()).toContainEqual({ v: 1, type: 'user.message', text: 'hello', context: { route: '/' } })
  })

  it("sends a new chat's browser options with its first message only (#7027)", () => {
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => t.h().onOpen?.())
    const browser = { user_agent: 'UA', viewport: { width: 390, height: 844 }, locale: 'en-GB' }
    act(() => result.current.send('hello', { route: '/' }, undefined, browser))
    expect(t.chat()).toContainEqual({ v: 1, type: 'user.message', text: 'hello', context: { route: '/' }, browser })
    act(() => t.h().onFrame(frame({ type: 'session.started', sessionId: 's1', origin: 'chat', owner, title: 't' })))
    act(() => result.current.send('again', { route: '/' }, undefined, browser))
    expect(t.chat()).toContainEqual({ v: 1, type: 'user.message', sessionId: 's1', text: 'again', context: { route: '/' } })
  })

  it('sends the attached tag scans with no images key, and the attached images with no tagScans key (#7905)', () => {
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => t.h().onOpen?.())
    const ref = { kind: 'tag_read' as const, id: '00000000-0000-4000-8000-000000000001' }
    act(() => result.current.send('hi', { route: '/' }, { tagScans: [ref] }))
    expect(t.chat().at(-1)).toEqual({ v: 1, type: 'user.message', text: 'hi', context: { route: '/' }, tagScans: [ref] })
    act(() => t.h().onFrame(frame({ type: 'session.started', sessionId: 's1', origin: 'chat', owner, title: 't' })))
    const image = { kind: 'attachment' as const, id: '00000000-0000-4000-8000-000000000002' }
    act(() => result.current.send('and this', { route: '/' }, { images: [image], tagScans: [] }))
    expect(t.chat().at(-1)).toEqual({ v: 1, type: 'user.message', sessionId: 's1', text: 'and this', context: { route: '/' }, images: [image] })
  })

  it('sends no browser key when the options are empty (#7027)', () => {
    const t = scripted()
    const { result } = renderHook(() => useAgentChat(t.factory))
    act(() => t.h().onOpen?.())
    act(() => result.current.send('hello', { route: '/' }, undefined, {}))
    expect(t.chat()).toContainEqual({ v: 1, type: 'user.message', text: 'hello', context: { route: '/' } })
  })
})

describe('requestIdOf', () => {
  it("prefixes a classic card's row id with its store, and keeps a durable card's request id whole", () => {
    expect(requestIdOf('approval', 'a1')).toBe('approval:a1')
    expect(requestIdOf('question', 'q1')).toBe('question:q1')
    const durable = 'durable:00000000-0000-4000-8000-000000000001:run-1:toolu_1'
    expect(requestIdOf('approval', durable)).toBe(durable)
    expect(requestIdOf('question', durable)).toBe(durable)
  })
})
