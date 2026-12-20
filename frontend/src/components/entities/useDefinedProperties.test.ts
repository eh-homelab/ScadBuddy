import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { entityApi, type EntityProperty } from './api'
import { useDefinedProperties } from './useDefinedProperties'

const stored = (values: Record<string, string>) => Object.entries(values).map(([key, value]) => ({ key, value }) as EntityProperty)

/** A read that answers only when the test says so. */
function heldRead() {
  let answer: (own: EntityProperty[]) => void = () => {}
  const read = new Promise<EntityProperty[]>((resolve) => {
    answer = resolve
  })
  return { read, answer: (own: EntityProperty[]) => answer(own) }
}

const failed = () => 'read failed'

/** #11080 — the hook's own cases; `SpoolPage` and `TypePage` cover it in a page. */
describe('useDefinedProperties', () => {
  afterEach(() => vi.restoreAllMocks())

  it('keeps a key typed before the read answers, over the stored value (#7951)', async () => {
    const held = heldRead()
    vi.spyOn(entityApi, 'properties').mockReturnValue(held.read)
    const { result } = renderHook(() => useDefinedProperties('spool:1', failed))

    act(() => result.current.setDefined((values) => ({ ...values, colour: 'red' })))
    await act(async () => held.answer(stored({ colour: 'blue', finish: 'matte' })))

    expect(result.current.defined).toEqual({ colour: 'red', finish: 'matte' })
    expect(result.current.definedBefore).toEqual({ colour: 'blue', finish: 'matte' })
    expect(result.current.error).toBeNull()
  })

  it('starts again from nothing on a new resetKey, and drops the old read', async () => {
    const first = heldRead()
    const second = heldRead()
    const read = vi.spyOn(entityApi, 'properties').mockReturnValueOnce(first.read).mockReturnValueOnce(second.read)
    const { result, rerender } = renderHook(({ resetKey }) => useDefinedProperties('spool:1', failed, resetKey), {
      initialProps: { resetKey: 'a' },
    })
    act(() => result.current.setDefined({ colour: 'red' }))
    act(() => result.current.setDefinedBefore({ colour: 'blue' }))

    rerender({ resetKey: 'b' })
    expect(result.current.defined).toEqual({})
    expect(result.current.definedBefore).toEqual({})
    expect(read).toHaveBeenCalledTimes(2)

    // The first form's read answers late: it no longer reaches the new form.
    await act(async () => first.answer(stored({ colour: 'green' })))
    expect(result.current.defined).toEqual({})

    await act(async () => second.answer(stored({ finish: 'silk' })))
    await waitFor(() => expect(result.current.definedBefore).toEqual({ finish: 'silk' }))
    expect(result.current.defined).toEqual({ finish: 'silk' })
  })
})
