import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { BoxIcon, FileIcon, LayersIcon, TriangleIcon } from 'lucide-react'
import { ApiError, api } from '../../api/client'
import { searchLibraryRanked, type LibrarySearchType } from '../../api/librarySearch'
import type { LibraryFileSuggestion } from '../../api/types'
import { formatBytes, timeAgo } from '../../lib/format'
import { useDebounced } from '../../lib/useDebounced'
import {
  foldPath,
  fromNameHit,
  fromRanked,
  forgetRecent,
  fromSuggestion,
  localMatches,
  parseQuery,
  passes,
  readRecent,
  rememberRecent,
  tellingFolders,
  toggleTerm,
  withoutPrinted,
  type ChosenFile,
  type LibraryPick,
  type PickMatch,
  type PickRow,
} from './libraryPick'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Command, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { cn } from '@/lib/utils'

/** How long the search waits after the last key before it asks. */
const SEARCH_DEBOUNCE_MS = 250
/** How many hits one page of the ranked search asks for. */
const PAGE = 20
/** How many files a name-only search shows. */
const NAME_SEARCH_SHOWN = 8
/** How many files Recent shows. */
const RECENT_SHOWN = 5
/** The most words Go core's search takes (`internal/librarysearch`). */
const WORDS_MAX = 8

const TYPE_CHIPS: Record<LibrarySearchType, string> = { '3mf': '3MF', stl: 'STL', sliced: 'Sliced' }

/** What a check of the chosen file found: still there, gone (with the file that took its place), or refused by the caller. */
export type FileCheck = { state: 'ok' } | { state: 'gone'; replacement: ChosenFile | null } | { state: 'refused'; message: string }

/** A chosen file found deleted or replaced, and the live file with the same bytes, if any. */
export interface GoneFile {
  file: ChosenFile
  replacement: ChosenFile | null
}

/**
 * The check the picker runs when the caller gives none: the file read alone. A 404 is a
 * file that is gone; any other failure says nothing of it.
 */
async function stillThere(file: ChosenFile): Promise<FileCheck> {
  try {
    await api.getLibraryFile(file.id)
    return { state: 'ok' }
  } catch (caught) {
    if (caught instanceof ApiError && caught.status === 404) return { state: 'gone', replacement: null }
    throw caught
  }
}

/**
 * A Recent file is still the file it was: read by id, with the same name. A file deleted
 * since, or one of the other library (its ids are another set), is not; a failed read says
 * nothing of it.
 */
async function recentStillThere(file: LibraryPick): Promise<boolean> {
  try {
    const entry = await api.getLibraryFile(file.id)
    return entry.filename === file.filename
  } catch (caught) {
    if (caught instanceof ApiError && caught.status === 404) return false
    return true
  }
}

function asPick(file: LibraryFileSuggestion | LibraryPick): LibraryPick {
  return 'file_type' in file ? file : fromSuggestion(file)
}

/** A search's answer, keyed to the request it answers. */
interface Found {
  key: string
  rows: PickRow[]
  next: string | null
  /** Python's name-only search matched more files than it answered. */
  truncated: boolean
  /** Python's name-only search answered. */
  nameOnly: boolean
}

/**
 * #7337 — the library file picker the dialogs share. A combobox over the sections
 * "Suggested" (the caller's), "Recent" (the files chosen in a picker in this browser) and "Best matches" (Go core's ranked search, `searchLibraryRanked`,
 * paged by its cursor; where core does not serve it, Python's name-only search). The words
 * the server matched are marked in the name, the folders, the model and its tags. `type:3mf`,
 * `type:stl`, `type:sliced`, `printed` and `-printed` typed in the field, or the chips, filter.
 * The caller owns the dialog. While a file is chosen the picker checks it again each time the
 * window gets focus back (`check`), and shows a file that was deleted or replaced.
 */
export function LibraryFilePicker({
  label = 'Library file',
  chosen = null,
  onChoose,
  keep,
  types,
  suggested = [],
  scope,
  disabled = false,
  emptyHint = 'Type part of a file, folder or model name.',
  refreshKey = 0,
  check,
  onCheck,
  recheck = true,
  gone,
  onBrowse,
}: {
  label?: string
  /** The file the caller holds as chosen: marked in the list, and checked again on focus. */
  chosen?: ChosenFile | null
  onChoose: (file: LibraryPick) => void
  /** Only the files this keeps are listed, in every section. */
  keep?: (file: LibraryPick) => boolean
  /** Only files of these types are listed; the chips offer only these. */
  types?: readonly LibrarySearchType[]
  /** Files the caller suggests (such as the files a print's job name matches), listed first. */
  suggested?: readonly (LibraryFileSuggestion | LibraryPick)[]
  /** A folder the search starts in (with its subfolders); its chip takes it off. */
  scope?: { folderId: number; name: string }
  disabled?: boolean
  /** What to say while nothing is typed and no file is suggested or recent. */
  emptyHint?: string
  /** A new value searches again: the library changed under the hits (#7335). */
  refreshKey?: number
  /** How to check the chosen file again; by default the file read alone, where a 404 is gone. */
  check?: (file: ChosenFile) => Promise<FileCheck>
  /** What each check that said something of the chosen file found. */
  onCheck?: (file: ChosenFile, result: FileCheck) => void
  /** False holds the checks (while the caller submits). */
  recheck?: boolean
  /** The gone file to show, when the caller holds it; else the picker holds what its checks found. */
  gone?: GoneFile | null
  /** #7338 — the browse dialog; given, the picker offers "Browse all files". */
  onBrowse?: () => void
}) {
  const listId = `library-picker-${useId()}`
  const fieldRef = useRef<HTMLInputElement>(null)
  const [text, setText] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [scoped, setScoped] = useState(true)
  const [recent, setRecent] = useState<LibraryPick[]>(readRecent)
  // The name of a Recent file found gone when chosen.
  const [leftRecent, setLeftRecent] = useState<string | null>(null)
  const [found, setFound] = useState<Found | null>(null)
  const [error, setError] = useState<{ key: string; message: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const choosing = useRef(false)
  const [checkingRecent, setCheckingRecent] = useState(false)
  // A Recent file's read answers late: it chooses nothing once the picker is gone or the caller chose another file.
  const mounted = useRef(true)
  const chosenNow = useRef(chosen?.id ?? null)
  useEffect(() => {
    chosenNow.current = chosen?.id ?? null
  }, [chosen?.id])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  // Once core says it does not serve the ranked search, this picker asks Python only.
  const nameOnly = useRef(false)
  // The open "Show more" read, aborted when the search changes or the picker goes.
  const more = useRef<AbortController | null>(null)
  const open = expanded || chosen === null

  // The filters the field asks for, within the caller's types.
  const typed = parseQuery(text)
  const allowed = types ?? (['3mf', 'stl', 'sliced'] as const)
  const filterTypes = (typed.types.length > 0 ? typed.types : (types ?? [])).filter((type) => allowed.includes(type))
  const noType = typed.types.length > 0 && filterTypes.length === 0
  const folderId = scope && scoped ? scope.folderId : undefined

  const asked = parseQuery(useDebounced(text, SEARCH_DEBOUNCE_MS))
  const askedTypes = (asked.types.length > 0 ? asked.types : (types ?? [])).filter((type) => allowed.includes(type))
  const words = asked.words.slice(0, WORDS_MAX)
  const key = JSON.stringify([words, askedTypes, asked.printed ?? null, folderId ?? null, refreshKey])
  const askedNoType = asked.types.length > 0 && askedTypes.length === 0

  const keepRow = (file: LibraryPick) => (keep?.(file) ?? true) && passes(file, filterTypes, typed.printed)

  useEffect(() => {
    if (!open || words.length === 0 || askedNoType) return
    const controller = new AbortController()
    const q = words.join(' ')
    const ask = async (): Promise<Found> => {
      if (!nameOnly.current) {
        const page = await searchLibraryRanked(
          { q, types: askedTypes, printed: asked.printed, folderId, limit: PAGE },
          controller.signal,
        )
        if (page.served) {
          return { key, rows: page.items.map((hit) => ({ file: fromRanked(hit), matches: hit.matches })), next: page.next_cursor, truncated: false, nameOnly: false }
        }
        nameOnly.current = true
      }
      // Python's search: `types` takes 3MF and STL only, so a sliced filter asks for every printable file and filters here.
      const plain = askedTypes.length > 0 && askedTypes.every((type) => type !== 'sliced')
      const result = await api.searchLibrary(
        { q, all: !plain, ...(plain ? { types: askedTypes as ('3mf' | 'stl')[] } : {}) },
        controller.signal,
      )
      const rows = (result.files ?? [])
        .map(fromNameHit)
        .filter((file) => passes(file, askedTypes, asked.printed) && (folderId === undefined || file.folder_id === folderId))
        .map((file) => ({ file, matches: localMatches(file, words) ?? [] }))
      return { key, rows, next: null, truncated: (result.total ?? 0) > (result.files ?? []).length, nameOnly: true }
    }
    ask().then(
      (answer) => {
        setFound(answer)
        setError(null)
      },
      (caught: unknown) => {
        if (controller.signal.aborted) return
        setError({ key, message: caught instanceof Error ? caught.message : String(caught) })
      },
    )
    return () => controller.abort()
    // `key` holds every input of the search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, open, attempt])

  useEffect(() => () => more.current?.abort(), [key])

  async function showMore() {
    if (!found?.next) return
    more.current?.abort()
    const controller = new AbortController()
    more.current = controller
    setLoadingMore(true)
    try {
      const page = await searchLibraryRanked(
        { q: words.join(' '), types: askedTypes, printed: asked.printed, folderId, limit: PAGE, cursor: found.next },
        controller.signal,
      )
      setFound((prior) =>
        prior && prior.key === key
          ? { ...prior, rows: [...prior.rows, ...page.items.map((hit) => ({ file: fromRanked(hit), matches: hit.matches }))], next: page.next_cursor }
          : prior,
      )
    } catch (caught) {
      if (controller.signal.aborted) return
      setError({ key, message: caught instanceof Error ? caught.message : String(caught) })
    } finally {
      if (more.current === controller) {
        more.current = null
        setLoadingMore(false)
      }
    }
  }

  // The sections. A file is listed once, in the first section that has it.
  const { sections, moreKept } = (() => {
    const seen = new Set<number>()
    const local = (files: LibraryPick[], cap: number, inScope: (file: LibraryPick) => boolean) => {
      const rows: PickRow[] = []
      for (const file of files) {
        if (rows.length >= cap || seen.has(file.id) || !keepRow(file) || !inScope(file)) continue
        const matches = localMatches(file, typed.words)
        if (matches === null) continue
        seen.add(file.id)
        rows.push({ file, matches })
      }
      return rows
    }
    const suggestedRows = local(suggested.map(asPick), Infinity, () => true)
    // A recent file says its own folder only, so in a scope Recent lists the files of that folder.
    const recentRows = local(recent, RECENT_SHOWN, (file) => folderId === undefined || file.folder_id === folderId)
    const current = found !== null && found.key === key && typed.words.length > 0 ? found : null
    const bestAll = (current?.rows ?? []).filter((row) => !seen.has(row.file.id) && keepRow(row.file))
    const best = bestAll.slice(0, current?.nameOnly ? NAME_SEARCH_SHOWN : Infinity)
    return {
      sections: [
        { id: 'suggested', name: 'Suggested', rows: suggestedRows },
        { id: 'recent', name: 'Recent', rows: recentRows },
        { id: 'best', name: 'Best matches', rows: best },
      ].filter((section) => section.rows.length > 0),
      // The name-only search's matches kept past the ones shown.
      moreKept: bestAll.length > best.length,
    }
  })()
  const options = sections.flatMap((section) => section.rows)
  const telling = tellingFolders(options.map((row) => row.file))

  const current = found !== null && found.key === key ? found : null
  const failed = error !== null && error.key === key ? error.message : null
  const searching = typed.words.length > 0 && !noType && failed === null && current === null

  async function choose(row: PickRow, fromRecent = false) {
    // One choice at a time: a second click or Enter while a Recent file is read again waits for none.
    if (disabled || choosing.current) return
    if (fromRecent) {
      choosing.current = true
      setCheckingRecent(true)
      const before = chosenNow.current
      const there = await recentStillThere(row.file).finally(() => {
        choosing.current = false
        setCheckingRecent(false)
      })
      if (!there) {
        forgetRecent(row.file.id)
        // The list follows storage while the picker is shown, whatever the caller chose since.
        if (mounted.current) setRecent(readRecent())
      }
      if (!mounted.current || chosenNow.current !== before) return
      if (!there) {
        setLeftRecent(row.file.filename)
        return
      }
    }
    setLeftRecent(null)
    rememberRecent(row.file)
    setRecent(readRecent())
    setExpanded(false)
    onChoose(row.file)
  }

  // `/` anywhere outside a field focuses the search; with two pickers on the page, the first one takes it.
  // A `/` inside a dialog the picker is not in is the dialog's.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return
      const dialog = target?.closest?.('[role="dialog"], [role="alertdialog"]')
      if (dialog && !dialog.contains(fieldRef.current)) return
      event.preventDefault()
      fieldRef.current?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  // The arrow keys open a folded list; cmdk moves through it, and its Enter never submits the caller's form.
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') setExpanded(true)
  }

  // The chosen file is checked again whenever the window is back: the library may change while it is away.
  const [ownGone, setOwnGone] = useState<GoneFile | null>(null)
  const goneShown = gone !== undefined ? gone : ownGone && chosen && ownGone.file.id === chosen.id ? ownGone : null
  const checkRef = useRef(check ?? stillThere)
  const onCheckRef = useRef(onCheck)
  const heldGone = useRef(gone !== undefined)
  useEffect(() => {
    checkRef.current = check ?? stillThere
    onCheckRef.current = onCheck
    heldGone.current = gone !== undefined
  })
  const chosenId = chosen?.id
  const chosenName = chosen?.filename
  const chosenFolder = chosen?.folder_id ?? null
  useEffect(() => {
    if (chosenId === undefined || chosenName === undefined || !recheck) return
    const file: ChosenFile = { id: chosenId, filename: chosenName, folder_id: chosenFolder }
    let live = true
    let sent = 0
    // The newest check that said something of the file: an older one that lands later is dropped.
    let answered = 0
    const run = () => {
      if (document.visibilityState === 'hidden') return
      const read = ++sent
      checkRef.current(file).then(
        (result) => {
          if (!live || read < answered) return
          answered = read
          onCheckRef.current?.(file, result)
          if (!heldGone.current) setOwnGone(result.state === 'gone' ? { file, replacement: result.replacement } : null)
        },
        () => undefined,
      )
    }
    window.addEventListener('focus', run)
    document.addEventListener('visibilitychange', run)
    return () => {
      live = false
      window.removeEventListener('focus', run)
      document.removeEventListener('visibilitychange', run)
    }
  }, [chosenId, chosenName, chosenFolder, recheck])

  const chosenRow = chosen ? (options.find((row) => row.file.id === chosen.id)?.file ?? recent.find((file) => file.id === chosen.id) ?? fromSuggestion(chosen)) : null

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {goneShown && (
        <Alert className="border-warn/40 bg-warn/10 text-warn">
          <AlertDescription className="flex min-w-0 flex-col items-start gap-2 text-warn">
            <span className="break-words">
              <strong>{goneShown.file.filename}</strong> was deleted or replaced in the library.{' '}
              {goneShown.replacement ? 'The same file is in the library again.' : 'Choose a file again.'}
            </span>
            {goneShown.replacement && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled}
                onClick={() => goneShown.replacement && void choose({ file: fromSuggestion(goneShown.replacement), matches: [] })}
              >
                Use the new copy
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}
      {chosenRow && !open && (
        <div className="flex min-w-0 items-start gap-3 rounded-md border px-3 py-2" data-testid="library-picker-chosen">
          <Thumb file={chosenRow} />
          <div className="min-w-0 flex-1">
            <p className="text-xs text-muted-foreground">Chosen</p>
            <RowText file={chosenRow} matches={[]} telling={-1} />
          </div>
          {goneShown?.file.id === chosenRow.id && (
            <span className="shrink-0 rounded border border-warn/40 px-1.5 text-xs text-warn">
              {goneShown.replacement ? 'Replaced' : 'Removed'}
            </span>
          )}
        </div>
      )}
      <Command shouldFilter={false} label={label} className="gap-2 overflow-visible rounded-none! bg-transparent p-0" onKeyDown={onKeyDown}>
        <span aria-hidden className="text-sm leading-none font-medium select-none" onClick={() => fieldRef.current?.focus()}>
          {label}
        </span>
        <CommandInput
          ref={fieldRef}
          aria-keyshortcuts="/"
          maxLength={200}
          disabled={disabled}
          placeholder="Name, folder or model (press /)"
          value={text}
          onFocus={() => setExpanded(true)}
          onClick={() => setExpanded(true)}
          onValueChange={(next) => {
            setText(next)
            setExpanded(true)
          }}
        />
        {/* The chips take their own keys: cmdk's Enter would not reach them. */}
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filters" onKeyDown={(event) => event.stopPropagation()}>
          {allowed.length > 1 &&
            allowed.map((type) => (
              <Chip key={type} pressed={typed.types.includes(type)} disabled={disabled} onClick={() => setText((now) => toggleTerm(now, `type:${type}`))}>
                {TYPE_CHIPS[type]}
              </Chip>
            ))}
          <Chip
            pressed={typed.printed === true}
            disabled={disabled}
            onClick={() => setText((now) => (typed.printed === true ? withoutPrinted(now) : toggleTerm(withoutPrinted(now), 'printed')))}
          >
            Printed
          </Chip>
          {scope && (
            <Chip pressed={scoped} disabled={disabled} onClick={() => setScoped((now) => !now)}>
              In {scope.name}
            </Chip>
          )}
          {onBrowse && (
            <Button type="button" variant="link" size="sm" className="h-auto px-1" disabled={disabled} onClick={onBrowse}>
              Browse all files
            </Button>
          )}
        </div>
        {open && options.length > 0 && (
          <CommandList label="Library files" aria-busy={checkingRecent} className="rounded-md border">
            {sections.map((section) => (
              <CommandGroup key={section.id} heading={section.name}>
                {section.rows.map((row) => {
                  const about = `${listId}-${row.file.id}`
                  return (
                    <CommandItem
                      key={row.file.id}
                      value={`file-${row.file.id}`}
                      disabled={disabled}
                      data-checked={chosen?.id === row.file.id}
                      aria-label={row.file.filename}
                      aria-describedby={about}
                      className="cursor-pointer items-start gap-3 py-2"
                      onMouseDown={(event) => event.preventDefault()}
                      onSelect={() => void choose(row, section.id === 'recent')}
                    >
                      <Thumb file={row.file} />
                      <div className="min-w-0 flex-1" id={about}>
                        <RowText file={row.file} matches={row.matches} telling={telling.get(row.file.id) ?? -1} />
                      </div>
                    </CommandItem>
                  )
                })}
              </CommandGroup>
            ))}
          </CommandList>
        )}
      </Command>
      {open && (
        <>
          {checkingRecent && (
            <p aria-live="polite" className="text-[13px] text-muted-foreground">
              Checking the file is still there…
            </p>
          )}
          {leftRecent !== null && (
            <p role="status" className="text-[13px] text-warn">
              {leftRecent} is no longer in this library, so it left Recent.
            </p>
          )}
          {failed !== null ? (
            <div className="flex items-center justify-between gap-2">
              <p role="alert" className="text-[13px] text-warn">
                Could not search the library: {failed}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled}
                onClick={() => {
                  setError(null)
                  // An earlier answer for this search would show again with no "Searching…" (#5635).
                  setFound((prior) => (prior !== null && prior.key === key ? null : prior))
                  setAttempt((n) => n + 1)
                }}
              >
                Retry
              </Button>
            </div>
          ) : noType ? (
            <p className="text-[13px] text-muted-foreground">This list has no file of that type.</p>
          ) : searching ? (
            <p className="text-[13px] text-muted-foreground">Searching…</p>
          ) : typed.words.length > 0 && current !== null && options.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No library file matches.</p>
          ) : typed.words.length === 0 && options.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">{emptyHint}</p>
          ) : null}
          {current?.next && failed === null && (
            <Button type="button" variant="outline" size="sm" className="self-start" disabled={disabled || loadingMore} onClick={() => void showMore()}>
              {loadingMore ? 'Reading more…' : 'Show more'}
            </Button>
          )}
          {current?.nameOnly && (current.truncated || moreKept) && (
            <p className="text-xs text-muted-foreground">More files match; narrow the search.</p>
          )}
        </>
      )}
    </div>
  )
}

function Chip({ pressed, disabled, onClick, children }: { pressed: boolean; disabled: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <Button
      type="button"
      size="xs"
      variant={pressed ? 'secondary' : 'outline'}
      aria-pressed={pressed}
      disabled={disabled}
      className={cn('rounded-full', pressed && 'border border-primary/40')}
      onClick={onClick}
    >
      {children}
    </Button>
  )
}

function TypeGlyph({ type }: { type: string }) {
  const Icon = type === 'gcode.3mf' ? LayersIcon : type === '3mf' ? BoxIcon : type === 'stl' ? TriangleIcon : FileIcon
  return <Icon aria-hidden className="size-5 text-muted-foreground" />
}

/** The file's picture where the library has one, else a glyph of its type. */
function Thumb({ file }: { file: LibraryPick }) {
  const [broken, setBroken] = useState(false)
  return (
    <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded bg-muted">
      {file.has_thumbnail && !broken ? (
        <img src={api.libraryThumbnailUrl(file.id)} alt="" loading="lazy" className="size-full object-cover" onError={() => setBroken(true)} />
      ) : (
        <TypeGlyph type={file.file_type} />
      )}
    </span>
  )
}

/** The text with each span marked; spans are half-open, in code points. */
function Marked({ text, spans }: { text: string; spans: readonly { start: number; end: number }[] }) {
  if (spans.length === 0) return <>{text}</>
  const chars = Array.from(text)
  const marked = new Array<boolean>(chars.length).fill(false)
  for (const span of spans) for (let i = Math.max(0, span.start); i < Math.min(chars.length, span.end); i++) marked[i] = true
  const parts: { text: string; mark: boolean }[] = []
  chars.forEach((ch, i) => {
    const last = parts.at(-1)
    if (last && last.mark === marked[i]) last.text += ch
    else parts.push({ text: ch, mark: marked[i] ?? false })
  })
  return (
    <>
      {parts.map((part, i) =>
        part.mark ? (
          <mark key={i} className="rounded-[2px] bg-primary/15 text-foreground">
            {part.text}
          </mark>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </>
  )
}

const TYPE_NAMES: Record<string, string> = { '3mf': '3MF', stl: 'STL', 'gcode.3mf': 'Sliced 3MF' }

function RowText({ file, matches, telling }: { file: LibraryPick; matches: readonly PickMatch[]; telling: number }) {
  const of = (field: PickMatch['field'], index = 0) => matches.filter((m) => m.field === field && m.index === index)
  const path = file.folder_path
  const matchedFolders = matches.filter((m) => m.field === 'path').map((m) => m.index)
  const matchedTags = (file.model?.tags ?? []).map((tag, index) => ({ tag, index })).filter(({ index }) => of('tags', index).length > 0)
  const facts = [
    TYPE_NAMES[file.file_type] ?? file.file_type.toUpperCase(),
    file.size !== null ? formatBytes(file.size) : null,
    file.created_at ? timeAgo(file.created_at) : null,
    file.print_count > 0 ? `printed ${file.print_count} ${file.print_count === 1 ? 'time' : 'times'}` : null,
  ].filter((fact): fact is string => fact !== null)
  return (
    <>
      <span className="block truncate text-sm font-medium" title={file.filename}>
        <Marked text={file.filename} spans={of('name')} />
      </span>
      {path !== null && (
        <span className="block truncate text-xs text-muted-foreground" title={path.length > 0 ? path.join(' / ') : 'Top level'}>
          {path.length === 0
            ? 'Top level'
            : foldPath(path.length, [telling, ...matchedFolders].filter((i) => i >= 0)).map((part, i) => (
                <span key={i}>
                  {i > 0 && ' / '}
                  {part.kind === 'gap' ? (
                    '…'
                  ) : (
                    <span className={cn(part.index === telling && 'font-semibold text-foreground')}>
                      <Marked text={path[part.index] ?? ''} spans={of('path', part.index)} />
                    </span>
                  )}
                </span>
              ))}
        </span>
      )}
      <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        {facts.map((fact) => (
          <span key={fact}>{fact}</span>
        ))}
        {file.model && (
          <span className="min-w-0 truncate">
            Model <Marked text={file.model.name ?? file.model.slug} spans={of('model')} />
          </span>
        )}
        {matchedTags.map(({ tag, index }) => (
          <span key={index} className="rounded border px-1">
            <Marked text={tag} spans={of('tags', index)} />
          </span>
        ))}
      </span>
    </>
  )
}
