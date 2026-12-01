import { act, renderHook, waitFor } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { api } from '../api/client'
import { server } from '../mocks/server'
import { mockSettings } from '../mocks/handlers'
import type { Settings } from '../api/types'
import {
  forgetSpoolPickerChoice,
  resetSpoolPickerChoiceForTests,
  spoolPickerChoiceIdleForTests,
  useSpoolPickerChoice,
} from './spoolPickerChoice'

const URL = '/api/v1/settings'

/** A promise a test settles by hand, so no timer decides the order. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

/** Answers `GET /settings` with `spool_picker`, once `until` is open; records every PUT body. */
function serve(spoolPicker: Settings['spool_picker'], until?: Promise<void>) {
  const puts: Record<string, unknown>[] = []
  server.use(
    http.get(URL, async () => {
      await until
      return HttpResponse.json({ ...mockSettings(), spool_picker: spoolPicker })
    }),
    http.put(URL, async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>
      puts.push(body)
      return HttpResponse.json({ ...mockSettings(), ...body })
    }),
  )
  return puts
}

/** Time limits a test ends by hand: `made` holds each one the store asked for, in order. */
function manualLimits() {
  const made: { controller: AbortController; cleared: boolean }[] = []
  const limit = () => {
    const entry = { controller: new AbortController(), cleared: false }
    made.push(entry)
    return {
      signal: entry.controller.signal,
      clear: () => {
        entry.cleared = true
      },
    }
  }
  resetSpoolPickerChoiceForTests({ limit })
  return made
}

/** Waits until the store's queue is empty. */
const idle = () => act(() => spoolPickerChoiceIdleForTests())

beforeEach(() => resetSpoolPickerChoiceForTests())
afterEach(() => resetSpoolPickerChoiceForTests())

describe('useSpoolPickerChoice (#8704)', () => {
  it('starts on List with no way, and remember on', () => {
    serve(null)
    const { result } = renderHook(() => useSpoolPickerChoice())
    expect(result.current.style).toBe('list')
    expect(result.current.way).toBeNull()
    expect(result.current.remember).toBe(true)
  })

  it('takes the style and way the settings hold', async () => {
    serve({ style: 'tiles', way: 'scan', remember: true })
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.style).toBe('tiles'))
    expect(result.current.way).toBe('scan')
    expect(result.current.remember).toBe(true)
  })

  it('keeps a choice made before the read answers', async () => {
    const read = gate()
    const puts = serve({ style: 'tiles', way: 'scan', remember: true }, read.opened)
    const { result } = renderHook(() => useSpoolPickerChoice())
    act(() => result.current.setStyle('palette'))
    expect(result.current.style).toBe('palette')
    read.open()
    // The way was not chosen, so the read still fills it; the style stays.
    await waitFor(() => expect(result.current.way).toBe('scan'))
    expect(result.current.style).toBe('palette')
    // The write waits for the read, so it keeps the stored way.
    await waitFor(() => expect(puts).toEqual([{ spool_picker: { style: 'palette', way: 'scan', remember: true } }]))
  })

  it('saves a change, and setRemember(false) writes the off row and stops writes', async () => {
    const puts = serve(null)
    const { result } = renderHook(() => useSpoolPickerChoice())
    act(() => result.current.setStyle('tiles'))
    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0]).toEqual({ spool_picker: { style: 'tiles', way: null, remember: true } })
    act(() => result.current.setRemember(false))
    await waitFor(() => expect(puts).toHaveLength(2))
    expect(puts[1]).toEqual({ spool_picker: { style: 'list', way: null, remember: false } })
    expect(result.current.remember).toBe(false)
    act(() => result.current.setWay('scan'))
    act(() => result.current.setStyle('palette'))
    expect(result.current.way).toBe('scan')
    expect(result.current.style).toBe('palette')
    expect(puts).toHaveLength(2)
    // Turning remember on writes the current value.
    act(() => result.current.setRemember(true))
    await waitFor(() => expect(puts).toHaveLength(3))
    expect(puts[2]).toEqual({ spool_picker: { style: 'palette', way: 'scan', remember: true } })
  })

  it('reads a stored remember-off as off, on List', async () => {
    serve({ style: 'list', way: null, remember: false })
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.remember).toBe(false))
    expect(result.current.style).toBe('list')
    expect(result.current.way).toBeNull()
  })

  it('never writes after only a read', async () => {
    const puts = serve({ style: 'tiles', way: 'scan', remember: true })
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.style).toBe('tiles'))
    // Writes run in order, so a write the read started would land before this deliberate one.
    act(() => result.current.setStyle('palette'))
    await waitFor(() => expect(puts).toHaveLength(1))
    expect(puts[0]).toMatchObject({ spool_picker: { style: 'palette' } })
  })

  it('keeps List when the read fails, keeps a choice, and writes nothing', async () => {
    const read = gate()
    let putTried = false
    server.use(
      http.get(URL, async () => {
        await read.opened
        return HttpResponse.json({ title: 'down' }, { status: 500 })
      }),
      http.put(URL, () => {
        putTried = true
        return HttpResponse.json({ title: 'down' }, { status: 500 })
      }),
    )
    const { result } = renderHook(() => useSpoolPickerChoice())
    expect(result.current.style).toBe('list')
    act(() => result.current.setStyle('tiles'))
    read.open()
    await waitFor(() => expect(result.current.loaded).toBe(true))
    // The stored row is unknown, so the choice stays local and nothing is written.
    act(() => result.current.setStyle('palette'))
    await idle()
    expect(putTried).toBe(false)
    expect(result.current.style).toBe('palette')
  })

  it('keeps the choice local when the write fails', async () => {
    const put = gate()
    server.use(
      http.get(URL, () => HttpResponse.json({ ...mockSettings(), spool_picker: null })),
      http.put(URL, async () => {
        put.open()
        return HttpResponse.json({ title: 'down' }, { status: 500 })
      }),
    )
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => result.current.setStyle('tiles'))
    await act(async () => {
      await put.opened
    })
    // The PUT answered 500; the choice stays on screen.
    expect(result.current.style).toBe('tiles')
  })

  it('shares one value and one read between two hooks', async () => {
    let reads = 0
    server.use(
      http.get(URL, () => {
        reads += 1
        return HttpResponse.json({ ...mockSettings(), spool_picker: { style: 'tiles', way: null, remember: true } })
      }),
      http.put(URL, async ({ request }) => HttpResponse.json({ ...mockSettings(), ...((await request.json()) as object) })),
    )
    const a = renderHook(() => useSpoolPickerChoice())
    const b = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(b.result.current.style).toBe('tiles'))
    act(() => a.result.current.setStyle('palette'))
    expect(b.result.current.style).toBe('palette')
    expect(reads).toBe(1)
  })
})

describe('forgetSpoolPickerChoice (#8704)', () => {
  it('puts a loaded picker back on the defaults and writes nothing', async () => {
    const puts = serve({ style: 'tiles', way: 'scan', remember: true })
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.style).toBe('tiles'))
    await act(() => forgetSpoolPickerChoice(async () => undefined))
    expect(result.current).toMatchObject({ style: 'list', way: null, remember: true })
    expect(puts).toEqual([])
  })

  it('sends a write queued before the forget ahead of the delete, and only later changes after it', async () => {
    const read = gate()
    const puts = serve(null, read.opened)
    const { result } = renderHook(() => useSpoolPickerChoice())
    act(() => result.current.setStyle('tiles'))
    const forgot = forgetSpoolPickerChoice(() => api.putSettings({ spool_picker: null }))
    read.open()
    await act(() => forgot)
    expect(result.current).toMatchObject({ loaded: true, style: 'list' })
    act(() => result.current.setStyle('palette'))
    await idle()
    expect(puts).toEqual([
      { spool_picker: { style: 'tiles', way: null, remember: true } },
      { spool_picker: null },
      { spool_picker: { style: 'palette', way: null, remember: true } },
    ])
  })

  it('sends the delete after a PUT in flight, and no later PUT writes the row back', async () => {
    const putStarted = gate()
    const putSettle = gate()
    const order: string[] = []
    server.use(
      http.get(URL, () => HttpResponse.json({ ...mockSettings(), spool_picker: null })),
      http.put(URL, async ({ request }) => {
        const body = (await request.json()) as { spool_picker: unknown }
        order.push(body.spool_picker === null ? 'delete' : 'put')
        if (body.spool_picker !== null) {
          putStarted.open()
          await putSettle.opened
        }
        return HttpResponse.json({ ...mockSettings(), ...body })
      }),
    )
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => result.current.setStyle('tiles'))
    await putStarted.opened
    let forgot!: Promise<void>
    act(() => {
      forgot = forgetSpoolPickerChoice(() => api.putSettings({ spool_picker: null }))
    })
    // The PUT is held open, so the delete has not been sent.
    expect(order).toEqual(['put'])
    putSettle.open()
    await act(() => forgot)
    expect(order).toEqual(['put', 'delete'])
    expect(result.current.style).toBe('list')
  })

  it('does not republish the row a read answers after a forget', async () => {
    const read = gate()
    serve({ style: 'tiles', way: 'scan', remember: true }, read.opened)
    const { result } = renderHook(() => useSpoolPickerChoice())
    const forgot = forgetSpoolPickerChoice(async () => undefined)
    read.open()
    await act(() => forgot)
    expect(result.current).toMatchObject({ loaded: true, style: 'list', way: null, remember: true })
  })
})

describe('a failed read (#9051)', () => {
  it('is retried by the next picker to mount, and saving then resumes', async () => {
    let reads = 0
    const puts: unknown[] = []
    server.use(
      http.get(URL, () => {
        reads += 1
        if (reads === 1) return HttpResponse.json({ title: 'down' }, { status: 500 })
        return HttpResponse.json({ ...mockSettings(), spool_picker: { style: 'tiles', way: null, remember: true } })
      }),
      http.put(URL, async ({ request }) => {
        const body = (await request.json()) as object
        puts.push(body)
        return HttpResponse.json({ ...mockSettings(), ...body })
      }),
    )
    const first = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(first.result.current.loaded).toBe(true))
    first.unmount()
    const second = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(reads).toBe(2))
    await waitFor(() => expect(second.result.current.way).toBeNull())
    act(() => second.result.current.setStyle('tiles'))
    await waitFor(() => expect(puts).toEqual([{ spool_picker: { style: 'tiles', way: null, remember: true } }]))
  })

  /** Fails the first `GET /settings` (after `first`, when given), then answers each later one with `stored` (after `later`). */
  function failFirstRead(stored: Settings['spool_picker'], { first, later }: { first?: Promise<void>; later?: Promise<void> } = {}) {
    const state = { reads: 0, puts: [] as unknown[] }
    server.use(
      http.get(URL, async () => {
        state.reads += 1
        if (state.reads === 1) {
          await first
          return HttpResponse.json({ title: 'down' }, { status: 500 })
        }
        await later
        return HttpResponse.json({ ...mockSettings(), spool_picker: stored })
      }),
      http.put(URL, async ({ request }) => {
        const body = (await request.json()) as object
        state.puts.push(body)
        return HttpResponse.json({ ...mockSettings(), ...body })
      }),
    )
    return state
  }

  it('saves a change made while a retry read is pending, once the retry answers', async () => {
    const retry = gate()
    const state = failFirstRead({ style: 'tiles', way: 'scan', remember: true }, { later: retry.opened })
    const first = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(first.result.current.loaded).toBe(true))
    const second = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(state.reads).toBe(2))
    act(() => second.result.current.setStyle('palette'))
    expect(state.puts).toEqual([])
    retry.open()
    await waitFor(() => expect(state.puts).toEqual([{ spool_picker: { style: 'palette', way: 'scan', remember: true } }]))
  })

  it('saves a change made while the read failed, once a later read succeeds', async () => {
    const first = gate()
    const state = failFirstRead({ style: 'tiles', way: 'scan', remember: true }, { first: first.opened })
    const a = renderHook(() => useSpoolPickerChoice())
    act(() => a.result.current.setStyle('palette'))
    first.open()
    await waitFor(() => expect(a.result.current.loaded).toBe(true))
    expect(state.puts).toEqual([])
    renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(state.puts).toEqual([{ spool_picker: { style: 'palette', way: 'scan', remember: true } }]))
    expect(a.result.current).toMatchObject({ style: 'palette', way: 'scan' })
  })

  it('reads again on the next change, and saves that change', async () => {
    const state = failFirstRead({ style: 'tiles', way: null, remember: true })
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(state.reads).toBe(1)
    act(() => result.current.setWay('pick'))
    await waitFor(() => expect(state.reads).toBe(2))
    await waitFor(() => expect(state.puts).toEqual([{ spool_picker: { style: 'tiles', way: 'pick', remember: true } }]))
  })
})

describe('forgetSpoolPickerChoice and later changes (#9051)', () => {
  it('keeps a change made while the delete is in flight, and saves it after the delete', async () => {
    const remove = gate()
    const sent: unknown[] = []
    server.use(
      http.get(URL, () => HttpResponse.json({ ...mockSettings(), spool_picker: { style: 'tiles', way: 'scan', remember: true } })),
      http.put(URL, async ({ request }) => {
        const body = (await request.json()) as { spool_picker: unknown }
        sent.push(body.spool_picker)
        if (body.spool_picker === null) await remove.opened
        return HttpResponse.json({ ...mockSettings(), ...body })
      }),
    )
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.style).toBe('tiles'))
    let forgot!: Promise<void>
    act(() => {
      forgot = forgetSpoolPickerChoice(() => api.putSettings({ spool_picker: null }))
    })
    await waitFor(() => expect(sent).toEqual([null]))
    act(() => result.current.setStyle('palette'))
    expect(result.current.style).toBe('palette')
    remove.open()
    await act(() => forgot)
    // The way was not changed after the forget, so it goes back to its default.
    expect(result.current).toMatchObject({ style: 'palette', way: null, remember: true })
    await waitFor(() => expect(sent).toEqual([null, { style: 'palette', way: null, remember: true }]))
  })

  it('changes nothing when the delete fails: a slow read still publishes, and a change keeps the stored way', async () => {
    const read = gate()
    const puts = serve({ style: 'tiles', way: 'scan', remember: true }, read.opened)
    const { result } = renderHook(() => useSpoolPickerChoice())
    const forgot = forgetSpoolPickerChoice(async () => {
      throw new Error('down')
    })
    read.open()
    await act(() => expect(forgot).rejects.toThrow('down'))
    await waitFor(() => expect(result.current.style).toBe('tiles'))
    expect(result.current.way).toBe('scan')
    act(() => result.current.setStyle('palette'))
    await waitFor(() => expect(puts).toEqual([{ spool_picker: { style: 'palette', way: 'scan', remember: true } }]))
  })

  it('holds the delete and a later change behind a hung PUT until that PUT ends', async () => {
    const hung = gate()
    const sent: unknown[] = []
    server.use(
      http.get(URL, () => HttpResponse.json({ ...mockSettings(), spool_picker: null })),
      http.put(URL, async ({ request }) => {
        const body = (await request.json()) as { spool_picker: { style: string } | null }
        sent.push(body.spool_picker)
        if (body.spool_picker?.style === 'tiles') {
          await hung.opened
          return HttpResponse.json({ title: 'Gateway Timeout' }, { status: 504 })
        }
        return HttpResponse.json({ ...mockSettings(), ...body })
      }),
    )
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => result.current.setStyle('tiles'))
    await waitFor(() => expect(sent).toHaveLength(1))
    let forgot!: Promise<void>
    act(() => {
      forgot = forgetSpoolPickerChoice(() => api.putSettings({ spool_picker: null }))
    })
    act(() => result.current.setStyle('palette'))
    // The PUT ahead hangs, so neither the delete nor the later PUT is sent.
    expect(sent).toHaveLength(1)
    // The gateway ends the hung PUT with an error.
    hung.open()
    await act(() => forgot)
    await idle()
    expect(sent).toEqual([
      { style: 'tiles', way: null, remember: true },
      null,
      { style: 'palette', way: null, remember: true },
    ])
    expect(result.current.style).toBe('palette')
  })
})

describe('a change made with remember off while a forget waits (#9194)', () => {
  it('saves a style change after the delete, when remember was off', async () => {
    const hung = gate()
    const sent: unknown[] = []
    server.use(
      http.get(URL, () => HttpResponse.json({ ...mockSettings(), spool_picker: null })),
      http.put(URL, async ({ request }) => {
        const body = (await request.json()) as { spool_picker: { remember?: boolean } | null }
        sent.push(body.spool_picker)
        if (body.spool_picker?.remember === false) await hung.opened
        return HttpResponse.json({ ...mockSettings(), ...body })
      }),
    )
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => result.current.setRemember(false))
    await waitFor(() => expect(sent).toHaveLength(1))
    let forgot!: Promise<void>
    act(() => {
      forgot = forgetSpoolPickerChoice(() => api.putSettings({ spool_picker: null }))
    })
    // Remember is off, so this change alone sends nothing; the forget waits behind the held PUT.
    act(() => result.current.setStyle('tiles'))
    expect(sent).toHaveLength(1)
    hung.open()
    await act(() => forgot)
    await idle()
    expect(result.current).toMatchObject({ style: 'tiles', remember: true })
    expect(sent).toEqual([
      { style: 'list', way: null, remember: false },
      null,
      { style: 'tiles', way: null, remember: true },
    ])
  })
})

describe('one queue for the read, the saves and the forget (#9051)', () => {
  /** Fails the first `GET /settings`, then answers each later one with `stored` once `later` is open. */
  function failThenServe(stored: Settings['spool_picker'], later: Promise<void>) {
    let reads = 0
    const sent: unknown[] = []
    server.use(
      http.get(URL, async () => {
        reads += 1
        if (reads === 1) return HttpResponse.json({ title: 'down' }, { status: 500 })
        await later
        return HttpResponse.json({ ...mockSettings(), spool_picker: stored })
      }),
      http.put(URL, async ({ request }) => {
        const body = (await request.json()) as { spool_picker: unknown }
        sent.push(body.spool_picker)
        return HttpResponse.json({ ...mockSettings(), ...body })
      }),
    )
    return sent
  }

  it('sends no PUT after the delete when a retry read succeeds while the forget waits', async () => {
    const retry = gate()
    const sent = failThenServe({ style: 'tiles', way: 'scan', remember: true }, retry.opened)
    const first = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(first.result.current.loaded).toBe(true))
    act(() => first.result.current.setStyle('palette'))
    const forgot = forgetSpoolPickerChoice(() => api.putSettings({ spool_picker: null }))
    first.unmount()
    const second = renderHook(() => useSpoolPickerChoice())
    retry.open()
    await act(() => forgot)
    await idle()
    expect(sent).toEqual([{ style: 'palette', way: 'scan', remember: true }, null])
    expect(second.result.current).toMatchObject({ style: 'list', way: null, remember: true })
  })

  it('sends one PUT for a row after a failed read and a retry', async () => {
    const first = gate()
    const state = failFirstReadAfter(first.opened)
    const { result } = renderHook(() => useSpoolPickerChoice())
    act(() => result.current.setStyle('palette'))
    first.open()
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => result.current.setWay('pick'))
    await idle()
    expect(state.reads).toBe(2)
    expect(state.puts).toEqual([{ spool_picker: { style: 'palette', way: 'pick', remember: true } }])
  })

  it('leaves no time limit running when the requests answer at once', async () => {
    const limits = manualLimits()
    serve({ style: 'tiles', way: null, remember: true })
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => result.current.setStyle('palette'))
    await act(() => forgetSpoolPickerChoice(() => api.putSettings({ spool_picker: null })))
    await idle()
    // The read is the one request with a time limit.
    expect(limits.map((entry) => [entry.cleared, entry.controller.signal.aborted])).toEqual([[true, false]])
  })

  it('marks the choice loaded after a forget made before any read, so a later picker gets its way', async () => {
    const puts = serve({ style: 'tiles', way: 'scan', remember: true })
    await act(() => forgetSpoolPickerChoice(async () => undefined))
    const { result } = renderHook(() => useSpoolPickerChoice())
    expect(result.current).toMatchObject({ loaded: true, style: 'list', way: null, remember: true })
    await idle()
    expect(puts).toEqual([])
  })

  it('sends a failed PUT again with the next save', async () => {
    let failed = false
    const sent: unknown[] = []
    server.use(
      http.get(URL, () => HttpResponse.json({ ...mockSettings(), spool_picker: null })),
      http.put(URL, async ({ request }) => {
        const body = (await request.json()) as { spool_picker: unknown }
        sent.push(body.spool_picker)
        if (!failed) {
          failed = true
          return HttpResponse.json({ title: 'down' }, { status: 500 })
        }
        return HttpResponse.json({ ...mockSettings(), ...body })
      }),
    )
    const { result } = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(result.current.loaded).toBe(true))
    act(() => result.current.setStyle('tiles'))
    await idle()
    act(() => result.current.setWay('pick'))
    await idle()
    expect(sent).toEqual([
      { style: 'tiles', way: null, remember: true },
      { style: 'tiles', way: 'pick', remember: true },
    ])
  })

  it('does no GET for a read queued behind a forget that succeeds', async () => {
    let reads = 0
    server.use(
      http.get(URL, () => {
        reads += 1
        return HttpResponse.json({ title: 'down' }, { status: 500 })
      }),
    )
    const first = renderHook(() => useSpoolPickerChoice())
    await waitFor(() => expect(first.result.current.loaded).toBe(true))
    const forgot = forgetSpoolPickerChoice(async () => undefined)
    // The row is not known yet, so this picker queues a read behind the forget.
    renderHook(() => useSpoolPickerChoice())
    await act(() => forgot)
    await idle()
    expect(reads).toBe(1)
  })
})

/** Fails the first `GET /settings` once `first` is open, then answers each later one with no row. */
function failFirstReadAfter(first: Promise<void>) {
  const state = { reads: 0, puts: [] as unknown[] }
  server.use(
    http.get(URL, async () => {
      state.reads += 1
      if (state.reads === 1) {
        await first
        return HttpResponse.json({ title: 'down' }, { status: 500 })
      }
      return HttpResponse.json({ ...mockSettings(), spool_picker: null })
    }),
    http.put(URL, async ({ request }) => {
      const body = (await request.json()) as object
      state.puts.push(body)
      return HttpResponse.json({ ...mockSettings(), ...body })
    }),
  )
  return state
}
