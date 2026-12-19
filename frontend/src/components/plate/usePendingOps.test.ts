import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { usePendingOps } from './usePendingOps'

describe('usePendingOps (#6277)', () => {
  it('undoes, redoes, and drops what was undone on a new edit', () => {
    const { result } = renderHook(() => usePendingOps())
    act(() => result.current.push({ op: 'move', object: 'o1' }))
    act(() => result.current.push({ op: 'delete', object: 'o2' }))
    act(() => result.current.undo())
    expect(result.current.ops.map((o) => o.op)).toEqual(['move'])
    expect(result.current.canRedo).toBe(true)
    act(() => result.current.redo())
    expect(result.current.ops.map((o) => o.op)).toEqual(['move', 'delete'])
    act(() => result.current.undo())
    act(() => result.current.push({ op: 'rotate', object: 'o1' }))
    expect(result.current.ops.map((o) => o.op)).toEqual(['move', 'rotate'])
    expect(result.current.canRedo).toBe(false)
    act(() => result.current.reset())
    expect(result.current.canUndo).toBe(false)
  })
})
