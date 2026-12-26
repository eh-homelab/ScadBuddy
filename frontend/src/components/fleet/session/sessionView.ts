import type { SessionEvent, SessionFile, SessionTouch } from '../../../api/fleetSession'

/** #9414 — the fleet session page's rules, apart from the page so they test alone. */

/**
 * The GitHub `owner/repo` a git remote names (https, ssh or `git@github.com:` form), or null for
 * a remote on another host or none.
 */
export function githubRepo(remote: string | null): string | null {
  if (!remote) return null
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com(?::\d+)?\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote)
  return m ? `${m[1]}/${m[2]}` : null
}

/** One row of the messages: an event, and for a tool call the result that answered it. */
export interface ThreadItem {
  event: SessionEvent
  result?: SessionEvent
}

/**
 * The events as the page shows them: each tool result under the call it answers (by
 * `tool_use_id`), the rest in order. A result whose call is not in `events` (an earlier page
 * the page did not read) stands alone.
 */
export function threadOf(events: readonly SessionEvent[]): ThreadItem[] {
  const out: ThreadItem[] = []
  const calls = new Map<string, ThreadItem>()
  for (const event of events) {
    if (event.kind === 'tool_result' && event.tool_use_id) {
      const call = calls.get(event.tool_use_id)
      if (call && !call.result) {
        call.result = event
        continue
      }
    }
    const item: ThreadItem = { event }
    if (event.kind === 'tool_call' && event.tool_use_id) calls.set(event.tool_use_id, item)
    out.push(item)
  }
  return out
}

export interface DiffLine {
  op: ' ' | '-' | '+'
  text: string
}

/** The most lines a diff compares line by line; past it, every old line is removed and every new one added. */
const DIFF_LINES_MAX = 2000

const linesOf = (text: string) => {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/** A line diff of an edit's old and new text (the longest common subsequence of lines). */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = linesOf(before)
  const b = linesOf(after)
  if (a.length > DIFF_LINES_MAX || b.length > DIFF_LINES_MAX) {
    return [...a.map((text) => ({ op: '-' as const, text })), ...b.map((text) => ({ op: '+' as const, text }))]
  }
  // common[i][j] is the longest common run of a[i:] and b[j:].
  const common = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!)
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ op: ' ', text: a[i]! })
      i++
      j++
    } else if (common[i + 1]![j]! >= common[i]![j + 1]!) {
      out.push({ op: '-', text: a[i++]! })
    } else {
      out.push({ op: '+', text: b[j++]! })
    }
  }
  while (i < a.length) out.push({ op: '-', text: a[i++]! })
  while (j < b.length) out.push({ op: '+', text: b[j++]! })
  return out
}

/** The tools that change a file, whose input holds the change. */
export const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])

export interface TouchGroup {
  path: string
  tools: SessionTouch[]
  lastAt: string
  edited: boolean
}

/** The touches by path, the most recently touched path first, its edits first. */
export function groupTouches(touches: readonly SessionTouch[]): TouchGroup[] {
  const byPath = new Map<string, TouchGroup>()
  for (const touch of touches) {
    const group = byPath.get(touch.path) ?? { path: touch.path, tools: [], lastAt: touch.last_at, edited: false }
    group.tools.push(touch)
    if (Date.parse(touch.last_at) > Date.parse(group.lastAt)) group.lastAt = touch.last_at
    group.edited ||= EDIT_TOOLS.has(touch.tool)
    byPath.set(touch.path, group)
  }
  for (const group of byPath.values()) {
    group.tools.sort((x, y) => Number(EDIT_TOOLS.has(y.tool)) - Number(EDIT_TOOLS.has(x.tool)) || x.tool.localeCompare(y.tool))
  }
  return [...byPath.values()].sort((x, y) => Date.parse(y.lastAt) - Date.parse(x.lastAt) || x.path.localeCompare(y.path))
}

const TEXT_NAME = /\.(?:txt|md|markdown|json|jsonl|ndjson|log|out|output|csv|tsv|ya?ml|toml|ini|xml|html?|css|js|mjs|ts|tsx|jsx|py|go|rs|sh|sql|diff|patch|scad)$/i

/** Whether the page shows a file as text: a text or JSON type, or a text name. */
export function isTextFile(file: Pick<SessionFile, 'path' | 'media_type'>): boolean {
  return file.media_type.startsWith('text/') || /json/.test(file.media_type) || TEXT_NAME.test(file.path)
}

/** Whether the page shows a file as a picture. */
export const isImageFile = (file: Pick<SessionFile, 'media_type'>) => /^image\/(?:png|jpeg|gif|webp)$/.test(file.media_type)

const PACKAGE_DIRS = new Set(['node_modules', 'site-packages', '__pycache__'])
/** The dirs a session's own programs write in. Of the others, which a person or Claude Code fills, fleetd leaves out only a `node_modules`. */
const WORK_DIRS = new Set(['scratchpad', 'tasks'])

/**
 * The files that a tool can make again, by path: those in a `PACKAGE_DIRS` dir, a cargo `target`, or, outside a git
 * checkout, an unpacked Zig release (a `lib/std/std.zig`, as its binary may be too large to be here) or a Go vendor dir (a
 * `modules.txt` with only dirs named for a host beside it). It hides none that fleetd uploads
 * (`tools/go/fleetd/internal/discover/checkout.go`, #11595), so a dir that only a file's content tells from a person's own
 * stays: a cache's `CACHEDIR.TAG` counts only with a signature in it. The vectors that both tests read:
 * `tools/go/fleetd/testdata/made-again-vectors.json`.
 */
export function madeAgain(files: readonly Pick<SessionFile, 'path'>[]): Set<string> {
  const caches = new Set<string>()
  const checkouts = new Set<string>()
  for (const { path } of files) {
    const git = /^(.+?)\/\.git(?:\/|$)/.exec(path)
    if (git?.[1]) checkouts.add(git[1])
  }
  const inCheckout = (dir: string) => dir.split('/').some((_, i, names) => checkouts.has(names.slice(0, i + 1).join('/')))
  // Beside its modules.txt a Go vendor dir holds only dirs named for a host.
  const isGoVendor = (dir: string) => {
    const inside = files.filter(({ path }) => path.startsWith(`${dir}/`)).map(({ path }) => path.slice(dir.length + 1))
    return inside.length > 1 && inside.every((path) => path === 'modules.txt' || /^[^/]+\.[a-z]+\//.test(path))
  }
  for (const { path } of files) {
    const dir = path.slice(0, path.lastIndexOf('/'))
    if (dir.includes('/') && path.endsWith('/target/.rustc_info.json')) caches.add(dir)
    const zig = path.endsWith('/lib/std/std.zig') ? path.slice(0, -'/lib/std/std.zig'.length) : ''
    if (zig.includes('/') && !inCheckout(zig)) caches.add(zig)
    if (dir.includes('/') && path.endsWith('/modules.txt') && !inCheckout(dir) && isGoVendor(dir)) caches.add(dir)
  }
  const isMadeAgain = (path: string) => {
    const dirs = path.split('/').slice(0, -1)
    if (!WORK_DIRS.has(dirs[0] ?? '')) return dirs.includes('node_modules')
    return dirs.some((name, i) => PACKAGE_DIRS.has(name) || caches.has(dirs.slice(0, i + 1).join('/')))
  }
  return new Set(files.map((file) => file.path).filter(isMadeAgain))
}

/** A size in bytes, for people. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
