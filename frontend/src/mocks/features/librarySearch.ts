import { HttpResponse, http } from 'msw'
import type { LibraryEntry, LibraryFolderView } from '../../api/types'
import type {
  LibrarySearchFolder,
  LibrarySearchHit,
  LibrarySearchMatch,
  LibrarySearchModel,
  LibrarySearchType,
} from '../../api/librarySearch'
import * as fixtures from '../fixtures'
import { mockLibraryOutput, mockOutput } from '../handlers'
import { mockLibrarySearchSource } from './library'

/**
 * #7336 — the ranked library search, as Go's `internal/librarysearch` answers it, over the
 * mocked library (`library.ts`). It ranks as core does: each word must match the name, the
 * model's name, a folder or a model tag; a word start scores 1.0, a substring 0.7 and, from
 * 3 characters, a `word_similarity` of at least 0.6 scores 0.6 times it; a word takes its
 * best field by weight; the score is the words' mean plus a quarter of the name's
 * `similarity` to the query. The cursor is the mock's own (an offset), as opaque as core's.
 */

const base = '/api/v1'

/** Whether core serves area `library-search`; off, the route is 404 with no body. */
let served = true
/** Whether the library is the native one; off, the route is 409 `library_not_native`. */
let native = true

export function setLibrarySearchServed(value: boolean): void {
  served = value
}

export function setLibrarySearchNative(value: boolean): void {
  native = value
}

export function reset(): void {
  served = true
  native = true
}

const QUERY_MAX = 200
const WORDS_MAX = 8
const LIMIT_DEFAULT = 20
const LIMIT_MAX = 100
const COPY_IDS_MAX = 10
const FUZZY_MIN = 0.6
const TYPES: Record<string, string> = { '3mf': '3mf', stl: 'stl', sliced: 'gcode.3mf' }
const WEIGHTS = { name: 1, model: 0.8, path: 0.6, tags: 0.5 } as const
type Field = keyof typeof WEIGHTS
const FIELDS: Field[] = ['name', 'model', 'path', 'tags']
const SEPARATOR = /[\s_.()[\]-]/u

const isSeparator = (ch: string) => SEPARATOR.test(ch)

/** The text as the search compares it: lower case, each run of separators one space, trimmed. */
function norm(text: string): string {
  return text.toLowerCase().replace(/[\s_.()[\]-]+/gu, ' ').trim()
}

/** pg_trgm's trigrams of a text, in order: each word of letters and digits padded "  w ". */
function trigramList(text: string): string[] {
  const out: string[] = []
  for (const word of text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
    const padded = Array.from(`  ${word} `)
    for (let i = 0; i + 3 <= padded.length; i++) out.push(padded.slice(i, i + 3).join(''))
  }
  return out
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let common = 0
  for (const g of a) if (b.has(g)) common++
  return common / (a.size + b.size - common)
}

/** pg_trgm's `similarity`. */
export function similarity(a: string, b: string): number {
  return jaccard(new Set(trigramList(a)), new Set(trigramList(b)))
}

/** pg_trgm's `word_similarity`: the best similarity of the word to a run of the text's trigrams. */
export function wordSimilarity(word: string, text: string): number {
  const mine = new Set(trigramList(word))
  const theirs = trigramList(text)
  let best = 0
  for (let i = 0; i < theirs.length; i++) {
    for (let j = i + 1; j <= theirs.length; j++) best = Math.max(best, jaccard(mine, new Set(theirs.slice(i, j))))
  }
  return best
}

type Kind = LibrarySearchMatch['kind']

/** How a word matches a normalised text, and its score before the field's weight. */
function level(word: string, text: string): { kind: Kind; score: number } | null {
  if (text === '') return null
  if (` ${text}`.includes(` ${word}`)) return { kind: 'prefix', score: 1 }
  if (text.includes(word)) return { kind: 'substring', score: 0.7 }
  if (Array.from(word).length >= 3) {
    const ws = wordSimilarity(word, text)
    if (ws >= FUZZY_MIN) return { kind: 'fuzzy', score: 0.6 * ws }
  }
  return null
}

interface Token {
  chars: string[]
  start: number
}

function tokens(text: string): Token[] {
  const chars = Array.from(text.toLowerCase())
  const out: Token[] = []
  for (let i = 0; i < chars.length; ) {
    if (isSeparator(chars[i]!)) {
      i++
      continue
    }
    let j = i
    while (j < chars.length && !isSeparator(chars[j]!)) j++
    out.push({ chars: chars.slice(i, j), start: i })
    i = j
  }
  return out
}

const startsWith = (chars: string[], word: string[], at = 0) =>
  word.length > 0 && at + word.length <= chars.length && word.every((ch, n) => chars[at + n] === ch)

/** The spans of one word in the field it scored by, as core's `Spans`. */
function spans(word: string, field: Field, kind: Kind, texts: string[]): LibrarySearchMatch[] {
  const w = Array.from(word)
  const out: LibrarySearchMatch[] = []
  let best: LibrarySearchMatch | null = null
  let bestSim = -1
  texts.forEach((text, j) => {
    const index = field === 'path' || field === 'tags' ? j : 0
    for (const token of tokens(text)) {
      if (kind === 'prefix' && startsWith(token.chars, w)) {
        out.push({ word, field, index, start: token.start, end: token.start + w.length, kind })
      } else if (kind === 'substring') {
        for (let at = 0; at + w.length <= token.chars.length; ) {
          if (startsWith(token.chars, w, at)) {
            out.push({ word, field, index, start: token.start + at, end: token.start + at + w.length, kind })
            at += w.length
          } else at++
        }
      } else if (kind === 'fuzzy') {
        const sim = similarity(word, token.chars.join(''))
        if (sim > bestSim) {
          bestSim = sim
          best = { word, field, index, start: token.start, end: token.start + token.chars.length, kind }
        }
      }
    }
  })
  if (best && bestSim > 0) out.push(best)
  return out
}

function fileType(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith('.gcode.3mf')) return 'gcode.3mf'
  const dot = lower.lastIndexOf('.')
  return dot < 0 ? '' : lower.slice(dot + 1)
}

function folderPath(folders: LibraryFolderView[], id: number | null | undefined): LibrarySearchFolder[] {
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  const out: LibrarySearchFolder[] = []
  for (let folder = id == null ? undefined : byId.get(id); folder; folder = folder.parent_id == null ? undefined : byId.get(folder.parent_id)) {
    out.unshift({ id: folder.id, name: folder.name })
  }
  return out
}

function modelOf(file: LibraryEntry): LibrarySearchModel | null {
  const outputId = mockLibraryOutput(file.id)
  const slug = outputId === undefined ? undefined : mockOutput(outputId)?.slug
  if (!slug) return null
  const model = fixtures.models.find((row) => row.slug === slug)
  return { slug, name: model?.name ?? null, tags: model?.tags ?? [] }
}

/** The mock's stand-in for a file's SHA-256: its name and size, so the two uploads of one output are copies. */
const shaOf = (file: LibraryEntry) => `mock:${file.filename}:${file.file_size ?? 0}`

interface Ranked {
  hit: LibrarySearchHit
}

function rank(words: string[], query: string, files: LibraryEntry[], trashed: Set<number>, folders: LibraryFolderView[]): Ranked[] {
  const live = files.filter((file) => !trashed.has(file.id))
  const out: Ranked[] = []
  for (const file of files) {
    const path = folderPath(folders, file.folder_id)
    const model = modelOf(file)
    const texts: Record<Field, string[]> = {
      name: [file.filename],
      model: model?.name ? [model.name] : [],
      path: path.map((folder) => folder.name),
      tags: model?.tags ?? [],
    }
    const normalised: Record<Field, string> = {
      name: norm(file.filename),
      model: norm(model?.name ?? ''),
      path: norm(path.map((folder) => folder.name).join(' ')),
      tags: norm((model?.tags ?? []).join(' ')),
    }
    let total = 0
    const matches: LibrarySearchMatch[] = []
    let all = true
    for (const word of words) {
      let best: { field: Field; kind: Kind; score: number } | null = null
      for (const field of FIELDS) {
        const found = level(word, normalised[field])
        if (found && (!best || WEIGHTS[field] * found.score > best.score)) {
          best = { field, kind: found.kind, score: WEIGHTS[field] * found.score }
        }
      }
      if (!best) {
        all = false
        break
      }
      total += best.score
      matches.push(...spans(word, best.field, best.kind, texts[best.field]))
    }
    if (!all) continue
    const sha256 = shaOf(file)
    const copyIds = live.filter((other) => other.id !== file.id && shaOf(other) === sha256).map((other) => other.id).sort((a, b) => a - b)
    const type = fileType(file.filename)
    out.push({
      hit: {
        id: file.id,
        name: file.filename,
        file_type: type,
        sliced: type === 'gcode.3mf',
        folder_id: file.folder_id ?? null,
        folder_path: path,
        size: file.file_size ?? 0,
        sha256,
        created_at: file.created_at ?? '2026-09-20T12:00:00Z',
        updated_at: file.created_at ?? '2026-09-20T12:00:00Z',
        has_thumbnail: file.has_thumbnail ?? false,
        output_id: mockLibraryOutput(file.id) ?? null,
        per_print: file.per_print ?? false,
        trashed: trashed.has(file.id),
        print_count: file.print_count ?? 0,
        model,
        score: Math.round((total / words.length + 0.25 * similarity(query, normalised.name)) * 1e6) / 1e6,
        matches,
        copies: copyIds.length,
        copy_ids: copyIds.slice(0, COPY_IDS_MAX),
      },
    })
  }
  out.sort(
    (a, b) =>
      b.hit.score - a.hit.score ||
      b.hit.updated_at.localeCompare(a.hit.updated_at) ||
      b.hit.print_count - a.hit.print_count ||
      b.hit.id - a.hit.id,
  )
  return out
}

function invalid(loc: string, msg: string) {
  return HttpResponse.json(
    { title: 'Unprocessable Content', status: 422, detail: 'the request did not match the expected shape', errors: [{ loc: ['query', loc], msg }] },
    { status: 422 },
  )
}

export const handlers = [
  http.get(`${base}/library/search`, ({ request }) => {
    if (!served) return new HttpResponse(null, { status: 404 })
    const params = new URL(request.url).searchParams
    const q = params.get('q') ?? ''
    if (q.length === 0 || Array.from(q).length > QUERY_MAX) return invalid('q', 'Field required')
    const words = norm(q).split(' ').filter(Boolean)
    if (words.length > WORDS_MAX) return invalid('q', `q holds at most ${WORDS_MAX} words`)
    const types: string[] = []
    for (const t of params.getAll('type')) {
      const type = TYPES[t as LibrarySearchType]
      if (!type) return invalid('type', 'Input should be 3mf, stl or sliced')
      if (!types.includes(type)) types.push(type)
    }
    const limit = params.has('limit') ? Number(params.get('limit')) : LIMIT_DEFAULT
    if (!Number.isInteger(limit) || limit < 1 || limit > LIMIT_MAX) return invalid('limit', `Input should be 1 to ${LIMIT_MAX}`)
    if (!native) {
      return HttpResponse.json(
        { title: 'Conflict', status: 409, detail: "the library is Bambuddy's", reason: 'library_not_native' },
        { status: 409 },
      )
    }
    if (words.length === 0) return invalid('q', 'q holds no word to search for')
    const source = mockLibrarySearchSource()
    const folderId = params.has('folder_id') ? Number(params.get('folder_id')) : null
    if (folderId !== null && !source.folders.some((folder) => folder.id === folderId)) {
      return HttpResponse.json(
        { title: 'Not Found', status: 404, detail: 'no library folder has this id', reason: 'folder_not_found' },
        { status: 404 },
      )
    }
    const printed = params.has('printed') ? params.get('printed') === 'true' : null
    const includeTrash = params.get('include_trash') === 'true'
    const key = JSON.stringify([words, [...types].sort(), folderId, printed, includeTrash])
    let offset = 0
    const cursor = params.get('cursor')
    if (cursor !== null) {
      try {
        const read = JSON.parse(atob(cursor)) as { k: string; o: number }
        if (read.k !== key) return invalid('cursor', 'the cursor belongs to another search')
        offset = read.o
      } catch {
        return invalid('cursor', 'not a cursor this route gave')
      }
    }
    const files = includeTrash ? [...source.live, ...source.trashed] : source.live
    const trashed = new Set(source.trashed.map((file) => file.id))
    const hits = rank(words, words.join(' '), files, trashed, source.folders)
      .map((ranked) => ranked.hit)
      .filter((hit) => types.length === 0 || types.includes(hit.file_type))
      .filter((hit) => folderId === null || hit.folder_path.some((folder) => folder.id === folderId))
      .filter((hit) => printed === null || hit.print_count > 0 === printed)
    const items = hits.slice(offset, offset + limit)
    const more = offset + limit < hits.length
    return HttpResponse.json({
      query: q,
      words,
      items,
      next_cursor: more ? btoa(JSON.stringify({ k: key, o: offset + limit })) : null,
    })
  }),
]
