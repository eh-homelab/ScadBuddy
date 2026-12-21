import { act, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '../../api/client'
import type { LibrarySearch } from '../../api/types'
import { setLibrarySearchServed } from '../../mocks/features/librarySearch'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { LibraryFilePicker } from './LibraryFilePicker'
import { readRecent, type ChosenFile, type LibraryPick } from './libraryPick'

// #7337 — the one library file picker. The mocked library (`mocks/features/library.ts`):
// Raegan's folder holds keychain-reagan.3mf (140), keychain-reagan-2.3mf (141) and
// keychain-reagan.gcode.3mf (142); Spec/MakerWorld/Work holds drawer-label.3mf (120); 300
// part-<n>.3mf files share one folder.

/** The ranked search's query strings, as the route was asked. */
function rankedAsks(): URLSearchParams[] {
  const asked: URLSearchParams[] = []
  server.events.on('request:start', ({ request }) => {
    const url = new URL(request.url)
    if (url.pathname === '/api/v1/library/search') asked.push(url.searchParams)
  })
  return asked
}

function draw(props: Partial<Parameters<typeof LibraryFilePicker>[0]> = {}) {
  const onChoose = vi.fn<(file: LibraryPick) => void>()
  const view = renderPage(<LibraryFilePicker onChoose={onChoose} {...props} />)
  return { ...view, onChoose, field: screen.getByRole('combobox', { name: 'Library file' }) }
}

const section = (name: string) => screen.findByRole('group', { name })
const marks = (element: HTMLElement) => Array.from(element.querySelectorAll('mark')).map((mark) => mark.textContent)

describe('LibraryFilePicker (#7337)', () => {
  afterEach(() => {
    server.events.removeAllListeners()
    vi.restoreAllMocks()
  })

  it('lists the best matches with the words the server matched marked', async () => {
    const { user, field } = draw()
    await user.type(field, 'keychain')
    const best = await section('Best matches')
    const option = within(best).getByRole('option', { name: 'keychain-reagan.3mf' })
    expect(marks(option)).toEqual(['keychain'])
    expect(option).toHaveTextContent('Raegan')
    expect(option).toHaveTextContent('3MF')
  })

  it('marks a folder the word matched', async () => {
    const { user, field } = draw()
    await user.type(field, 'raegan')
    const option = within(await section('Best matches')).getByRole('option', { name: 'keychain-reagan.3mf' })
    expect(marks(option)).toEqual(['Raegan'])
  })

  it('filters by typed terms and by the chips, and sends them as the route’s parameters', async () => {
    const asked = rankedAsks()
    const { user, field } = draw()
    await user.type(field, 'keychain type:sliced printed')
    expect(screen.getByRole('button', { name: 'Sliced' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Printed' })).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(asked.at(-1)?.get('q')).toBe('keychain'))
    expect(asked.at(-1)?.getAll('type')).toEqual(['sliced'])
    expect(asked.at(-1)?.get('printed')).toBe('true')
    await user.click(screen.getByRole('button', { name: 'Printed' }))
    await user.click(screen.getByRole('button', { name: 'Sliced' }))
    await user.click(screen.getByRole('button', { name: 'STL' }))
    expect(field).toHaveValue('keychain type:stl ')
  })

  it('offers only the caller’s types', async () => {
    const asked = rankedAsks()
    const { user, field } = draw({ types: ['3mf', 'stl'] })
    expect(screen.queryByRole('button', { name: 'Sliced' })).not.toBeInTheDocument()
    await user.type(field, 'keychain')
    const best = await section('Best matches')
    expect(within(best).queryByRole('option', { name: 'keychain-reagan.gcode.3mf' })).not.toBeInTheDocument()
    expect(asked.at(-1)?.getAll('type')).toEqual(['3mf', 'stl'])
    await user.type(field, ' type:sliced')
    expect(await screen.findByText('This list has no file of that type.')).toBeInTheDocument()
  })

  it('lists the caller’s suggestions first, then the files chosen before', async () => {
    const first = draw({ suggested: [{ id: 120, filename: 'drawer-label.3mf', folder_id: 12 }] })
    const suggested = await section('Suggested')
    await first.user.click(within(suggested).getByRole('option', { name: 'drawer-label.3mf' }))
    expect(first.onChoose).toHaveBeenCalledWith(expect.objectContaining({ id: 120 }))
    await first.user.type(first.field, 'keychain')
    await first.user.click(within(await section('Best matches')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    first.unmount()

    draw({ suggested: [{ id: 120, filename: 'drawer-label.3mf', folder_id: 12 }] })
    const recent = await section('Recent')
    // A suggested file is listed once, under Suggested.
    expect(within(recent).getAllByRole('option').map((option) => option.getAttribute('aria-label'))).toEqual(['keychain-reagan.3mf'])
    expect(within(await section('Suggested')).getByRole('option', { name: 'drawer-label.3mf' })).toBeInTheDocument()
  })

  it('leaves out what the caller’s keep refuses', async () => {
    const { user, field } = draw({ keep: (file) => file.id !== 140 })
    await user.type(field, 'keychain')
    const best = await section('Best matches')
    expect(within(best).queryByRole('option', { name: 'keychain-reagan.3mf' })).not.toBeInTheDocument()
    expect(within(best).getByRole('option', { name: 'keychain-reagan-2.3mf' })).toBeInTheDocument()
  })

  it('focuses on /, moves with the arrows and chooses with Enter', async () => {
    const { user, field, onChoose } = draw()
    await user.keyboard('/')
    expect(field).toHaveFocus()
    await user.type(field, 'keychain')
    await section('Best matches')
    const options = screen.getAllByRole('option')
    await user.keyboard('{ArrowDown}')
    expect(field).toHaveAttribute('aria-activedescendant', options[1]!.id)
    await user.keyboard('{End}')
    expect(field).toHaveAttribute('aria-activedescendant', options.at(-1)!.id)
    await user.keyboard('{Home}{Enter}')
    expect(onChoose).toHaveBeenCalledWith(expect.objectContaining({ filename: options[0]!.getAttribute('aria-label') }))
  })

  it('pages with the route’s cursor', async () => {
    const { user, field } = draw()
    await user.type(field, 'part')
    const best = await section('Best matches')
    expect(within(best).getAllByRole('option')).toHaveLength(20)
    await user.click(screen.getByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(within(best).getAllByRole('option')).toHaveLength(40))
  })

  it('searches by name where core does not serve the ranked search', async () => {
    setLibrarySearchServed(false)
    const asked = vi.spyOn(api, 'searchLibrary')
    const { user, field } = draw({ types: ['3mf', 'stl'] })
    await user.type(field, 'keychain')
    const best = await section('Best matches')
    const option = within(best).getByRole('option', { name: 'keychain-reagan.3mf' })
    expect(marks(option)).toEqual(['keychain'])
    expect(within(best).queryByRole('option', { name: 'keychain-reagan.gcode.3mf' })).not.toBeInTheDocument()
    expect(asked).toHaveBeenLastCalledWith({ q: 'keychain', all: false, types: ['3mf', 'stl'] }, expect.anything())
  })

  it('lists a sliced file for type:sliced on a name-only search', async () => {
    setLibrarySearchServed(false)
    const asked = vi.spyOn(api, 'searchLibrary')
    const { user, field } = draw()
    await user.type(field, 'keychain type:sliced')
    const best = await section('Best matches')
    expect(within(best).getByRole('option', { name: 'keychain-reagan.gcode.3mf' })).toBeInTheDocument()
    expect(within(best).queryByRole('option', { name: 'keychain-reagan.3mf' })).not.toBeInTheDocument()
    expect(asked).toHaveBeenLastCalledWith({ q: 'keychain', all: true }, expect.anything())
  })

  it('focuses only the first picker on / when two are on the page', async () => {
    const { user } = renderPage(
      <>
        <LibraryFilePicker onChoose={vi.fn()} />
        <LibraryFilePicker onChoose={vi.fn()} />
      </>,
    )
    const [first] = screen.getAllByRole('combobox', { name: 'Library file' })
    await user.keyboard('/')
    expect(first).toHaveFocus()
  })

  it('shows the first files of a name-only search, and says more match when the server cut its answer', async () => {
    setLibrarySearchServed(false)
    const sample = await api.searchLibrary({ q: 'drawer', all: true })
    const hit = sample.files?.[0]
    if (!hit) throw new Error('the mocked library has no drawer file')
    const files = Array.from({ length: 12 }, (_, index) => ({ ...hit, id: 1000 + index, filename: `part-${index}.3mf` }))
    vi.spyOn(api, 'searchLibrary').mockResolvedValue({ ...sample, query: 'part', files, total: 40 } satisfies LibrarySearch)
    const { user, field } = draw()
    await user.type(field, 'part')
    expect(within(await section('Best matches')).getAllByRole('option')).toHaveLength(8)
    expect(screen.getByText('More files match; narrow the search.')).toBeInTheDocument()
  })

  it('says nothing more matches when the name-only search answered every hit, some of them filtered out', async () => {
    setLibrarySearchServed(false)
    const sample = await api.searchLibrary({ q: 'drawer', all: true })
    const hit = sample.files?.[0]
    if (!hit) throw new Error('the mocked library has no drawer file')
    const files = [
      ...Array.from({ length: 3 }, (_, index) => ({ ...hit, id: 1000 + index, filename: `part-${index}.3mf` })),
      ...Array.from({ length: 9 }, (_, index) => ({ ...hit, id: 2000 + index, filename: `part-${index}.step`, file_type: 'step' })),
    ]
    vi.spyOn(api, 'searchLibrary').mockResolvedValue({ ...sample, query: 'part', files, total: files.length } satisfies LibrarySearch)
    const { user, field } = draw({ types: ['3mf'] })
    await user.type(field, 'part')
    expect(within(await section('Best matches')).getAllByRole('option')).toHaveLength(3)
    expect(screen.queryByText(/narrow the search/)).not.toBeInTheDocument()
  })

  it('says more files match when the name-only search kept more than it shows', async () => {
    setLibrarySearchServed(false)
    const sample = await api.searchLibrary({ q: 'drawer', all: true })
    const hit = sample.files?.[0]
    if (!hit) throw new Error('the mocked library has no drawer file')
    const files = Array.from({ length: 12 }, (_, index) => ({ ...hit, id: 3000 + index, filename: `part-${index}.3mf` }))
    vi.spyOn(api, 'searchLibrary').mockResolvedValue({ ...sample, query: 'part', files, total: files.length } satisfies LibrarySearch)
    const { user, field } = draw({ types: ['3mf'] })
    await user.type(field, 'part')
    expect(within(await section('Best matches')).getAllByRole('option')).toHaveLength(8)
    expect(screen.getByText('More files match; narrow the search.')).toBeInTheDocument()
  })

  it('drops a Recent file that is gone from the library when it is chosen', async () => {
    const first = draw()
    await first.user.type(first.field, 'keychain')
    await first.user.click(within(await section('Best matches')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    first.unmount()

    vi.spyOn(api, 'getLibraryFile').mockRejectedValue(new ApiError(404, 'Not Found'))
    const second = draw()
    await second.user.click(within(await section('Recent')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    expect(await screen.findByRole('status')).toHaveTextContent('keychain-reagan.3mf is no longer in this library, so it left Recent.')
    expect(second.onChoose).not.toHaveBeenCalled()
    expect(screen.queryByRole('group', { name: 'Recent' })).not.toBeInTheDocument()
  })

  it('chooses a Recent file once while it is read again, however often it is clicked', async () => {
    const first = draw()
    await first.user.type(first.field, 'keychain')
    await first.user.click(within(await section('Best matches')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    first.unmount()

    const real = await api.getLibraryFile(140)
    let answer: (value: typeof real) => void = () => undefined
    vi.spyOn(api, 'getLibraryFile').mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    const second = draw()
    const option = within(await section('Recent')).getByRole('option', { name: 'keychain-reagan.3mf' })
    await second.user.click(option)
    await second.user.click(option)
    expect(screen.getByText('Checking the file is still there…')).toBeInTheDocument()
    expect(api.getLibraryFile).toHaveBeenCalledTimes(1)
    answer(real)
    await waitFor(() => expect(second.onChoose).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('Checking the file is still there…')).not.toBeInTheDocument()
  })

  it('chooses nothing when a Recent file is read again after the picker is gone (#10791)', async () => {
    const first = draw()
    await first.user.type(first.field, 'keychain')
    await first.user.click(within(await section('Best matches')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    first.unmount()

    const real = await api.getLibraryFile(140)
    let answer: (value: typeof real) => void = () => undefined
    vi.spyOn(api, 'getLibraryFile').mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    const second = draw()
    await second.user.click(within(await section('Recent')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    second.unmount()
    await act(async () => answer(real))
    expect(second.onChoose).not.toHaveBeenCalled()
  })

  it('keeps the caller\'s newer choice over a Recent file read again late (#10791)', async () => {
    const first = draw()
    await first.user.type(first.field, 'keychain')
    await first.user.click(within(await section('Best matches')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    first.unmount()

    const real = await api.getLibraryFile(140)
    let answer: (value: typeof real) => void = () => undefined
    vi.spyOn(api, 'getLibraryFile').mockImplementation(() => new Promise((resolve) => (answer = resolve)))
    const onChoose = vi.fn<(file: LibraryPick) => void>()
    const second = renderPage(<LibraryFilePicker onChoose={onChoose} />)
    await second.user.click(within(await section('Recent')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    const other: ChosenFile = { id: 120, filename: 'drawer-label.3mf', folder_id: null }
    second.rerender(<LibraryFilePicker chosen={other} onChoose={onChoose} />)
    await act(async () => answer(real))
    expect(onChoose).not.toHaveBeenCalled()
  })

  it('forgets a Recent file found gone after the picker is gone (#10801)', async () => {
    const first = draw()
    await first.user.type(first.field, 'keychain')
    await first.user.click(within(await section('Best matches')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    first.unmount()

    let refuse: (error: unknown) => void = () => undefined
    vi.spyOn(api, 'getLibraryFile').mockImplementation(() => new Promise((_, reject) => (refuse = reject)))
    const second = draw()
    await second.user.click(within(await section('Recent')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    second.unmount()
    await act(async () => refuse(new ApiError(404, 'Not Found')))
    expect(readRecent().map((row) => row.filename)).not.toContain('keychain-reagan.3mf')
    expect(second.onChoose).not.toHaveBeenCalled()
  })

  it('drops a gone Recent file from the list, with no note, after the caller chose another (#10801)', async () => {
    const first = draw()
    await first.user.type(first.field, 'keychain')
    await first.user.click(within(await section('Best matches')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    first.unmount()

    let refuse: (error: unknown) => void = () => undefined
    vi.spyOn(api, 'getLibraryFile').mockImplementation(() => new Promise((_, reject) => (refuse = reject)))
    const onChoose = vi.fn<(file: LibraryPick) => void>()
    const second = renderPage(<LibraryFilePicker onChoose={onChoose} />)
    await second.user.click(within(await section('Recent')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    const other: ChosenFile = { id: 120, filename: 'drawer-label.3mf', folder_id: null }
    second.rerender(<LibraryFilePicker chosen={other} onChoose={onChoose} />)
    await act(async () => refuse(new ApiError(404, 'Not Found')))
    expect(readRecent().map((row) => row.filename)).not.toContain('keychain-reagan.3mf')
    // The caller's choice closed the list; opened again, it no longer offers the gone file.
    await second.user.click(screen.getByRole('combobox', { name: 'Library file' }))
    expect(screen.queryByRole('option', { name: 'keychain-reagan.3mf' })).not.toBeInTheDocument()
    expect(screen.queryByText(/left Recent/)).not.toBeInTheDocument()
    expect(onChoose).not.toHaveBeenCalled()
  })

  it('drops a Recent file whose id names another file in this library', async () => {
    const first = draw()
    await first.user.type(first.field, 'keychain')
    await first.user.click(within(await section('Best matches')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    first.unmount()

    const real = await api.getLibraryFile(140)
    vi.spyOn(api, 'getLibraryFile').mockResolvedValue({ ...real, filename: 'something-else.3mf' })
    const second = draw()
    await second.user.click(within(await section('Recent')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    expect(await screen.findByRole('status')).toHaveTextContent('left Recent')
    expect(second.onChoose).not.toHaveBeenCalled()
  })

  it('leaves / to an open dialog the picker is not in', async () => {
    const { user, field } = draw()
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    const button = document.createElement('button')
    dialog.append(button)
    document.body.append(dialog)
    try {
      button.focus()
      await user.keyboard('/')
      expect(field).not.toHaveFocus()
    } finally {
      dialog.remove()
    }
  })

  it('folds the list away once the caller holds the choice', async () => {
    function Holder() {
      const [chosen, setChosen] = useState<ChosenFile | null>(null)
      return <LibraryFilePicker chosen={chosen} onChoose={setChosen} />
    }
    const { user } = renderPage(<Holder />)
    const field = screen.getByRole('combobox', { name: 'Library file' })
    await user.type(field, 'drawer')
    await user.click(await screen.findByRole('option', { name: 'drawer-label.3mf' }))
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(screen.getByTestId('library-picker-chosen')).toHaveTextContent('drawer-label.3mf')
    expect(screen.getByTestId('library-picker-chosen')).toHaveTextContent('Spec / … / Work')
    await user.click(field)
    expect(screen.getByRole('option', { name: 'drawer-label.3mf' })).toHaveAttribute('data-checked', 'true')
  })

  it('says when no library file matches', async () => {
    const { user, field } = draw()
    await user.type(field, 'zzzz-no-such-file')
    expect(await screen.findByText('No library file matches.')).toBeInTheDocument()
  })

  it('runs a failed search again', async () => {
    setLibrarySearchServed(false)
    const real = api.searchLibrary.bind(api)
    let left = 1
    const search = vi.spyOn(api, 'searchLibrary').mockImplementation(async (query, signal) => {
      if (left-- > 0) throw new ApiError(502, 'Bambuddy did not answer.')
      return real(query, signal)
    })
    const { user, field } = draw()
    await user.type(field, 'drawer')
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not search the library: Bambuddy did not answer.')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('option', { name: 'drawer-label.3mf' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(search).toHaveBeenCalledTimes(2)
  })

  it('shows the chosen file, and finds it removed when the window gets focus back', async () => {
    const chosen: ChosenFile = { id: 999_999, filename: 'old-bracket.3mf', folder_id: null }
    draw({ chosen })
    expect(screen.getByTestId('library-picker-chosen')).toHaveTextContent('old-bracket.3mf')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('old-bracket.3mf was deleted or replaced in the library. Choose a file again.')
    expect(screen.getByTestId('library-picker-chosen')).toHaveTextContent('Removed')
  })

  it('offers the file that replaced a gone one', async () => {
    const chosen: ChosenFile = { id: 7, filename: 'clip.3mf' }
    const { user, onChoose } = draw({ chosen, gone: { file: chosen, replacement: { id: 8, filename: 'clip.3mf' } } })
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('The same file is in the library again.')
    await user.click(within(alert).getByRole('button', { name: 'Use the new copy' }))
    expect(onChoose).toHaveBeenCalledWith(expect.objectContaining({ id: 8, filename: 'clip.3mf' }))
  })

  it('chooses a file from the browse dialog and remembers it (#7338)', async () => {
    const { user, onChoose } = draw()
    await user.click(screen.getByRole('button', { name: 'Browse all files' }))
    const dialog = await screen.findByRole('dialog', { name: 'Browse library files' })
    await user.click(await within(dialog).findByRole('treeitem', { name: 'Raegan' }))
    await user.click(await within(dialog).findByRole('button', { name: 'keychain-reagan-2.3mf' }))
    await user.click(within(dialog).getByRole('button', { name: 'Choose' }))
    expect(onChoose).toHaveBeenCalledWith(expect.objectContaining({ id: 141, filename: 'keychain-reagan-2.3mf', folder_path: ['Raegan'] }))
    expect(screen.queryByRole('dialog', { name: 'Browse library files' })).not.toBeInTheDocument()
    expect(readRecent()[0]?.id).toBe(141)
  })

  it('reads a Recent file again when the browse dialog chooses it, and drops one that is gone (#7338)', async () => {
    const first = draw()
    await first.user.type(first.field, 'keychain')
    await first.user.click(within(await section('Best matches')).getByRole('option', { name: 'keychain-reagan.3mf' }))
    first.unmount()

    vi.spyOn(api, 'getLibraryFile').mockRejectedValue(new ApiError(404, 'Not Found'))
    const { user, onChoose } = draw()
    await user.click(screen.getByRole('button', { name: 'Browse all files' }))
    const dialog = await screen.findByRole('dialog', { name: 'Browse library files' })
    await user.click(within(dialog).getByRole('button', { name: 'Recent' }))
    await user.click(await within(dialog).findByRole('button', { name: 'keychain-reagan.3mf' }))
    await user.click(within(dialog).getByRole('button', { name: 'Choose' }))
    expect(await screen.findByRole('status')).toHaveTextContent('keychain-reagan.3mf is no longer in this library, so it left Recent.')
    expect(onChoose).not.toHaveBeenCalled()
    expect(readRecent().some((file) => file.id === 140)).toBe(false)
  })
})
