import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it, vi } from 'vitest'
import type { PrintGroup, PrintGroupCopy } from '../../api/printGroups'
import type { PrinterNow } from '../../api/types'
import { PRINTERS_NOW } from '../../mocks/features/printersNow'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import type { LiveJob } from './liveJobs'
import { PrintStack } from './PrintStack'

const STACK: PrintGroup = {
  key: 'file:output:aaaa',
  level: 'file',
  name: 'Reagan',
  slug: 'name-keychain',
  output_id: 'aaaa',
  library_file_id: null,
  cover: { kind: 'thumbnail', url: '/api/v1/outputs/aaaa/thumbnail', full_url: '/api/v1/outputs/aaaa/thumbnail' },
  newest_archive_id: 40,
  newest_at: '2026-09-28T09:12:00Z',
  counts: {
    total: 9,
    done: 5,
    failed: 1,
    cancelled: 0,
    printing: 1,
    queued: 2,
    unknown: 0,
    success_percent: 83.33,
    average_seconds: 6420,
    filament_grams: 96.4,
  },
  printers: [
    { printer: 'h2c-1', printer_id: 1, printer_name: '3DP-31B-598', done: 3, failed: 1, printing: true },
    { printer: null, printer_id: 2, printer_name: null, done: 2, failed: 0, printing: false },
  ],
  counted_all: true,
}

let copies = 0

function copy(fields: Partial<PrintGroupCopy> & Pick<PrintGroupCopy, 'status'>): PrintGroupCopy {
  copies += 1
  return {
    id: `copy:${copies}`,
    archive_id: null,
    run_id: null,
    subject: 'output:aaaa',
    output_id: 'aaaa',
    slug: 'name-keychain',
    library_file_id: null,
    output_name: 'Reagan',
    printer: null,
    printer_id: 1,
    printer_name: '3DP-31B-598',
    started_at: '2026-09-27T04:09:36Z',
    ended_at: null,
    seconds: null,
    filament_grams: null,
    cover: null,
    ...fields,
  }
}

function render(group: PrintGroup = STACK) {
  return renderPage(
    <ul>
      <PrintStack group={group} view="cards" filters={{}} />
    </ul>,
  )
}

describe('PrintStack (#9561)', () => {
  it('shows the cover, name and level of a collapsed stack', () => {
    render()
    const stack = document.querySelector<HTMLElement>('li[data-group="file:output:aaaa"]')!
    expect(stack).not.toBeNull()
    expect(within(stack).getByRole('heading', { name: 'Reagan' })).toBeInTheDocument()
    expect(within(stack).getByText('Same file')).toBeInTheDocument()
    expect(stack.querySelector('img')).toHaveAttribute('src', '/api/v1/outputs/aaaa/thumbnail')
    render({ ...STACK, key: 'family:t1', level: 'family', name: 'Name Keychain', cover: null })
    expect(screen.getByText('Family')).toBeInTheDocument()
    expect(screen.getByText('No image')).toBeInTheDocument()
  })

  it('draws the progress bar with its counts in words', () => {
    render()
    const bar = screen.getByRole('img', { name: '5 done, 1 failed, 1 printing, 2 queued' })
    expect(bar.querySelectorAll('[data-segment]')).toHaveLength(4)
    // Cancelled copies share the failed segment.
    render({ ...STACK, counts: { ...STACK.counts, cancelled: 2, unknown: 3 } })
    expect(
      screen.getByRole('img', { name: '5 done, 1 failed, 2 cancelled, 1 printing, 2 queued, 3 unknown' }),
    ).toBeInTheDocument()
  })

  it('shows the totals: success %, average time and filament', () => {
    render()
    const totals = screen.getByTestId('stack-totals')
    expect(totals).toHaveTextContent('5 done')
    expect(totals).toHaveTextContent('1 failed')
    expect(totals).toHaveTextContent('1 printing')
    expect(totals).toHaveTextContent('2 queued')
    expect(totals).toHaveTextContent('83% success')
    expect(totals).toHaveTextContent('avg 1h 47m')
    expect(totals).toHaveTextContent('96 g')
    expect(totals).not.toHaveTextContent('unknown')
  })

  it('shows a dash for success, average and filament with no finished copy, and names unknown copies', () => {
    render({
      ...STACK,
      counts: {
        ...STACK.counts,
        done: 0,
        failed: 0,
        unknown: 2,
        success_percent: null,
        average_seconds: null,
        filament_grams: null,
      },
    })
    const totals = screen.getByTestId('stack-totals')
    expect(totals).toHaveTextContent('— success')
    expect(totals).toHaveTextContent('avg —')
    expect(totals).toHaveTextContent('— g')
    expect(totals).toHaveTextContent('2 unknown')
  })

  it('shows a chip per printer with done and failed, and marks the one printing now', () => {
    render()
    const chips = screen.getByRole('list', { name: 'Printers' })
    const items = within(chips).getAllByRole('listitem')
    expect(items.map((item) => item.getAttribute('aria-label'))).toEqual([
      '3DP-31B-598: 3 done, 1 failed, printing now',
      'Printer 2: 2 done, 0 failed',
    ])
    expect(items[0]!.querySelector('[data-printing]')).not.toBeNull()
    expect(items[1]!.querySelector('[data-printing]')).toBeNull()
    expect(items.map((item) => item.getAttribute('data-printer'))).toEqual(['h2c-1', '2'])
  })

  it('expands in place to the copies, happening first, and collapses again', async () => {
    server.use(
      http.get('/api/v1/print-groups/:key/copies', ({ params }) => {
        expect(params['key']).toBe('file:output:aaaa')
        return HttpResponse.json({
          items: [
            copy({ archive_id: 35, status: 'completed', seconds: 6437, filament_grams: 16.36 }),
            copy({ archive_id: null, run_id: 'r1', status: 'printing', started_at: '2026-09-28T09:12:00Z' }),
            copy({ archive_id: null, status: 'unknown', printer_id: null, printer_name: null, started_at: null }),
          ],
          next_cursor: null,
        })
      }),
    )
    const { user } = render()
    const toggle = screen.getByRole('button', { name: 'Show copies' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await user.click(toggle)
    expect(screen.getByRole('button', { name: 'Hide copies' })).toHaveAttribute('aria-expanded', 'true')
    const copies = await screen.findByRole('list', { name: 'Copies of Reagan' })
    const rows = await within(copies).findAllByRole('listitem')
    expect(rows.map((row) => row.getAttribute('data-status'))).toEqual(['printing', 'completed', 'unknown'])
    // Only a copy with an archive has a print page.
    expect(within(rows[1]!).getByRole('link')).toHaveAttribute('href', '/history/35')
    expect(within(rows[0]!).queryByRole('link')).toBeNull()
    expect(rows[1]).toHaveTextContent('1h 47m')
    expect(rows[1]).toHaveTextContent('16.4 g')
    expect(rows[2]).toHaveTextContent('Unknown')

    await user.click(screen.getByRole('button', { name: 'Hide copies' }))
    expect(screen.queryByRole('list', { name: 'Copies of Reagan' })).toBeNull()
  })

  it('an expanded copy that prints has the switch', async () => {
    // Printer 3 prints archive 37 and has ScadBuddy's live camera.
    const live: LiveJob[] = [
      {
        kind: 'working',
        key: 'archive:37',
        card: { printer: { ...(PRINTERS_NOW[2] as PrinterNow), activity: 'printing', archive_id: 37 }, seenAt: 1, stale: null },
      },
    ]
    server.use(
      http.get('/api/v1/print-groups/:key/copies', () =>
        HttpResponse.json({
          items: [
            copy({ archive_id: 37, status: 'printing' }),
            // Still printing by the record, but no printer works on it now.
            copy({ archive_id: 36, status: 'printing' }),
            copy({ archive_id: 35, status: 'completed' }),
          ],
          next_cursor: null,
        }),
      ),
    )
    const { user } = renderPage(
      <ul>
        <PrintStack group={STACK} view="cards" filters={{}} live={live} />
      </ul>,
    )
    await user.click(screen.getByRole('button', { name: 'Show copies' }))
    const rows = await within(await screen.findByRole('list', { name: 'Copies of Reagan' })).findAllByRole('listitem')
    expect(within(rows[0]!).getByRole('radiogroup', { name: 'Show for Reagan' })).toBeInTheDocument()
    expect(within(rows[0]!).getByRole('radio', { name: 'Model' })).toHaveAttribute('aria-checked', 'true')
    expect(within(rows[1]!).queryByRole('radiogroup')).toBeNull()
    expect(within(rows[2]!).queryByRole('radiogroup')).toBeNull()
  })

  // Printer 3's registry id; it has ScadBuddy's live camera.
  const P3 = (PRINTERS_NOW[2] as PrinterNow).id
  /** Printer 3 printing: `run` is the ScadBuddy run that started the job, if one did. */
  function onPrinter3(key: string, archive: number | null, run: string | null = null): LiveJob[] {
    const scadbuddy: PrinterNow['scadbuddy'] =
      run === null ? null : { subject: 'output:aaaa', output_id: 'aaaa', slug: 'name-keychain', run_id: run, matched_by: 'lan_start' }
    return [
      {
        kind: 'working',
        key,
        card: { printer: { ...(PRINTERS_NOW[2] as PrinterNow), activity: 'printing', archive_id: archive, scadbuddy }, seenAt: 1, stale: null },
      },
    ]
  }

  async function copyRows(
    live: LiveJob[],
    items: PrintGroupCopy[],
    onOpenCopy?: (copy: PrintGroupCopy, label: string) => void,
  ) {
    server.use(http.get('/api/v1/print-groups/:key/copies', () => HttpResponse.json({ items, next_cursor: null })))
    const { user, unmount } = renderPage(
      <ul>
        <PrintStack group={STACK} view="cards" filters={{}} live={live} onOpenCopy={onOpenCopy} />
      </ul>,
    )
    await user.click(screen.getByRole('button', { name: 'Show copies' }))
    const rows = await within(await screen.findByRole('list', { name: 'Copies of Reagan' })).findAllByRole('listitem')
    return { rows, user, unmount }
  }

  it("gives a LAN copy the switch of its run's job, on the run's newest copy only", async () => {
    const { rows } = await copyRows(onPrinter3(`printer:${P3}`, null, 'r1'), [
      copy({ run_id: 'r1', printer: P3, status: 'printing', started_at: '2026-09-28T09:12:00Z' }),
      // An older start of the same run whose end was missed: stale.
      copy({ run_id: 'r1', printer: P3, status: 'printing', started_at: '2026-09-27T04:09:36Z' }),
    ])
    expect(within(rows[0]!).getByRole('radiogroup', { name: 'Show for Reagan' })).toBeInTheDocument()
    expect(within(rows[1]!).queryByRole('radiogroup')).toBeNull()
  })

  it("gives a LAN copy no switch for another run's job or a job ScadBuddy did not start", async () => {
    // A stale copy of run r0; the printer prints run r1, which may be another stack's.
    const other = await copyRows(onPrinter3(`printer:${P3}`, null, 'r1'), [copy({ run_id: 'r0', printer: P3, status: 'printing' })])
    expect(within(other.rows[0]!).queryByRole('radiogroup')).toBeNull()
    other.unmount()
    const unknown = await copyRows(onPrinter3(`printer:${P3}`, null), [copy({ run_id: 'r0', printer: P3, status: 'printing' })])
    expect(within(unknown.rows[0]!).queryByRole('radiogroup')).toBeNull()
  })

  it("gives a LAN copy no switch when a newer copy of its run has an archive", async () => {
    const { rows } = await copyRows(onPrinter3(`printer:${P3}`, null, 'r1'), [
      copy({ archive_id: 50, run_id: 'r1', printer: P3, status: 'printing', started_at: '2026-09-28T10:00:00Z' }),
      copy({ run_id: 'r1', printer: P3, status: 'printing', started_at: '2026-09-28T09:00:00Z' }),
    ])
    expect(within(rows[0]!).queryByRole('radiogroup')).toBeNull()
    expect(within(rows[1]!).queryByRole('radiogroup')).toBeNull()
  })

  it("gives a LAN copy no switch while its printer prints an archived job", async () => {
    const { rows } = await copyRows(onPrinter3('archive:50', 50, 'r1'), [copy({ run_id: 'r1', printer: P3, status: 'printing' })])
    expect(within(rows[0]!).queryByRole('radiogroup')).toBeNull()
  })

  it("opens a printing copy's media from its picture (#10119)", async () => {
    const onOpenCopy = vi.fn()
    const { rows, user } = await copyRows(onPrinter3('archive:37', 37), [copy({ archive_id: 37, status: 'printing' })], onOpenCopy)
    await user.click(within(rows[0]!).getByRole('button', { name: 'Open media of Reagan' }))
    expect(onOpenCopy).toHaveBeenCalledWith(expect.objectContaining({ archive_id: 37 }), 'Reagan')
  })

  it("names a copy with no output name by the stack's name when it opens its media (#10122)", async () => {
    const onOpenCopy = vi.fn()
    const { rows, user } = await copyRows(
      onPrinter3('archive:37', 37),
      [copy({ archive_id: 37, output_name: null, status: 'printing' })],
      onOpenCopy,
    )
    await user.click(within(rows[0]!).getByRole('button', { name: 'Open media of Reagan' }))
    expect(onOpenCopy).toHaveBeenCalledWith(expect.objectContaining({ output_name: null }), STACK.name)
  })

  it("gives a LAN copy no switch for its run's job on another printer (#10122)", async () => {
    const { rows } = await copyRows(onPrinter3(`printer:${P3}`, null, 'r1'), [
      copy({ run_id: 'r1', printer: 'h2c-1', status: 'printing' }),
    ])
    expect(within(rows[0]!).queryByRole('radiogroup')).toBeNull()
  })

  it("gives a run's job to its newest copy only, when one copy names no printer (#10130)", async () => {
    const { rows } = await copyRows(onPrinter3(`printer:${P3}`, null, 'r1'), [
      copy({ run_id: 'r1', printer: P3, status: 'printing', started_at: '2026-09-28T09:12:00Z' }),
      copy({ run_id: 'r1', printer: null, status: 'printing', started_at: '2026-09-27T04:09:36Z' }),
    ])
    expect(within(rows[0]!).getByRole('radiogroup', { name: 'Show for Reagan' })).toBeInTheDocument()
    expect(within(rows[1]!).queryByRole('radiogroup')).toBeNull()
  })

  it("gives each printer's job of one run its own copy, and a copy with no printer to one job only (#10136)", async () => {
    const P1 = (PRINTERS_NOW[0] as PrinterNow).id
    const job = (printer: PrinterNow): LiveJob => ({
      kind: 'working',
      key: `printer:${printer.id}`,
      card: {
        printer: {
          ...printer,
          activity: 'printing',
          archive_id: null,
          scadbuddy: { subject: 'output:aaaa', output_id: 'aaaa', slug: 'name-keychain', run_id: 'r1', matched_by: 'lan_start' },
        },
        seenAt: 1,
        stale: null,
      },
    })
    const { rows } = await copyRows(
      [job(PRINTERS_NOW[0] as PrinterNow), job(PRINTERS_NOW[2] as PrinterNow)],
      [
        copy({ run_id: 'r1', printer: null, status: 'printing', started_at: '2026-09-28T10:00:00Z' }),
        copy({ run_id: 'r1', printer: P3, status: 'printing', started_at: '2026-09-28T09:30:00Z' }),
        copy({ run_id: 'r1', printer: P1, status: 'printing', started_at: '2026-09-28T09:00:00Z' }),
      ],
    )
    expect(within(rows[0]!).queryByRole('radiogroup')).toBeNull()
    expect(within(rows[1]!).getByRole('radiogroup', { name: 'Show for Reagan' })).toBeInTheDocument()
    expect(within(rows[2]!).getByRole('radiogroup', { name: 'Show for Reagan' })).toBeInTheDocument()
  })

  it("gives no job to an older copy with no printer when the run's newest one has an archive (#10140)", async () => {
    const archived: LiveJob = {
      kind: 'working',
      key: 'archive:50',
      card: { printer: { ...(PRINTERS_NOW[0] as PrinterNow), activity: 'printing', archive_id: 50 }, seenAt: 1, stale: null },
    }
    const { rows } = await copyRows(
      [archived, ...onPrinter3(`printer:${P3}`, null, 'r1')],
      [
        copy({ archive_id: 50, run_id: 'r1', printer: null, status: 'printing', started_at: '2026-09-28T10:00:00Z' }),
        // Stale: the run's newer copy with no printer has an archive.
        copy({ run_id: 'r1', printer: null, status: 'printing', started_at: '2026-09-28T09:00:00Z' }),
      ],
    )
    expect(within(rows[0]!).getByRole('radiogroup', { name: 'Show for Reagan' })).toBeInTheDocument()
    expect(within(rows[1]!).queryByRole('radiogroup')).toBeNull()
  })

  it("gives two printers' jobs of one run with no copy of their own one copy each (#10150)", async () => {
    const job = (printer: PrinterNow): LiveJob => ({
      kind: 'working',
      key: `printer:${printer.id}`,
      card: {
        printer: {
          ...printer,
          activity: 'printing',
          archive_id: null,
          scadbuddy: { subject: 'output:aaaa', output_id: 'aaaa', slug: 'name-keychain', run_id: 'r1', matched_by: 'lan_start' },
        },
        seenAt: 1,
        stale: null,
      },
    })
    const { rows } = await copyRows(
      [job(PRINTERS_NOW[0] as PrinterNow), job(PRINTERS_NOW[2] as PrinterNow)],
      [
        copy({ run_id: 'r1', printer: null, status: 'printing', started_at: '2026-09-28T10:00:00Z' }),
        copy({ run_id: 'r1', printer: null, status: 'printing', started_at: '2026-09-28T09:00:00Z' }),
      ],
    )
    expect(within(rows[0]!).getByRole('radiogroup', { name: 'Show for Reagan' })).toBeInTheDocument()
    expect(within(rows[1]!).getByRole('radiogroup', { name: 'Show for Reagan' })).toBeInTheDocument()
  })

  it('keeps two archive-less copies with the same facts across pages (#10120)', async () => {
    const twin = { run_id: 'r1', status: 'queued' as const, started_at: '2026-09-28T09:12:00Z' }
    const [first, second] = [copy(twin), copy(twin)]
    server.use(
      http.get('/api/v1/print-groups/:key/copies', ({ request }) =>
        new URL(request.url).searchParams.get('cursor')
          ? HttpResponse.json({ items: [second], next_cursor: null })
          : HttpResponse.json({ items: [first], next_cursor: 'c1' }),
      ),
    )
    const { user } = render()
    await user.click(screen.getByRole('button', { name: 'Show copies' }))
    const list = await screen.findByRole('list', { name: 'Copies of Reagan' })
    await user.click(await screen.findByRole('button', { name: /more/i }))
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(2))
  })

  it('reads an open stack\'s copies again when a job ends (#10120)', async () => {
    let status: PrintGroupCopy['status'] = 'printing'
    const item = copy({ archive_id: 37, status: 'printing' })
    server.use(
      http.get('/api/v1/print-groups/:key/copies', () => HttpResponse.json({ items: [{ ...item, status }], next_cursor: null })),
    )
    const live = onPrinter3('archive:37', 37)
    const { user, rerender } = renderPage(
      <ul>
        <PrintStack group={STACK} view="cards" filters={{}} live={live} />
      </ul>,
    )
    await user.click(screen.getByRole('button', { name: 'Show copies' }))
    const list = await screen.findByRole('list', { name: 'Copies of Reagan' })
    await waitFor(() => expect(list.querySelector('li[data-status="printing"]')).not.toBeNull())
    status = 'completed'
    rerender(
      <ul>
        <PrintStack group={STACK} view="cards" filters={{}} live={[]} />
      </ul>,
    )
    await waitFor(() => expect(list.querySelector('li[data-status="completed"]')).not.toBeNull())
  })

  it('says when only the newest copies were counted', () => {
    render()
    expect(screen.queryByText('Counted the newest copies only.')).toBeNull()
    render({ ...STACK, key: 'file:output:bbbb', counted_all: false })
    expect(screen.getByText('Counted the newest copies only.')).toBeInTheDocument()
  })
})
