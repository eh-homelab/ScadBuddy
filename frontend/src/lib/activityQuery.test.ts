import { describe, expect, it } from 'vitest'
import { apiParams, isActivityFiltered, joinList, parseActivityQuery, splitList, toActivityParams } from './activityQuery'

describe('activityQuery', () => {
  it('round-trips through the URL, facets included, defaults left out', () => {
    const q = parseActivityQuery(new URLSearchParams('kind=render&status=failed&facet.slug=box'))
    expect(q.facets).toEqual({ slug: 'box' })
    expect(toActivityParams(q).toString()).toBe('kind=render&status=failed&facet.slug=box')
  })
  it('maps to the API names', () => {
    const now = new Date('2026-12-01T12:00:00Z')
    const q = parseActivityQuery(new URLSearchParams('tool=render_model&facet.slug=box'))
    expect(apiParams(q, now)).toEqual({
      via_tool: 'render_model',
      'facet.slug': 'box',
      since: '2026-11-24T12:00:00.000Z',
    })
  })
  it('sends until when the range ends before now', () => {
    const now = new Date('2026-12-01T12:00:00Z')
    const q = parseActivityQuery(new URLSearchParams('to=now-1h'))
    expect(apiParams(q, now)).toEqual({
      since: '2026-11-24T12:00:00.000Z',
      until: '2026-12-01T11:00:00.000Z',
    })
  })
  it('reads a legacy since token as from', () => {
    const q = parseActivityQuery(new URLSearchParams('since=24h'))
    expect(q).toMatchObject({ from: 'now-24h', to: 'now' })
    expect(toActivityParams(q).toString()).toBe('from=now-24h')
  })
  it('leaves the default range out of the URL', () => {
    const q = parseActivityQuery(new URLSearchParams('from=now-7d&to=now'))
    expect(toActivityParams(q).size).toBe(0)
    expect(isActivityFiltered(q)).toBe(false)
  })
  it.each(['from=bogus', 'to=bogus', 'from=now&to=now-1d'])('reads %s as the default range', (search) => {
    const q = parseActivityQuery(new URLSearchParams(search))
    expect(q).toMatchObject({ from: 'now-7d', to: 'now' })
    expect(toActivityParams(q).size).toBe(0)
    const now = new Date('2026-10-10T00:00:00Z')
    expect(apiParams(q, now)).toEqual({ since: '2026-10-03T00:00:00.000Z' })
  })
})

describe('activityQuery lists and trimming', () => {
  it('splits and joins the comma convention', () => {
    expect(splitList('a,b,')).toEqual(['a', 'b'])
    expect(joinList(['a', 'b'])).toBe('a,b')
  })
  it('trims q the same in the URL and the API', () => {
    const q = parseActivityQuery(new URLSearchParams('q=%20a%20'))
    expect(toActivityParams(q).get('q')).toBe('a')
    expect(apiParams(q).q).toBe('a')
  })
})
