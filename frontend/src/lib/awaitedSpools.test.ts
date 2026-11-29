import { renderHook, waitFor } from '@testing-library/react'
import { delay, http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AwaitedTray } from '../api/filament'
import { resetMockState } from '../mocks/handlers'
import { server } from '../mocks/server'
import { useAwaitedSpools } from './awaitedSpools'

const RED: AwaitedTray = { run_id: 'r1', printer_id: 'p1', printer_name: 'H2C', slot_id: 2, label: 'PLA red', side: 'L', since: '2026-11-29T09:00:00Z' }

describe('useAwaitedSpools (#8841)', () => {
  beforeEach(() => {
    resetMockState()
  })

  // The shell takes source `awaited` as known once `spools` is set: trays set in a later render
  // would be toasted as new, though they waited before the page loaded.
  it('gives the spools and the trays in one render when the trays answer later', async () => {
    server.use(
      http.get('/api/v1/filament/spools', () => HttpResponse.json([])),
      http.get('/api/v1/filament/awaited-trays', async () => {
        await delay(50)
        return HttpResponse.json([RED])
      }),
    )
    const seen: { spools: unknown; trays: number }[] = []
    const { result } = renderHook(() => {
      const read = useAwaitedSpools()
      seen.push({ spools: read.spools, trays: read.trays.length })
      return read
    })
    await waitFor(() => expect(result.current.spools).not.toBeNull())
    expect(result.current.trays).toEqual([RED])
    expect(seen.filter((render) => render.spools !== null).every((render) => render.trays === 1)).toBe(true)
  })

  it('keeps listing the spools when the tray read is a 404', async () => {
    server.use(
      http.get('/api/v1/filament/spools', () => HttpResponse.json([])),
      http.get('/api/v1/filament/awaited-trays', () => HttpResponse.json({ status: 404, title: 'Not Found' }, { status: 404 })),
    )
    const { result } = renderHook(() => useAwaitedSpools())
    await waitFor(() => expect(result.current.spools).toEqual([]))
    expect(result.current.trays).toEqual([])
  })

  // #8995: a failed spools read must not hide the tray waits. The spools are an empty list in the
  // render that sets the trays, so the shell knows source `awaited` and announces the trays once.
  it('gives the trays with an empty spools list when the spools read fails', async () => {
    server.use(
      http.get('/api/v1/filament/spools', () => HttpResponse.json({ status: 500, title: 'Internal Server Error' }, { status: 500 })),
      http.get('/api/v1/filament/awaited-trays', () => HttpResponse.json([RED])),
    )
    const seen: { spools: unknown; trays: number }[] = []
    const { result } = renderHook(() => {
      const read = useAwaitedSpools()
      seen.push({ spools: read.spools, trays: read.trays.length })
      return read
    })
    await waitFor(() => expect(result.current.spools).toEqual([]))
    expect(result.current.trays).toEqual([RED])
    expect(seen.filter((render) => render.spools !== null).every((render) => render.trays === 1)).toBe(true)
  })
})
