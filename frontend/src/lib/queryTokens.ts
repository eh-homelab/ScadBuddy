import { DEFAULT_ACTIVITY_QUERY, joinList, splitList, type ActivityQuery } from './activityQuery'

/** One word of the search box. `key` is null for free text; `start` and `end` are offsets in
 * the text. */
export type Token = { key: string | null; value: string; start: number; end: number }

const KEY = /^[a-z][a-z0-9_.]*$/

/** Splits on white space outside double quotes. `key:value` is a keyed token; the quotes
 * are stripped from the value and `\"` inside them reads as `"`. */
export function tokenize(text: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  while (i < text.length) {
    if (/\s/.test(text[i] ?? '')) {
      i++
      continue
    }
    const start = i
    let raw = ''
    let quoted = false
    while (i < text.length && (quoted || !/\s/.test(text[i] ?? ''))) {
      const c = text[i] ?? ''
      if (quoted && c === '\\' && text[i + 1] === '"') {
        raw += '"'
        i += 2
        continue
      }
      if (c === '"') quoted = !quoted
      else raw += c
      i++
    }
    const colon = text.slice(start, i).indexOf(':')
    const key = colon > 0 ? text.slice(start, start + colon) : ''
    if (KEY.test(key)) {
      // The value starts after the first colon; quotes before it cannot occur in a key.
      const valueText = text.slice(start + colon + 1, i)
      tokens.push({ key, value: unquote(valueText), start, end: i })
    } else {
      tokens.push({ key: null, value: raw, start, end: i })
    }
  }
  return tokens
}

function unquote(text: string): string {
  let out = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i] ?? ''
    if (quoted && c === '\\' && text[i + 1] === '"') {
      out += '"'
      i++
    } else if (c === '"') quoted = !quoted
    else out += c
  }
  return out
}

/** The value as a token needs it: in quotes when it has white space or a quote. */
export function quote(value: string): string {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value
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
    const field = token.key === null ? undefined : ACTIVITY_KEYS[token.key]
    if (token.key !== null && field !== undefined) {
      if (LISTS.has(token.key)) lists[token.key]?.push(token.value)
      else (query[field] as string) = token.value
    } else if (token.key !== null && facetNames.has(token.key)) {
      query.facets[token.key] = token.value
    } else {
      free.push(text.slice(token.start, token.end))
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
  if (query.q.trim()) parts.push(query.q.trim())
  return parts.join(' ')
}
