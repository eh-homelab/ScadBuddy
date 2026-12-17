import { describe, expect, it } from 'vitest'
import { DEFAULT_LISTS, type BrowserLists } from '../src/browser/origins.js'
import { httpOriginGuard } from '../src/harness/httpOrigins.js'
import { HTTP_READ_TOOL_NAME, HTTP_TOOL_NAME, httpTierOf } from '../src/harness/httpRequest.js'
import { decide, tierAfter } from '../src/harness/permissions.js'

// http_request reads without asking only from the headless browser's allow list (#1682):
// a GET or HEAD anywhere else parks for a person's approval, as a POST does.

const store = (lists: BrowserLists = DEFAULT_LISTS) => ({ lists: async () => lists })

describe('httpOriginGuard', () => {
  const guard = httpOriginGuard(store({ allow: ['makerworld.com', '*.github.com', 'http://printer.lan:8080'], deny: ['*.internal'] }))

  it('leaves a GET or HEAD on the allow list at its tier, read', async () => {
    for (const input of [
      { url: 'https://makerworld.com/en/models/1' },
      { url: 'https://api.github.com/repos', method: 'HEAD' },
      { url: 'http://printer.lan:8080/status', method: 'GET' },
    ]) {
      const verdict = await guard.check(HTTP_TOOL_NAME, input)
      expect(verdict).toBeUndefined()
      expect(decide(HTTP_TOOL_NAME, httpTierOf, input, verdict).tier).toBe('read')
    }
  })

  it('makes a GET or HEAD off the list outward, so it parks', async () => {
    for (const input of [
      { url: 'https://example.com/' },
      { url: 'https://makerworld.com.evil.example/' },
      { url: 'https://github.com/', method: 'HEAD' },
      { url: 'http://makerworld.com/' },
      { url: 'http://printer.lan/status' },
      { url: 'https://db.internal/' },
    ]) {
      const verdict = await guard.check(HTTP_TOOL_NAME, input)
      expect(verdict).toMatchObject({ outward: expect.stringContaining('not on the allow list') })
      expect(tierAfter('read', verdict)).toBe('outward')
    }
  })

  it('makes a URL it cannot judge, or none, outward', async () => {
    for (const input of [{ url: 'https://MAKERWORLD.com/' }, { url: 'https://makerworld.com\\@evil.example/' }, { url: 'not a url' }, {}, { url: 7 }, null]) {
      expect(await guard.check(HTTP_TOOL_NAME, input)).toHaveProperty('outward')
    }
  })

  it('says nothing of a call that is outward already, or of another tool', async () => {
    expect(await guard.check(HTTP_TOOL_NAME, { url: 'https://example.com/', method: 'POST' })).toBeUndefined()
    expect(await guard.check(HTTP_TOOL_NAME, { url: 'https://example.com/', allow_private_host: 'example.com' })).toBeUndefined()
    expect(await guard.check(HTTP_READ_TOOL_NAME, { id: 'x' })).toBeUndefined()
    expect(await guard.check('mcp__plugin__browser_navigate', { url: 'https://example.com/' })).toBeUndefined()
  })

  it('reads the list at each call', async () => {
    let lists: BrowserLists = { allow: [], deny: [] }
    const live = httpOriginGuard({ lists: async () => lists })
    expect(await live.check(HTTP_TOOL_NAME, { url: 'https://example.com/' })).toHaveProperty('outward')
    lists = { allow: ['example.com'], deny: [] }
    expect(await live.check(HTTP_TOOL_NAME, { url: 'https://example.com/' })).toBeUndefined()
    expect(await live.onList(new URL('https://example.com/a'))).toBe(true)
    expect(await live.onList(new URL('https://other.example/'))).toBe(false)
  })

  it('lets the deny list win over the allow list', async () => {
    const both = httpOriginGuard(store({ allow: ['example.com'], deny: ['example.com'] }))
    expect(await both.check(HTTP_TOOL_NAME, { url: 'https://example.com/' })).toHaveProperty('outward')
  })
})
