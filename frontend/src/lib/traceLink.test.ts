import { describe, expect, it } from 'vitest'
import type { Settings } from '../api/types'
import { traceIdOf, traceUrl } from './traceLink'

const ID = '4bf92f3577b34da6a3ce929d0e0e4736'
const PARENT = `00-${ID}-00f067aa0ba902b7-01`
const settings = (trace_url_template: string | null) => ({ trace_url_template }) as Settings

describe('traceIdOf', () => {
  it('reads the second of four fields', () => {
    expect(traceIdOf(PARENT)).toBe(ID)
  })
  it.each([
    null,
    undefined,
    '',
    'garbage',
    `00-${ID}-00f067aa0ba902b7`,
    `00-${ID}-00f067aa0ba902b7-01-extra`,
    `00-${ID.slice(1)}-00f067aa0ba902b7-01`,
    `00-${'z'.repeat(32)}-00f067aa0ba902b7-01`,
    `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`,
  ])('is null for %s', (value) => {
    expect(traceIdOf(value)).toBeNull()
  })
})

describe('traceUrl', () => {
  it('fills every {trace_id}', () => {
    expect(traceUrl(settings('https://g/explore?q={trace_id}&b={trace_id}'), PARENT)).toBe(
      `https://g/explore?q=${ID}&b=${ID}`,
    )
  })
  it('is null with no template, no settings, a bad trace or an unsafe URL', () => {
    expect(traceUrl(settings(null), PARENT)).toBeNull()
    expect(traceUrl(undefined, PARENT)).toBeNull()
    expect(traceUrl(settings('https://g/{trace_id}'), 'bad')).toBeNull()
    expect(traceUrl(settings('javascript:alert({trace_id})'), PARENT)).toBeNull()
  })
})
