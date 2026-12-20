import { describe, expect, it } from 'vitest'
import { hmsCodeForms, hmsSearchUrl } from './hmsLink'

describe('hmsCodeForms', () => {
  it('writes a 16-digit code in groups and in the short form', () => {
    expect(hmsCodeForms('050002000003000A')).toEqual({ code: '0500_0200_0003_000A', short: '0x3000a' })
    expect(hmsCodeForms('0300_0100_0001_0007')).toEqual({ code: '0300_0100_0001_0007', short: '0x10007' })
  })
  it('reads a 16-digit code written with the HMS_ prefix as the code itself (#10939)', () => {
    expect(hmsCodeForms('HMS_0500_0200_0003_000A')).toEqual(hmsCodeForms('0500_0200_0003_000A'))
    expect(hmsCodeForms('hms_050002000003000A')).toEqual({ code: '0500_0200_0003_000A', short: '0x3000a' })
  })
  it('keeps any other code as given', () => {
    expect(hmsCodeForms('0x20006')).toEqual({ code: '0x20006', short: '0x20006' })
    expect(hmsCodeForms('0C008042')).toEqual({ code: '0C008042', short: '0C008042' })
  })
})

describe('hmsSearchUrl', () => {
  const code = '050002000003000A'
  it('puts the full code where {code} is', () => {
    expect(hmsSearchUrl('https://www.bing.com/search?q={code}+bambu+lab+hms', code)).toBe(
      'https://www.bing.com/search?q=0500_0200_0003_000A+bambu+lab+hms',
    )
  })
  it('puts the short code where {short} is', () => {
    expect(hmsSearchUrl('https://wiki.lan/hms/{short}', code)).toBe('https://wiki.lan/hms/0x3000a')
  })
  it('encodes a code that is not a URL part', () => {
    expect(hmsSearchUrl('https://s.lan/?q={code}', 'a b&c')).toBe('https://s.lan/?q=a%20b%26c')
  })
  it('gives no link for an empty template', () => {
    expect(hmsSearchUrl(null, code)).toBeNull()
    expect(hmsSearchUrl('', code)).toBeNull()
  })
  it('gives no link for a template that is not http(s)', () => {
    expect(hmsSearchUrl('javascript:alert("{code}")', code)).toBeNull()
  })
})
