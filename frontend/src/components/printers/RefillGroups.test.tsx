import { act, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client'
import type * as refillApi from '../../api/printerRefill'
import { getPrinterRefill } from '../../api/printerRefill'
import type { PrinterNow } from '../../api/types'
import { H2C } from '../../mocks/features/printerAmsSlots'
import { setLanLinked } from '../../mocks/features/printers'
import { PRINTERS_NOW } from '../../mocks/features/printersNow'
import { refillReads, refillSlot, setMockRefill } from '../../mocks/features/printerRefill'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { PrinterCard } from './PrinterCard'
import { RefillGroups } from './RefillGroups'

// The real read, wrapped so a test can wait for the answer it gave the card.
vi.mock('../../api/printerRefill', async (original) => {
  const real = await original<typeof refillApi>()
  return { ...real, getPrinterRefill: vi.fn(real.getPrinterRefill) }
})

/** Waits until the card's newest refill read has answered and its render has landed. */
async function refillAnswered() {
  await waitFor(() => expect(vi.mocked(getPrinterRefill).mock.results.length).toBeGreaterThan(0))
  const read = vi.mocked(getPrinterRefill).mock.results.at(-1)!.value as Promise<unknown>
  await act(async () => {
    await read.catch(() => null)
  })
}

const printer: PrinterNow = { ...PRINTERS_NOW[0]!, id: H2C, activity: 'idle' as const }

function card() {
  setLanLinked(H2C)
  return renderPage(<PrinterCard card={{ printer, seenAt: 1, stale: null }} onSlot={() => {}} />)
}

const BASE = { seen_at: '2026-12-22T10:00:00Z', enabled: true, editable: false } as const
const group = (slots: ReturnType<typeof refillSlot>[], extra: { extruder?: number | null; tag?: string | null } = {}) => ({
  extruder: extra.extruder ?? null,
  tag: extra.tag ?? null,
  filament_id: 'GFA00',
  colours: [],
  colour_type: null,
  nozzle: null,
  slots,
})

describe('RefillGroups (#9452)', () => {
  it('names the slots that back each other up, by the card’s unit names, with auto-refill on', async () => {
    card()
    const refill = await screen.findByRole('group', { name: 'Auto-refill' })
    expect(within(refill).getByText('On')).toBeInTheDocument()
    expect(within(refill).getByRole('listitem', { name: 'AMS-A 1, AMS-A 3 back each other up' })).toBeInTheDocument()
    expect(within(refill).getByText('When a spool runs out, the printer switches to another slot in its group.')).toBeInTheDocument()
  })

  it('lists a refill_info group in its order of use', async () => {
    setMockRefill(H2C, {
      ...BASE,
      format: 'refill_info',
      editable: true,
      groups: [group([refillSlot(0, 2, { created: 'manual' }), refillSlot(0, 0, { created: 'auto' }), refillSlot(0, 1)], { tag: 'g1' })],
    })
    card()
    const refill = await screen.findByRole('group', { name: 'Auto-refill' })
    expect(within(refill).getByRole('listitem', { name: 'AMS-A 3, then AMS-A 1, then AMS-A 2' })).toBeInTheDocument()
    expect(within(refill).getByText(/in this order/)).toBeInTheDocument()
  })

  it('says when auto-refill is off', async () => {
    setMockRefill(H2C, { ...BASE, format: 'fila_backup', enabled: false, groups: [group([refillSlot(0, 0), refillSlot(0, 2)], { extruder: 0 })] })
    card()
    const refill = await screen.findByRole('group', { name: 'Auto-refill' })
    expect(within(refill).getByText('Off')).toBeInTheDocument()
    expect(within(refill).getByText(/auto-refill is off, so the printer will not switch/)).toBeInTheDocument()
  })

  it('shows a group listed for both nozzles once, and names the nozzle of one listed for one only', async () => {
    setMockRefill(H2C, {
      ...BASE,
      format: 'fila_backup',
      groups: [
        group([refillSlot(0, 0), refillSlot(0, 2)], { extruder: 0 }),
        group([refillSlot(0, 0), refillSlot(0, 2)], { extruder: 1 }),
        group([refillSlot(0, 1), refillSlot(0, 3)], { extruder: 1 }),
      ],
    })
    card()
    const refill = await screen.findByRole('group', { name: 'Auto-refill' })
    expect(within(refill).getAllByRole('listitem')).toHaveLength(2)
    expect(within(refill).getByRole('listitem', { name: 'AMS-A 1, AMS-A 3 back each other up' })).toBeInTheDocument()
    expect(within(refill).getByRole('listitem', { name: 'AMS-A 2, AMS-A 4 back each other up (Left nozzle)' })).toBeInTheDocument()
  })

  it('names a slot of a unit the card does not show by its id', async () => {
    setMockRefill(H2C, { ...BASE, format: 'fila_backup', groups: [group([refillSlot(3, 0), refillSlot(3, 1)], { extruder: 0 })] })
    card()
    const refill = await screen.findByRole('group', { name: 'Auto-refill' })
    expect(within(refill).getByRole('listitem', { name: 'Unit 3 1, Unit 3 2 back each other up' })).toBeInTheDocument()
  })

  it('shows nothing with no group of two slots, or where core does not serve the area', async () => {
    for (const answer of [
      { ...BASE, format: 'refill_info' as const, groups: [] },
      { ...BASE, format: 'fila_backup' as const, groups: [group([refillSlot(0, 0)], { extruder: 0 })] },
      'unserved' as const,
    ]) {
      setMockRefill(H2C, answer)
      vi.mocked(getPrinterRefill).mockClear()
      const shown = card()
      await screen.findByRole('group', { name: 'AMS-A' })
      await refillAnswered()
      expect(screen.queryByRole('group', { name: 'Auto-refill' })).toBeNull()
      shown.unmount()
    }
  })

  it('reads again when the units change, not for each new view, and keeps the shown groups when a read fails', async () => {
    setLanLinked(H2C)
    const view = await api.printerAms(H2C)
    const shown = renderPage(<RefillGroups printerId={H2C} view={view} />)
    await screen.findByRole('group', { name: 'Auto-refill' })
    const reads = refillReads()
    // A poll hands the card a new view of the same units.
    shown.rerender(<RefillGroups printerId={H2C} view={{ ...view, units: structuredClone(view.units) }} />)
    await act(async () => {})
    expect(refillReads()).toBe(reads)

    server.use(http.get('*/api/v1/printers/:id/refill', () => HttpResponse.json({ detail: 'down' }, { status: 503 })))
    vi.mocked(getPrinterRefill).mockClear()
    const changed = { ...view, units: view.units.map((u, i) => (i === 0 ? { ...u, slots: u.slots.map((s, j) => (j === 1 ? { ...s, material: 'ASA-CF' } : s)) } : u)) }
    shown.rerender(<RefillGroups printerId={H2C} view={changed} />)
    await refillAnswered()
    expect(vi.mocked(getPrinterRefill)).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('group', { name: 'Auto-refill' })).toBeInTheDocument()
  })

  it('reads nothing when only the sensors or a slot’s remain move, and once when a slot’s material changes', async () => {
    setLanLinked(H2C)
    const view = await api.printerAms(H2C)
    const shown = renderPage(<RefillGroups printerId={H2C} view={view} />)
    await screen.findByRole('group', { name: 'Auto-refill' })
    const reads = refillReads()
    const sensed = {
      ...view,
      units: view.units.map((u) => ({ ...u, humidity: 7, humidity_level: 1, temp: 41.5, slots: u.slots.map((s) => ({ ...s, remain: 3 })) })),
    }
    shown.rerender(<RefillGroups printerId={H2C} view={sensed} />)
    await act(async () => {})
    expect(refillReads()).toBe(reads)

    vi.mocked(getPrinterRefill).mockClear()
    const refilled = { ...sensed, units: sensed.units.map((u, i) => (i === 0 ? { ...u, slots: u.slots.map((s, j) => (j === 0 ? { ...s, material: 'ASA-CF' } : s)) } : u)) }
    shown.rerender(<RefillGroups printerId={H2C} view={refilled} />)
    await refillAnswered()
    expect(vi.mocked(getPrinterRefill)).toHaveBeenCalledTimes(1)
    expect(refillReads()).toBe(reads + 1)
  })

  it('keeps no groups of the last printer when a read fails after the printer changed', async () => {
    setLanLinked(H2C)
    const view = await api.printerAms(H2C)
    const other = '0b5f2a1e-0000-4000-8000-00000000abcd'
    const shown = renderPage(<RefillGroups printerId={H2C} view={view} />)
    await screen.findByRole('group', { name: 'Auto-refill' })

    server.use(http.get('*/api/v1/printers/:id/refill', () => HttpResponse.json({ detail: 'down' }, { status: 503 })))
    vi.mocked(getPrinterRefill).mockClear()
    shown.rerender(<RefillGroups printerId={other} view={view} />)
    await refillAnswered()
    expect(screen.queryByRole('group', { name: 'Auto-refill' })).toBeNull()
    // Back on the first printer, whose read fails too: its groups were dropped with the change.
    vi.mocked(getPrinterRefill).mockClear()
    shown.rerender(<RefillGroups printerId={H2C} view={view} />)
    await refillAnswered()
    expect(screen.queryByRole('group', { name: 'Auto-refill' })).toBeNull()
  })
})
