import type { LibrarySearchHit as RankedHit, LibrarySearchMatch, LibrarySearchType } from '../../api/librarySearch'
import type { LibraryEntry, LibraryFileSuggestion, LibrarySearchHit as NameHit } from '../../api/types'

/**
 * #7337 — one library file as `LibraryFilePicker` lists it, whichever search found it: Go
 * core's ranked search, Python's name-only search, the caller's suggestions or the files
 * chosen before. A field the source does not state is null (or 0, false, empty).
 */
export interface LibraryPick {
  id: number
  filename: string
  folder_id: number | null
  /** The folder names from the top, empty for the top level; null when the source does not say. */
  folder_path: string[] | null
  /** `3mf`, `stl`, `gcode.3mf`… lower case. */
  file_type: string
  sliced: boolean
  per_print: boolean
  has_thumbnail: boolean
  size: number | null
  created_at: string | null
  print_count: number
  model: { slug: string; name: string | null; tags: string[] } | null
}

/** A file the caller chose: its id and name are enough to show it. */
export interface ChosenFile {
  id: number
  filename: string
  folder_id?: number | null
}

/** Where a search word matched in a row: the server's spans, or the picker's own for a local row. */
export type PickMatch = Pick<LibrarySearchMatch, 'field' | 'index' | 'start' | 'end'>

export interface PickRow {
  file: LibraryPick
  matches: PickMatch[]
}

/** A file's type from its name: `gcode.3mf` for a sliced 3MF, else the extension. */
export function typeOfName(filename: string): string {
  const lower = filename.toLowerCase()
  if (lower.endsWith('.gcode.3mf')) return 'gcode.3mf'
  const dot = lower.lastIndexOf('.')
  return dot < 0 ? '' : lower.slice(dot + 1)
}

export function fromRanked(hit: RankedHit): LibraryPick {
  return {
    id: hit.id,
    filename: hit.name,
    folder_id: hit.folder_id,
    folder_path: hit.folder_path.map((folder) => folder.name),
    file_type: hit.file_type.toLowerCase(),
    sliced: hit.sliced,
    per_print: hit.per_print,
    has_thumbnail: hit.has_thumbnail,
    size: hit.size,
    created_at: hit.created_at,
    print_count: hit.print_count,
    model: hit.model ? { slug: hit.model.slug, name: hit.model.name, tags: hit.model.tags } : null,
  }
}

export function fromNameHit(hit: NameHit): LibraryPick {
  return {
    id: hit.id,
    filename: hit.filename,
    folder_id: hit.folder_id ?? null,
    folder_path: hit.folder_path ?? [],
    file_type: hit.file_type.toLowerCase(),
    sliced: hit.sliced ?? false,
    per_print: hit.per_print ?? false,
    has_thumbnail: hit.has_thumbnail ?? false,
    size: hit.file_size ?? null,
    created_at: hit.created_at ?? null,
    print_count: hit.print_count ?? 0,
    model: null,
  }
}

/** #7338 — a row of a folder's listing, with the folder names from the top (empty for the top level). */
export function fromEntry(entry: LibraryEntry, folderPath: string[]): LibraryPick {
  return {
    id: entry.id,
    filename: entry.filename,
    folder_id: entry.folder_id ?? null,
    folder_path: folderPath,
    file_type: entry.file_type.toLowerCase(),
    sliced: entry.sliced,
    per_print: entry.per_print,
    has_thumbnail: entry.has_thumbnail,
    size: entry.file_size ?? null,
    created_at: entry.created_at ?? null,
    print_count: entry.print_count,
    model: null,
  }
}

export function fromSuggestion(file: LibraryFileSuggestion | ChosenFile): LibraryPick {
  const type = typeOfName(file.filename)
  return {
    id: file.id,
    filename: file.filename,
    folder_id: file.folder_id ?? null,
    folder_path: null,
    file_type: type,
    sliced: type === 'gcode.3mf',
    per_print: false,
    has_thumbnail: false,
    size: null,
    created_at: null,
    print_count: 0,
    model: null,
  }
}

export function asPick(file: LibraryFileSuggestion | LibraryPick): LibraryPick {
  return 'file_type' in file ? file : fromSuggestion(file)
}

/** The route's type names, and the file type each stands for. */
export const SEARCH_TYPES: Record<LibrarySearchType, string> = { '3mf': '3mf', stl: 'stl', sliced: 'gcode.3mf' }

/** What the field holds: the words to search for, and the filters typed as terms. */
export interface PickerQuery {
  words: string[]
  types: LibrarySearchType[]
  printed: boolean | undefined
}

const TYPE_TERM = /^type:(.*)$/i

/**
 * The field's text as a search: `type:3mf`, `type:stl` and `type:sliced` are type filters,
 * `printed` keeps printed files and `-printed` keeps files never printed; every other word
 * is searched for.
 */
export function parseQuery(text: string): PickerQuery {
  const words: string[] = []
  const types: LibrarySearchType[] = []
  let printed: boolean | undefined
  for (const term of text.trim().split(/\s+/).filter(Boolean)) {
    const lower = term.toLowerCase()
    const type = TYPE_TERM.exec(lower)?.[1]
    if (type !== undefined && type in SEARCH_TYPES) {
      if (!types.includes(type as LibrarySearchType)) types.push(type as LibrarySearchType)
    } else if (lower === 'printed') printed = true
    else if (lower === '-printed') printed = false
    else words.push(term)
  }
  return { words, types, printed }
}

/** The text with one term added, or taken out when it is there (the chips' toggle). */
export function toggleTerm(text: string, term: string): string {
  const terms = text.trim().split(/\s+/).filter(Boolean)
  const lower = term.toLowerCase()
  const kept = terms.filter((t) => t.toLowerCase() !== lower)
  const next = kept.length === terms.length ? [...kept, term] : kept
  return next.join(' ') + (next.length > 0 ? ' ' : '')
}

/** The text with every term of a filter taken out: `printed` and `-printed` are one filter. */
export function withoutPrinted(text: string): string {
  const next = text.trim().split(/\s+/).filter((t) => t !== '' && !/^-?printed$/i.test(t))
  return next.join(' ') + (next.length > 0 ? ' ' : '')
}

/** Whether a row passes the filters: one of the types (any when none) and the printed state. */
export function passes(file: LibraryPick, types: readonly LibrarySearchType[], printed: boolean | undefined): boolean {
  if (types.length > 0 && !types.some((type) => SEARCH_TYPES[type] === file.file_type)) return false
  if (printed !== undefined && file.print_count > 0 !== printed) return false
  return true
}

/** Python's `bambuddy/library_listing.py` `_SEPARATORS`. */
const SEPARATORS = /[\s_\-.()[\]]+/

/**
 * One code point folded as Python's `str.casefold` folds it: `ß` and `ẞ` to `ss`, `ς` to
 * `σ`, `ﬁ` to `fi`, while `ı` stays `ı`. Checked over every code point against Python 3.12's
 * `casefold` (Unicode 15.0); letters a later Unicode version gave a case may fold here and
 * not there.
 */
export function foldCase(ch: string): string {
  return ch === '\u0131' ? ch : ch.toLowerCase().toUpperCase().toLowerCase()
}

/**
 * The spans of each word in a row's name and folders, found on the client (case folded as
 * Python's search folds it, `foldCase`; spans in code points of the text): for the rows no
 * ranked search scored. A word is split on the separators
 * Python's name-only search splits on; a part that matches neither is no match, so the row
 * is left out (`null`).
 */
export function localMatches(file: LibraryPick, words: readonly string[]): PickMatch[] | null {
  const out: PickMatch[] = []
  const fields: { field: PickMatch['field']; index: number; text: string }[] = [
    { field: 'name', index: 0, text: file.filename },
    ...(file.folder_path ?? []).map((text, index) => ({ field: 'path' as const, index, text })),
  ]
  // Python's name-only search splits the query and the text on its separators
  // (`bambuddy/library_listing.py` `_SEPARATORS`); a term holds none, so one is matched
  // against the text with each separator as a space, which keeps the spans' places.
  // A code point may fold to more than one (`ß` to `ss`): each folded one keeps the place of
  // the code point it came from, so a span covers whole code points of the text.
  const terms = words.flatMap((word) => Array.from(word, foldCase).join('').split(SEPARATORS).filter(Boolean))
  for (const term of terms) {
    const needle = Array.from(term)
    let found = false
    for (const { field, index, text } of fields) {
      const hay: string[] = []
      const from: number[] = []
      Array.from(text).forEach((ch, place) => {
        for (const part of foldCase(ch)) {
          hay.push(SEPARATORS.test(part) ? ' ' : part)
          from.push(place)
        }
      })
      for (let at = 0; at + needle.length <= hay.length; at++) {
        if (needle.every((ch, n) => hay[at + n] === ch)) {
          out.push({ field, index, start: from[at]!, end: from[at + needle.length - 1]! + 1 })
          found = true
          break
        }
      }
    }
    if (!found) return null
  }
  return out
}

/**
 * For each row, the folder that tells it apart from the other rows with the same name: the
 * first folder from the top where its path differs from each other one's. -1 when no other
 * row has its name, or when the paths cannot be told apart.
 */
export function tellingFolders(rows: readonly LibraryPick[]): Map<number, number> {
  const byName = new Map<string, LibraryPick[]>()
  for (const row of rows) {
    const key = row.filename.toLowerCase()
    byName.set(key, [...(byName.get(key) ?? []), row])
  }
  const out = new Map<number, number>()
  for (const row of rows) {
    const others = (byName.get(row.filename.toLowerCase()) ?? []).filter((other) => other.id !== row.id)
    let at = -1
    if (others.length > 0) {
      const path = row.folder_path ?? []
      at = path.findIndex((name, i) => others.every((other) => other.folder_path?.[i] !== name))
    }
    out.set(row.id, at)
  }
  return out
}

/** One part of a folded path: a folder by its index, or the "…" that stands for the folders left out. */
export type PathPart = { kind: 'folder'; index: number } | { kind: 'gap' }

/**
 * The folders a row shows: the top one, the last one, the telling one and each folder a word
 * matched; the runs left out between them fold into one "…".
 */
export function foldPath(length: number, keep: Iterable<number>): PathPart[] {
  const kept = new Set<number>([0, length - 1, ...keep])
  const out: PathPart[] = []
  for (let i = 0; i < length; i++) {
    if (kept.has(i)) out.push({ kind: 'folder', index: i })
    else if (out.at(-1)?.kind !== 'gap') out.push({ kind: 'gap' })
  }
  return out
}

/** The files chosen in a picker, newest first, kept in this browser. */
export const RECENT_KEY = 'scadbuddy.library-picker.recent'
const RECENT_KEPT = 20

export function readRecent(): LibraryPick[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY)
    const read: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(read) ? (read as LibraryPick[]).filter((row) => typeof row?.id === 'number' && typeof row.filename === 'string') : []
  } catch {
    return []
  }
}

export function rememberRecent(file: LibraryPick): void {
  try {
    const next = [file, ...readRecent().filter((row) => row.id !== file.id)].slice(0, RECENT_KEPT)
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    // Storage blocked or full: the picker still chooses, with no Recent.
  }
}

/** Takes one file out of Recent. */
export function forgetRecent(id: number): void {
  try {
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(readRecent().filter((row) => row.id !== id)))
  } catch {
    // Storage blocked or full: Recent keeps the file.
  }
}

export function forgetRecentForTests(): void {
  window.localStorage.removeItem(RECENT_KEY)
}
