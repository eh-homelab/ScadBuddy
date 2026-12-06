import { screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Activity } from '../../../api/types'
import { api } from '../../../api/client'
import { seedActivity, setActivityFacets } from '../../../mocks/features/activity'
import { resetMockState } from '../../../mocks/handlers'
import { renderPage } from '../../../test/utils'
import { ActivityDrawer } from '../ActivityDrawer'

const PRINTER = '00000000-0000-4000-8000-0000000000b1'

function importRow(id: string, extra: Partial<Activity> = {}): Activity {
  return {
    id,
    kind: 'print_auto_import',
    status: 'succeeded',
    title: 'Imported print keychain onto name-keychain',
    principal: null,
    session: null,
    via_tool: null,
    subject: 'model:name-keychain',
    parent_id: null,
    detail: { archive_id: 35, bambuddy_printer_id: 1, filename: 'keychain.3mf', reason: null, suggested: [] },
    facets: { state: 'linked', source: 'archive', matched_by: 'job_name' },
    created_at: '2026-10-02T08:00:00Z',
    updated_at: '2026-10-02T08:00:00Z',
    finished_at: '2026-10-02T08:00:00Z',
    ...extra,
  }
}

describe('the imported-print renderer', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-03T00:00:00Z') })
    resetMockState()
    window.localStorage.clear()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('shows the archive’s plate, the file, how it matched, and the model it went onto', async () => {
    seedActivity([importRow('print_auto_import:35')])
    renderPage(<ActivityDrawer id="print_auto_import:35" onClose={() => {}} />)
    const plate = await screen.findByRole('img', { name: 'The print' })
    expect(plate).toHaveAttribute('src', '/api/v1/prints/35/plates/1/thumbnail')
    expect(screen.getByText('keychain.3mf')).toBeInTheDocument()
    expect(screen.getByText('Linked')).toBeInTheDocument()
    expect(screen.getByText('Bambuddy archive')).toBeInTheDocument()
    expect(screen.getByText('The job’s name')).toBeInTheDocument()
    const lineage = screen.getByRole('list', { name: 'How it was made' })
    const archive = within(lineage).getByRole('link', { name: /^Print/ })
    expect(archive).toHaveAttribute('href', '/history/35')
    expect(archive).toHaveAttribute('aria-current', 'step')
    expect(within(lineage).getByRole('link', { name: /^Model/ })).toHaveAttribute('href', '/m/name-keychain')
  })

  it('names why an unsorted import matched nothing, and the models it suggests', async () => {
    seedActivity([
      importRow('print_auto_import:35', {
        subject: '',
        detail: { archive_id: 35, filename: 'keychain.3mf', reason: 'No model has this job’s name', suggested: ['name-keychain'] },
        facets: { state: 'inbox', source: 'none', matched_by: 'none' },
      }),
    ])
    renderPage(<ActivityDrawer id="print_auto_import:35" onClose={() => {}} />)
    expect(await screen.findByText('No model has this job’s name')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'name-keychain' })).toHaveAttribute('href', '/m/name-keychain')
    expect(screen.getByText('Unsorted imports')).toBeInTheDocument()
    const lineage = await screen.findByRole('list', { name: 'How it was made' })
    expect(within(lineage).queryByRole('link', { name: /^Model/ })).toBeNull()
  })

  it('shows only the file name and the printer for a LAN-only printer’s print', async () => {
    const getPrint = vi.spyOn(api, 'getPrint')
    setActivityFacets({
      kinds: [
        {
          key: 'print_run',
          label: 'Print',
          facets: [{ name: 'printer', type: 'keyword', label: 'Printer', filterable: true, options: [{ value: PRINTER, label: 'Garage H2C' }] }],
        },
      ],
      statuses: [],
      principals: [],
      tools: [],
      subjects: [],
      subject_name_chars: 40,
    })
    seedActivity([
      importRow('print_auto_import:lan:7', {
        detail: { lan_import_id: 7, printer: PRINTER, filename: 'plate.gcode.3mf', reason: null, suggested: [] },
      }),
    ])
    renderPage(<ActivityDrawer id="print_auto_import:lan:7" onClose={() => {}} />)
    expect(await screen.findByText('Garage H2C')).toBeInTheDocument()
    expect(screen.getByText('plate.gcode.3mf')).toBeInTheDocument()
    expect(screen.queryByText('Bambuddy archive')).toBeNull()
    expect(screen.queryByRole('list', { name: 'How it was made' })).toBeNull()
    expect(getPrint).not.toHaveBeenCalled()
  })

  it('says why when the archive cannot be read, and keeps the facts', async () => {
    seedActivity([importRow('print_auto_import:999', { detail: { archive_id: 999, filename: 'gone.3mf', suggested: [] } })])
    renderPage(<ActivityDrawer id="print_auto_import:999" onClose={() => {}} />)
    expect(await screen.findByText(/^Could not load the print: /)).toBeInTheDocument()
    expect(screen.getByText('gone.3mf')).toBeInTheDocument()
  })
})
