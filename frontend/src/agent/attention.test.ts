import { act, renderHook, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setRunningSessions } from '../mocks/features/assistantSessions'
import { setPendingAnswers, setPendingApprovals } from '../mocks/features/pendingInput'
import { server } from '../mocks/server'
import {
  APPROVALS_LIST_MAX,
  ATTENTION_POLL_MS,
  attentionCount,
  attentionDetail,
  attentionLabel,
  fetchPendingInput,
  fetchRunning,
  PENDING_CHANGES_PATH,
  RUNNING_PATH,
  summaryLabel,
  totalOf,
  useAttention,
  useAttentionTitle,
} from './attention'

afterEach(() => {
  vi.useRealTimers()
})

describe('fetchPendingInput', () => {
  it('counts what the agent lists as parked on the user, by kind', async () => {
    setPendingApprovals(2)
    // The mock's approvals are sessionless, as an MCP client's prepare is (#4813).
    const unattached = [expect.objectContaining({ tool: 'send_to_bambuddy' }), expect.objectContaining({ tool: 'send_to_bambuddy' })]
    const approvalNotices = Array.from({ length: 2 }, () => expect.objectContaining({ reason: 'approval' }))
    expect(await fetchPendingInput()).toEqual({ approvals: 2, questions: 0, attention: 0, summaries: 0, summariesTruncated: false, unattached, notices: approvalNotices, waiting: expect.any(Array) })
    setPendingAnswers(1, 3)
    const notices = [
      ...approvalNotices,
      expect.objectContaining({ reason: 'question' }),
      ...Array.from({ length: 3 }, () => expect.objectContaining({ reason: 'tab_disconnected' })),
    ]
    const counts = await fetchPendingInput()
    expect(counts).toEqual({ approvals: 2, questions: 1, attention: 3, summaries: 0, summariesTruncated: false, unattached, notices, waiting: expect.any(Array) })
    // #6399: "Needs you" lists exactly what the count counts.
    expect(counts!.waiting).toHaveLength(totalOf(counts!))
    expect(counts!.waiting!.map((w) => w.kind)).toEqual(['approval', 'approval', 'question', 'attention', 'attention', 'attention'])
  })

  it('lists the approvals in no session and no flow run, which no feed shows, with what their card says (#4813)', async () => {
    const approval = {
      kind: 'approval',
      id: 'approval:a1',
      session_id: null,
      tool: 'print_output',
      summary: '{"output_id":"o1"}',
      requested_by: { kind: 'bearer', id: 'token:t1', label: 'Claude Code' },
      expires_at: '2026-10-27T10:10:00.000Z',
      input_hash: 'a'.repeat(64),
    }
    server.use(
      http.get('/api/v1/ai/pending-input', () =>
        HttpResponse.json({
          entries: [
            approval,
            // A session's, which its feed shows; a flow run's, which its page shows; one past its timer.
            { ...approval, id: 'approval:a2', session_id: 'sess-1' },
            { ...approval, id: 'approval:a3', run: { id: 'r1', hop: 'person', starter_session: null } },
            { ...approval, id: 'approval:a4', expiring: true },
            // An owner kind this tab does not know is shown by its label, never a failed read.
            { ...approval, id: 'approval:a5', requested_by: { kind: 'new-kind', label: 'Robot' }, expires_at: null },
            // A session id this tab cannot parse: counted, but never listed as sessionless, since
            // it may well be a session's (whose feed decides it).
            { ...approval, id: 'approval:a6', session_id: 42 },
          ],
        }),
      ),
    )
    const counts = await fetchPendingInput()
    expect(counts?.approvals).toBe(5)
    expect(counts?.unattached).toEqual([
      {
        id: 'approval:a1',
        tool: 'print_output',
        summary: '{"output_id":"o1"}',
        by: 'Claude Code',
        expiresAt: '2026-10-27T10:10:00.000Z',
        inputHash: 'a'.repeat(64),
      },
      { id: 'approval:a5', tool: 'print_output', summary: '{"output_id":"o1"}', by: 'Robot', inputHash: 'a'.repeat(64) },
    ])
  })

  it('counts a done summary apart: it waits for nothing, so it is not in the waiting total', async () => {
    setPendingAnswers(1, 1, 2)
    const counts = await fetchPendingInput()
    expect(counts).toEqual({ approvals: 0, questions: 1, attention: 1, summaries: 2, summariesTruncated: false, notices: [expect.objectContaining({ reason: 'question' }), expect.objectContaining({ reason: 'tab_disconnected' })], waiting: [expect.objectContaining({ kind: 'question', text: 'Which colour?' }), expect.objectContaining({ kind: 'attention', reason: 'tab_disconnected' })] })
    expect(totalOf(counts!)).toBe(2)
    expect(attentionLabel(totalOf(counts!))).toBe('2 waiting for you')
    expect(attentionDetail(counts)).toBe('1 question, 1 attention request')
    expect(summaryLabel(counts)).toBe('2 summaries')
    setPendingAnswers(0, 0, 1)
    const only = await fetchPendingInput()
    expect(totalOf(only!)).toBe(0)
    expect(attentionLabel(totalOf(only!))).toBe('')
    expect(summaryLabel(only)).toBe('1 summary')
  })

  it('lists the requests waiting on the user, approvals and questions among them, for their OS notification (#815)', async () => {
    const attention = { kind: 'answer', id: 'question:q1', session_id: 'sess-1', prompt: 'Reopen the tab?', attention: { reason: 'tab_disconnected', on_timeout: 'proceed' } }
    server.use(
      http.get('/api/v1/ai/pending-input', () =>
        HttpResponse.json({
          entries: [
            attention,
            { ...attention, id: 'question:q2', session_id: null, prompt: undefined, attention: { reason: 'blocked', on_timeout: 'wait' } },
            // A summary waits for nothing, and one past its timer or with no id is not announced; a
            // plain question and an approval are, on the same channels as an attention request.
            { ...attention, id: 'question:q3', attention: { reason: 'done', on_timeout: null } },
            { kind: 'answer', id: 'question:q4', session_id: 'sess-1', prompt: 'Which colour?' },
            { kind: 'approval', id: 'approval:a1', session_id: 'sess-1', summary: 'Send to Bambuddy' },
            { kind: 'approval', id: 'approval:a2', session_id: 'sess-1', expiring: true },
            { ...attention, id: 'question:q5', expiring: true },
            { ...attention, id: undefined },
          ],
        }),
      ),
    )
    expect((await fetchPendingInput())?.notices).toEqual([
      { id: 'question:q1', sessionId: 'sess-1', reason: 'tab_disconnected', message: 'Reopen the tab?' },
      { id: 'question:q2', sessionId: null, reason: 'blocked', message: '' },
      { id: 'question:q4', sessionId: 'sess-1', reason: 'question', message: 'Which colour?' },
      { id: 'approval:a1', sessionId: 'sess-1', reason: 'approval', message: 'Send to Bambuddy' },
    ])
  })

  it('says when the agent listed only some of the done summaries, and not otherwise', async () => {
    const done = { kind: 'answer', attention: { reason: 'done', on_timeout: null, summary: 'x' } }
    server.use(http.get('/api/v1/ai/pending-input', () => HttpResponse.json({ entries: [done, done], summaries_truncated: true })))
    const cut = await fetchPendingInput()
    expect(cut).toEqual({ approvals: 0, questions: 0, attention: 0, summaries: 2, summariesTruncated: true })
    expect(summaryLabel(cut)).toBe('2+ summaries')
    server.use(http.get('/api/v1/ai/pending-input', () => HttpResponse.json({ entries: [done, done], summaries_truncated: false })))
    expect(summaryLabel(await fetchPendingInput())).toBe('2 summaries')
    // An older agent does not say: a full page still reads as possibly cut.
    const page = Array.from({ length: APPROVALS_LIST_MAX }, () => done)
    server.use(http.get('/api/v1/ai/pending-input', () => HttpResponse.json({ entries: page })))
    expect(summaryLabel(await fetchPendingInput())).toBe(`${APPROVALS_LIST_MAX}+ summaries`)
    server.use(http.get('/api/v1/ai/pending-input', () => HttpResponse.json({ entries: page, summaries_truncated: false })))
    expect(summaryLabel(await fetchPendingInput())).toBe(`${APPROVALS_LIST_MAX} summaries`)
  })

  it('does not count a durable entry past its timer: it waits on its worker, not on the user (spec §6.6)', async () => {
    server.use(
      http.get('/api/v1/ai/pending-input', () =>
        HttpResponse.json({ entries: [{ kind: 'approval' }, { kind: 'approval', expiring: true }, { kind: 'answer', expiring: true }] }),
      ),
    )
    expect(await fetchPendingInput()).toEqual({ approvals: 1, questions: 0, attention: 0, summaries: 0, waiting: [expect.objectContaining({ kind: 'approval', id: '' })] })
  })

  it("counts a flow run's call once it is the user's, not while it waits for the starting session (#2482)", async () => {
    server.use(
      http.get('/api/v1/ai/pending-input', () =>
        HttpResponse.json({
          entries: [
            { kind: 'approval', run: { id: 'r1', hop: 'parent', reason: 'print limit reached' } },
            { kind: 'approval', run: { id: 'r1', hop: 'person', reason: 'print limit reached' } },
            { kind: 'approval', run: { id: 'r2', hop: null, reason: null } },
          ],
        }),
      ),
    )
    expect(await fetchPendingInput()).toEqual({
      approvals: 2,
      questions: 0,
      attention: 0,
      summaries: 0,
      runs: [
        { id: 'r1', name: 'r1', waiting: 1 },
        { id: 'r2', name: 'r2', waiting: 1 },
      ],
      waiting: [expect.objectContaining({ run: { id: 'r1', name: 'r1' } }), expect.objectContaining({ run: { id: 'r2', name: 'r2' } })],
    })
  })

  it('lists the browser-started runs waiting for you from the same read, not one a session started (#2482)', async () => {
    server.use(
      http.get('/api/v1/ai/pending-input', () =>
        HttpResponse.json({
          entries: [
            { kind: 'approval', run: { id: 'r1', name: 'swap', hop: null, starter_session: null } },
            { kind: 'approval', run: { id: 'r1', name: 'swap', hop: 'person', starter_session: null } },
            // Listed under its session's runs already: the panel would show it twice.
            { kind: 'approval', run: { id: 'r2', name: 'arrange', hop: 'person', starter_session: 'sess-1' } },
          ],
        }),
      ),
    )
    expect((await fetchPendingInput())?.runs).toEqual([{ id: 'r1', name: 'swap', waiting: 2 }])
  })

  it('counts an older replica\'s timed done row as waiting: its turn is parked on it', async () => {
    server.use(
      http.get('/api/v1/ai/pending-input', () =>
        HttpResponse.json({ entries: [{ kind: 'answer', attention: { reason: 'done', on_timeout: 'proceed' } }] }),
      ),
    )
    expect(await fetchPendingInput()).toEqual({ approvals: 0, questions: 0, attention: 1, summaries: 0, waiting: [expect.objectContaining({ kind: 'attention', reason: 'done' })] })
  })

  it('is unknown (null), not zero, when the agent cannot answer', async () => {
    server.use(http.get('/api/v1/ai/pending-input', () => HttpResponse.json({ detail: 'no database' }, { status: 503 })))
    expect(await fetchPendingInput()).toBeNull()
    server.use(http.get('/api/v1/ai/pending-input', () => HttpResponse.text('<html></html>')))
    expect(await fetchPendingInput()).toBeNull()
    // An older agent, which has no such route, answers with something else.
    server.use(http.get('/api/v1/ai/pending-input', () => HttpResponse.json({ approvals: [] })))
    expect(await fetchPendingInput()).toBeNull()
  })

  it('is unknown (null) when an entry is not one the agent lists (#1200)', async () => {
    for (const entry of [{ kind: 'answer', attention: null }, { kind: 'grant' }, { kind: 'answer', attention: { reason: 1 } }, 'approval']) {
      server.use(http.get('/api/v1/ai/pending-input', () => HttpResponse.json({ entries: [{ kind: 'approval' }, entry] })))
      expect(await fetchPendingInput(), JSON.stringify(entry)).toBeNull()
    }
  })

  it('gives up on an agent that accepts and never answers', async () => {
    server.use(http.get('/api/v1/ai/pending-input', () => new Promise<never>(() => {})))
    expect(await fetchPendingInput(20)).toBeNull()
  })

  it('settles by its deadline even if fetch ignores the abort signal', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise<Response>(() => {}))
    try {
      expect(await fetchPendingInput(20)).toBeNull()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('fetchRunning (#1125)', () => {
  it("says whether any of the user's sessions has a turn under way", async () => {
    expect(await fetchRunning()).toBe(false)
    setRunningSessions(2)
    expect(await fetchRunning()).toBe(true)
  })

  it('asks for one running session, which is enough to say yes', () => {
    const query = new URL(RUNNING_PATH, 'http://x').searchParams
    expect(query.get('status')).toBe('running')
    expect(query.get('limit')).toBe('1')
  })

  it('is unknown (null), not idle, when the agent cannot answer', async () => {
    server.use(http.get('/api/v1/ai/sessions', () => HttpResponse.json({ detail: 'no database' }, { status: 503 })))
    expect(await fetchRunning()).toBeNull()
    server.use(http.get('/api/v1/ai/sessions', () => HttpResponse.text('<html></html>')))
    expect(await fetchRunning()).toBeNull()
    server.use(http.get('/api/v1/ai/sessions', () => HttpResponse.json({ running: true })))
    expect(await fetchRunning()).toBeNull()
  })

  it('gives up on an agent that accepts and never answers', async () => {
    server.use(http.get('/api/v1/ai/sessions', () => new Promise<never>(() => {})))
    expect(await fetchRunning(20)).toBeNull()
  })
})

describe('useAttention', () => {
  it('says when a session is running, and keeps that through a failed read (#1125)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { result } = renderHook(() => useAttention(true))
    await waitFor(() => expect(result.current.running).toBe(false))

    setRunningSessions(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_POLL_MS)
    })
    await waitFor(() => expect(result.current.running).toBe(true))

    server.use(http.get('/api/v1/ai/sessions', () => HttpResponse.json({ detail: 'down' }, { status: 503 })))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_POLL_MS)
    })
    expect(result.current.running).toBe(true)
  })

  it('reads whether anything is running only while the assistant is on (#1125)', async () => {
    const seen = vi.fn()
    server.use(
      http.get('/api/v1/ai/sessions', () => {
        seen()
        return HttpResponse.json({ sessions: [] })
      }),
    )
    const { result, rerender } = renderHook(({ on }) => useAttention(on), { initialProps: { on: false } })
    await act(async () => {})
    expect(result.current.running).toBeNull()
    expect(seen).not.toHaveBeenCalled()
    rerender({ on: true })
    await waitFor(() => expect(result.current.running).toBe(false))
    rerender({ on: false })
    expect(result.current.running).toBeNull()
  })

  it('shows the waiting count without waiting for a slow sessions list (#2192)', async () => {
    let answer: (() => void) | undefined
    setPendingApprovals(2)
    server.use(
      http.get('/api/v1/ai/sessions', async () => {
        await new Promise<void>((resolve) => {
          answer = resolve
        })
        return HttpResponse.json({ sessions: [{}] })
      }),
    )
    const { result } = renderHook(() => useAttention(true))
    await waitFor(() => expect(result.current.waiting).toBe(2))
    expect(result.current.running).toBeNull()
    act(() => answer?.())
    await waitFor(() => expect(result.current.running).toBe(true))
  })

  it('does not bring "working" back from a read that answers after the assistant is off (#2192)', async () => {
    let answer: (() => void) | undefined
    server.use(
      http.get('/api/v1/ai/sessions', async () => {
        await new Promise<void>((resolve) => {
          answer = resolve
        })
        return HttpResponse.json({ sessions: [{}] })
      }),
    )
    // The late read's body, read: from there to its end is microtasks only, so one
    // macrotask after it has settled the read, and the guard has run (#2214).
    const reads: Promise<unknown>[] = []
    const json = Response.prototype.json
    const spy = vi.spyOn(Response.prototype, 'json').mockImplementation(function (this: Response) {
      const read = json.call(this)
      if (this.url.includes('/api/v1/ai/sessions')) reads.push(read)
      return read
    })
    const { result, rerender } = renderHook(({ on }) => useAttention(on), { initialProps: { on: true } })
    await waitFor(() => expect(answer).toBeDefined())
    rerender({ on: false })
    act(() => answer?.())
    await waitFor(() => expect(reads).toHaveLength(1))
    await act(async () => {
      await reads[0]
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    spy.mockRestore()
    expect(result.current.running).toBeNull()
  })

  it('reads nothing while the assistant is off', async () => {
    const seen = vi.fn()
    server.use(
      http.get('/api/v1/ai/pending-input', () => {
        seen()
        return HttpResponse.json({ entries: [] })
      }),
    )
    const { result } = renderHook(() => useAttention(false))
    await act(async () => {})
    expect(result.current.waiting).toBeNull()
    expect(seen).not.toHaveBeenCalled()
  })

  it('polls, and keeps the last count through a failed read', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    setPendingApprovals(1)
    const { result } = renderHook(() => useAttention(true))
    await waitFor(() => expect(result.current.waiting).toBe(1))

    setPendingApprovals(3)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_POLL_MS)
    })
    await waitFor(() => expect(result.current.waiting).toBe(3))

    server.use(http.get('/api/v1/ai/pending-input', () => HttpResponse.json({ detail: 'down' }, { status: 503 })))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ATTENTION_POLL_MS)
    })
    expect(result.current.waiting).toBe(3)
  })

  it('is unknown (null), not zero, until a read succeeds', async () => {
    server.use(http.get('/api/v1/ai/pending-input', () => HttpResponse.json({ detail: 'down' }, { status: 503 })))
    const { result } = renderHook(() => useAttention(true))
    expect(result.current.waiting).toBeNull()
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(result.current.waiting).toBeNull()
    // The read's slot frees once the sessions list answers too.
    await waitFor(() => expect(result.current.running).not.toBeNull())
    server.resetHandlers()
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current.waiting).toBe(0))
  })

  it('starts no second read while one is still waiting for the agent', async () => {
    let calls = 0
    let answer: (() => void) | undefined
    server.use(
      http.get('/api/v1/ai/pending-input', async () => {
        calls += 1
        await new Promise<void>((resolve) => {
          answer = resolve
        })
        return HttpResponse.json({ entries: [{ kind: 'approval' }] })
      }),
    )
    const { result } = renderHook(() => useAttention(true))
    await waitFor(() => expect(calls).toBe(1))
    act(() => {
      result.current.refresh()
      window.dispatchEvent(new Event('focus'))
    })
    await act(async () => {})
    expect(calls).toBe(1)

    act(() => answer?.())
    await waitFor(() => expect(result.current.waiting).toBe(1))
    // The read's slot frees once the sessions list answers too.
    await waitFor(() => expect(result.current.running).not.toBeNull())
    act(() => result.current.refresh())
    await waitFor(() => expect(calls).toBe(2))
    act(() => answer?.())
  })

  it('reads at once after a quick off and on, though the read from before is still open', async () => {
    let calls = 0
    server.use(
      http.get('/api/v1/ai/pending-input', async () => {
        calls += 1
        if (calls === 1) await new Promise<never>(() => {})
        return HttpResponse.json({ entries: [{ kind: 'approval' }, { kind: 'answer' }] })
      }),
    )
    const { result, rerender } = renderHook(({ on }) => useAttention(on), { initialProps: { on: true } })
    await waitFor(() => expect(calls).toBe(1))
    rerender({ on: false })
    rerender({ on: true })
    await waitFor(() => expect(calls).toBe(2))
    await waitFor(() => expect(result.current.waiting).toBe(2))
  })

  it("reads again at once when the agent's change stream says so, and once more for a change during a read (#815)", async () => {
    const sources: FakeEventSource[] = []
    class FakeEventSource extends EventTarget {
      closed = false
      readonly url: string
      constructor(url: string) {
        super()
        this.url = url
        sources.push(this)
      }
      close() {
        this.closed = true
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource)
    try {
      let calls = 0
      let hold: (() => void) | undefined
      server.use(
        http.get('/api/v1/ai/pending-input', async () => {
          calls += 1
          if (calls === 2) await new Promise<void>((resolve) => (hold = resolve))
          return HttpResponse.json({ entries: Array.from({ length: calls }, () => ({ kind: 'approval' })) })
        }),
      )
      const { result, unmount } = renderHook(() => useAttention(true))
      await waitFor(() => expect(result.current.waiting).toBe(1))
      expect(sources.map((s) => s.url)).toEqual([PENDING_CHANGES_PATH])

      act(() => void sources[0]!.dispatchEvent(new Event('changed')))
      await waitFor(() => expect(calls).toBe(2))
      // A change while that read is open is read after it, not dropped.
      act(() => void sources[0]!.dispatchEvent(new Event('changed')))
      act(() => hold?.())
      await waitFor(() => expect(result.current.waiting).toBe(3))
      expect(calls).toBe(3)

      unmount()
      expect(sources[0]!.closed).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reads again on refresh and when the tab comes back into view', async () => {
    setPendingApprovals(1)
    const { result } = renderHook(() => useAttention(true))
    await waitFor(() => expect(result.current.waiting).toBe(1))

    setPendingApprovals(0)
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current.waiting).toBe(0))

    setPendingApprovals(2)
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => expect(result.current.waiting).toBe(2))
  })

  it('polls nothing while the tab is hidden and cannot notify, and reads again when it is shown (#9258)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let calls = 0
    server.use(
      http.get('/api/v1/ai/pending-input', () => {
        calls += 1
        return HttpResponse.json({ entries: [] })
      }),
    )
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    try {
      const { result } = renderHook(() => useAttention(true))
      await waitFor(() => expect(result.current.waiting).toBe(0))
      expect(calls).toBe(1)

      visibility.mockReturnValue('hidden')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ATTENTION_POLL_MS * 2)
      })
      expect(calls).toBe(1)

      visibility.mockReturnValue('visible')
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await waitFor(() => expect(calls).toBe(2))
    } finally {
      visibility.mockRestore()
    }
  })

  it('keeps polling a hidden tab while OS notifications are granted (#9389)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let calls = 0
    server.use(
      http.get('/api/v1/ai/pending-input', () => {
        calls += 1
        return HttpResponse.json({ entries: [] })
      }),
    )
    vi.stubGlobal('Notification', { permission: 'granted' })
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try {
      const { result } = renderHook(() => useAttention(true))
      await waitFor(() => expect(result.current.waiting).toBe(0))
      expect(calls).toBe(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(ATTENTION_POLL_MS)
      })
      await waitFor(() => expect(calls).toBe(2))
    } finally {
      visibility.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('polls nothing in a hidden tab while OS notifications are not granted (#9389)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let calls = 0
    server.use(
      http.get('/api/v1/ai/pending-input', () => {
        calls += 1
        return HttpResponse.json({ entries: [] })
      }),
    )
    vi.stubGlobal('Notification', { permission: 'default' })
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try {
      const { result } = renderHook(() => useAttention(true))
      await waitFor(() => expect(result.current.waiting).toBe(0))
      expect(calls).toBe(1)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(ATTENTION_POLL_MS * 2)
      })
      expect(calls).toBe(1)
    } finally {
      visibility.mockRestore()
      vi.unstubAllGlobals()
    }
  })
})

describe('labels', () => {
  it('names the count for the button: things waiting for you, of any kind', () => {
    expect(attentionLabel(null)).toBe('')
    expect(attentionLabel(0)).toBe('')
    expect(attentionLabel(1)).toBe('1 waiting for you')
    expect(attentionLabel(4)).toBe('4 waiting for you')
    // The agent lists at most 500 of a kind: a full page means at least that many.
    expect(attentionCount(499)).toBe('499')
    expect(attentionCount(500)).toBe('500+')
    expect(attentionLabel(500)).toBe('500+ waiting for you')
  })

  it('lists the counts by kind for the title, leaving out the kinds with none', () => {
    expect(attentionDetail(null)).toBe('')
    expect(attentionDetail({ approvals: 2, questions: 1, attention: 0, summaries: 0 })).toBe('2 approvals, 1 question')
    expect(attentionDetail({ approvals: 0, questions: 0, attention: 1, summaries: 0 })).toBe('1 attention request')
    expect(attentionDetail({ approvals: 1, questions: 2, attention: 3, summaries: 0 })).toBe('1 approval, 2 questions, 3 attention requests')
  })
})

describe('useAttentionTitle', () => {
  it('puts the count in front of the page title, and follows the page (#2454)', () => {
    const { rerender } = renderHook(({ n, title }) => useAttentionTitle(n, true, title), {
      initialProps: { n: 0, title: '(3) copies · ScadBuddy' },
    })
    expect(document.title).toBe('(3) copies · ScadBuddy')
    rerender({ n: 2, title: '(3) copies · ScadBuddy' })
    expect(document.title).toBe('(2) (3) copies · ScadBuddy')
    rerender({ n: 2, title: 'Library · ScadBuddy' })
    expect(document.title).toBe('(2) Library · ScadBuddy')
    rerender({ n: 0, title: 'Library · ScadBuddy' })
    expect(document.title).toBe('Library · ScadBuddy')
  })

  it('never prefixes when off (embedded in Bambuddy)', () => {
    renderHook(() => useAttentionTitle(4, false, 'Library · ScadBuddy'))
    expect(document.title).toBe('Library · ScadBuddy')
  })
})
