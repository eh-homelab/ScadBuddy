import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Activity, ActivityFacets, PrintRun } from '../../../api/types'
import { printedRun } from '../../../mocks/fixtures'
import { seedActivity, setActivityFacets } from '../../../mocks/features/activity'
import { recordMockPrintRun, resetMockState } from '../../../mocks/handlers'
import { server } from '../../../mocks/server'
import { renderPage } from '../../../test/utils'
import { api } from '../../../api/client'
import { PrinterName } from './PrintFacts'
import { HeldFacets } from './prints'
import { ActivityDrawer } from '../ActivityDrawer'
import { rendererFor } from '.'

const OUTPUT = 'a'.repeat(32)
const PRINTER = printedRun.printer!

function runRow(run: PrintRun, extra: Partial<Activity> = {}): Activity {
  return {
    id: `print_run:${run.id}`,
    kind: 'print_run',
    status: 'succeeded',
    title: 'Print name-keychain',
    principal: 'browser',
    session: null,
    via_tool: null,
    subject: run.subject,
    parent_id: null,
    detail: {},
    source_id: run.id,
    facets: { subject: run.subject, may_have_queued: false, printer: PRINTER },
    created_at: '2026-10-02T09:00:00Z',
    updated_at: '2026-10-02T09:01:10Z',
    finished_at: '2026-10-02T09:01:10Z',
    ...extra,
  }
}

function withPrinterNamed(label: string): ActivityFacets {
  return {
    kinds: [
      {
        key: 'print_run',
        label: 'Print',
        facets: [{ name: 'printer', type: 'keyword', label: 'Printer', filterable: true, options: [{ value: PRINTER, label }] }],
      },
    ],
    statuses: ['succeeded'],
    principals: [],
    tools: [],
    subjects: [],
    subject_name_chars: 40,
  }
}

describe('the print renderer', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-03T00:00:00Z') })
    resetMockState()
    window.localStorage.clear()
  })
  afterEach(() => vi.useRealTimers())

  it('shows the sliced plates, the printer by name, the settings and how it was made', async () => {
    seedActivity([runRow(printedRun)])
    setActivityFacets(withPrinterNamed('Garage H2C'))
    renderPage(<ActivityDrawer id={`print_run:${printedRun.id}`} onClose={() => {}} />)
    const plate = await screen.findByRole('img', { name: 'Plate 1 of the sliced file' })
    expect(plate).toHaveAttribute('src', '/api/v1/print/library/142/plates/1/thumbnail')
    expect(await screen.findByText('Garage H2C')).toBeInTheDocument()
    expect(screen.getByText('Slice job').nextElementSibling).toHaveTextContent('#31')
    const settings = screen.getByRole('group', { name: 'Slice settings' })
    expect(within(settings).getByText('layer_height')).toBeInTheDocument()
    expect(within(settings).getByText('0.16')).toBeInTheDocument()
    expect(within(settings).getByText('nozzle_temperature')).toBeInTheDocument()
    expect(within(settings).getByText('wall_loops')).toBeInTheDocument()
    expect(within(settings).getByText('Parts, slot 1')).toBeInTheDocument()

    const lineage = screen.getByRole('list', { name: 'How it was made' })
    expect(within(lineage).getByRole('link', { name: /^Output/ })).toHaveAttribute('href', `/edit/${OUTPUT}`)
    expect(within(lineage).getByText('Slice')).toBeInTheDocument()
    expect(within(lineage).getByRole('link', { name: /^Sliced file/ })).toHaveAttribute('href', '/library?details=142')
    const print = within(lineage).getByRole('link', { name: /^Print/ })
    expect(print).toHaveAttribute('href', 'https://bambuddy.internal.nullreference.io/queue')
    expect(print).toHaveAttribute('aria-current', 'step')
  })

  it("lists the run's warnings, the slicer's among them (#10165)", async () => {
    const floating = 'It seems object part.stl has floating regions. Please re-orient the object or enable support generation.'
    const warned: PrintRun = {
      ...printedRun,
      id: 'run-warned',
      result: {
        ...printedRun.result!,
        warnings: [
          { kind: 'mixed-materials', message: 'PLA and PETG are chosen together.' },
          { kind: 'slicer', plate_id: 1, message: floating },
        ],
      },
    }
    recordMockPrintRun(warned)
    seedActivity([runRow(warned)])
    renderPage(<ActivityDrawer id="print_run:run-warned" onClose={() => {}} />)
    const warnings = await screen.findByRole('group', { name: 'Warnings' })
    expect(within(warnings).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'PLA and PETG are chosen together.',
      floating,
    ])
  })

  it('shows no warnings section for a run with none', async () => {
    const quiet: PrintRun = { ...printedRun, id: 'run-quiet', result: { ...printedRun.result!, warnings: [] } }
    recordMockPrintRun(quiet)
    seedActivity([runRow(quiet)])
    renderPage(<ActivityDrawer id="print_run:run-quiet" onClose={() => {}} />)
    await screen.findByRole('list', { name: 'How it was made' })
    expect(screen.queryByRole('group', { name: 'Warnings' })).toBeNull()
  })

  it('shows the printer id, shortened, when no facet names it', async () => {
    seedActivity([runRow(printedRun)])
    renderPage(<ActivityDrawer id={`print_run:${printedRun.id}`} onClose={() => {}} />)
    expect(await screen.findByText(PRINTER.slice(0, 8))).toBeInTheDocument()
  })

  it('shows the library file when the run has no sliced file', async () => {
    const unsliced: PrintRun = {
      ...printedRun,
      id: 'run-unsliced',
      subject: 'library:140',
      output_id: 'library:140',
      result: { ...printedRun.result!, sliced_library_file_id: null, slice_job_id: null, bambuddy_url: null },
    }
    recordMockPrintRun(unsliced)
    seedActivity([runRow(unsliced)])
    renderPage(<ActivityDrawer id="print_run:run-unsliced" onClose={() => {}} />)
    const hero = await screen.findByRole('img', { name: 'The library file' })
    expect(hero).toHaveAttribute('src', '/api/v1/print/library/140/thumbnail')
    const lineage = screen.getByRole('list', { name: 'How it was made' })
    expect(within(lineage).getByRole('link', { name: /^Library file/ })).toHaveAttribute('href', '/library?details=140')
    expect(within(lineage).queryByText('Slice')).toBeNull()
    expect(within(lineage).queryByRole('link', { name: /^Sliced file/ })).toBeNull()
    expect(within(lineage).getByText('Print').closest('[aria-current]')).toHaveAttribute('aria-current', 'step')
  })

  it('lays the facts out alone when the run has nothing to picture', async () => {
    const bare: PrintRun = { ...printedRun, id: 'run-bare', subject: '', result: null }
    recordMockPrintRun(bare)
    seedActivity([runRow(bare)])
    renderPage(<ActivityDrawer id="print_run:run-bare" onClose={() => {}} />)
    const printer = await screen.findByText('Printer')
    expect(printer.closest('dl')?.parentElement?.className ?? '').not.toContain('grid')
  })

  it('shows the sliced file and why when its plates cannot be read', async () => {
    server.use(
      http.get('/api/v1/print/library/142/plates', () =>
        HttpResponse.json({ type: 'about:blank', title: 'Bad Gateway', status: 502, detail: 'Bambuddy did not answer' }, { status: 502 }),
      ),
    )
    seedActivity([runRow(printedRun)])
    renderPage(<ActivityDrawer id={`print_run:${printedRun.id}`} onClose={() => {}} />)
    const hero = await screen.findByRole('img', { name: 'The sliced file' })
    expect(hero).toHaveAttribute('src', '/api/v1/print/library/142/thumbnail')
    expect(screen.getByText(/^Could not load the plates: /)).toBeInTheDocument()
  })

  it('reads the facets once for every printer name shown at the same time', async () => {
    setActivityFacets(withPrinterNamed('Garage H2C'))
    const read = vi.spyOn(api, 'activityFacets')
    renderPage(
      <>
        <p>
          <PrinterName id={PRINTER} />
        </p>
        <p>
          <PrinterName id={PRINTER} />
        </p>
      </>,
    )
    expect(await screen.findAllByText('Garage H2C')).toHaveLength(2)
    expect(read).toHaveBeenCalledTimes(1)
    read.mockRestore()
  })

  it('takes a printer name from the facets the page holds, with no read', async () => {
    const read = vi.spyOn(api, 'activityFacets')
    renderPage(
      <HeldFacets.Provider value={withPrinterNamed('Held H2C')}>
        <PrinterName id={PRINTER} />
      </HeldFacets.Provider>,
    )
    expect(await screen.findByText('Held H2C')).toBeInTheDocument()
    expect(read).not.toHaveBeenCalled()
    read.mockRestore()
  })

  it('shows an object setting as JSON', async () => {
    const run: PrintRun = {
      ...printedRun,
      id: 'run-object',
      result: {
        ...printedRun.result!,
        process_overrides: { wall_loops: { min: 2, max: 3 } } as unknown as Record<string, string>,
        filament_settings: null,
        part_settings: null,
      },
    }
    recordMockPrintRun(run)
    seedActivity([runRow(run)])
    renderPage(<ActivityDrawer id="print_run:run-object" onClose={() => {}} />)
    const settings = await screen.findByRole('group', { name: 'Slice settings' })
    expect(within(settings).getByText('{"min":2,"max":3}')).toBeInTheDocument()
  })

  it('folds a long list of settings behind "Show all"', async () => {
    const overrides = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`key_${n}`, String(n)]))
    const long: PrintRun = {
      ...printedRun,
      id: 'run-long',
      result: { ...printedRun.result!, process_overrides: overrides, filament_settings: null, part_settings: null },
    }
    recordMockPrintRun(long)
    seedActivity([runRow(long)])
    renderPage(<ActivityDrawer id="print_run:run-long" onClose={() => {}} />)
    const settings = await screen.findByRole('group', { name: 'Slice settings' })
    expect(within(settings).getByText('key_7')).toBeInTheDocument()
    expect(within(settings).queryByText('key_8')).toBeNull()
    await userEvent.click(within(settings).getByRole('button', { name: 'Show all 10' }))
    expect(within(settings).getByText('key_9')).toBeInTheDocument()
  })

  it('says why when the run cannot be read, and keeps the generic sections', async () => {
    seedActivity([runRow({ ...printedRun, id: 'run-gone' }, { detail: { stages: [{ name: 'Slice', status: 'failed' }] } })])
    renderPage(<ActivityDrawer id="print_run:run-gone" onClose={() => {}} />)
    expect(await screen.findByText(/^Could not load the print: /)).toBeInTheDocument()
    expect(screen.getByText('Slice')).toBeInTheDocument()
  })

  it('takes the list thumbnail from the subject', () => {
    const thumbnail = rendererFor('print_run')?.thumbnail
    expect(thumbnail?.(runRow(printedRun))).toBe(`/api/v1/outputs/${OUTPUT}/thumbnail`)
    expect(thumbnail?.(runRow(printedRun, { subject: 'library:140' }))).toBe('/api/v1/print/library/140/thumbnail')
    expect(thumbnail?.(runRow(printedRun, { subject: '' }))).toBeNull()
  })
})
