import { readFileSync } from 'node:fs'
import { render, renderHook, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { PrinterNow } from '../../api/types'
import { PRINTERS_NOW, setPrintersNow } from '../../mocks/features/printersNow'
import type { PrintRoute } from '../../lib/printRoute'
import { PrinterNowNotice } from './PrinterNowNotice'
import { printerNowHolds, printerNowKind, printerNowView, usePrinterNow, type PrinterNowFacts, type PrinterNowKind } from './printerNow'

const IDLE: PrinterNow = { ...PRINTERS_NOW[2]!, name: 'H2C', lan_print: 'starts' }
const PRINTING: PrinterNow = {
  ...IDLE,
  activity: 'printing',
  state: 'RUNNING',
  job_name: 'Bracket',
  progress: 19,
  layer: 112,
  total_layers: 525,
  remaining_minutes: 783,
  lan_print: 'queues',
}
const PAUSED: PrinterNow = { ...PRINTING, activity: 'paused', state: 'PAUSE' }
const FINISHED: PrinterNow = { ...IDLE, activity: 'finished', state: 'FINISH', job_name: 'Bracket', awaiting_plate_clear: true }
const OFFLINE: PrinterNow = { ...IDLE, activity: 'offline', state: null, lan_print: 'unreachable' }

const QUEUES_LAN = "Print puts this print in ScadBuddy's queue. It starts when that print has ended and someone says the plate is clear."
const QUEUES_BAMBUDDY = "Print adds this print to Bambuddy's queue. It starts after the print that runs now."
const REFUSED =
  'The printer refuses a new print while this one runs, and “Queue when the printer is busy” is off in Settings. Print is held until the printer has finished.'

describe('printerNowView (#10314): what the dialog says of the printer, by route', () => {
  it.each<[string, PrinterNow, PrintRoute, Partial<ReturnType<typeof printerNowView>> | null]>([
    ['printing, over the LAN, queue on', PRINTING, 'native', { tone: 'info', title: 'H2C is printing “Bracket”.', says: QUEUES_LAN, holds: false }],
    ['printing, over the LAN, queue off', { ...PRINTING, lan_print: 'refused' }, 'native', { tone: 'warn', title: 'H2C is printing “Bracket”.', says: REFUSED, holds: true }],
    ['printing, through Bambuddy', PRINTING, 'bambuddy', { tone: 'info', title: 'H2C is printing “Bracket”.', says: QUEUES_BAMBUDDY, holds: false }],
    ['printing, through Bambuddy, whatever a LAN print does', { ...PRINTING, lan_print: 'refused' }, 'bambuddy', { says: QUEUES_BAMBUDDY, holds: false }],
    ['paused, over the LAN, queue on', PAUSED, 'native', { tone: 'info', title: 'H2C is paused on “Bracket”.', says: QUEUES_LAN, holds: false }],
    ['paused, over the LAN, queue off', { ...PAUSED, lan_print: 'refused' }, 'native', { tone: 'warn', says: REFUSED, holds: true }],
    ['paused, through Bambuddy', PAUSED, 'bambuddy', { title: 'H2C is paused on “Bracket”.', says: QUEUES_BAMBUDDY, holds: false }],
    [
      'a plate to clear, over the LAN, both settings on',
      { ...FINISHED, lan_print: 'queues_for_plate' },
      'native',
      { tone: 'info', title: 'H2C holds a finished print.', says: "Print puts this print in ScadBuddy's queue. It starts when someone says the plate is clear.", holds: false },
    ],
    ['a failed print on the plate, over the LAN, both settings on', { ...FINISHED, activity: 'failed', state: 'FAILED', lan_print: 'queues_for_plate' }, 'native', { title: 'H2C holds a failed print.', holds: false }],
    ['a plate to clear, over the LAN, a print starts at once', { ...FINISHED, lan_print: 'starts' }, 'native', null],
    ['a plate to clear, through Bambuddy', FINISHED, 'bambuddy', null],
    [
      'offline, over the LAN',
      OFFLINE,
      'native',
      { tone: 'warn', title: 'H2C is offline.', says: 'ScadBuddy has no report from it. A print sent now fails unless the printer answers when the print starts.', holds: false },
    ],
    ['offline, through Bambuddy', OFFLINE, 'bambuddy', { tone: 'info', title: 'H2C is offline.', says: "Print adds this print to Bambuddy's queue. It starts when the printer is back.", holds: false }],
    ['idle, over the LAN', IDLE, 'native', null],
    ['idle, through Bambuddy', IDLE, 'bambuddy', null],
    ['a state ScadBuddy does not know', { ...IDLE, activity: 'unknown', state: null, lan_print: null }, 'native', null],
  ])('%s', (_name, printer, route, expected) => {
    const view = printerNowView(route, printer)
    if (expected === null) expect(view).toBeNull()
    else expect(view).toMatchObject(expected)
    // Bambuddy is an optional integration: a print over the LAN never names it.
    if (route === 'native' && view !== null) expect(`${view.title} ${view.says}`).not.toMatch(/Bambuddy/)
  })

  it('says nothing until the route is known, and of no printer', () => {
    expect(printerNowView(null, PRINTING)).toBeNull()
    expect(printerNowView('native', undefined)).toBeNull()
  })

  it('names no job when the printer names none', () => {
    expect(printerNowView('native', { ...PRINTING, job_name: null })?.title).toBe('H2C is printing a print.')
  })

  it('says only the state when the server does not say what a LAN print does', () => {
    const view = printerNowView('native', { ...PRINTING, lan_print: null })
    expect(view).toMatchObject({ holds: false, says: 'ScadBuddy reads the printer again when the print starts.' })
  })
})

// The rule the agent's print_output shares (`agent/src/tools/printerNow.ts`), held to one vector file.
describe('printerNowKind and the shared vectors', () => {
  const { cases } = JSON.parse(
    readFileSync(`${import.meta.dirname}/../../../../test-fixtures/print/printer-now-vectors.json`, 'utf8'),
  ) as { cases: { name: string; native: boolean; printer: PrinterNowFacts; kind: PrinterNowKind | null; holds: boolean }[] }

  it.each(cases)('$name', ({ native, printer, kind, holds }) => {
    expect(printerNowKind(native, printer)).toBe(kind)
    expect(printerNowHolds(kind)).toBe(holds)
    // What the dialog shows for it: a notice, the plate warning, or nothing.
    const view = printerNowView(native ? 'native' : 'bambuddy', { ...IDLE, ...printer } as PrinterNow)
    if (kind === null || kind === 'plate' || kind === 'plate_unknown') expect(view).toBeNull()
    else expect(view?.holds).toBe(holds)
  })
})

describe('PrinterNowNotice (#10314)', () => {
  it('shows the job, its progress and time left, and what Print does', () => {
    render(<PrinterNowNotice route="native" printer={PRINTING} />)
    const notice = screen.getByTestId('printer-now')
    expect(notice).toHaveAttribute('data-activity', 'printing')
    expect(notice).toHaveAttribute('data-holds', 'false')
    expect(screen.getByTestId('printer-now-title')).toHaveTextContent('H2C is printing “Bracket”.')
    expect(screen.getByRole('progressbar', { name: 'H2C progress' })).toHaveAttribute('aria-valuenow', '19')
    expect(screen.getByTestId('printer-now-progress')).toHaveTextContent('19%')
    expect(screen.getByTestId('printer-now-progress')).toHaveTextContent('Layer 112 of 525')
    expect(screen.getByTestId('printer-now-progress')).toHaveTextContent('13h 3m left')
    expect(screen.getByTestId('printer-now-says')).toHaveTextContent(QUEUES_LAN)
  })

  it('warns when the printer would refuse the print', () => {
    render(<PrinterNowNotice route="native" printer={{ ...PRINTING, lan_print: 'refused' }} />)
    expect(screen.getByTestId('printer-now')).toHaveAttribute('data-holds', 'true')
    expect(screen.getByTestId('printer-now-title')).toHaveClass('text-warn')
    expect(screen.getByTestId('printer-now-says')).toHaveTextContent(REFUSED)
  })

  it('shows no progress for an offline printer', () => {
    render(<PrinterNowNotice route="native" printer={OFFLINE} />)
    expect(screen.getByTestId('printer-now-title')).toHaveTextContent('H2C is offline.')
    expect(screen.queryByTestId('printer-now-progress')).toBeNull()
  })

  it('keeps the plate warning for a plate that only needs clearing (#3632)', () => {
    render(<PrinterNowNotice route="bambuddy" printer={FINISHED} />)
    expect(screen.queryByTestId('printer-now')).toBeNull()
    expect(screen.getByTestId('print-plate-warning')).toHaveTextContent('Clear the plate of H2C before the next print.')
  })

  it('says nothing of an idle printer with a clear plate', () => {
    const { container } = render(<PrinterNowNotice route="native" printer={IDLE} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe('usePrinterNow (#10314)', () => {
  it('reads the printer by its Bambuddy id, or by its registry row (#9476)', async () => {
    const lanOnly: PrinterNow = { ...PRINTING, id: '00000000-0000-4000-8000-0000000000aa', printer_id: null, name: 'Shed' }
    setPrintersNow([PRINTERS_NOW[0]!, PRINTERS_NOW[1]!, lanOnly])
    const byId = renderHook(() => usePrinterNow(true, null, 2))
    await waitFor(() => expect(byId.result.current?.name).toBe('3DP-77A-114'))
    const byRow = renderHook(() => usePrinterNow(true, lanOnly.id, null))
    await waitFor(() => expect(byRow.result.current?.name).toBe('Shed'))
  })

  it('reads nothing while the dialog is closed, or with no printer', async () => {
    const closed = renderHook(() => usePrinterNow(false, null, 2))
    const none = renderHook(() => usePrinterNow(true, null, null))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(closed.result.current).toBeUndefined()
    expect(none.result.current).toBeUndefined()
  })
})
