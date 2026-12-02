import { DEFAULT_ACTIVITY_QUERY, joinList, splitList, type ActivityQuery } from './activityQuery'

/** One word of the search box. `key` is null for free text; `start` and `end` are offsets in
 * the text. */
export type Token = { key: string | null; value: string; start: number; end: number }

const KEY = /^[a-z][a-z0-9_.]*$/

/** Splits on white space outside double quotes. `key:value` is a keyed token; the quotes
 * are stripped from the value, and `\"` and `\\` inside them read as `"` and `\`. */
export function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < text.length) {
    if (/\s/.test(text[i] ?? '')) {
      i++
      continue
    }
    const start = i
    let quoted = false
    while (i < text.length && (quoted || !/\s/.test(text[i] ?? ''))) {
      const c = text[i] ?? ''
      if (quoted && c === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) i++
      else if (c === '"') quoted = !quoted
      i++
    }
    const word = text.slice(start, i)
    const colon = word.indexOf(':')
    if (colon > 0 && KEY.test(word.slice(0, colon))) {
      tokens.push({ key: word.slice(0, colon), value: unquote(word.slice(colon + 1)), start, end: i })
    } else {
      tokens.push({ key: null, value: unquote(word), start, end: i })
    }
  }
  return tokens
}

function unquote(text: string): string {
  let out = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? ''
    if (quoted && c === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) {
      out += text[i + 1]
      i++
    } else if (c === '"') quoted = !quoted
    else out += c
  }
  return out
}

/** The value as a token needs it: in quotes when it has white space, a quote or a backslash. */
export function quote(value: string, always = false): string {
  return always || /[\s"\\]/.test(value) ? `"${value.replace(/[\\"]/g, '\\$&')}"` : value
}

/** The search box's key for each query field. */
export const ACTIVITY_KEYS: Record<string, keyof ActivityQuery> = {
  kind: 'kind',
  status: 'status',
  by: 'principal',
  tool: 'tool',
  subject: 'subject',
}

const LISTS = new Set(['kind', 'status'])

/** The query a text means. `kind` and `status` collect into comma lists; a key in
 * `facetNames` sets that facet; every other token joins `q` as typed. The range is the
 * base's. */
export function queryFromText(
  text: string,
  facetNames: ReadonlySet<string>,
  base: ActivityQuery,
): ActivityQuery {
  const query: ActivityQuery = {
    ...DEFAULT_ACTIVITY_QUERY,
    from: base.from,
    to: base.to,
    facets: {},
  }
  const lists: Record<string, string[]> = { kind: [], status: [] }
  const free: string[] = []
  for (const token of tokenize(text)) {
    // A key with no value yet is being typed: it filters nothing and is not free text.
    if (token.key !== null && token.value === '') continue
    const field =
      token.key !== null && Object.hasOwn(ACTIVITY_KEYS, token.key) ? ACTIVITY_KEYS[token.key] : undefined
    if (token.key !== null && field !== undefined) {
      if (LISTS.has(token.key)) lists[token.key]?.push(token.value)
      else (query[field] as string) = token.value
    } else if (token.key !== null && facetNames.has(token.key)) {
      query.facets[token.key] = token.value
    } else {
      free.push(token.key === null ? token.value : text.slice(token.start, token.end))
    }
  }
  query.kind = joinList(lists.kind ?? [])
  query.status = joinList(lists.status ?? [])
  query.q = free.join(' ')
  return query
}

/** The text a query is shown as: kind, status, by, tool, subject, facets, then `q`. */
export function textFromQuery(query: ActivityQuery): string {
  const parts: string[] = []
  for (const value of splitList(query.kind)) parts.push(`kind:${quote(value)}`)
  for (const value of splitList(query.status)) parts.push(`status:${quote(value)}`)
  if (query.principal) parts.push(`by:${quote(query.principal)}`)
  if (query.tool) parts.push(`tool:${quote(query.tool)}`)
  if (query.subject) parts.push(`subject:${quote(query.subject)}`)
  for (const [name, value] of Object.entries(query.facets)) {
    if (value !== '') parts.push(`${name}:${quote(value)}`)
  }
  parts.push(...freeWords(query.q))
  return parts.join(' ')
}

/**
 * Free text as box words: each word is quoted when it has a quote or a backslash, or is
 * shaped like `key:value`, so it reads back as the same free text. With `keys`, only a
 * `key:value` word whose key is one of them is quoted: the others read back as free text
 * unquoted.
 */
function freeWords(free: string, keys?: ReadonlySet<string>): string[] {
  const words: string[] = []
  for (const word of free.split(/\s+/)) {
    if (word === '') continue
    const colon = word.indexOf(':')
    const keyed = colon > 0 && KEY.test(word.slice(0, colon)) && (keys === undefined || keys.has(word.slice(0, colon)))
    words.push(quote(word, keyed || /["\\]/.test(word)))
  }
  return words
}

/**
 * A list page's box text, read: the values of each key in `keys`, in the order typed, and
 * the rest as free text. A keyed token whose key is not in `keys` stays in the free text as
 * typed. A key with no value yet is being typed, so it is in neither.
 */
export function readQueryText(text: string, keys: ReadonlySet<string>): { values: Map<string, string[]>; free: string } {
  const values = new Map<string, string[]>()
  const free: string[] = []
  for (const token of tokenize(text)) {
    if (token.key !== null && token.value === '') continue
    if (token.key !== null && keys.has(token.key)) values.set(token.key, [...(values.get(token.key) ?? []), token.value])
    else free.push(token.key === null ? token.value : text.slice(token.start, token.end))
  }
  return { values, free: free.join(' ') }
}

/**
 * A list page's box text, written: each `[key, value]` with a value as `key:value`, then the
 * free text. `keys` are the box's keys, when free text may hold `key:value` words of its own
 * (a Filament tab's property search, `gtin:…`): those of other keys stay unquoted.
 */
export function writeQueryText(pairs: ReadonlyArray<readonly [string, string]>, free: string, keys?: ReadonlySet<string>): string {
  const parts = pairs.filter(([, value]) => value !== '').map(([key, value]) => `${key}:${quote(value)}`)
  return [...parts, ...freeWords(free, keys)].join(' ')
}
