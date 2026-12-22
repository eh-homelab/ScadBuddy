import { screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { PrinterNow } from '../../api/types'
import { H2C } from '../../mocks/features/printerAmsSlots'
import { setLanLinked } from '../../mocks/features/printers'
import { PRINTERS_NOW } from '../../mocks/features/printersNow'
import { refillReads, refillSlot, setMockRefill } from '../../mocks/features/printerRefill'
import { renderPage } from '../../test/utils'
import { PrinterCard } from './PrinterCard'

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
      const before = refillReads()
      const shown = card()
      await screen.findByRole('group', { name: 'AMS-A' })
      await waitFor(() => expect(refillReads()).toBeGreaterThan(before))
      // The answer's render follows its read.
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(screen.queryByRole('group', { name: 'Auto-refill' })).toBeNull()
      shown.unmount()
    }
  })
})
