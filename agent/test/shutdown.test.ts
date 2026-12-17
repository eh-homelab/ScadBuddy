import { describe, expect, it, vi } from 'vitest'
import { exitCode, shutdown, stopOnce } from '../src/shutdown.js'

describe('shutdown', () => {
  it('waits for the server to drain before the last step', async () => {
    const order: string[] = []
    let finishRequests!: () => void
    const drained = new Promise<void>((resolve) => {
      finishRequests = resolve
    })
    const done = shutdown({
      closeServer: async () => {
        order.push('server.close')
        await drained
        order.push('server.drained')
      },
      closeLast: async () => {
        order.push('db.close')
      },
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(order).toEqual(['server.close'])
    finishRequests()
    expect(await done).toBe('clean')
    expect(order).toEqual(['server.close', 'server.drained', 'db.close'])
  })

  it('gives up on a server that never drains, and still runs the last step', async () => {
    let dbClosed = false
    const result = await shutdown({
      closeServer: () => new Promise<void>(() => {}),
      closeLast: async () => {
        dbClosed = true
      },
      timeoutMs: 20,
    })
    expect(result).toBe('timed out')
    expect(dbClosed).toBe(true)
  })

  it('works without a last step and tolerates a failing one', async () => {
    expect(await shutdown({ closeServer: async () => {} })).toBe('clean')
    expect(
      await shutdown({
        closeServer: () => Promise.reject(new Error('Server is not running.')),
        closeLast: () => Promise.reject(new Error('boom')),
      }),
    ).toBe('clean')
  })

  it("never holds the server's close behind a slow step of closeLast (#5881 review)", async () => {
    const order: string[] = []
    let endPinned!: () => void
    const pinnedStopped = new Promise<void>((resolve) => (endPinned = resolve))
    const done = shutdown({
      closeServer: async () => void order.push('server closed'),
      closeLast: async () => {
        await pinnedStopped
        order.push('last step done')
      },
      timeoutMs: 1_000,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(order).toEqual(['server closed'])
    endPinned()
    expect(await done).toBe('clean')
    expect(order).toEqual(['server closed', 'last step done'])
  })
})

describe('exitCode (#10349)', () => {
  it('exits 0 only for a stop that was asked for and drained clean', () => {
    expect(exitCode('clean', 'asked')).toBe(0)
    expect(exitCode('timed out', 'asked')).toBe(1)
  })

  it("exits 1 for a failed worker's stop, however the drain ended", () => {
    expect(exitCode('clean', 'worker failed')).toBe(1)
    expect(exitCode('timed out', 'worker failed')).toBe(1)
  })
})

describe('stopOnce (#10494)', () => {
  function held() {
    let finish!: (result: 'clean' | 'timed out') => void
    const run = vi.fn(() => new Promise<'clean' | 'timed out'>((resolve) => (finish = resolve)))
    return { run, finish: (result: 'clean' | 'timed out') => finish(result) }
  }

  it('runs one stop for every caller and exits 0 for a clean asked stop', async () => {
    const { run, finish } = held()
    const exit = vi.fn()
    const stop = stopOnce(run, exit)
    const first = stop()
    const second = stop()
    finish('clean')
    await Promise.all([first, second])
    expect(run).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledExactlyOnceWith(0)
  })

  it('exits 1 when a failed worker joins a stop a signal started', async () => {
    const { run, finish } = held()
    const exit = vi.fn()
    const stop = stopOnce(run, exit)
    const signal = stop()
    const worker = stop('worker failed')
    finish('clean')
    await Promise.all([signal, worker])
    expect(run).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
  })
})
