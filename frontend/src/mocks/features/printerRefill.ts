import { HttpResponse, http } from 'msw'
import type { PrinterRefill, RefillSlot } from '../../api/printerRefill'

/**
 * #9452 — Go core's `GET /printers/{id}/refill` (area `printer-refill`). Every printer answers
 * the H2C's AMS-A slots 1 and 3 as one fila_backup group of the right nozzle, auto-refill on.
 * `setMockRefill` replaces one printer's answer; `'unserved'` answers as a core that does not
 * serve the area (404 with no `reason`). `refillReads` counts the reads answered.
 */
const state: { answers: Map<string, PrinterRefill | 'unserved'>; reads: number } = { answers: new Map(), reads: 0 }

export function reset(): void {
  state.answers = new Map()
  state.reads = 0
}

/** How many reads the mock has answered, so a test can wait for one that shows nothing. */
export function refillReads(): number {
  return state.reads
}

export function setMockRefill(id: string, answer: Omit<PrinterRefill, 'printer_id'> | 'unserved'): void {
  state.answers.set(id, answer === 'unserved' ? answer : { ...answer, printer_id: id })
}

export function refillSlot(ams_id: number, slot_id: number, values: Partial<RefillSlot> = {}): RefillSlot {
  return { ams_id, slot_id, created: null, material: 'PLA', colour: '#000000', tray_info_idx: 'GFA00', ...values }
}

function seeded(id: string): PrinterRefill {
  return {
    printer_id: id,
    seen_at: '2026-12-22T10:00:00Z',
    format: 'fila_backup',
    enabled: true,
    editable: false,
    groups: [
      {
        extruder: 0,
        tag: null,
        filament_id: 'GFA00',
        colours: ['#000000'],
        colour_type: 'single',
        nozzle: null,
        slots: [refillSlot(0, 0), refillSlot(0, 2, { colour: '#E83100' })],
      },
    ],
  }
}

export const handlers = [
  http.get('/api/v1/printers/:id/refill', ({ params }) => {
    const id = String(params['id'])
    const answer = state.answers.get(id) ?? seeded(id)
    state.reads += 1
    if (answer === 'unserved') return HttpResponse.json({ detail: 'Not Found' }, { status: 404 })
    return HttpResponse.json(answer)
  }),
]
