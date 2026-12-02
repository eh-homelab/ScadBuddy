import { describe, expect, it } from 'vitest'
import { DEFAULT_ACTIVITY_QUERY } from './activityQuery'
import { queryFromText, quote, textFromQuery, tokenize } from './queryTokens'

const NO_FACETS = new Set<string>()

describe('tokenize', () => {
  it('splits on white space and reads key:value', () => {
    expect(tokenize('kind:print  status:failed lid')).toEqual([
      { key: 'kind', value: 'print', start: 0, end: 10 },
      { key: 'status', value: 'failed', start: 12, end: 25 },
      { key: null, value: 'lid', start: 26, end: 29 },
    ])
  })
  it('keeps white space and colons inside quotes, and strips them', () => {
    const [token] = tokenize('subject:"project-name:My lid"')
    expect(token?.key).toBe('subject')
    expect(token?.value).toBe('project-name:My lid')
  })
  it('treats a key that is not lower-case as free text', () => {
    expect(tokenize('Foo:bar')[0]?.key).toBeNull()
  })
})

describe('quote', () => {
  it('wraps a value with white space or a quote', () => {
    expect(quote('a')).toBe('a')
    expect(quote('a b')).toBe('"a b"')
    expect(quote('a"b')).toBe('"a\\"b"')
  })
})

describe('queryFromText', () => {
  it('round-trips', () => {
    const text = 'kind:render kind:print by:browser subject:"a b" lid'
    const query = queryFromText(text, NO_FACETS, DEFAULT_ACTIVITY_QUERY)
    expect(query.kind).toBe('render,print')
    expect(query.principal).toBe('browser')
    expect(query.subject).toBe('a b')
    expect(query.q).toBe('lid')
    expect(textFromQuery(query)).toBe(text)
  })
  it('sends an unknown key to q whole', () => {
    expect(queryFromText('colour:red', NO_FACETS, DEFAULT_ACTIVITY_QUERY).q).toBe('colour:red')
  })
  it('sets a facet named by the caller', () => {
    const query = queryFromText('slug:box', new Set(['slug']), DEFAULT_ACTIVITY_QUERY)
    expect(query.facets).toEqual({ slug: 'box' })
    expect(textFromQuery(query)).toBe('slug:box')
  })
  it('keeps the base range', () => {
    const base = { ...DEFAULT_ACTIVITY_QUERY, from: 'now-1h', to: 'now' }
    expect(queryFromText('lid', NO_FACETS, base)).toMatchObject({ from: 'now-1h', to: 'now' })
  })
})
