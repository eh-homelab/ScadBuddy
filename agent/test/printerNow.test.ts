import { describe, expect, it } from 'vitest'
import type { components } from '../src/api/schema.js'
import { readFileSync } from 'node:fs'
import { printerNowHolds, printerNowKind, printerNowNote, type PrinterNowFacts, type PrinterNowKind } from '../src/tools/printerNow.js'

type PrinterNow = components['schemas']['PrinterNow']

const IDLE = {
  id: '00000000-0000-4000-8000-0000000000aa',
  path: 'native',
  printer_id: null,
  name: 'H2C',
  activity: 'idle',
  state: 'IDLE',
  lan_print: 'starts',
} as PrinterNow
const PRINTING = {
  ...IDLE,
  activity: 'printing',
  state: 'RUNNING',
  job_name: 'Bracket',
  progress: 19,
  remaining_minutes: 783,
  lan_print: 'queues',
} as PrinterNow
const PAUSED = { ...PRINTING, activity: 'paused', state: 'PAUSE' } as PrinterNow
const FINISHED = { ...IDLE, activity: 'finished', state: 'FINISH', awaiting_plate_clear: true } as PrinterNow
const OFFLINE = { ...IDLE, activity: 'offline', state: null, lan_print: 'unreachable' } as PrinterNow

// #10314 — the states the print dialog names (`frontend/src/components/print/printerNow.ts`
// `printerNowView`), by the route the print takes.
describe('printerNowNote', () => {
  it.each<[string, PrinterNow, boolean, RegExp | null, boolean]>([
    ['printing, over the LAN, queue on', PRINTING, true, /^H2C is printing "Bracket" \(19 % done, 783 min left\)\. This print waits in ScadBuddy's queue\./, false],
    ['printing, over the LAN, queue off', { ...PRINTING, lan_print: 'refused' }, true, /The printer refuses a new print while this one runs.*no print was started/, true],
    ['printing, through Bambuddy', PRINTING, false, /This print goes into Bambuddy's queue and starts after the print that runs now\./, false],
    ['printing, through Bambuddy, whatever a LAN print does', { ...PRINTING, lan_print: 'refused' }, false, /Bambuddy's queue/, false],
    ['paused, over the LAN, queue on', PAUSED, true, /^H2C is paused on "Bracket".*waits in ScadBuddy's queue/, false],
    ['paused, over the LAN, queue off', { ...PAUSED, lan_print: 'refused' }, true, /refuses a new print/, true],
    ['paused, through Bambuddy', PAUSED, false, /^H2C is paused on "Bracket".*Bambuddy's queue/, false],
    ['a plate to clear, over the LAN, both settings on', { ...FINISHED, lan_print: 'queues_for_plate' }, true, /^H2C holds a finished print\. This print waits in ScadBuddy's queue\. It starts when someone says the plate is clear/, false],
    ['a plate to clear, over the LAN, a print starts at once', FINISHED, true, /^Clear the plate of H2C before the next print starts\.$/, false],
    ['a plate to clear, through Bambuddy', FINISHED, false, /^Clear the plate of H2C before the next print starts\.$/, false],
    ['offline, over the LAN', OFFLINE, true, /^H2C is offline: ScadBuddy has no report from it\. The print fails unless the printer answers when the print starts\.$/, false],
    ['offline, through Bambuddy', OFFLINE, false, /^H2C is offline\. This print goes into Bambuddy's queue and starts when the printer is back\.$/, false],
    ['idle, over the LAN', IDLE, true, null, false],
    ['idle, through Bambuddy', IDLE, false, null, false],
    ['a state ScadBuddy does not know', { ...IDLE, activity: 'unknown', state: null, lan_print: null }, true, null, false],
  ])('%s', (_name, printer, native, says, refused) => {
    const note = printerNowNote(native, printer)
    if (says === null) {
      expect(note).toBeNull()
      return
    }
    expect(note?.note).toMatch(says)
    expect(note?.refused).toBe(refused)
    expect(note?.activity).toBe(printer.activity)
    // Bambuddy is an optional integration: a print over the LAN never names it.
    if (native) expect(note?.note).not.toMatch(/Bambuddy/)
  })

  it('says to check a plate that ScadBuddy could not read', () => {
    const unread = { ...IDLE, activity: 'unknown', state: null, awaiting_plate_clear: null, lan_print: null } as PrinterNow
    expect(printerNowNote(false, unread)?.note).toBe(
      'ScadBuddy could not tell whether the plate of H2C is clear. Check it before the next print starts.',
    )
  })

  it('names no job, progress or time the printer does not report', () => {
    const bare = { ...PRINTING, job_name: null, progress: null, remaining_minutes: null } as PrinterNow
    expect(printerNowNote(true, bare)?.note).toMatch(/^H2C is printing a print\. This print waits/)
  })

  it('says only the state when the server does not say what a LAN print does', () => {
    const note = printerNowNote(true, { ...PRINTING, lan_print: null } as PrinterNow)
    expect(note).toMatchObject({ refused: false })
    expect(note?.note).toMatch(/ScadBuddy reads the printer again when the print starts\.$/)
  })
})

// The rule the print dialog shares (`frontend/src/components/print/printerNow.ts`), held to one vector file.
describe('printerNowKind and the shared vectors', () => {
  const { cases } = JSON.parse(
    readFileSync(`${import.meta.dirname}/../../test-fixtures/print/printer-now-vectors.json`, 'utf8'),
  ) as { cases: { name: string; native: boolean; printer: PrinterNowFacts; kind: PrinterNowKind | null; holds: boolean }[] }

  it.each(cases)('$name', ({ native, printer, kind, holds }) => {
    expect(printerNowKind(native, printer)).toBe(kind)
    expect(printerNowHolds(kind)).toBe(holds)
    const note = printerNowNote(native, { ...IDLE, ...printer } as PrinterNow)
    if (kind === null) expect(note).toBeNull()
    else expect(note?.refused).toBe(holds)
  })
})
