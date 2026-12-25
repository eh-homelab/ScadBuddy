import { renderHook, waitFor } from '@testing-library/react'
import { delay, http, HttpResponse } from 'msw'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AwaitedTray } from '../api/filament'
import { resetMockState } from '../mocks/handlers'
import { server } from '../mocks/server'
import { awaitedSpoolTitle, awaitedTrayTitle, useAwaitedSpools } from './awaitedSpools'

const RED: AwaitedTray = { run_id: 'r1', printer_id: 'p1', printer_name: 'H2C', slot_id: 2, label: 'PLA red', side: 'L', since: '2026-11-29T09:00:00Z' }

describe('useAwaitedSpools (#8841)', () => {
  beforeEach(() => {
    resetMockState()
  })

  // Both answers land in one render, so one read changes the list once.
  it('gives the spools and the trays in one render when the trays answer later', async () => {
    server.use(
      http.get('/api/v1/filament/spools', () => HttpResponse.json([])),
      http.get('/api/v1/filament/awaited-trays', async () => {
        await delay(50)
        return HttpResponse.json([RED])
      }),
    )
    const seen: { spools: unknown; trays: number | null }[] = []
    const { result } = renderHook(() => {
      const read = useAwaitedSpools()
      seen.push({ spools: read.spools, trays: read.trays?.length ?? null })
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
    expect(result.current.trays).toBeNull()
  })

  // #8995: a failed spools read must not hide the tray waits. The trays are their own source
  // (`awaited-trays`), so the spools stay null: no stand-in list makes source `awaited` known.
  it('gives the trays and keeps the spools null when the spools read fails', async () => {
    server.use(
      http.get('/api/v1/filament/spools', () => HttpResponse.json({ status: 500, title: 'Internal Server Error' }, { status: 500 })),
      http.get('/api/v1/filament/awaited-trays', () => HttpResponse.json([RED])),
    )
    const { result } = renderHook(() => useAwaitedSpools())
    await waitFor(() => expect(result.current.trays).toEqual([RED]))
    expect(result.current.spools).toBeNull()
  })
})

describe('the notice of a wait names the print (#11778)', () => {
  it('names the print and its printer, counts the others, and says "A print" with no name', () => {
    const tag = { run_id: 'r1', print_name: 'Name tag', printer_name: 'Garage' }
    expect(awaitedSpoolTitle({ number: 7, awaited_by: [tag] })).toBe('“Name tag” on Garage waits for S-7 to be loaded')
    expect(awaitedSpoolTitle({ number: 7, awaited_by: [tag, { ...tag, run_id: 'r2' }] })).toBe(
      '“Name tag” on Garage and 1 more print wait for S-7 to be loaded',
    )
    expect(awaitedSpoolTitle({ number: 7 })).toBe('A print waits for S-7 to be loaded')
    expect(awaitedTrayTitle({ label: 'PLA red', side: 'L', printer_name: 'H2C', print_name: 'Name tag' })).toBe(
      '“Name tag” waits for PLA red in the left AMS of H2C',
    )
  })
})
