import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHECK_MS, MAX_CALL_TOPICS, RealtimeClient, readAgain, subscribeFrames, type Confirmation, type RealtimeSignal } from './realtime'
import { ReadScope } from './readCursor'
import { clearSignedOut, isSignedOut, setEnforced } from './signedOut'

/** A WebSocket the test drives: it opens, closes and delivers frames on command. */
class FakeSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static instances: FakeSocket[] = []

  readyState = FakeSocket.CONNECTING
  sent: unknown[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event?: { code: number }) => void) | null = null
  onerror: (() => void) | null = null

  readonly url: string

  constructor(url: string) {
    this.url = url
    FakeSocket.instances.push(this)
  }

  send(data: string) {
    this.sent.push(JSON.parse(data))
  }

  close() {
    if (this.readyState === FakeSocket.CLOSED) return
    this.readyState = FakeSocket.CLOSED
    this.onclose?.()
  }

  open() {
    this.readyState = FakeSocket.OPEN
    this.onopen?.()
  }

  /** The server closes it with `code`. */
  closeWith(code: number) {
    this.readyState = FakeSocket.CLOSED
    this.onclose?.({ code })
  }

  deliver(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  /** Answers every subscribe the client has sent so far. */
  confirm() {
    for (const frame of this.sent as { type: string; topics: string[] }[]) {
      if (frame.type === 'subscribe') this.deliver({ type: 'subscribed', topics: frame.topics })
    }
  }
}

function last(): FakeSocket {
  const socket = FakeSocket.instances.at(-1)
  if (!socket) throw new Error('no socket was opened')
  return socket
}

function client(options: ConstructorParameters<typeof RealtimeClient>[0] = {}) {
  return new RealtimeClient({
    url: 'ws://test/api/v1/ws',
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    random: () => 1,
    ...options,
  })
}

const event = (kind: string, topics: string[]) => ({
  type: 'event',
  id: `e-${kind}`,
  kind,
  topics,
  data: {},
})

beforeEach(() => {
  FakeSocket.instances = []
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('RealtimeClient', () => {
  it('promises a resync only while the socket is open (#1039)', () => {
    const realtime = client()
    expect(realtime.willResync).toBe(false)
    realtime.subscribe('models', () => {})
    expect(realtime.willResync).toBe(false)
    last().open()
    expect(realtime.willResync).toBe(true)
    last().close()
    expect(realtime.willResync).toBe(false)
  })

  it('connects on the first subscription and subscribes once open', () => {
    const realtime = client()
    expect(FakeSocket.instances).toHaveLength(0)
    realtime.subscribe('models', () => {})
    expect(FakeSocket.instances).toHaveLength(1)
    last().open()
    expect(last().sent).toEqual([{ type: 'subscribe', topics: ['models'] }])
    expect(realtime.status).toBe('live')
  })

  it('signals resync on confirmation, then delivers events for the topic only', () => {
    const realtime = client()
    const seen: RealtimeSignal[] = []
    realtime.subscribe('model:demo', (signal) => seen.push(signal))
    last().open()
    last().confirm()
    last().deliver(event('model.updated', ['model:demo']))
    last().deliver(event('font.installed', ['fonts']))
    expect(seen).toEqual(['resync', expect.objectContaining({ kind: 'model.updated' })])
  })

  it('hands each listener of a topic the same signal object', () => {
    const realtime = client()
    const [first, second]: [RealtimeSignal[], RealtimeSignal[]] = [[], []]
    realtime.subscribe('printers', (signal) => first.push(signal))
    realtime.subscribe('printers', (signal) => second.push(signal))
    last().open()
    last().deliver(event('printer.report', ['printers']))
    expect(first).toEqual([expect.objectContaining({ kind: 'printer.report' })])
    // `usePrinterEvents` keeps the signals it has had in a WeakSet.
    expect(second[0]).toBe(first[0])
  })

  it('sends one subscribe per topic however many follow it, and unsubscribes after the last', async () => {
    const realtime = client()
    realtime.subscribe('fonts', () => {})
    last().open()
    last().confirm()
    const second: RealtimeSignal[] = []
    const stopSecond = realtime.subscribe('fonts', (signal) => second.push(signal))
    // A late follower of a live topic still gets its first read.
    await vi.runAllTicks()
    await Promise.resolve()
    expect(second).toEqual(['resync'])
    const stopFirst = realtime.subscribe('models', () => {})
    stopSecond()
    stopFirst()
    expect(last().sent).toEqual([
      { type: 'subscribe', topics: ['fonts'] },
      { type: 'subscribe', topics: ['models'] },
      { type: 'unsubscribe', topics: ['models'] },
    ])
  })

  it('reconnects with growing, capped back-off and resubscribes everything', () => {
    const realtime = client({ baseMs: 100, maxMs: 400 })
    const seen: RealtimeSignal[] = []
    realtime.subscribe('models', (signal) => seen.push(signal))
    realtime.subscribe('settings', () => {})
    last().open()
    last().close()
    // random() = 1, so each delay is the full ceiling: 100, 200, 400, 400.
    for (const delay of [100, 200, 400, 400]) {
      const before = FakeSocket.instances.length
      vi.advanceTimersByTime(delay - 1)
      expect(FakeSocket.instances).toHaveLength(before)
      vi.advanceTimersByTime(1)
      expect(FakeSocket.instances).toHaveLength(before + 1)
      last().close()
    }
    vi.advanceTimersByTime(400)
    last().open()
    expect(last().sent).toEqual([{ type: 'subscribe', topics: ['models', 'settings'] }])
    last().confirm()
    expect(seen).toEqual(['resync'])
  })

  it('resubscribes device call topics in frames of at most MAX_CALL_TOPICS, apart from the rest', () => {
    const realtime = client()
    const calls = Array.from({ length: 2 * MAX_CALL_TOPICS + 1 }, (_, at) => `device:call:${String(at).padStart(12, '0')}`)
    realtime.subscribe('models', () => {})
    for (const topic of calls) realtime.subscribe(topic, () => {})
    realtime.subscribe('settings', () => {})
    last().open()
    expect(last().sent).toEqual([
      { type: 'subscribe', topics: ['models', 'settings'] },
      { type: 'subscribe', topics: calls.slice(0, MAX_CALL_TOPICS) },
      { type: 'subscribe', topics: calls.slice(MAX_CALL_TOPICS, 2 * MAX_CALL_TOPICS) },
      { type: 'subscribe', topics: calls.slice(2 * MAX_CALL_TOPICS) },
    ])
  })

  it('resets the back-off once a connection opens', () => {
    const realtime = client({ baseMs: 100, maxMs: 1000 })
    realtime.subscribe('models', () => {})
    last().close()
    vi.advanceTimersByTime(100)
    last().close()
    vi.advanceTimersByTime(200)
    last().open()
    last().close()
    const before = FakeSocket.instances.length
    vi.advanceTimersByTime(100)
    expect(FakeSocket.instances).toHaveLength(before + 1)
  })

  it('jitters each delay between half and all of its ceiling', () => {
    const realtime = client({ baseMs: 1000, random: () => 0 })
    realtime.subscribe('models', () => {})
    last().close()
    vi.advanceTimersByTime(499)
    expect(FakeSocket.instances).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(FakeSocket.instances).toHaveLength(2)
  })

  it('is unavailable when no connection opens within the fallback window, and live again once one does', () => {
    const realtime = client({ fallbackMs: 1000, baseMs: 100 })
    const changes: string[] = []
    realtime.onStatus(() => changes.push(realtime.status))
    realtime.subscribe('models', () => {})
    vi.advanceTimersByTime(999)
    expect(realtime.status).toBe('connecting')
    vi.advanceTimersByTime(1)
    expect(realtime.status).toBe('unavailable')
    last().close()
    vi.advanceTimersByTime(100)
    last().open()
    expect(realtime.status).toBe('live')
    expect(changes.filter((status, i) => status !== changes[i - 1])).toEqual([
      'connecting',
      'unavailable',
      'live',
    ])
  })

  it('tells every follower to resync when the server lost events', () => {
    const realtime = client()
    const a: RealtimeSignal[] = []
    const b: RealtimeSignal[] = []
    realtime.subscribe('models', (signal) => a.push(signal))
    realtime.subscribe('outputs', (signal) => b.push(signal))
    last().open()
    last().deliver({ type: 'resync' })
    expect(a).toEqual(['resync'])
    expect(b).toEqual(['resync'])
  })

  it('treats a silent socket as dead and reconnects', () => {
    const realtime = client({ idleMs: 1000, baseMs: 100 })
    realtime.subscribe('models', () => {})
    last().open()
    vi.advanceTimersByTime(900)
    last().deliver({ type: 'ping' })
    vi.advanceTimersByTime(900)
    expect(FakeSocket.instances).toHaveLength(1)
    vi.advanceTimersByTime(100)
    vi.advanceTimersByTime(100)
    expect(FakeSocket.instances).toHaveLength(2)
  })

  it('stops for good when closed', () => {
    const realtime = client({ baseMs: 100 })
    realtime.subscribe('models', () => {})
    last().open()
    realtime.close()
    vi.advanceTimersByTime(10_000)
    expect(FakeSocket.instances).toHaveLength(1)
  })

  it('ignores frames that are not JSON and keeps going', () => {
    const realtime = client()
    const seen: RealtimeSignal[] = []
    realtime.subscribe('models', (signal) => seen.push(signal))
    last().open()
    last().onmessage?.({ data: '{nope' })
    last().deliver(event('model.created', ['models']))
    expect(seen).toHaveLength(1)
  })

  describe('the cursor (#1039)', () => {
    it("hands the server's last event to the confirmation's resync", () => {
      const realtime = client()
      const seen: [RealtimeSignal, Confirmation | undefined][] = []
      realtime.subscribe('models', (signal, confirmation) => seen.push([signal, confirmation]))
      last().open()
      last().deliver({ type: 'subscribed', topics: ['models'], last: 'e9' })
      last().deliver({ type: 'resync' })
      expect(seen).toEqual([
        ['resync', { last: 'e9' }],
        ['resync', undefined],
      ])
    })

    it('gives a listener joining a live topic a confirmation without `last`, so it asks', async () => {
      const realtime = client()
      realtime.subscribe('models', () => {})
      last().open()
      last().deliver({ type: 'subscribed', topics: ['models'], last: 'e9' })
      const seen: [RealtimeSignal, Confirmation | undefined][] = []
      realtime.subscribe('models', (signal, confirmation) => seen.push([signal, confirmation]))
      await Promise.resolve()
      expect(seen).toEqual([['resync', {}]])
    })

    it('asks the server what changed and resolves with its answer', async () => {
      const realtime = client()
      realtime.subscribe('models', () => {})
      last().open()
      const answer = realtime.check(['e1', 'e2'], ['models', 'fonts'])
      expect(last().sent.at(-1)).toEqual({ type: 'check', id: 1, since: ['e1', 'e2'], topics: ['models', 'fonts'] })
      last().deliver({ type: 'changed', id: 1, topics: ['fonts'] })
      await expect(answer).resolves.toEqual(['fonts'])
    })

    it('counts every topic as changed when it cannot ask or hear an answer', async () => {
      const realtime = client()
      realtime.subscribe('models', () => {})
      // Not open yet: nothing is sent.
      await expect(realtime.check(['e1'], ['models'])).resolves.toEqual(['models'])
      last().open()
      const silent = realtime.check(['e1'], ['models'])
      vi.advanceTimersByTime(CHECK_MS)
      await expect(silent).resolves.toEqual(['models'])
      // A server without checks answers with an error frame.
      const refused = realtime.check(['e1'], ['models'])
      last().deliver({ type: 'error', message: 'expected subscribe or unsubscribe' })
      await expect(refused).resolves.toEqual(['models'])
      // Another error leaves a waiting check be.
      const kept = realtime.check(['e1'], ['models'])
      last().deliver({ type: 'error', message: 'at most 64 topics; not following [...]' })
      last().deliver({ type: 'changed', id: 4, topics: [] })
      await expect(kept).resolves.toEqual([])
      const dropped = realtime.check(['e1'], ['models'])
      last().close()
      await expect(dropped).resolves.toEqual(['models'])
    })
  })
})

describe('readAgain (#1039)', () => {
  it('re-reads once a read has hung for CHECK_MS, rather than waiting on it', async () => {
    const hung = { scope: new ReadScope(), shown: new Promise<boolean>(() => {}) }
    let answer: boolean | undefined
    void readAgain(hung, 'models', { last: 'e1' }).then((again) => (answer = again))
    await vi.advanceTimersByTimeAsync(CHECK_MS - 1)
    expect(answer).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    expect(answer).toBe(true)
  })
})

describe('RealtimeClient signed out (#4975 phase 8)', () => {
  it('waits for the sign-in after a 4401 under enforce, then reconnects', () => {
    setEnforced(true)
    const realtime = client({ baseMs: 100, maxMs: 400 })
    realtime.subscribe('models', () => {})
    last().open()
    last().closeWith(4401)
    expect(isSignedOut()).toBe(true)
    const before = FakeSocket.instances.length
    vi.advanceTimersByTime(10_000)
    expect(FakeSocket.instances).toHaveLength(before)
    clearSignedOut()
    expect(FakeSocket.instances).toHaveLength(before + 1)
    last().open()
    expect(last().sent).toEqual([{ type: 'subscribe', topics: ['models'] }])
    realtime.close()
  })

  it('reconnects as before after a 4401 outside enforce', () => {
    const realtime = client({ baseMs: 100, maxMs: 400 })
    realtime.subscribe('models', () => {})
    last().open()
    last().closeWith(4401)
    expect(isSignedOut()).toBe(false)
    const before = FakeSocket.instances.length
    vi.advanceTimersByTime(100)
    expect(FakeSocket.instances).toHaveLength(before + 1)
    realtime.close()
  })
})

// #9414 — core reads who may follow a fleet session's topic as it does a device call's, so both
// go in capped frames, each apart from the other topics.
describe('subscribeFrames', () => {
  it('frames the call and fleet session topics apart from the rest, at most MAX_CALL_TOPICS a frame', () => {
    const calls = Array.from({ length: MAX_CALL_TOPICS }, (_, i) => `device:call:${i}`)
    const fleet = 'fleet:session:5b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c45'
    expect(subscribeFrames(['models', ...calls, fleet, 'printers'])).toEqual([['models', 'printers'], calls, [fleet]])
  })

  it('never frames a fleet session topic with call topics, which a refused call would drop (#9451)', () => {
    const fleet = 'fleet:session:5b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c45'
    expect(subscribeFrames(['device:call:1', fleet, 'models'])).toEqual([['models'], ['device:call:1'], [fleet]])
  })
})
