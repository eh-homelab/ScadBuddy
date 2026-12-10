import { describe, expect, it } from 'vitest'
import type { Output } from '../api/types'
import { outputs } from '../mocks/fixtures'
import { savedOutputOf } from './savedOutput'

const base = outputs[0] as Output
const defaults = { name: 'Reagan', size: 20 }
const job = { params: { name: 'Nova', size: 20 }, model_version: 'v1' }

function saved(over: Partial<Output>): Output {
  return {
    ...base,
    id: 'f'.repeat(32),
    job_id: 'job-1',
    created_at: '2026-12-01T10:00:00Z',
    model_version: 'v1',
    params: { name: 'Nova' },
    inputs: { params: { name: 'Nova' } },
    arranged_from: [],
    ...over,
  }
}

describe('savedOutputOf (#10192)', () => {
  it('finds the output of the values on screen, with the defaults under its own', () => {
    const match = saved({})
    expect(savedOutputOf([saved({ id: 'e'.repeat(32), params: { name: 'Other' } }), match], job, defaults, {})).toBe(match)
  })

  it('finds none for other values, another revision, or an arranged output', () => {
    expect(savedOutputOf([saved({ params: { name: 'Nova', size: 30 } })], job, defaults, {})).toBeUndefined()
    expect(savedOutputOf([saved({ model_version: 'v2' })], job, defaults, {})).toBeUndefined()
    expect(savedOutputOf([saved({ arranged_from: ['x'] })], job, defaults, {})).toBeUndefined()
    expect(savedOutputOf([], job, defaults, {})).toBeUndefined()
  })

  it('compares the template UI state, and reads a missing inputs version as the current one', () => {
    const withState = saved({ inputs: { v: 2, layout: 'wide', params: { name: 'Nova' } } })
    expect(savedOutputOf([withState], job, defaults, { v: 2, layout: 'wide' })).toBe(withState)
    expect(savedOutputOf([withState], job, defaults, { layout: 'wide' }, 2)).toBe(withState)
    expect(savedOutputOf([withState], job, defaults, { v: 2, layout: 'tall' })).toBeUndefined()
    // Saved at an older inputs version: its state is not what is on screen.
    expect(savedOutputOf([withState], job, defaults, { v: 3, layout: 'wide' })).toBeUndefined()
    // An output with no inputs version is one of version 0: not this template's version 2.
    const unversioned = saved({ inputs: { layout: 'wide', params: { name: 'Nova' } } })
    expect(savedOutputOf([unversioned], job, defaults, { layout: 'wide' }, 2)).toBeUndefined()
    expect(savedOutputOf([unversioned], job, defaults, { layout: 'wide' })).toBe(unversioned)
    // No state on either side, at version 0.
    expect(savedOutputOf([saved({ inputs: { v: 0, params: { name: 'Nova' } } })], job, defaults, {})).toBeDefined()
  })

  it("answers the newest match, and of a pipeline job's outputs its first", () => {
    const old = saved({ id: '1'.repeat(32), job_id: 'job-0', created_at: '2026-11-01T10:00:00Z' })
    const first = saved({ id: '2'.repeat(32), job_id: 'job-1', created_at: '2026-12-01T10:00:00Z' })
    const second = saved({ id: '3'.repeat(32), job_id: 'job-1', created_at: '2026-12-01T10:00:05Z' })
    expect(savedOutputOf([second, first, old], job, defaults, {})).toBe(first)
  })
})
