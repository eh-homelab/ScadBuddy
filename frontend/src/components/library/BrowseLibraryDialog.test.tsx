import { screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLibrarySearchServed } from '../../mocks/features/librarySearch'
import { server } from '../../mocks/server'
import { api } from '../../api/client'
import { renderPage } from '../../test/utils'
import { BROWSE_VIEW_KEY, BrowseLibraryDialog } from './BrowseLibraryDialog'
import { rememberRecent, fromSuggestion, type LibraryPick } from './libraryPick'

// #7338 — the browse dialog over the mocked library (`mocks/features/library.ts`): Raegan
// (project "Reagan Keychain") holds keychain-reagan.3mf (140), keychain-reagan-2.3mf (141)
// and keychain-reagan.gcode.3mf (142); Spec/MakerWorld/Work holds drawer-label.3mf (120) and
// two more; Bulk holds 300 part-<n>.3mf files.

function draw(props: Partial<Parameters<typeof BrowseLibraryDialog>[0]> = {}) {
  const onChoose = vi.fn<(file: LibraryPick) => void>()
  const onOpenChange = vi.fn<(open: boolean) => void>()
  const view = renderPage(<BrowseLibraryDialog open onOpenChange={onOpenChange} onChoose={onChoose} {...props} />)
  return { ...view, onChoose, onOpenChange, dialog: screen.getByRole('dialog', { name: 'Browse library files' }) }
}

const files = (dialog: HTMLElement) => within(within(dialog).getByTestId('browse-files')).findByRole('list', { name: 'Files' })
const names = (list: HTMLElement) => within(list).getAllByRole('button').map((button) => button.getAttribute('aria-label'))

describe('BrowseLibraryDialog (#7338)', () => {
  afterEach(() => {
    server.events.removeAllListeners()
    setLibrarySearchServed(true)
    vi.restoreAllMocks()
  })

  it('opens a folder from the tree, with its path, and chooses a picked file', async () => {
    const { user, dialog, onChoose, onOpenChange } = draw()
    // Selecting a folder opens it, so its subfolders show.
    await user.click(await within(dialog).findByRole('treeitem', { name: 'Spec' }))
    await user.click(await within(dialog).findByRole('treeitem', { name: 'MakerWorld', expanded: false }))
    await user.click(await within(dialog).findByRole('treeitem', { name: 'Work' }))
    const where = within(dialog).getByRole('navigation', { name: 'Where' })
    expect(within(where).getByRole('button', { name: 'Spec' })).toBeInTheDocument()
    expect(within(where).getByRole('button', { name: 'MakerWorld' })).toBeInTheDocument()
    expect(within(where).getByText('Work')).toHaveAttribute('aria-current', 'location')
    expect(names(await files(dialog))).toEqual(['alex-headphone-hook.3mf', 'drawer-label.3mf', 'nas-share-bracket.3mf'])

    expect(within(dialog).getByRole('button', { name: 'Choose' })).toBeDisabled()
    await user.click(within(dialog).getByRole('button', { name: 'drawer-label.3mf' }))
    expect(within(dialog).getByTestId('browse-picked')).toHaveTextContent('drawer-label.3mfSpec / MakerWorld / Work')
    await user.click(within(dialog).getByRole('button', { name: 'Choose' }))
    expect(onChoose).toHaveBeenCalledWith(expect.objectContaining({ id: 120, folder_path: ['Spec', 'MakerWorld', 'Work'] }), false)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('lists the Bambuddy projects and opens a project on its folder', async () => {
    const { user, dialog } = draw()
    const projects = await within(dialog).findByRole('button', { name: 'Reagan Keychain' })
    expect(within(dialog).getByRole('button', { name: 'Desk lamp' })).toBeInTheDocument()
    await user.click(projects)
    expect(names(await files(dialog))).toEqual(['keychain-reagan-2.3mf', 'keychain-reagan.3mf', 'keychain-reagan.gcode.3mf'])
    expect(projects).toHaveAttribute('aria-current', 'page')
  })

  it('searches the folder, or everywhere, and dims a hit from elsewhere', async () => {
    const { user, dialog } = draw()
    await user.click(await within(dialog).findByRole('treeitem', { name: 'Raegan' }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Search files' }), 'drawer')
    expect(await within(dialog).findByText('No file here matches.')).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: 'Everywhere' }))
    const hit = await within(dialog).findByRole('button', { name: 'drawer-label.3mf' })
    expect(hit).toHaveTextContent('Not in Raegan')
    expect(hit.closest('li')).toHaveClass('opacity-60')

    await user.clear(within(dialog).getByRole('textbox', { name: 'Search files' }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Search files' }), 'keychain')
    const own = await within(dialog).findByRole('button', { name: 'keychain-reagan-2.3mf' })
    expect(own).not.toHaveTextContent('Not in Raegan')
  })

  it("searches with Python's name-only search where core does not serve the ranked one", async () => {
    setLibrarySearchServed(false)
    const { user, dialog } = draw()
    await user.click(await within(dialog).findByRole('treeitem', { name: 'Raegan' }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Search files' }), 'keychain')
    expect(await within(dialog).findByRole('button', { name: 'keychain-reagan.3mf' })).toBeInTheDocument()
  })

  it('filters by type, sorts, and keeps the cards or list choice', async () => {
    const { user, dialog } = draw()
    await user.click(await within(dialog).findByRole('treeitem', { name: 'Raegan' }))
    await files(dialog)
    await user.click(within(within(dialog).getByRole('group', { name: 'Type' })).getByRole('button', { name: 'Sliced' }))
    expect(names(await files(dialog))).toEqual(['keychain-reagan.gcode.3mf'])
    await user.click(within(within(dialog).getByRole('group', { name: 'Type' })).getByRole('button', { name: 'Any type' }))
    expect(within(within(dialog).getByRole('group', { name: 'Sort' })).getByRole('button', { name: 'Name' })).toHaveAttribute('aria-pressed', 'true')

    await user.click(within(dialog).getByRole('button', { name: 'List' }))
    expect(window.localStorage.getItem(BROWSE_VIEW_KEY)).toBe('list')
    expect(await files(dialog)).toHaveClass('flex-col')
  })

  it('reads more of a large folder', async () => {
    const { user, dialog } = draw()
    await user.click(await within(dialog).findByRole('treeitem', { name: 'Bulk' }))
    expect(names(await files(dialog))).toHaveLength(60)
    // The sort acts on the files read so far, and says so.
    expect(within(dialog).getByTestId('browse-sorted-so-far')).toHaveTextContent('Sorted among the 60 files read so far.')
    await user.click(within(dialog).getByRole('button', { name: 'Show more' }))
    expect(await within(dialog).findByRole('button', { name: 'part-60.3mf' })).toBeInTheDocument()
  })

  it('does not call a hit in a subfolder of the searched folder elsewhere (#10969)', async () => {
    const { user, dialog } = draw()
    await user.click(await within(dialog).findByRole('treeitem', { name: 'Spec' }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Search files' }), 'drawer')
    const hit = await within(dialog).findByRole('button', { name: 'drawer-label.3mf' })
    expect(hit).not.toHaveTextContent('Not in Spec')
    expect(hit.closest('li')).not.toHaveClass('opacity-60')
  })

  it('calls no hit elsewhere while the folder tree does not hold the open folder (#11000)', async () => {
    const real = api.listLibraryPage
    let treeless = false
    vi.spyOn(api, 'listLibraryPage').mockImplementation(async (query, page) => {
      const listing = await real(query, page)
      return treeless ? { ...listing, folders: [] } : listing
    })
    const { user, dialog } = draw()
    const spec = await within(dialog).findByRole('treeitem', { name: 'Spec' })
    treeless = true
    await user.click(spec)
    await vi.waitFor(() => expect(within(dialog).queryByRole('treeitem', { name: 'Spec' })).toBeNull())
    await user.type(within(dialog).getByRole('textbox', { name: 'Search files' }), 'drawer')
    const hit = await within(dialog).findByRole('button', { name: 'drawer-label.3mf' })
    expect(hit).not.toHaveTextContent('Not in')
    expect(hit.closest('li')).not.toHaveClass('opacity-60')
  })

  it("keeps a folder's pages read so far when a type chip is pressed (#10969)", async () => {
    const reads = vi.spyOn(api, 'listLibraryPage')
    const { user, dialog } = draw()
    await user.click(await within(dialog).findByRole('treeitem', { name: 'Bulk' }))
    expect(names(await files(dialog))).toHaveLength(60)
    await user.click(within(dialog).getByRole('button', { name: 'Show more' }))
    expect(await within(dialog).findByRole('button', { name: 'part-60.3mf' })).toBeInTheDocument()
    const before = reads.mock.calls.length

    await user.click(within(within(dialog).getByRole('group', { name: 'Type' })).getByRole('button', { name: '3MF' }))
    expect(within(dialog).getByRole('button', { name: 'part-60.3mf' })).toBeInTheDocument()
    expect(reads.mock.calls.length).toBe(before)
  })

  it("says more files match when Python's name-only search answered fewer than it matched (#10969)", async () => {
    setLibrarySearchServed(false)
    const real = api.searchLibrary
    vi.spyOn(api, 'searchLibrary').mockImplementation(async (query, signal) => ({ ...(await real(query, signal)), total: 999 }))
    const { user, dialog } = draw()
    await user.click(await within(dialog).findByRole('treeitem', { name: 'Raegan' }))
    await user.type(within(dialog).getByRole('textbox', { name: 'Search files' }), 'keychain')
    expect(await within(dialog).findByTestId('browse-truncated')).toHaveTextContent('More files match; narrow the search.')
  })

  it('stops offering Show more when the next page of a folder comes back empty (#10969)', async () => {
    const real = api.listLibraryPage
    vi.spyOn(api, 'listLibraryPage').mockImplementation(async (query, page) => {
      const listing = await real(query, page)
      return page.after === undefined ? listing : { ...listing, files: [] }
    })
    const { user, dialog } = draw()
    await user.click(await within(dialog).findByRole('treeitem', { name: 'Bulk' }))
    expect(names(await files(dialog))).toHaveLength(60)
    await user.click(within(dialog).getByRole('button', { name: 'Show more' }))
    await vi.waitFor(() => expect(within(dialog).queryByRole('button', { name: 'Show more' })).toBeNull())
    expect(names(await files(dialog))).toHaveLength(60)
  })

  it('says when the folders could not be read, and reads them again', async () => {
    let fail = true
    const real = api.listLibraryPage
    vi.spyOn(api, 'listLibraryPage').mockImplementation((query, page) =>
      fail && query.folderId === null ? Promise.reject(new Error('offline')) : real(query, page),
    )
    const { user, dialog } = draw({ suggested: [] })
    const alert = (await within(dialog).findByText('Could not read the folders.')).closest('[role="alert"]') as HTMLElement
    fail = false
    await user.click(within(alert).getByRole('button', { name: 'Read again' }))
    expect(await within(dialog).findByRole('treeitem', { name: 'Spec' })).toBeInTheDocument()
    expect(within(dialog).queryByText('Could not read the folders.')).not.toBeInTheDocument()
  })

  it('opens on the suggested files, lists Recent and keeps only the files the caller keeps', async () => {
    rememberRecent(fromSuggestion({ id: 120, filename: 'drawer-label.3mf', folder_id: 12 }))
    rememberRecent(fromSuggestion({ id: 46, filename: 'Desiccant_Box.stl', folder_id: 4 }))
    const { user, dialog } = draw({
      suggested: [{ id: 141, filename: 'keychain-reagan-2.3mf', folder_id: 14 }],
      keep: (file) => file.file_type !== 'stl',
    })
    expect(names(await files(dialog))).toEqual(['keychain-reagan-2.3mf'])
    await user.click(within(dialog).getByRole('button', { name: 'Recent' }))
    expect(names(await files(dialog))).toEqual(['drawer-label.3mf'])
  })
})
