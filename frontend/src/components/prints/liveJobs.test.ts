import { describe, expect, it } from 'vitest'
import type { PrinterNow, PrintSummary, QueueItem } from '../../api/types'
import { PRINTERS_NOW } from '../../mocks/features/printersNow'
import { PRINT_QUEUE } from '../../mocks/features/printQueue'
import type { NowCard } from './nowCards'
import { historyParts, liveJobs, liveLabel, newStart, QUEUE_SHOWN, startedOn } from './liveJobs'

const card = (printer: Partial<PrinterNow>): NowCard => ({
  printer: { ...PRINTERS_NOW[2]!, ...printer },
  seenAt: 0,
  stale: null,
})

const item = (fields: Partial<QueueItem> & Pick<QueueItem, 'id'>): QueueItem => ({
  status: 'pending',
  manual_start: false,
  filament_short: false,
  ...fields,
})

const print = (archive_id: number, fields: Partial<PrintSummary> = {}): PrintSummary =>
  ({ id: `archive:${archive_id}`, archive_id, run_id: null, queue_item_id: null, status: 'completed', ...fields }) as PrintSummary

/** #10126 — a LAN start no archive records, as core's flat list answers it. */
const lanPrint = (run_id: string, ord: number, fields: Partial<PrintSummary> = {}): PrintSummary =>
  ({ id: `lan:${run_id}:${ord}`, archive_id: null, run_id, printer_id: null, queue_item_id: null, status: 'completed', ...fields }) as PrintSummary

const printing = card({ id: 'p2', activity: 'printing', archive_id: 37, progress: 66, remaining_minutes: 54 })

describe('liveJobs (#3745): one job per print, keyed by what ties its copies together', () => {
  it('keys a working job by its archive, else by its printer; an idle printer is no job', () => {
    const jobs = liveJobs([printing, card({ id: 'p4', activity: 'printing', archive_id: null }), card({ id: 'p3' })], [])
    expect(jobs.map((job) => job.key)).toEqual(['archive:37', 'printer:p4'])
  })

  it("takes the archive ScadBuddy linked when the printer's status names none", () => {
    const scadbuddy = { subject: 'output:x', archive_id: 41, matched_by: 'lan_start' } as PrinterNow['scadbuddy']
    expect(liveJobs([card({ id: 'p5', activity: 'paused', archive_id: null, scadbuddy })], [])[0]!.key).toBe('archive:41')
  })

  it("lists the pending items in Bambuddy's order after the working jobs, with their place", () => {
    const jobs = liveJobs([printing], [item({ id: 9, position: 4 }), item({ id: 8, position: 2 }), item({ id: 7 })])
    expect(jobs.map((job) => job.key)).toEqual(['archive:37', 'queue:8', 'queue:9', 'queue:7'])
    expect(jobs.map(liveLabel)).toEqual([
      'Printing 66% · 54m left',
      'Queued · position 1',
      'Queued · position 2',
      'Queued · position 3',
    ])
  })

  it('keeps only the items that are still to print, and leaves the tail to Bambuddy', () => {
    const many = Array.from({ length: QUEUE_SHOWN + 2 }, (_, index) => item({ id: 100 + index, position: index }))
    const jobs = liveJobs([], [...many, item({ id: 99, status: 'printing' })])
    expect(jobs).toHaveLength(QUEUE_SHOWN)
    expect(jobs.some((job) => job.key === 'queue:99')).toBe(false)
  })

  it('drops a queued item whose linked archive a printer already prints: the printer is newer', () => {
    const scadbuddy = { subject: 'output:x', archive_id: 37, matched_by: 'queue_item' } as QueueItem['scadbuddy']
    expect(liveJobs([printing], [item({ id: 5, scadbuddy })]).map((job) => job.key)).toEqual(['archive:37'])
  })

  it('says a pause and its first HMS error, or its progress when there is none', () => {
    const [paused] = liveJobs([{ printer: PRINTERS_NOW[0]!, seenAt: 0, stale: null }], [])
    expect(liveLabel(paused!)).toBe('Paused: Spaghetti detected: check the print.')
    const [quiet] = liveJobs([card({ id: 'q', activity: 'paused', archive_id: 3, progress: 12.4 })], [])
    expect(liveLabel(quiet!)).toBe('Paused 12%')
    const [coded] = liveJobs(
      [card({ id: 'c', activity: 'paused', archive_id: 4, hms: [{ code: '0700', description: null, listed: false, table: false, severity: 2 }] })],
      [],
    )
    expect(liveLabel(coded!)).toBe('Paused: HMS 0700')
  })

  it('says only what the printer reported', () => {
    const [bare] = liveJobs([card({ id: 'b', activity: 'printing', archive_id: 6 })], [])
    expect(liveLabel(bare!)).toBe('Printing')
  })

  it('reads the mocks as one of each kind: a Bambuddy job, a ScadBuddy job, and their queue', () => {
    const cards = PRINTERS_NOW.map((printer) => ({ printer, seenAt: 0, stale: null }))
    expect(liveJobs(cards, PRINT_QUEUE).map((job) => job.key)).toEqual([
      'archive:90',
      'archive:37',
      'queue:259',
      'queue:260',
      'queue:263',
    ])
  })
})

describe('historyParts (#3745, #9561): each print once, in Happening or Happened', () => {
  const jobs = liveJobs([printing], [item({ id: 8, position: 1 }), item({ id: 12, position: 2 })])

  it('puts working jobs then queued items in Happening, the rest in Happened', () => {
    const { happening, happened } = historyParts(jobs, [print(38), print(37, { status: 'printing' }), print(36)], false)
    expect(happening.map((row) => [row.key, row.print?.archive_id ?? null])).toEqual([
      ['archive:37', 37],
      ['queue:8', null],
      ['queue:12', null],
    ])
    expect(happened.map((row) => row.print.archive_id)).toEqual([38, 36])
    expect(happened.every((row) => row.live === null)).toBe(true)
  })

  it('keeps a queued item the history already has out of Happening', () => {
    const { happening, happened } = historyParts(jobs, [print(40, { queue_item_id: 12, status: 'printing' })], false)
    expect(happening.map((row) => row.key)).toEqual(['archive:37', 'queue:8'])
    expect(happened.map((row) => row.print.archive_id)).toEqual([40])
  })

  it('lifts a filtered working print into Happening, with no queued row', () => {
    const { happening, happened } = historyParts(jobs, [print(38), print(37, { status: 'printing' })], true)
    expect(happening.map((row) => [row.key, row.print?.archive_id ?? null, row.live.kind])).toEqual([
      ['archive:37', 37, 'working'],
    ])
    expect(happened.map((row) => [row.print.archive_id, row.live])).toEqual([[38, null]])
  })

  it('on a filtered list leaves Happening empty when no working print is listed', () => {
    const { happening, happened } = historyParts(jobs, [print(38)], true)
    expect(happening).toEqual([])
    expect(happened.map((row) => row.print.archive_id)).toEqual([38])
  })

  // #8297: a reprint from the printer's touch screen, on a card from the printer's own
  // LAN report, which names no archive. Bambuddy added the run to the archive it reprints.
  const reprint = card({ id: 'p9', printer_id: 4, activity: 'printing', archive_id: null, scadbuddy: null })
  const reprinted = [print(38), print(361, { status: 'printing', printer_id: 4 }), print(36, { printer_id: 4 })]

  it("takes the print still printing on a job's printer when the job names no archive", () => {
    const { happening, happened } = historyParts(liveJobs([reprint], []), reprinted, false)
    expect(happening.map((row) => [row.key, row.print?.archive_id ?? null])).toEqual([['printer:p9', 361]])
    expect(happened.map((row) => row.print.archive_id)).toEqual([38, 36])
  })

  it("on a filtered list lifts that print into Happening, with the printer's live state", () => {
    const { happening, happened } = historyParts(liveJobs([reprint], []), reprinted, true)
    expect(happening.map((row) => [row.key, row.print?.archive_id ?? null])).toEqual([['printer:p9', 361]])
    expect(happened.map((row) => row.print.archive_id)).toEqual([38, 36])
  })

  it('takes the print that started last, not an older one Bambuddy left printing (#9643)', () => {
    const stale = print(300, { status: 'printing', printer_id: 4, started_at: '2026-11-01T08:00:00' })
    const current = print(361, { status: 'printing', printer_id: 4, started_at: '2026-11-27T15:30:55' })
    const { happening, happened } = historyParts(liveJobs([reprint], []), [stale, current], false)
    expect(happening.map((row) => [row.key, row.print?.archive_id ?? null])).toEqual([['printer:p9', 361]])
    expect(happened.map((row) => row.print.archive_id)).toEqual([300])
  })

  it.each([
    ['no start', null],
    ['a start that does not parse', 'not a date'],
  ])('takes a dated print over one with %s, in either order (#9802)', (_, started_at) => {
    const undated = print(300, { status: 'printing', printer_id: 4, started_at })
    const dated = print(361, { status: 'printing', printer_id: 4, started_at: '2026-11-27T15:30:55' })
    for (const prints of [
      [undated, dated],
      [dated, undated],
    ]) {
      const { happening, happened } = historyParts(liveJobs([reprint], []), prints, false)
      expect(happening.map((row) => [row.key, row.print?.archive_id ?? null])).toEqual([['printer:p9', 361]])
      expect(happened.map((row) => row.print.archive_id)).toEqual([300])
    }
  })

  it('takes a print Bambuddy calls running', () => {
    const prints = [print(361, { status: 'running', printer_id: 4 })]
    const { happening } = historyParts(liveJobs([reprint], []), prints, false)
    expect(happening.map((row) => [row.key, row.print?.archive_id ?? null])).toEqual([['printer:p9', 361]])
  })

  it('takes no print of another printer, nor one that has finished', () => {
    const prints = [print(361, { status: 'printing', printer_id: 5 }), print(36, { printer_id: 4 })]
    const { happening, happened } = historyParts(liveJobs([reprint], []), prints, false)
    expect(happening.map((row) => [row.key, row.print?.archive_id ?? null])).toEqual([['printer:p9', null]])
    expect(happened.map((row) => row.print.archive_id)).toEqual([361, 36])
  })

  // #10126: with no Bambuddy, a LAN start has no archive and its row names no Bambuddy
  // printer; the job ScadBuddy started names its run.
  const lanJob = card({
    id: 'p7',
    printer_id: null,
    activity: 'printing',
    archive_id: null,
    scadbuddy: { subject: 'output:x', run_id: 'r3' } as PrinterNow['scadbuddy'],
  })

  it("ties a LAN start with no archive to its printer's job by its run", () => {
    const prints = [
      lanPrint('r3', 2, { status: 'printing', started_at: '2026-12-09T10:00:00Z' }),
      lanPrint('r3', 1, { status: 'completed', started_at: '2026-12-09T08:00:00Z' }),
      lanPrint('r2', 1, { status: 'printing', started_at: '2026-12-09T09:00:00Z' }),
      print(36),
    ]
    const { happening, happened } = historyParts(liveJobs([lanJob], []), prints, false)
    expect(happening.map((row) => [row.key, row.print?.id ?? null])).toEqual([['printer:p7', 'lan:r3:2']])
    expect(happened.map((row) => row.print.id)).toEqual(['lan:r3:1', 'lan:r2:1', 'archive:36'])
  })

  it('keys rows with no archive apart: each stays its own row', () => {
    const prints = [lanPrint('r3', 2), lanPrint('r3', 1), print(36)]
    const { happening, happened } = historyParts([], prints, false)
    expect(happening).toEqual([])
    expect(happened.map((row) => row.print.id)).toEqual(['lan:r3:2', 'lan:r3:1', 'archive:36'])
  })
})

describe('newStart (#5940, #5946): a working job that started since the last read', () => {
  const read = (...jobs: [string, string][]) => jobs.map(([printer, key]) => startedOn(printer, key))

  it('is a job a printer did not have before, and not one that ended', () => {
    expect(newStart(read(['p1', 'archive:41']), read())).toBe(true)
    expect(newStart(read(['p1', 'archive:42']), read(['p1', 'archive:41']))).toBe(true)
    expect(newStart(read(), read(['p1', 'archive:41']))).toBe(false)
    expect(newStart(read(['p1', 'archive:41']), read(['p1', 'archive:41']))).toBe(false)
  })

  it('is not a LAN job that ScadBuddy linked on the same printer', () => {
    expect(newStart(read(['p1', 'archive:41']), read(['p1', 'printer:p1']))).toBe(false)
    // Another printer's archive-less job says nothing of this one.
    expect(newStart(read(['p1', 'archive:41']), read(['p2', 'printer:p2']))).toBe(true)
  })

  it('keeps each printer apart whatever its id holds, a "|" included', () => {
    const odd = 'x|y'
    expect(newStart(read([odd, 'archive:41']), read([odd, `printer:${odd}`]))).toBe(false)
    expect(newStart(read([odd, 'archive:41']), read(['x', 'printer:x']))).toBe(true)
  })
})

describe("historyParts on a template's Prints tab (#10013)", () => {
  const sb = (slug: string): PrinterNow['scadbuddy'] => ({ subject: `output:${slug}`, slug, matched_by: 'lan_start' })
  const own = card({ id: 'p1', printer_id: 1, activity: 'printing', archive_id: null, scadbuddy: sb('name-keychain') })
  const untied = card({ id: 'p2', printer_id: 2, activity: 'printing', archive_id: 37, scadbuddy: null })
  const other = card({ id: 'p4', printer_id: 4, activity: 'printing', archive_id: null, scadbuddy: sb('gear') })

  it("keeps a job ScadBuddy started for the template, unfiltered only", () => {
    expect(historyParts(liveJobs([own], []), [], false, 'name-keychain').happening.map((row) => row.key)).toEqual(['printer:p1'])
    expect(historyParts(liveJobs([own], []), [], true, 'name-keychain').happening).toEqual([])
  })

  it("keeps a job ScadBuddy did not start only when the history lists its print", () => {
    const listed = historyParts(liveJobs([untied], []), [print(37, { status: 'printing' })], false, 'name-keychain')
    expect(listed.happening.map((row) => [row.key, row.print?.archive_id])).toEqual([['archive:37', 37]])
    expect(listed.happened).toEqual([])
    expect(historyParts(liveJobs([untied], []), [print(35)], false, 'name-keychain').happening).toEqual([])
  })

  // #8297: a job ScadBuddy did not start (a reprint from the printer's touch screen) is
  // tied by its printer to the print Bambuddy added the run to, so it shows.
  it("keeps a job ScadBuddy did not start that its printer ties to this template's print", () => {
    const touch = card({ id: 'p4', printer_id: 4, activity: 'printing', archive_id: null, scadbuddy: null })
    const reprinted = print(40, { status: 'printing', printer_id: 4 })
    const { happening, happened } = historyParts(liveJobs([touch], []), [reprinted], false, 'name-keychain')
    expect(happening.map((row) => [row.key, row.print?.archive_id])).toEqual([['printer:p4', 40]])
    expect(happened).toEqual([])
  })

  it("never keeps another template's job, even when its printer ties it to this template's stale print", () => {
    const stale = print(40, { status: 'printing', printer_id: 4 })
    const { happening, happened } = historyParts(liveJobs([other], []), [stale], false, 'name-keychain')
    expect(happening).toEqual([])
    expect(happened.map((row) => row.print.archive_id)).toEqual([40])
  })
})
