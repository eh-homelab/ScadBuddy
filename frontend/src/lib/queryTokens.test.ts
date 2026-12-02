import { describe, expect, it } from 'vitest'
import { DEFAULT_ACTIVITY_QUERY } from './activityQuery'
import { queryFromText, quote, readQueryText, textFromQuery, tokenize, writeQueryText } from './queryTokens'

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
  it('does not read an inherited name as a key', () => {
    const query = queryFromText('constructor:x', NO_FACETS, DEFAULT_ACTIVITY_QUERY)
    expect(query.q).toBe('constructor:x')
    expect(Object.hasOwn(query, 'constructor')).toBe(false)
  })
  it('drops a key with no value yet', () => {
    const query = queryFromText('kind:', NO_FACETS, DEFAULT_ACTIVITY_QUERY)
    expect(query.kind).toBe('')
    expect(query.q).toBe('')
  })
  it.each([['subject', 'a"b'], ['subject', 'a b\\'], ['tool', 'x\\y']])('round-trips %s %s', (field, value) => {
    const query = { ...DEFAULT_ACTIVITY_QUERY, [field]: value }
    const again = queryFromText(textFromQuery(query), NO_FACETS, DEFAULT_ACTIVITY_QUERY)
    expect(again).toEqual(query)
  })
  it('keeps free text that looks like a key as free text', () => {
    const query = { ...DEFAULT_ACTIVITY_QUERY, q: 'kind:print lid' }
    const text = textFromQuery(query)
    expect(text).toBe('"kind:print" lid')
    expect(queryFromText(text, NO_FACETS, DEFAULT_ACTIVITY_QUERY)).toEqual(query)
  })
  it.each(['a"b', 'a\\b', 'kind:print'])('round-trips the free text %s', (q) => {
    const query = { ...DEFAULT_ACTIVITY_QUERY, q }
    expect(queryFromText(textFromQuery(query), NO_FACETS, DEFAULT_ACTIVITY_QUERY)).toEqual(query)
  })
  it('reads a typed escaped quote as free text', () => {
    expect(queryFromText('"a\\"b"', NO_FACETS, DEFAULT_ACTIVITY_QUERY).q).toBe('a"b')
  })
})

describe('readQueryText and writeQueryText (#9487)', () => {
  const KEYS = new Set(['status', 'customer'])

  it('reads each key in order, and the rest as free text', () => {
    const { values, free } = readQueryText('status:draft big lid status:ready customer:"Ada L" gtin:0123', KEYS)
    expect(Object.fromEntries(values)).toEqual({ status: ['draft', 'ready'], customer: ['Ada L'] })
    expect(free).toBe('big lid gtin:0123')
  })

  it('reads a key with no value yet as neither a value nor free text', () => {
    const { values, free } = readQueryText('status: nova gtin:', KEYS)
    expect(values.size).toBe(0)
    expect(free).toBe('nova')
  })

  it('writes the pairs that have a value, then the free text, and reads back the same', () => {
    const text = writeQueryText(
      [
        ['status', 'draft'],
        ['customer', 'Ada L'],
        ['status', ''],
      ],
      'big status:lid',
    )
    expect(text).toBe('status:draft customer:"Ada L" big "status:lid"')
    const back = readQueryText(text, KEYS)
    expect(back.free).toBe('big status:lid')
    expect(back.values.get('status')).toEqual(['draft'])
  })

  it('with the box keys, leaves a word of another key unquoted', () => {
    expect(writeQueryText([], 'gtin:0123 status:x', KEYS)).toBe('gtin:0123 "status:x"')
  })
})
