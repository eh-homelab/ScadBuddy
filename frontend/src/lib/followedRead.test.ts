import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RealtimeListener, RealtimeStatus } from './realtime'

const listeners = new Map<string, Set<RealtimeListener>>()
const fake = { status: 'live' as RealtimeStatus, willResync: false }

vi.mock('./realtime', () => ({
  getRealtime: () => ({
    get status() {
      return fake.status
    },
    get willResync() {
      return fake.willResync
    },
    subscribe(topic: string, listener: RealtimeListener) {
      const set = listeners.get(topic) ?? new Set()
      set.add(listener)
      listeners.set(topic, set)
      return () => set.delete(listener)
    },
  }),
}))

const { FALLBACK_MS, SIGNAL_DEBOUNCE_MS, UNAVAILABLE_POLL_MS, useFollowedRead } = await import('./followedRead')

function signal(topic: string) {
  for (const listener of listeners.get(topic) ?? []) listener({ id: '1', kind: 'k', topics: [topic], data: {} })
}

let visibility: DocumentVisibilityState = 'visible'
function setVisibility(next: DocumentVisibilityState) {
  visibility = next
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('useFollowedRead (#9258)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    listeners.clear()
    fake.status = 'live'
    fake.willResync = false
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('reads at mount, then once per burst of signals, and polls nothing between them', async () => {
    const read = vi.fn()
    renderHook(() => useFollowedRead(read, ['print-runs']))
    expect(read).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(FALLBACK_MS - 1))
    expect(read).toHaveBeenCalledTimes(1)
    signal('print-runs')
    signal('print-runs')
    await act(() => vi.advanceTimersByTimeAsync(SIGNAL_DEBOUNCE_MS))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('keeps `minGapMs` from the last read before a signal reads', async () => {
    const read = vi.fn()
    renderHook(() => useFollowedRead(read, ['printers'], { minGapMs: 15_000 }))
    signal('printers')
    await act(() => vi.advanceTimersByTimeAsync(14_000))
    expect(read).toHaveBeenCalledTimes(1)
    await act(() => vi.advanceTimersByTimeAsync(1_000))
    expect(read).toHaveBeenCalledTimes(2)
  })

  it("leaves the first read to the subscription's confirmation when the socket is open, which keeps no gap", async () => {
    fake.willResync = true
    const read = vi.fn()
    renderHook(() => useFollowedRead(read, ['printers'], { minGapMs: 15_000 }))
    expect(read).not.toHaveBeenCalled()
    for (const listener of listeners.get('printers') ?? []) listener('resync', {})
    await act(() => vi.advanceTimersByTimeAsync(SIGNAL_DEBOUNCE_MS))
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('reads nothing while hidden, and once when shown after a signal', async () => {
    const read = vi.fn()
    renderHook(() => useFollowedRead(read, ['print-runs']))
    setVisibility('hidden')
    signal('print-runs')
    await act(() => vi.advanceTimersByTimeAsync(FALLBACK_MS * 2))
    expect(read).toHaveBeenCalledTimes(1)
    setVisibility('visible')
    expect(read).toHaveBeenCalledTimes(2)
    // Shown again with nothing heard, and the last read fresh: no read.
    setVisibility('hidden')
    setVisibility('visible')
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('reads once per fallback period while shown, and on the old poll while the socket is unavailable', async () => {
    const read = vi.fn()
    renderHook(() => useFollowedRead(read, ['print-runs']))
    await act(() => vi.advanceTimersByTimeAsync(FALLBACK_MS))
    expect(read).toHaveBeenCalledTimes(2)
    fake.status = 'unavailable'
    await act(() => vi.advanceTimersByTimeAsync(UNAVAILABLE_POLL_MS))
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('stops following its topics on unmount', () => {
    const { unmount } = renderHook(() => useFollowedRead(vi.fn(), ['workflow-runs', 'flows']))
    expect(listeners.get('flows')?.size).toBe(1)
    unmount()
    expect(listeners.get('flows')?.size).toBe(0)
    expect(listeners.get('workflow-runs')?.size).toBe(0)
  })
})
