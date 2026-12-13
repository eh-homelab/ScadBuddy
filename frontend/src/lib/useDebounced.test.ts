import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDebouncedFor } from './useDebounced'

const MS = 500

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

// #10312 — a value that settled for one scope is never given for another.
describe('useDebouncedFor', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  type Props = { scope: string | undefined; value: string | null }
  const mount = (initial: Props) =>
    renderHook(({ scope, value }: Props) => useDebouncedFor(scope, value, MS), { initialProps: initial })

  it('gives the first value at once, and a changed one after it settles', async () => {
    const { result, rerender } = mount({ scope: 'a', value: 'one' })
    expect(result.current).toBe('one')

    rerender({ scope: 'a', value: 'two' })
    expect(result.current).toBe('one')
    await advance(MS - 1)
    expect(result.current).toBe('one')
    await advance(1)
    expect(result.current).toBe('two')
  })

  it('gives nothing on the render that changes the scope, until a value of the new scope settles', async () => {
    const { result, rerender } = mount({ scope: 'a', value: 'for a' })

    rerender({ scope: 'b', value: null })
    expect(result.current).toBeNull()
    await advance(MS * 2)
    expect(result.current).toBeNull()

    rerender({ scope: 'b', value: 'for b' })
    expect(result.current).toBeNull()
    await advance(MS)
    expect(result.current).toBe('for b')
  })

  it('gives nothing when the scope and the value change in one render', async () => {
    const { result, rerender } = mount({ scope: 'a', value: 'for a' })
    rerender({ scope: 'b', value: 'for b' })
    expect(result.current).toBeNull()
    await advance(MS)
    expect(result.current).toBe('for b')
  })

  it('gives the first scope its settled value again when the scope comes back inside one debounce', async () => {
    const { result, rerender } = mount({ scope: 'a', value: 'for a' })

    // To b and back before anything settles for b: what settled for a is a's still.
    rerender({ scope: 'b', value: 'for b' })
    await advance(MS - 1)
    expect(result.current).toBeNull()
    rerender({ scope: 'a', value: 'for a' })
    expect(result.current).toBe('for a')
    await advance(MS)
    expect(result.current).toBe('for a')
  })

  it('never gives a value of the scope left behind when the scope comes back with another value', async () => {
    const { result, rerender } = mount({ scope: 'a', value: 'for a' })
    rerender({ scope: 'b', value: 'for b' })
    await advance(MS)
    expect(result.current).toBe('for b')

    rerender({ scope: 'a', value: 'a again' })
    expect(result.current).toBeNull()
    await advance(MS)
    expect(result.current).toBe('a again')
  })

  it('takes an undefined scope as a scope of its own', async () => {
    const { result, rerender } = mount({ scope: undefined, value: 'none' })
    expect(result.current).toBe('none')
    rerender({ scope: 'a', value: 'none' })
    expect(result.current).toBeNull()
    await advance(MS)
    expect(result.current).toBe('none')
  })
})
