import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api/client'
import type { AutoImport, LanPrintRecord, ModelSummary } from '../../api/types'
import { addMockModel, mockModels, resetMockState } from '../../mocks/handlers'
import { LAN_NO_FILE_REFUSAL, LAN_PRINTER, LAN_SUGGESTED_FILE, NO_FILE, NO_MODEL_MATCHED, NO_SOURCE, addLanRecord, lanRecords } from '../../mocks/features/printWatch'
import { archiveImports } from '../../mocks/features/orders/pastPrints'
import { server } from '../../mocks/server'
import { selectOption } from '../../test/select'
import { renderPage } from '../../test/utils'
import { UnsortedImports } from './UnsortedImports'

// #4699 phase 2 — the print watcher's inbox on History.
describe('UnsortedImports', () => {
  beforeEach(() => resetMockState())
  afterEach(() => vi.restoreAllMocks())

  it('lists the inbox prints with the reason each is there', async () => {
    renderPage(<UnsortedImports />)
    const list = await screen.findByRole('list', { name: 'Unsorted imports' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows.map((row) => row.dataset['testid'])).toEqual(['unsorted-9105', 'unsorted-9104'])
    expect(within(rows[0]!).getByText(NO_SOURCE)).toBeInTheDocument()
    expect(within(rows[1]!).getByText(NO_MODEL_MATCHED)).toBeInTheDocument()
    expect(within(rows[1]!).getByText('Benchy')).toBeInTheDocument()
  })

  it('shows nothing while both inboxes are empty', async () => {
    server.use(
      http.get('/api/v1/print-imports/auto', () => HttpResponse.json([])),
      http.get('/api/v1/print-imports/auto/lan', () => HttpResponse.json([])),
    )
    const read = vi.spyOn(api, 'listAutoImports')
    const readLan = vi.spyOn(api, 'listLanAutoImports')
    const { container } = renderPage(<UnsortedImports />)
    await waitFor(() => expect(read).toHaveBeenCalledWith({ state: 'inbox', limit: 50 }))
    await waitFor(() => expect(readLan).toHaveBeenCalledWith({ state: 'inbox', limit: 50 }))
    await waitFor(() => expect(container.querySelector('[data-testid="unsorted-imports"]')).toBeNull())
  })

  // #6041 — the prints the watcher recorded on LAN-only printers, in a list of their own.
  it('lists the LAN-only printers’ inbox prints apart, with the printer and the job', async () => {
    renderPage(<UnsortedImports />)
    const list = await screen.findByRole('list', { name: 'Unsorted imports on LAN-only printers' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows.map((row) => row.dataset['testid'])).toEqual(['unsorted-lan-7', 'unsorted-lan-6'])
    expect(within(rows[0]!).getByText('cube')).toBeInTheDocument()
    expect(within(rows[0]!).getByText(/Garage/)).toBeInTheDocument()
    expect(within(rows[1]!).getByText(NO_FILE)).toBeInTheDocument()
    // The same button as an archive's print (#11567).
    expect(within(rows[0]!).getByRole('button', { name: 'Link cube' })).toHaveTextContent('Link…')
    // The archive list holds no LAN print.
    const archives = screen.getByRole('list', { name: 'Unsorted imports' })
    expect(within(archives).queryByTestId('unsorted-lan-7')).toBeNull()
  })

  it('shows the LAN-only printers’ prints while the archive inbox is empty', async () => {
    server.use(http.get('/api/v1/print-imports/auto', () => HttpResponse.json([])))
    renderPage(<UnsortedImports />)
    expect(await screen.findByTestId('unsorted-lan-7')).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Unsorted imports' })).toBeNull()
  })

  it('dismisses a LAN-only printer’s print, which leaves the inbox', async () => {
    const dismiss = vi.spyOn(api, 'dismissLanAutoImport')
    const { user } = renderPage(<UnsortedImports />)
    const row = await screen.findByTestId('unsorted-lan-6')
    await user.click(within(row).getByRole('button', { name: 'Dismiss vase' }))
    await waitFor(() => expect(screen.queryByTestId('unsorted-lan-6')).toBeNull())
    expect(dismiss).toHaveBeenCalledWith(6)
    expect(screen.getByTestId('unsorted-lan-7')).toBeInTheDocument()
    expect(lanRecords().find((r) => r.id === 6)?.state).toBe('dismissed')
  })

  /** Opens the dialog of a LAN-only printer's inbox print on ScadBuddy's own library, once its sources are read. */
  async function openLan(id: number, name: string) {
    const settings = api.getSettings
    vi.spyOn(api, 'getSettings').mockImplementation(async () => ({ ...(await settings()), library_backend: 'native' }))
    const { user } = renderPage(<UnsortedImports />)
    const row = await screen.findByTestId(`unsorted-lan-${id}`)
    await user.click(within(row).getByRole('button', { name: `Link ${name}` }))
    const dialog = await screen.findByRole('dialog', { name: 'Import print' })
    await within(dialog).findByRole('radiogroup', { name: 'Print of' })
    return { user, dialog }
  }

  it('opens the same dialog for a LAN-only printer’s print, with the same choices (#11567)', async () => {
    const getSources = vi.spyOn(api, 'getPrintSources')
    const { dialog } = await openLan(7, 'cube')
    expect(within(dialog).getByTestId('import-lan-print')).toHaveTextContent('cube · Garage')
    const of = within(dialog).getByRole('radiogroup', { name: 'Print of' })
    await within(of).findByRole('radio', { name: 'A file in the library' })
    expect(within(of).getAllByRole('radio').map((radio) => radio.getAttribute('aria-label'))).toEqual([
      'A model that exists',
      'A new model from the 3MF',
      'A file in the library',
    ])
    // Its one source is the file the watcher kept; neither Bambuddy nor the printer is asked.
    const source = within(dialog).getByRole('radiogroup', { name: 'Source' })
    expect(within(source).getByRole('radio', { name: 'Library file cube.gcode.3mf' })).toBeChecked()
    expect(within(dialog).queryByRole('button', { name: 'Also look on the printer' })).toBeNull()
    expect(getSources).not.toHaveBeenCalled()
  })

  it('links a LAN-only printer’s print to the library file its name suggests (#11567)', async () => {
    const link = vi.spyOn(api, 'linkLanAutoImport')
    const { user, dialog } = await openLan(7, 'cube')
    await user.click(await within(dialog).findByRole('radio', { name: 'A file in the library' }))
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    const done = await within(dialog).findByTestId('import-done')
    expect(done).toHaveTextContent(`cube is now a print of library file ${LAN_SUGGESTED_FILE.id}`)
    expect(within(done).getByRole('link', { name: 'See it in Activity' })).toHaveAttribute(
      'href',
      `/activity?kind=print_auto_import&subject=library%3A${LAN_SUGGESTED_FILE.id}&from=now-5y`,
    )
    expect(link).toHaveBeenCalledWith(7, { library_file_id: LAN_SUGGESTED_FILE.id })
    await waitFor(() => expect(screen.queryByTestId('unsorted-lan-7')).toBeNull())
    expect(lanRecords().find((r) => r.id === 7)).toMatchObject({ state: 'linked', linked_library_file_id: LAN_SUGGESTED_FILE.id })
  })

  it('asks for another file when a LAN-only print’s library file is gone (#11567)', async () => {
    server.use(
      http.post('/api/v1/print-imports/auto/lan/:id/link', () =>
        HttpResponse.json(
          {
            type: 'https://scadbuddy.dev/problems/print-imports/library-file-gone',
            title: 'Not Found',
            status: 404,
            detail: 'gone',
            replacement: { id: 1_000_000_504, filename: 'cube_new.3mf', folder_id: null },
          },
          { status: 404, headers: { 'content-type': 'application/problem+json' } },
        ),
      ),
    )
    const read = vi.spyOn(api, 'getLanPrintSources')
    const { user, dialog } = await openLan(7, 'cube')
    await user.click(await within(dialog).findByRole('radio', { name: 'A file in the library' }))
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    // The replacement is offered, never chosen, and the suggestions are read again.
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent('cube.3mf was deleted or replaced')
    expect(within(alert).getByRole('button', { name: 'Use the new copy' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled()
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('unsorted-lan-7')).toBeInTheDocument()
  })

  it('links a LAN-only printer’s print to a model, and says it is in Activity', async () => {
    const link = vi.spyOn(api, 'linkLanAutoImport')
    const { user, dialog } = await openLan(7, 'cube')
    // The job's name suggests the keychain: it is chosen.
    const suggested = await within(dialog).findByLabelText('Suggested models')
    expect(within(suggested).getByRole('button', { pressed: true })).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    const done = await within(dialog).findByTestId('import-done')
    expect(done).toHaveTextContent('cube is now a print of name-keychain')
    expect(within(done).getByRole('link', { name: 'See it in Activity' })).toHaveAttribute(
      'href',
      '/activity?kind=print_auto_import&subject=model%3Aname-keychain&from=now-5y',
    )
    expect(link).toHaveBeenCalledWith(7, { slug: 'name-keychain' })
    await waitFor(() => expect(screen.queryByTestId('unsorted-lan-7')).toBeNull())
    expect(lanRecords().find((r) => r.id === 7)).toMatchObject({ state: 'linked', matched_by: 'import' })
  })

  function addGizmo(filename: string) {
    addLanRecord({
      id: 8,
      printer_id: LAN_PRINTER.id,
      printer_name: LAN_PRINTER.name,
      subtask_name: 'gizmo',
      started_at: '2026-11-11T13:00:00Z',
      state: 'inbox',
      source: 'printer',
      library_file_id: 1_000_000_042,
      filename,
      reason: NO_MODEL_MATCHED,
      suggested: [],
    })
  }

  it('links a LAN-only printer’s print to a model from the full list when its name suggests none (#6048)', async () => {
    addGizmo('gizmo.gcode.3mf')
    const link = vi.spyOn(api, 'linkLanAutoImport')
    const models = vi.spyOn(api, 'listModels')
    const { user, dialog } = await openLan(8, 'gizmo')
    await waitFor(() => expect(models).toHaveBeenCalled())
    await models.mock.results[0]?.value
    // Nothing is suggested, so nothing is chosen and Import waits for a pick.
    expect(within(dialog).queryByLabelText('Suggested models')).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled()
    const model = mockModels()[0] as ModelSummary
    await selectOption(user, within(dialog).getByRole('combobox', { name: 'Model to link' }), model.name)
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByTestId('import-done')).toHaveTextContent(`gizmo is now a print of ${model.slug}`)
    expect(link).toHaveBeenCalledWith(8, { slug: model.slug })
    expect(lanRecords().find((r) => r.id === 8)).toMatchObject({ state: 'linked', slug: model.slug })
  })

  it('makes a new model from a LAN-only print’s kept file, unless it is sliced (#11567)', async () => {
    addGizmo('gizmo.3mf')
    const { user, dialog } = await openLan(8, 'gizmo')
    await user.click(within(dialog).getByRole('radio', { name: 'A new model from the 3MF' }))
    expect(within(dialog).getByRole('textbox', { name: 'Name' })).toHaveValue('gizmo')
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByTestId('import-done')).toHaveTextContent(
      'gizmo is now a print of gizmo, a new model made from its 3MF.',
    )
  })

  it('says why a sliced kept file makes no new model (#11567)', async () => {
    const { user, dialog } = await openLan(7, 'cube')
    await user.click(within(dialog).getByRole('radio', { name: 'A new model from the 3MF' }))
    expect(within(dialog).getByText(/cube\.gcode\.3mf is a sliced file/)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled()
  })

  it('links a LAN-only print with no kept file to a model, but makes no new one from it (#11637)', async () => {
    const link = vi.spyOn(api, 'linkLanAutoImport')
    const { user, dialog } = await openLan(6, 'vase')
    expect(within(dialog).getByText(NO_FILE)).toBeInTheDocument()
    expect(within(dialog).getByRole('radio', { name: "On the printer's storage" })).toBeDisabled()
    expect(within(dialog).getByText('You can still link this print to a model or a library file.')).toBeInTheDocument()
    await user.click(within(dialog).getByRole('radio', { name: 'A new model from the 3MF' }))
    expect(within(dialog).getByText(LAN_NO_FILE_REFUSAL)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled()
    await user.click(within(dialog).getByRole('radio', { name: 'A model that exists' }))
    const model = mockModels()[0] as ModelSummary
    await selectOption(user, within(dialog).getByRole('combobox', { name: 'Model to link' }), model.name)
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByTestId('import-done')).toHaveTextContent(`vase is now a print of ${model.slug}`)
    expect(link).toHaveBeenCalledWith(6, { slug: model.slug })
  })

  it('links a LAN-only print with no kept file to a library file (#11637)', async () => {
    addLanRecord({
      id: 9,
      printer_id: LAN_PRINTER.id,
      printer_name: LAN_PRINTER.name,
      // The job's name `LAN_SUGGESTED_FILE` is suggested for.
      subtask_name: 'cube',
      started_at: '2026-11-11T14:00:00Z',
      state: 'inbox',
      source: null,
      reason: NO_FILE,
      suggested: [],
    })
    const link = vi.spyOn(api, 'linkLanAutoImport')
    const { user, dialog } = await openLan(9, 'cube')
    await user.click(await within(dialog).findByRole('radio', { name: 'A file in the library' }))
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Import' })).toBeEnabled())
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByTestId('import-done')).toHaveTextContent(`library file ${LAN_SUGGESTED_FILE.id}`)
    expect(link).toHaveBeenCalledWith(9, { library_file_id: LAN_SUGGESTED_FILE.id })
  })

  it('reads the next page of LAN-only printers’ prints by the record id', async () => {
    const page = (from: number, count: number): LanPrintRecord[] =>
      Array.from({ length: count }, (_, i) => ({
        id: from - i,
        printer_id: LAN_PRINTER.id,
        printer_name: LAN_PRINTER.name,
        subtask_name: `Job ${from - i}`,
        started_at: '2026-11-11T12:00:00Z',
        state: 'inbox' as const,
        reason: 'r',
        suggested: [],
      }))
    const asked: (string | null)[] = []
    server.use(
      http.get('/api/v1/print-imports/auto', () => HttpResponse.json([])),
      http.get('/api/v1/print-imports/auto/lan', ({ request }) => {
        const query = new URL(request.url).searchParams
        asked.push(query.get('before'))
        const limit = Number(query.get('limit'))
        return HttpResponse.json(query.get('before') === null ? page(500, limit) : page(100, 1))
      }),
    )
    const { user } = renderPage(<UnsortedImports />)
    const list = await screen.findByRole('list', { name: 'Unsorted imports on LAN-only printers' })
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(50))
    await user.click(screen.getByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(51))
    expect(asked).toEqual([null, '451'])
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
  })

  it('dismisses a print, which leaves the inbox', async () => {
    const dismiss = vi.spyOn(api, 'dismissAutoImport')
    const { user } = renderPage(<UnsortedImports />)
    const row = await screen.findByTestId('unsorted-9105')
    await user.click(within(row).getByRole('button', { name: 'Dismiss Vase' }))
    await waitFor(() => expect(screen.queryByTestId('unsorted-9105')).toBeNull())
    expect(dismiss).toHaveBeenCalledWith(9105)
    expect(screen.getByTestId('unsorted-9104')).toBeInTheDocument()
    expect((await api.listAutoImports({ state: 'dismissed' })).map((r) => r.archive_id)).toEqual([9105])
  })

  it('says why a dismiss was refused, and keeps the print', async () => {
    server.use(
      http.post('/api/v1/print-imports/auto/:id/dismiss', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Conflict', status: 409, detail: 'archive 9105 is a print of model:vase, not in Unsorted imports' },
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        ),
      ),
    )
    const { user } = renderPage(<UnsortedImports />)
    const row = await screen.findByTestId('unsorted-9105')
    await user.click(within(row).getByRole('button', { name: 'Dismiss Vase' }))
    expect(await within(row).findByRole('alert')).toHaveTextContent('not in Unsorted imports')
    expect(screen.getByTestId('unsorted-9105')).toBeInTheDocument()
  })

  it('links a print through Import print, its recorded source chosen, and it leaves the inbox', async () => {
    const base = mockModels()[0] as ModelSummary
    addMockModel({ ...base, slug: 'benchy', name: 'Benchy' })
    const onImported = vi.fn()
    const { user } = renderPage(<UnsortedImports onImported={onImported} />)
    const row = await screen.findByTestId('unsorted-9104')
    await user.click(within(row).getByRole('button', { name: 'Link Benchy' }))
    const dialog = await screen.findByRole('dialog', { name: 'Import print' })
    expect(within(dialog).getByTestId('import-archive')).toHaveTextContent('Benchy')
    const sources = await within(dialog).findByRole('radiogroup', { name: 'Source' })
    // Three sources can be used, so none is preselected; the watcher's own is chosen.
    expect(within(sources).getByRole('radio', { name: /slicer project/ })).toBeChecked()
    expect(within(sources).getByRole('radio', { name: /The archive's file/ })).not.toBeChecked()
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByTestId('import-done')).toHaveTextContent('benchy')
    expect(onImported).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByTestId('unsorted-9104')).toBeNull())
  })

  it('falls back to the preselected source when the recorded one is not listed (review of #6028)', async () => {
    // A printer file with no kept library file: the dialog never reads the printer for it.
    server.use(
      http.get('/api/v1/print-imports/auto', () =>
        HttpResponse.json([
          { archive_id: 9105, print_name: 'Vase', state: 'inbox', source: 'printer', library_file_id: null, reason: 'r', suggested: [] },
        ] satisfies AutoImport[]),
      ),
    )
    const read = vi.spyOn(api, 'getPrintSources')
    const { user } = renderPage(<UnsortedImports />)
    const row = await screen.findByTestId('unsorted-9105')
    await user.click(within(row).getByRole('button', { name: 'Link Vase' }))
    const dialog = await screen.findByRole('dialog', { name: 'Import print' })
    const sources = await within(dialog).findByRole('radiogroup', { name: 'Source' })
    // The only usable source is preselected, as without a recorded one.
    expect(within(sources).getByRole('radio', { name: /The archive's file/ })).toBeChecked()
    expect(read).toHaveBeenLastCalledWith(9105, { printer: false })
  })

  it('reads the next page with Show more while a page was full', async () => {
    const page = (from: number, count: number): AutoImport[] =>
      Array.from({ length: count }, (_, i) => ({
        archive_id: from - i,
        print_name: `Job ${from - i}`,
        state: 'inbox' as const,
        reason: 'r',
        suggested: [],
      }))
    const asked: (string | null)[] = []
    server.use(
      http.get('/api/v1/print-imports/auto', ({ request }) => {
        const query = new URL(request.url).searchParams
        asked.push(query.get('before'))
        const limit = Number(query.get('limit'))
        return HttpResponse.json(query.get('before') === null ? page(2000, limit) : page(1000, 2))
      }),
    )
    const { user } = renderPage(<UnsortedImports />)
    const list = await screen.findByRole('list', { name: 'Unsorted imports' })
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(50))
    await user.click(screen.getByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(52))
    expect(asked).toEqual([null, '1951'])
    expect(within(list).getByTestId('unsorted-999')).toBeInTheDocument()
    // A short page is the last one.
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
  })

  it('reads the first page again once every shown print is dismissed, so older ones still show (review of #6028)', async () => {
    // 52 inbox prints, served as the route does: newest first, dismissed ones left out.
    const inbox = new Map<number, AutoImport>(
      Array.from({ length: 52 }, (_, i) => {
        const id = 3000 - i
        return [id, { archive_id: id, print_name: `Job ${id}`, state: 'inbox' as const, reason: 'r', suggested: [] }]
      }),
    )
    server.use(
      http.get('/api/v1/print-imports/auto', ({ request }) => {
        const query = new URL(request.url).searchParams
        const before = Number(query.get('before') ?? Infinity)
        const limit = Number(query.get('limit'))
        const rows = [...inbox.values()].filter((r) => r.state === 'inbox' && r.archive_id < before)
        return HttpResponse.json(rows.slice(0, limit))
      }),
      http.post('/api/v1/print-imports/auto/:id/dismiss', ({ params }) => {
        const row = inbox.get(Number(params['id']))!
        const dismissed = { ...row, state: 'dismissed' as const }
        inbox.set(row.archive_id, dismissed)
        return HttpResponse.json(dismissed)
      }),
    )
    const { user } = renderPage(<UnsortedImports />)
    const list = await screen.findByRole('list', { name: 'Unsorted imports' })
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(50))
    for (let id = 3000; id > 2950; id--) {
      await user.click(within(screen.getByTestId(`unsorted-${id}`)).getByRole('button', { name: `Dismiss Job ${id}` }))
      await waitFor(() => expect(screen.queryByTestId(`unsorted-${id}`)).toBeNull())
    }
    expect(await screen.findByTestId('unsorted-2950')).toBeInTheDocument()
    expect(screen.getByTestId('unsorted-2949')).toBeInTheDocument()
  }, 60_000)

  it('reads the first page again when the last shown prints are dismissed at once (#6029)', async () => {
    const job = (id: number): AutoImport => ({ archive_id: id, print_name: `Job ${id}`, state: 'inbox', reason: 'r', suggested: [] })
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let reads = 0
    server.use(
      http.get('/api/v1/print-imports/auto', () => {
        reads += 1
        // The second read finds an older print the first page did not hold.
        return HttpResponse.json(reads === 1 ? [job(8003), job(8002)] : [job(8001)])
      }),
      http.post('/api/v1/print-imports/auto/:id/dismiss', async ({ params }) => {
        await held
        return HttpResponse.json({ ...job(Number(params['id'])), state: 'dismissed' })
      }),
    )
    const { user } = renderPage(<UnsortedImports />)
    await screen.findByTestId('unsorted-8003')
    // Both dismisses start before either answers.
    await user.click(screen.getByRole('button', { name: 'Dismiss Job 8003' }))
    await user.click(screen.getByRole('button', { name: 'Dismiss Job 8002' }))
    release()
    expect(await screen.findByTestId('unsorted-8001')).toBeInTheDocument()
    expect(reads).toBe(2)
  })

  it('keeps an inbox print on its own print, with no way back to the archive picker', async () => {
    const { user } = renderPage(<UnsortedImports />)
    const row = await screen.findByTestId('unsorted-9105')
    await user.click(within(row).getByRole('button', { name: 'Link Vase' }))
    const dialog = await screen.findByRole('dialog', { name: 'Import print' })
    await within(dialog).findByRole('radiogroup', { name: 'Source' })
    expect(within(dialog).queryByRole('button', { name: 'Choose another print' })).toBeNull()
  })

  it('lists no dismissed print that a link names since, as the route does', async () => {
    await api.dismissAutoImport(9105)
    archiveImports.set(9105, 'vase')
    expect(await api.listAutoImports({ state: 'dismissed' })).toEqual([])
  })
})
