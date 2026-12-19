import { act, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HttpResponse, http } from 'msw'
import { ApiError, api, printRunPoll } from '../../api/client'
import type { ArchiveOutcome, ImportedPrint, ModelSummary } from '../../api/types'
import { setLibrarySearchServed } from '../../mocks/features/librarySearch'
import { addMockModel, mockModels, resetMockState } from '../../mocks/handlers'
import { archiveImports } from '../../mocks/features/orders/pastPrints'
import { server } from '../../mocks/server'
import { selectOption } from '../../test/select'
import { renderPage } from '../../test/utils'
import { ImportPrintDialog } from './ImportPrintDialog'

function benchyModel(): void {
  const base = mockModels()[0] as ModelSummary
  addMockModel({ ...base, slug: 'benchy', name: 'Benchy' })
}

async function openArchive(id: number) {
  const onImported = vi.fn()
  const view = renderPage(<ImportPrintDialog open onOpenChange={() => {}} onImported={onImported} />)
  const dialog = screen.getByRole('dialog', { name: 'Import print' })
  await view.user.click(await within(dialog).findByTestId(`past-${id}`))
  return { ...view, dialog, onImported }
}

// #4698 — "Import print": an archive ScadBuddy did not print, linked to a model.
describe('ImportPrintDialog', () => {
  beforeEach(() => resetMockState())
  afterEach(() => vi.restoreAllMocks())

  it('lists only the archives no print link names', async () => {
    renderPage(<ImportPrintDialog open onOpenChange={() => {}} />)
    const list = await screen.findByRole('list', { name: 'Past prints' })
    await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(2))
    expect(within(list).getByTestId('past-9104')).toHaveTextContent('Benchy')
    expect(within(list).getByTestId('past-9105')).toHaveTextContent('Vase')
  })

  it('chooses the only usable source, and says why the others cannot be used', async () => {
    const { dialog } = await openArchive(9105)
    const sources = await within(dialog).findByRole('radiogroup', { name: 'Source' })
    expect(within(sources).getByRole('radio', { name: /The archive's file/ })).toBeChecked()
    expect(within(sources).getByRole('radio', { name: /slicer project/ })).toBeDisabled()
    expect(within(dialog).getByText('No slicer project is attached to this archive')).toBeInTheDocument()
  })

  it('asks the printer only when told to', async () => {
    const read = vi.spyOn(api, 'getPrintSources')
    const { dialog, user } = await openArchive(9105)
    await within(dialog).findByRole('radiogroup', { name: 'Source' })
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenLastCalledWith(9105, { printer: false })
    await user.click(within(dialog).getByRole('button', { name: 'Also look on the printer' }))
    expect(await within(dialog).findByRole('radio', { name: /On the printer's storage/ })).toBeEnabled()
    expect(read).toHaveBeenLastCalledWith(9105, { printer: true })
  })

  it('links the print to a suggested model', async () => {
    benchyModel()
    const imported = vi.spyOn(api, 'importPrint')
    const { dialog, user, onImported } = await openArchive(9104)
    const sources = await within(dialog).findByRole('radiogroup', { name: 'Source' })
    // Three usable sources: nothing is chosen for the person.
    expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled()
    await user.click(within(sources).getByRole('radio', { name: /Library file benchy\.3mf/ }))
    expect(within(dialog).getByRole('button', { name: 'Benchy' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByTestId('import-done')).toHaveTextContent('The print is now a print of benchy.')
    expect(imported).toHaveBeenCalledWith(9104, { source: { kind: 'library', library_file_id: 501, path: null }, slug: 'benchy' })
    expect(onImported).toHaveBeenCalledWith(expect.objectContaining({ archive_id: 9104, slug: 'benchy', created_model: false }))
    expect(archiveImports.get(9104)).toBe('benchy')
    // It is a print of the model now: the model's Prints tab lists it.
    const page = await api.listPrints({ slug: 'benchy' })
    expect(page.items.map((p) => p.archive_id)).toEqual([9104])
  })

  it('links the print to a model chosen from the list', async () => {
    const { dialog, user } = await openArchive(9105)
    await within(dialog).findByRole('radiogroup', { name: 'Source' })
    await selectOption(user, within(dialog).getByRole('combobox', { name: 'Model to link' }), 'Name Keychain')
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByTestId('import-done')).toHaveTextContent('name-keychain')
  })

  it('makes a new model from the slicer project, never from a sliced file', async () => {
    const { dialog, user } = await openArchive(9104)
    const sources = await within(dialog).findByRole('radiogroup', { name: 'Source' })
    await user.click(within(sources).getByRole('radio', { name: /The archive's file/ }))
    await user.click(within(dialog).getByRole('radio', { name: 'A new model from the 3MF' }))
    expect(within(dialog).getByText(/A sliced file has no meshes/)).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled()
    await user.click(within(sources).getByRole('radio', { name: /slicer project/ }))
    await user.clear(within(dialog).getByLabelText('Name'))
    await user.type(within(dialog).getByLabelText('Name'), 'Benchy hull')
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByTestId('import-done')).toHaveTextContent('benchy-hull, a new model made from its 3MF')
    expect(mockModels().some((m) => m.slug === 'benchy-hull')).toBe(true)
  })

  it('shows the refusal the route answers', async () => {
    benchyModel()
    const { dialog, user } = await openArchive(9104)
    const sources = await within(dialog).findByRole('radiogroup', { name: 'Source' })
    await user.click(within(sources).getByRole('radio', { name: /The archive's file/ }))
    // Another tab imported it onto another model meanwhile.
    archiveImports.set(9104, 'name-keychain')
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('a print of another subject already')
  })

  it('keeps the source chosen for the person once the printer is listed too', async () => {
    const { dialog, user } = await openArchive(9105)
    const sources = await within(dialog).findByRole('radiogroup', { name: 'Source' })
    expect(within(sources).getByRole('radio', { name: /The archive's file/ })).toBeChecked()
    await user.click(within(dialog).getByRole('button', { name: 'Also look on the printer' }))
    expect(await within(dialog).findByRole('radio', { name: /On the printer's storage/ })).toBeEnabled()
    expect(within(sources).getByRole('radio', { name: /The archive's file/ })).toBeChecked()
  })

  it('asks the printer again after its read failed', async () => {
    const real = api.getPrintSources.bind(api)
    const read = vi.spyOn(api, 'getPrintSources')
    read.mockImplementation((id, query) =>
      query?.printer && read.mock.calls.filter(([, q]) => q?.printer).length === 1
        ? Promise.reject(new Error('the printer did not answer'))
        : real(id, query),
    )
    const { dialog, user } = await openArchive(9105)
    await within(dialog).findByRole('radiogroup', { name: 'Source' })
    await user.click(within(dialog).getByRole('button', { name: 'Also look on the printer' }))
    expect(await within(dialog).findByText(/Could not ask the printer/)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Ask the printer again' }))
    expect(await within(dialog).findByRole('radio', { name: /On the printer's storage/ })).toBeEnabled()
  })

  it('opens on the picker again when an import ends after the dialog closed', async () => {
    let finish: (imported: ImportedPrint) => void = () => {}
    vi.spyOn(api, 'importPrint').mockImplementation(
      () =>
        new Promise<ImportedPrint>((resolve) => {
          finish = resolve
        }),
    )
    const onImported = vi.fn()
    function Harness() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Reopen
          </button>
          <ImportPrintDialog open={open} onOpenChange={setOpen} onImported={onImported} />
        </>
      )
    }
    const { user } = renderPage(<Harness />)
    const dialog = screen.getByRole('dialog', { name: 'Import print' })
    await user.click(await within(dialog).findByTestId('past-9105'))
    await within(dialog).findByRole('radiogroup', { name: 'Source' })
    await selectOption(user, within(dialog).getByRole('combobox', { name: 'Model to link' }), 'Name Keychain')
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    finish({ archive_id: 9105, slug: 'name-keychain', print_url: '/api/v1/prints/9105', created_model: false } as ImportedPrint)
    await waitFor(() => expect(onImported).toHaveBeenCalled())
    await user.click(screen.getByRole('button', { name: 'Reopen' }))

    const again = await screen.findByRole('dialog', { name: 'Import print' })
    expect(await within(again).findByRole('list', { name: 'Past prints' })).toBeInTheDocument()
    expect(within(again).queryByTestId('import-done')).not.toBeInTheDocument()
  })

  it('reads more archives while every listed one is a ScadBuddy print (#5992)', async () => {
    const archive = (id: number, linked: boolean): ArchiveOutcome =>
      ({ id, print_name: `Print ${id}`, status: 'completed', created_at: '2026-11-01T00:00:00Z', scadbuddy_print: linked }) as ArchiveOutcome
    const asked: number[] = []
    server.use(
      http.get('/api/v1/farm/archives', ({ request }) => {
        const limit = Number(new URL(request.url).searchParams.get('limit'))
        asked.push(limit)
        const linked = Array.from({ length: 50 }, (_, i) => archive(1000 + i, true))
        return HttpResponse.json(limit <= 50 ? linked : [...linked, archive(2000, false)])
      }),
    )
    renderPage(<ImportPrintDialog open onOpenChange={() => {}} />)
    const list = await screen.findByRole('list', { name: 'Past prints' })
    expect(await within(list).findByTestId('past-2000')).toHaveTextContent('Print 2000')
    expect(asked).toEqual([50, 100])
  })

  it("stops reading at the route's most, 200 archives, when all are ScadBuddy prints (#5994)", async () => {
    const asked: number[] = []
    server.use(
      http.get('/api/v1/farm/archives', ({ request }) => {
        const limit = Number(new URL(request.url).searchParams.get('limit'))
        asked.push(limit)
        return HttpResponse.json(
          Array.from({ length: limit }, (_, i) => ({ id: 1000 + i, print_name: `Print ${i}`, status: 'completed', scadbuddy_print: true }) as ArchiveOutcome),
        )
      }),
    )
    const real = api.listFarmArchives.bind(api)
    const reads: Promise<ArchiveOutcome[]>[] = []
    vi.spyOn(api, 'listFarmArchives').mockImplementation((...args) => {
      const read = real(...args)
      reads.push(read)
      return read
    })
    renderPage(<ImportPrintDialog open onOpenChange={() => {}} />)
    await waitFor(() => expect(asked).toEqual([50, 100, 150, 200]))
    // Once the 200-archive answer is in and React has run its effects, a fifth read
    // would have started already: no timer decides it (#5999).
    await act(async () => {
      await reads[3]
    })
    expect(asked).toEqual([50, 100, 150, 200])
    expect(reads).toHaveLength(4)
  })

  describe('onto a library file (#6394)', () => {
    function nativeLibrary(): void {
      const real = api.getSettings.bind(api)
      vi.spyOn(api, 'getSettings').mockImplementation(async () => ({ ...(await real()), library_backend: 'native' }))
    }

    it('offers a library file only on ScadBuddy\'s own library', async () => {
      const { dialog } = await openArchive(9104)
      await within(dialog).findByRole('radiogroup', { name: 'Source' })
      expect(within(dialog).getByRole('radio', { name: 'A model that exists' })).toBeInTheDocument()
      expect(within(dialog).queryByRole('radio', { name: 'A file in the library' })).not.toBeInTheDocument()
    })

    it('links the print to the file the job name suggests', async () => {
      nativeLibrary()
      const imported = vi.spyOn(api, 'importPrint')
      const { dialog, user, onImported } = await openArchive(9104)
      const sources = await within(dialog).findByRole('radiogroup', { name: 'Source' })
      await user.click(within(sources).getByRole('radio', { name: /The archive's file/ }))
      await user.click(await within(dialog).findByRole('radio', { name: 'A file in the library' }))
      // The file the job name suggests is chosen already.
      expect(within(dialog).getByTestId('library-picker-chosen')).toHaveTextContent('benchy_hull.3mf')
      await user.click(within(dialog).getByRole('button', { name: 'Import' }))
      const done = await within(dialog).findByTestId('import-done')
      expect(done).toHaveTextContent('The print is now a print of library file 1000000501.')
      expect(within(done).getByRole('link', { name: 'library file 1000000501' })).toHaveAttribute('href', '/library?file=1000000501')
      expect(imported).toHaveBeenCalledWith(9104, {
        source: { kind: 'archive', library_file_id: null, path: null },
        library_file_id: 1_000_000_501,
      })
      expect(onImported).toHaveBeenCalledWith(expect.objectContaining({ subject: 'library:1000000501', slug: null }))
    })

    it('finds another file by name, and offers only ScadBuddy\'s own files, never a per-print copy', async () => {
      nativeLibrary()
      // The name-only search, where core does not serve the ranked one.
      setLibrarySearchServed(false)
      server.use(
        http.get('/api/v1/print/library/search', () =>
          HttpResponse.json({
            query: 'vase',
            all: true,
            total: 2,
            hidden: 0,
            files: [
              { id: 77, filename: 'vase_bambuddy.3mf', file_type: '3mf', has_thumbnail: false, is_external: false, print_count: 0 },
              { id: 1_000_000_502, filename: 'vase_spiral.3mf', file_type: '3mf', has_thumbnail: false, is_external: false, print_count: 0 },
              { id: 1_000_000_503, filename: 'vase_spiral_copy.3mf', file_type: '3mf', has_thumbnail: false, is_external: false, print_count: 0, per_print: true },
            ],
          }),
        ),
      )
      const imported = vi.spyOn(api, 'importPrint')
      const { dialog, user } = await openArchive(9105)
      await within(dialog).findByRole('radiogroup', { name: 'Source' })
      await user.click(await within(dialog).findByRole('radio', { name: 'A file in the library' }))
      expect(within(dialog).getByText(/No file name matches the job/)).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled()
      await user.type(within(dialog).getByLabelText('Library file'), 'vase')
      const found = await within(dialog).findByRole('group', { name: 'Best matches' })
      expect(within(found).queryByRole('option', { name: 'vase_bambuddy.3mf' })).not.toBeInTheDocument()
      expect(within(found).queryByRole('option', { name: 'vase_spiral_copy.3mf' })).not.toBeInTheDocument()
      await user.click(within(found).getByRole('option', { name: 'vase_spiral.3mf' }))
      await user.click(within(dialog).getByRole('button', { name: 'Import' }))
      expect(await within(dialog).findByTestId('import-done')).toHaveTextContent('library file 1000000502')
      expect(imported).toHaveBeenCalledWith(9105, expect.objectContaining({ library_file_id: 1_000_000_502 }))
    })

    it("shows the route's refusal of a run's per-print copy", async () => {
      nativeLibrary()
      const refusal = 'library file 1000000501 is a per-print copy a print run made, which ScadBuddy\'s sweep trashes: import onto the file it was copied from'
      server.use(
        http.post('/api/v1/print-imports/9104', () =>
          HttpResponse.json({ type: 'about:blank', title: 'Unprocessable Content', status: 422, detail: refusal }, { status: 422 }),
        ),
      )
      const { dialog, user } = await openArchive(9104)
      const sources = await within(dialog).findByRole('radiogroup', { name: 'Source' })
      await user.click(within(sources).getByRole('radio', { name: /The archive's file/ }))
      await user.click(await within(dialog).findByRole('radio', { name: 'A file in the library' }))
      await user.click(within(dialog).getByRole('button', { name: 'Import' }))
      expect(await within(dialog).findByRole('alert')).toHaveTextContent('is a per-print copy')
      expect(within(dialog).queryByTestId('import-done')).not.toBeInTheDocument()
    })

    // #7335 — a file trashed and added again while the dialog was open.
    const GONE = 'https://scadbuddy.dev/problems/print-imports/library-file-gone'
    const gone = (replacement: { id: number; filename: string; folder_id: number | null } | null) =>
      http.post('/api/v1/print-imports/9104', async ({ request }) => {
        const body = (await request.clone().json()) as { library_file_id?: number }
        if (body.library_file_id !== 1_000_000_501) return
        return HttpResponse.json(
          {
            type: GONE,
            title: 'Not Found',
            status: 404,
            detail: "library file 1000000501 was deleted or replaced in ScadBuddy's library: choose the file again",
            file_id: 1_000_000_501,
            replacement,
          },
          { status: 404 },
        )
      })

    async function chooseLibraryFile() {
      const view = await openArchive(9104)
      const sources = await within(view.dialog).findByRole('radiogroup', { name: 'Source' })
      await view.user.click(within(sources).getByRole('radio', { name: /The archive's file/ }))
      await view.user.click(await within(view.dialog).findByRole('radio', { name: 'A file in the library' }))
      return view
    }

    it('offers the copy that took a replaced file\'s place, and imports onto it', async () => {
      nativeLibrary()
      server.use(gone({ id: 1_000_000_502, filename: 'benchy_hull.3mf', folder_id: null }))
      const imported = vi.spyOn(api, 'importPrint')
      const { dialog, user } = await chooseLibraryFile()
      await user.click(within(dialog).getByRole('button', { name: 'Import' }))

      const alert = await within(dialog).findByRole('alert')
      expect(alert).toHaveTextContent('benchy_hull.3mf was deleted or replaced')
      expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled()
      expect(within(dialog).queryByRole('group', { name: 'Suggested' })).not.toBeInTheDocument()

      await user.click(within(alert).getByRole('button', { name: 'Use the new copy' }))
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
      await user.click(within(dialog).getByRole('button', { name: 'Import' }))
      expect(await within(dialog).findByTestId('import-done')).toHaveTextContent('library file 1000000502')
      expect(imported).toHaveBeenLastCalledWith(9104, expect.objectContaining({ library_file_id: 1_000_000_502 }))
    })

    it('never falls back to another file on its own, and reads the suggestions again', async () => {
      nativeLibrary()
      server.use(gone(null))
      const { dialog, user } = await chooseLibraryFile()
      const read = vi.spyOn(api, 'getPrintSources')
      await user.click(within(dialog).getByRole('button', { name: 'Import' }))

      const alert = await within(dialog).findByRole('alert')
      expect(within(alert).queryByRole('button', { name: 'Use the new copy' })).not.toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled()
      // Never the printer: that read reaches it.
      await waitFor(() => expect(read).toHaveBeenCalledWith(9104))
    })

    const goneProblem = (replacement: { id: number; filename: string; folder_id: number | null } | null) =>
      new ApiError({ type: GONE, title: 'Not Found', status: 404, detail: 'library file 1000000501 was deleted or replaced', replacement })

    it('finds a chosen file gone when the window gets focus back, and offers its replacement', async () => {
      nativeLibrary()
      const { dialog, user } = await chooseLibraryFile()
      vi.spyOn(api, 'checkImportTarget').mockRejectedValue(goneProblem({ id: 1_000_000_502, filename: 'benchy_hull.3mf', folder_id: null }))
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      const alert = await within(dialog).findByRole('alert')
      expect(alert).toHaveTextContent('benchy_hull.3mf was deleted or replaced')
      expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled()
      await user.click(within(alert).getByRole('button', { name: 'Use the new copy' }))
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Import' })).toBeEnabled()
    })

    it('finds a chosen file gone on focus with no replacement to offer', async () => {
      nativeLibrary()
      const { dialog } = await chooseLibraryFile()
      vi.spyOn(api, 'checkImportTarget').mockRejectedValue(goneProblem(null))
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      const alert = await within(dialog).findByRole('alert')
      expect(within(alert).queryByRole('button', { name: 'Use the new copy' })).not.toBeInTheDocument()
    })

    it('does not count a 404 of another kind as a gone file', async () => {
      nativeLibrary()
      const { dialog } = await chooseLibraryFile()
      const check = vi.spyOn(api, 'checkImportTarget').mockRejectedValue(new ApiError(404, 'Not Found'))
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      await waitFor(() => expect(check).toHaveBeenCalledWith(1_000_000_501))
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
    })

    it('drops the reply of an older read of the suggestions when a newer one was asked for', async () => {
      nativeLibrary()
      const { dialog, user } = await chooseLibraryFile()
      const replies: ((files: { id: number; filename: string; folder_id: number | null }[]) => void)[] = []
      let asked = 0
      const real = api.getPrintSources.bind(api)
      vi.spyOn(api, 'getPrintSources').mockImplementation((...args) => {
        const at = asked++
        return new Promise((resolve) => {
          void real(...args).then((sources) => {
            replies[at] = (files) => resolve({ ...sources, suggested_library_files: files })
          })
        })
      })
      const check = vi.spyOn(api, 'checkImportTarget')
      check.mockRejectedValue(goneProblem({ id: 1_000_000_502, filename: 'benchy_hull.3mf', folder_id: null }))
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      const alert = await within(dialog).findByRole('alert')
      await user.click(within(alert).getByRole('button', { name: 'Use the new copy' }))
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      await waitFor(() => expect([replies[0], replies[1]].every(Boolean)).toBe(true))
      // The newer read lands first, the older one last.
      await act(async () => {
        replies[1]?.([{ id: 1_000_000_503, filename: 'newer.3mf', folder_id: null }])
        replies[0]?.([{ id: 1_000_000_504, filename: 'older.3mf', folder_id: null }])
      })
      // The picker lists the suggestions once it is opened.
      await user.click(within(dialog).getByLabelText('Library file'))
      const group = await within(dialog).findByRole('group', { name: 'Suggested' })
      expect(within(group).getByRole('option', { name: 'newer.3mf' })).toBeInTheDocument()
      expect(within(group).queryByRole('option', { name: 'older.3mf' })).not.toBeInTheDocument()
    })

    const STANDS = { id: 1_000_000_501, filename: 'benchy_hull.3mf', folder_id: null }

    it('says on focus that the chosen file cannot be a target', async () => {
      nativeLibrary()
      const { dialog } = await chooseLibraryFile()
      vi.spyOn(api, 'checkImportTarget').mockRejectedValue(new ApiError(422, "library file 1000000501 is a print's own copy"))
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      expect(await within(dialog).findByRole('alert')).toHaveTextContent("a print's own copy")
    })

    it('drops what the check on focus said once a later check passes', async () => {
      nativeLibrary()
      const { dialog } = await chooseLibraryFile()
      const check = vi.spyOn(api, 'checkImportTarget').mockRejectedValueOnce(new ApiError(422, "library file 1000000501 is a print's own copy"))
      check.mockRejectedValueOnce(new ApiError(503, 'the library did not answer'))
      check.mockResolvedValue(STANDS)
      const focus = () =>
        act(async () => {
          window.dispatchEvent(new Event('focus'))
        })
      await focus()
      expect(await within(dialog).findByRole('alert')).toHaveTextContent("a print's own copy")
      // Another failure says nothing of the file.
      await focus()
      expect(check).toHaveBeenCalledTimes(2)
      expect(within(dialog).getByRole('alert')).toHaveTextContent("a print's own copy")
      await focus()
      await waitFor(() => expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument())
    })

    it("keeps an import's refusal when a later check on focus passes", async () => {
      nativeLibrary()
      const { dialog, user } = await chooseLibraryFile()
      vi.spyOn(api, 'importPrint').mockRejectedValue(new ApiError(502, 'the printer did not answer'))
      await user.click(within(dialog).getByRole('button', { name: 'Import' }))
      expect(await within(dialog).findByRole('alert')).toHaveTextContent('the printer did not answer')
      const check = vi.spyOn(api, 'checkImportTarget').mockRejectedValueOnce(new ApiError(422, "library file 1000000501 is a print's own copy"))
      check.mockResolvedValue(STANDS)
      const focus = () =>
        act(async () => {
          window.dispatchEvent(new Event('focus'))
        })
      await focus()
      expect(await within(dialog).findByRole('alert')).toHaveTextContent("a print's own copy")
      await focus()
      await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('the printer did not answer'))
    })

    it('keeps the chosen file when an older check on focus says late that it is gone', async () => {
      nativeLibrary()
      const { dialog } = await chooseLibraryFile()
      let fail: (problem: ApiError) => void = () => undefined
      const older = new Promise<typeof STANDS>((_, reject) => {
        fail = reject
      })
      const check = vi.spyOn(api, 'checkImportTarget').mockReturnValueOnce(older).mockResolvedValue(STANDS)
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
        window.dispatchEvent(new Event('focus'))
      })
      expect(check).toHaveBeenCalledTimes(2)
      await act(async () => {
        fail(goneProblem(null))
        await older.catch(() => undefined)
      })
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Import' })).toBeEnabled()
    })

    it('keeps the answer of an older check on focus when the newer one did not answer', async () => {
      nativeLibrary()
      const { dialog } = await chooseLibraryFile()
      let fail: (problem: ApiError) => void = () => undefined
      const older = new Promise<typeof STANDS>((_, reject) => {
        fail = reject
      })
      vi.spyOn(api, 'checkImportTarget')
        .mockReturnValueOnce(older)
        .mockRejectedValue(new ApiError(503, 'the library did not answer'))
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
        window.dispatchEvent(new Event('focus'))
      })
      await act(async () => {
        fail(new ApiError(422, "library file 1000000501 is a print's own copy"))
        await older.catch(() => undefined)
      })
      expect(await within(dialog).findByRole('alert')).toHaveTextContent("a print's own copy")
    })

    it('drops the reply of an older check on focus when a newer one was sent', async () => {
      nativeLibrary()
      const { dialog } = await chooseLibraryFile()
      let passOlder: () => void = () => undefined
      const older = new Promise<typeof STANDS>((resolve) => {
        passOlder = () => resolve(STANDS)
      })
      vi.spyOn(api, 'checkImportTarget')
        .mockReturnValueOnce(older)
        .mockRejectedValueOnce(new ApiError(422, "library file 1000000501 is a print's own copy"))
      act(() => {
        window.dispatchEvent(new Event('focus'))
        window.dispatchEvent(new Event('focus'))
      })
      expect(await within(dialog).findByRole('alert')).toHaveTextContent("a print's own copy")
      await act(async () => {
        passOlder()
        await older
      })
      expect(within(dialog).getByRole('alert')).toHaveTextContent("a print's own copy")
    })

    it('keeps the chosen file when the check on focus fails for another reason', async () => {
      nativeLibrary()
      const { dialog } = await chooseLibraryFile()
      const check = vi.spyOn(api, 'checkImportTarget').mockRejectedValue(new ApiError(503, 'the library did not answer'))
      act(() => {
        window.dispatchEvent(new Event('focus'))
      })
      await waitFor(() => expect(check).toHaveBeenCalledWith(1_000_000_501))
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Import' })).toBeEnabled()
    })
  })

  it('follows a slow new model, then shows the import it made (#5992)', async () => {
    printRunPoll.intervalMs = 1
    const keys: (string | null)[] = []
    const made = { id: 'op-3', kind: 'mesh_model_create', subject: 'benchy-hull', status: 'running', created_at: '2026-11-10T00:00:00Z' }
    server.use(
      http.post('/api/v1/print-imports/9104', ({ request }) => {
        keys.push(request.headers.get('Idempotency-Key'))
        return keys.length < 2
          ? HttpResponse.json(made, { status: 202 })
          : HttpResponse.json(
              { archive_id: 9104, slug: 'benchy-hull', print_url: '/api/v1/prints/9104', created_model: true, made_now: true, imported: { archive_id: 9104, slug: 'benchy-hull', source: 'archive_source', filename: 'benchy.3mf', created_model: true } },
              { status: 201 },
            )
      }),
      http.get('/api/v1/operations/op-3', () => HttpResponse.json({ ...made, status: 'succeeded', result: { slug: 'benchy-hull', name: 'Benchy hull' } })),
    )
    try {
      const { dialog, user } = await openArchive(9104)
      const sources = await within(dialog).findByRole('radiogroup', { name: 'Source' })
      await user.click(within(sources).getByRole('radio', { name: /slicer project/ }))
      await user.click(within(dialog).getByRole('radio', { name: 'A new model from the 3MF' }))
      await user.clear(within(dialog).getByLabelText('Name'))
      await user.type(within(dialog).getByLabelText('Name'), 'Benchy hull')
      await user.click(within(dialog).getByRole('button', { name: 'Import' }))
      expect(await within(dialog).findByTestId('import-done')).toHaveTextContent('benchy-hull, a new model made from its 3MF')
      expect(keys).toHaveLength(2)
      expect(keys[1]).toBe(keys[0])
    } finally {
      printRunPoll.intervalMs = 1000
    }
  })
})
