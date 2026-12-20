import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ClockIcon, FolderKanbanIcon, LayoutGridIcon, ListIcon, PrinterIcon, SearchIcon, SparklesIcon } from 'lucide-react'
import { api } from '../../api/client'
import { searchLibraryRanked, type LibrarySearchType } from '../../api/librarySearch'
import type { LibraryFileSuggestion, LibraryFolderView } from '../../api/types'
import { ancestry } from '../../lib/libraryPath'
import { useDebounced } from '../../lib/useDebounced'
import { LibraryTree } from './LibraryTree'
import { RowText, Thumb } from './LibraryFileRow'
import { asPick, fromEntry, fromNameHit, fromRanked, localMatches, passes, readRecent, type LibraryPick, type PickMatch } from './libraryPick'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

/** How many files one read of a folder asks for. */
export const FOLDER_PAGE = 60
/** How many hits one page of the ranked search asks for. */
const SEARCH_PAGE = 40
/** How long the search waits after the last key before it asks. */
const SEARCH_DEBOUNCE_MS = 250
/** The most words Go core's search takes (`internal/librarysearch`). */
const WORDS_MAX = 8
/** Where the cards or list choice is kept in this browser. */
export const BROWSE_VIEW_KEY = 'scadbuddy.library-browse.view'

type Place = { kind: 'folder'; id: number | null } | { kind: 'recent' } | { kind: 'suggested' } | { kind: 'printed' }
type View = 'cards' | 'list'
type Sort = 'best' | 'name' | 'newest' | 'printed'

const TYPE_NAMES: Record<LibrarySearchType, string> = { '3mf': '3MF', stl: 'STL', sliced: 'Sliced' }
const SORT_NAMES: Record<Sort, string> = { best: 'Best match', name: 'Name', newest: 'Newest', printed: 'Most printed' }

interface Row {
  file: LibraryPick
  matches: readonly PickMatch[]
}

/** What one place or search shows, keyed to the read it answers. */
interface Shown {
  key: string
  rows: Row[]
  /** The next folder page starts after this file id; the next search page at this cursor. */
  after: number | null
  cursor: string | null
  total: number | null
  /** Python's name-only search matched more files than it answered. */
  truncated: boolean
}

function readView(): View {
  try {
    return window.localStorage.getItem(BROWSE_VIEW_KEY) === 'list' ? 'list' : 'cards'
  } catch {
    return 'cards'
  }
}

function keepView(view: View) {
  try {
    window.localStorage.setItem(BROWSE_VIEW_KEY, view)
  } catch {
    // A browser that keeps nothing shows cards next time.
  }
}

function sorted(rows: Row[], sort: Sort): Row[] {
  if (sort === 'best') return rows
  const by = {
    name: (a: Row, b: Row) => a.file.filename.localeCompare(b.file.filename, undefined, { numeric: true, sensitivity: 'base' }),
    newest: (a: Row, b: Row) => (b.file.created_at ?? '').localeCompare(a.file.created_at ?? ''),
    printed: (a: Row, b: Row) => b.file.print_count - a.file.print_count,
  }[sort]
  return [...rows].sort(by)
}

/** The folder and every folder under it. */
function within(folders: LibraryFolderView[], id: number): Set<number> {
  const found = new Set([id])
  let grew = true
  while (grew) {
    grew = false
    for (const folder of folders) {
      if (folder.parent_id != null && found.has(folder.parent_id) && !found.has(folder.id)) {
        found.add(folder.id)
        grew = true
      }
    }
  }
  return found
}

/**
 * #7338 — "Browse all files", opened from `LibraryFilePicker`. Places (Recent, Suggested,
 * Printed before), the Bambuddy projects and the folder tree with its counts on the left;
 * on the right the folder's files as cards or a list, one folder at a time, or a search in
 * the folder (with its subfolders) or everywhere. A hit outside the folder shown is dimmed
 * and says so. The footer names the file picked with its whole path; Choose hands it back.
 */
export function BrowseLibraryDialog({
  open,
  onOpenChange,
  onChoose,
  keep,
  types,
  suggested = [],
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** `fromRecent`: the file came from the Recent place, so the picker reads it again first. */
  onChoose: (file: LibraryPick, fromRecent: boolean) => void
  /** Only the files this keeps are listed. */
  keep?: (file: LibraryPick) => boolean
  /** Only files of these types are listed; the type filter offers only these. */
  types?: readonly LibrarySearchType[]
  suggested?: readonly (LibraryFileSuggestion | LibraryPick)[]
}) {
  const [place, setPlace] = useState<Place>(() => (suggested.length > 0 ? { kind: 'suggested' } : { kind: 'folder', id: null }))
  const [folders, setFolders] = useState<LibraryFolderView[]>([])
  const [text, setText] = useState('')
  const [everywhere, setEverywhere] = useState(false)
  const [view, setView] = useState<View>(readView)
  const allowed = types ?? (['3mf', 'stl', 'sliced'] as const)
  const [type, setType] = useState<LibrarySearchType | null>(null)
  const [sort, setSort] = useState<Sort>('best')
  const [picked, setPicked] = useState<LibraryPick | null>(null)
  const [shown, setShown] = useState<Shown | null>(null)
  const [error, setError] = useState<{ key: string; message: string } | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [treeFailed, setTreeFailed] = useState(false)
  const [treeAttempt, setTreeAttempt] = useState(0)

  const typeFilter: LibrarySearchType[] = type ? [type] : [...(types ?? [])]
  const words = useDebounced(text, SEARCH_DEBOUNCE_MS).trim().split(/\s+/).filter(Boolean).slice(0, WORDS_MAX)
  const folderId = place.kind === 'folder' ? place.id : null
  const searching = words.length > 0 || place.kind === 'printed'
  const scopeId = place.kind === 'folder' && !everywhere ? place.id : null
  // A folder's listing is filtered by type here, so a type chip reads it again only in a search.
  const listing = place.kind === 'folder' && words.length === 0
  const key = JSON.stringify([place, words, listing ? [] : typeFilter, scopeId, attempt])
  const pathOf = (id: number | null) => ancestry(folders, id).map((folder) => folder.name)
  // The running "Show more" search, aborted when the shown list changes or the dialog goes.
  const moreRead = useRef<AbortController | null>(null)

  async function search(signal: AbortSignal, cursor?: string): Promise<Shown> {
    const q = words.join(' ')
    const printed = place.kind === 'printed' ? true : undefined
    const page = await searchLibraryRanked({ q, types: typeFilter, printed, folderId: scopeId ?? undefined, limit: SEARCH_PAGE, cursor }, signal)
    if (page.served) {
      return { key, rows: page.items.map((hit) => ({ file: fromRanked(hit), matches: hit.matches })), after: null, cursor: page.next_cursor, total: null, truncated: false }
    }
    // Python's name-only search: its `types` takes 3MF and STL only, so a sliced filter asks for every file and filters here.
    const plain = typeFilter.length > 0 && typeFilter.every((t) => t !== 'sliced')
    const result = await api.searchLibrary({ q, all: !plain, ...(plain ? { types: typeFilter as ('3mf' | 'stl')[] } : {}) }, signal)
    const inScope = scopeId === null ? null : within(folders, scopeId)
    const rows = (result.files ?? [])
      .map(fromNameHit)
      .filter((file) => passes(file, typeFilter, printed) && (inScope === null || (file.folder_id !== null && inScope.has(file.folder_id))))
      .map((file) => ({ file, matches: localMatches(file, words) ?? [] }))
    const truncated = (result.total ?? 0) > (result.files ?? []).length
    return { key, rows, after: null, cursor: null, total: null, truncated }
  }

  // The tree comes with any folder's listing; read it once the dialog opens.
  useEffect(() => {
    if (!open) return
    let live = true
    api.listLibraryPage({ folderId: null, all: true }, { limit: 1 }).then(
      (listing) => {
        if (!live) return
        setFolders(listing.folders ?? [])
        setTreeFailed(false)
      },
      () => live && setTreeFailed(true),
    )
    return () => {
      live = false
    }
  }, [open, treeAttempt])

  useEffect(() => {
    if (!open) return
    if (place.kind === 'recent' || place.kind === 'suggested') return
    if (place.kind === 'printed' && words.length === 0) return
    if (place.kind === 'folder' && words.length === 0) {
      let live = true
      api.listLibraryPage({ folderId: place.id, all: true }, { limit: FOLDER_PAGE }).then(
        (listing) => {
          if (!live) return
          // The listing's own tree: this answer can come before the dialog's tree read.
          const tree = listing.folders ?? []
          const path = ancestry(tree, place.id).map((folder) => folder.name)
          setFolders(tree)
          setTreeFailed(false)
          const files = listing.files ?? []
          setShown({ key, rows: files.map((entry) => ({ file: fromEntry(entry, path), matches: [] })), after: files.at(-1)?.id ?? null, cursor: null, total: listing.total, truncated: false })
          setError(null)
        },
        (caught: unknown) => live && setError({ key, message: caught instanceof Error ? caught.message : String(caught) }),
      )
      return () => {
        live = false
      }
    }
    const controller = new AbortController()
    search(controller.signal).then(
      (answer) => {
        setShown(answer)
        setError(null)
      },
      (caught: unknown) => {
        if (!controller.signal.aborted) setError({ key, message: caught instanceof Error ? caught.message : String(caught) })
      },
    )
    return () => controller.abort()
    // `key` holds every input of the read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, open])

  useEffect(() => () => moreRead.current?.abort(), [key, open])

  async function showMore() {
    if (!shown) return
    const controller = new AbortController()
    moreRead.current?.abort()
    moreRead.current = controller
    setLoadingMore(true)
    try {
      if (shown.cursor) {
        const next = await search(controller.signal, shown.cursor)
        setShown((now) => (now && now.key === key ? { ...now, rows: [...now.rows, ...next.rows], cursor: next.cursor } : now))
      } else if (shown.after !== null && place.kind === 'folder') {
        const listing = await api.listLibraryPage({ folderId: place.id, all: true }, { limit: FOLDER_PAGE, after: shown.after })
        const path = pathOf(place.id)
        const files = listing.files ?? []
        setShown((now) =>
          now && now.key === key
            ? files.length === 0
              ? // Files went since the first read: the folder holds no more than is shown.
                { ...now, after: null, total: now.rows.length }
              : { ...now, rows: [...now.rows, ...files.map((entry) => ({ file: fromEntry(entry, path), matches: [] }))], after: files.at(-1)?.id ?? null, total: listing.total }
            : now,
        )
      }
    } catch (caught) {
      if (!controller.signal.aborted) setError({ key, message: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      if (moreRead.current === controller) moreRead.current = null
      setLoadingMore(false)
    }
  }

  const keepRow = (file: LibraryPick) => (keep?.(file) ?? true) && passes(file, typeFilter, undefined)
  const localRows = (files: LibraryPick[]) =>
    files.flatMap((file) => {
      if (!keepRow(file)) return []
      const matches = localMatches(file, words)
      return matches === null ? [] : [{ file, matches }]
    })
  const current = shown !== null && shown.key === key ? shown : null
  const rows: Row[] | null =
    place.kind === 'recent'
      ? localRows(readRecent())
      : place.kind === 'suggested'
        ? localRows(suggested.map(asPick))
        : current
          ? current.rows.filter((row) => keepRow(row.file))
          : null
  const failed = error !== null && error.key === key ? error.message : null
  const more = current !== null && (current.cursor !== null || (current.total !== null && current.rows.length < current.total))
  // Best match orders a search; a folder or a place has none, so it lists by name.
  const sortBy: Sort = sort === 'best' && !searching ? 'name' : sort
  const shownRows = rows ? sorted(rows, sortBy) : null
  // A folder is read a page at a time: a sort or a type filter acts on the files read so far.
  const readSoFar = current?.rows.length ?? 0

  const projects = useMemo(() => {
    const byProject = new Map<number, LibraryFolderView>()
    for (const folder of folders) {
      if (folder.project_id == null || byProject.has(folder.project_id)) continue
      byProject.set(folder.project_id, folder)
    }
    return [...byProject.values()]
  }, [folders])

  const folderName = folderId === null ? 'Top level' : (folders.find((folder) => folder.id === folderId)?.name ?? 'this folder')
  // A search in a folder covers its subfolders; at the top level every file is in it. While the
  // tree read holds no open folder (not answered yet, or answered without it), its subfolders are
  // unknown, so no hit is called elsewhere.
  const subtree = useMemo(
    () => (folderId === null || !folders.some((folder) => folder.id === folderId) ? null : within(folders, folderId)),
    [folders, folderId],
  )
  const elsewhere = (file: LibraryPick) =>
    place.kind === 'folder' && searching && subtree !== null && (file.folder_id === null || !subtree.has(file.folder_id))

  function go(next: Place) {
    setPlace(next)
    setPicked(null)
    if (next.kind !== 'folder') setEverywhere(false)
  }

  function pickView(next: View) {
    setView(next)
    keepView(next)
  }

  function choose(file: LibraryPick) {
    onChoose(file, place.kind === 'recent')
    onOpenChange(false)
  }

  const pickedPath = picked ? (picked.folder_path ?? (picked.folder_id !== null ? pathOf(picked.folder_id) : null)) : null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="grid h-[min(88vh,760px)] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-5xl" data-testid="browse-library">
        <DialogHeader>
          <DialogTitle>Browse library files</DialogTitle>
          <DialogDescription>Open a folder or search, then choose a file.</DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 gap-4 md:grid-cols-[15rem_minmax(0,1fr)]">
          <nav aria-label="Library places" className="flex min-h-0 flex-col gap-4 overflow-y-auto border-b pb-3 md:border-r md:border-b-0 md:pr-3 md:pb-0">
            <PlaceGroup name="Places">
              <PlaceButton icon={<ClockIcon />} current={place.kind === 'recent'} onClick={() => go({ kind: 'recent' })}>
                Recent
              </PlaceButton>
              {suggested.length > 0 && (
                <PlaceButton icon={<SparklesIcon />} current={place.kind === 'suggested'} onClick={() => go({ kind: 'suggested' })}>
                  Suggested
                </PlaceButton>
              )}
              <PlaceButton icon={<PrinterIcon />} current={place.kind === 'printed'} onClick={() => go({ kind: 'printed' })}>
                Printed before
              </PlaceButton>
            </PlaceGroup>
            {projects.length > 0 && (
              <PlaceGroup name="Projects">
                {projects.map((folder) => (
                  <PlaceButton
                    key={folder.project_id}
                    icon={<FolderKanbanIcon />}
                    current={place.kind === 'folder' && folders.find((f) => f.id === place.id)?.project_id === folder.project_id}
                    onClick={() => go({ kind: 'folder', id: folder.id })}
                  >
                    {folder.project_name ?? folder.name}
                  </PlaceButton>
                ))}
              </PlaceGroup>
            )}
            <PlaceGroup name="Folders">
              {treeFailed && (
                <div role="alert" className="flex flex-col items-start gap-1 text-[12px] text-warn">
                  Could not read the folders.
                  <Button type="button" size="sm" variant="outline" onClick={() => setTreeAttempt((n) => n + 1)}>
                    Read again
                  </Button>
                </div>
              )}
              <LibraryTree
                folders={folders}
                selected={place.kind === 'folder' ? place.id : -1}
                onSelect={(id) => go({ kind: 'folder', id })}
                label="Folders to browse"
                testIdPrefix="browse-folder"
              />
            </PlaceGroup>
          </nav>
          <section aria-label="Files" className="flex min-h-0 min-w-0 flex-col gap-3">
            <Breadcrumb place={place} folders={folders} onFolder={(id) => go({ kind: 'folder', id })} />
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-48 flex-1">
                <SearchIcon aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  aria-label="Search files"
                  className="pl-8"
                  maxLength={200}
                  placeholder={place.kind === 'folder' && !everywhere ? `Search in ${folderName}` : 'Search every folder'}
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                />
              </div>
              {place.kind === 'folder' && place.id !== null && (
                <div role="group" aria-label="Search where" className="flex gap-1">
                  <Chip pressed={!everywhere} onClick={() => setEverywhere(false)}>
                    In {folderName}
                  </Chip>
                  <Chip pressed={everywhere} onClick={() => setEverywhere(true)}>
                    Everywhere
                  </Chip>
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <div role="group" aria-label="View" className="flex gap-1">
                <Chip pressed={view === 'cards'} onClick={() => pickView('cards')} icon={<LayoutGridIcon />}>
                  Cards
                </Chip>
                <Chip pressed={view === 'list'} onClick={() => pickView('list')} icon={<ListIcon />}>
                  List
                </Chip>
              </div>
              {allowed.length > 1 && (
                <div role="group" aria-label="Type" className="flex gap-1">
                  <Chip pressed={type === null} onClick={() => setType(null)}>
                    Any type
                  </Chip>
                  {allowed.map((t) => (
                    <Chip key={t} pressed={type === t} onClick={() => setType(t)}>
                      {TYPE_NAMES[t]}
                    </Chip>
                  ))}
                </div>
              )}
              <div role="group" aria-label="Sort" className="flex gap-1">
                {(['best', 'name', 'newest', 'printed'] as const)
                  .filter((s) => s !== 'best' || searching)
                  .map((s) => (
                    <Chip key={s} pressed={sortBy === s} onClick={() => setSort(s)}>
                      {SORT_NAMES[s]}
                    </Chip>
                  ))}
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto" data-testid="browse-files">
              {failed !== null ? (
                <div className="flex items-center gap-2">
                  <p role="alert" className="text-[13px] text-warn">
                    Could not read the library: {failed}
                  </p>
                  <Button type="button" size="sm" variant="outline" onClick={() => setAttempt((n) => n + 1)}>
                    Retry
                  </Button>
                </div>
              ) : place.kind === 'printed' && words.length === 0 ? (
                <p className="text-[13px] text-muted-foreground">Type part of a name to find the files printed before.</p>
              ) : shownRows === null ? (
                <p className="text-[13px] text-muted-foreground">Reading…</p>
              ) : shownRows.length === 0 ? (
                <p className="text-[13px] text-muted-foreground">
                  {more
                    ? `None of the ${readSoFar} files read so far is listed here. Show more reads the rest.`
                    : searching
                      ? 'No file here matches.'
                      : place.kind === 'recent'
                        ? 'No file chosen in this browser yet.'
                        : 'This folder has no file to list.'}
                </p>
              ) : (
                <ul aria-label="Files" className={view === 'cards' ? 'grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-2' : 'flex flex-col'}>
                  {shownRows.map((row) => (
                    <FileItem
                      key={row.file.id}
                      row={row}
                      view={view}
                      picked={picked?.id === row.file.id}
                      elsewhere={elsewhere(row.file) ? folderName : null}
                      onPick={() => setPicked(row.file)}
                      onChoose={() => choose(row.file)}
                    />
                  ))}
                </ul>
              )}
              {more && failed === null && sortBy !== 'best' && shownRows !== null && shownRows.length > 1 && (
                <p data-testid="browse-sorted-so-far" className="mt-3 text-[12px] text-muted-foreground">
                  {`Sorted among the ${readSoFar} files read so far. Show more reads the rest.`}
                </p>
              )}
              {more && failed === null && (
                <Button type="button" variant="outline" size="sm" className="mt-3" disabled={loadingMore} onClick={() => void showMore()}>
                  {loadingMore ? 'Reading more…' : 'Show more'}
                </Button>
              )}
              {current?.truncated && failed === null && (
                <p data-testid="browse-truncated" className="mt-3 text-[12px] text-muted-foreground">
                  More files match; narrow the search.
                </p>
              )}
            </div>
          </section>
        </div>
        <DialogFooter className="items-center gap-3 sm:justify-between">
          <div className="min-w-0 flex-1 text-sm" data-testid="browse-picked">
            {picked ? (
              <>
                <span className="block truncate font-medium">{picked.filename}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {pickedPath === null ? 'Folder not known' : pickedPath.length === 0 ? 'Top level' : pickedPath.join(' / ')}
                </span>
              </>
            ) : (
              <span className="text-muted-foreground">No file picked</span>
            )}
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="button" disabled={picked === null} onClick={() => picked && choose(picked)}>
              Choose
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function PlaceGroup({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <h3 className="px-2 text-xs font-medium text-muted-foreground">{name}</h3>
      {children}
    </div>
  )
}

function PlaceButton({ icon, current, onClick, children }: { icon: ReactNode; current: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-current={current ? 'page' : undefined}
      className={cn('justify-start gap-2 font-normal [&_svg]:size-4 [&_svg]:text-muted-foreground', current && 'bg-accent font-medium')}
      onClick={onClick}
    >
      {icon}
      <span className="truncate">{children}</span>
    </Button>
  )
}

function Chip({ pressed, onClick, icon, children }: { pressed: boolean; onClick: () => void; icon?: ReactNode; children: ReactNode }) {
  return (
    <Button
      type="button"
      size="xs"
      variant={pressed ? 'secondary' : 'outline'}
      aria-pressed={pressed}
      className={cn('rounded-full [&_svg]:size-3.5', pressed && 'border border-primary/40')}
      onClick={onClick}
    >
      {icon}
      {children}
    </Button>
  )
}

function Breadcrumb({ place, folders, onFolder }: { place: Place; folders: LibraryFolderView[]; onFolder: (id: number | null) => void }) {
  if (place.kind !== 'folder') {
    const name = { recent: 'Recent', suggested: 'Suggested', printed: 'Printed before' }[place.kind]
    return (
      <nav aria-label="Where" className="text-sm font-medium">
        {name}
      </nav>
    )
  }
  const chain = ancestry(folders, place.id)
  const steps = [{ id: null as number | null, name: 'Top level' }, ...chain.map((folder) => ({ id: folder.id as number | null, name: folder.name }))]
  return (
    <nav aria-label="Where">
      <ol className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
        {steps.map((step, i) => {
          const last = i === steps.length - 1
          return (
            <li key={step.id ?? 'top'} className="flex min-w-0 items-center gap-1">
              {i > 0 && <span aria-hidden className="text-muted-foreground">/</span>}
              {last ? (
                <span aria-current="location" className="truncate font-medium">
                  {step.name}
                </span>
              ) : (
                <Button type="button" variant="link" size="sm" className="h-auto px-0 text-muted-foreground" onClick={() => onFolder(step.id)}>
                  {step.name}
                </Button>
              )}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

function FileItem({
  row,
  view,
  picked,
  elsewhere,
  onPick,
  onChoose,
}: {
  row: Row
  view: View
  picked: boolean
  /** The folder shown, when this hit is in another one. */
  elsewhere: string | null
  onPick: () => void
  onChoose: () => void
}) {
  const note = elsewhere !== null && <span className="block text-xs text-muted-foreground italic">Not in {elsewhere}</span>
  return (
    <li className={cn(elsewhere !== null && 'opacity-60 hover:opacity-100 focus-within:opacity-100')}>
      <button
        type="button"
        aria-pressed={picked}
        aria-label={row.file.filename}
        className={cn(
          'w-full rounded-md border text-left outline-none focus-visible:ring-2 focus-visible:ring-ring',
          view === 'cards' ? 'flex flex-col gap-2 p-2' : 'flex items-start gap-3 border-transparent px-2 py-1.5',
          picked ? 'border-primary bg-primary/5' : 'hover:bg-accent',
        )}
        onClick={onPick}
        onDoubleClick={onChoose}
      >
        {view === 'cards' ? (
          <>
            <Thumb file={row.file} className="aspect-square size-auto w-full" />
            <span className="min-w-0">
              <RowText file={row.file} matches={row.matches} telling={-1} />
              {note}
            </span>
          </>
        ) : (
          <>
            <Thumb file={row.file} />
            <span className="min-w-0 flex-1">
              <RowText file={row.file} matches={row.matches} telling={-1} />
              {note}
            </span>
          </>
        )}
      </button>
    </li>
  )
}
