import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { Capabilities } from './capabilities'
import { useSelection } from './useSelection'

function setUp(capabilities: Capabilities) {
  return renderHook(() => useSelection(capabilities))
}

const ids = (selected: ReadonlySet<string>) => [...selected].sort()

describe('useSelection (#6277, spec §4.2)', () => {
  it('click selects object, second click selects part', () => {
    const { result } = setUp({ select: 'both' })
    act(() => result.current.click('o1', { partId: 'o1.p2' }))
    expect(result.current.mode).toBe('object')
    expect(ids(result.current.selected)).toEqual(['o1'])
    act(() => result.current.click('o1', { partId: 'o1.p2' }))
    expect(result.current.mode).toBe('part')
    expect(ids(result.current.selected)).toEqual(['o1.p2'])
  })

  it('alt-click selects the part at once', () => {
    const { result } = setUp({ select: 'both' })
    act(() => result.current.click('o1', { partId: 'o1.p1', alt: true }))
    expect(result.current.mode).toBe('part')
    expect(ids(result.current.selected)).toEqual(['o1.p1'])
  })

  it('shift-click adds, and takes out what it had', () => {
    const { result } = setUp({ select: 'both', multiSelect: true })
    act(() => result.current.click('o1', { partId: 'o1.p1' }))
    act(() => result.current.click('o2', { partId: 'o2.p1', shift: true }))
    expect(ids(result.current.selected)).toEqual(['o1', 'o2'])
    act(() => result.current.click('o1', { partId: 'o1.p1', shift: true }))
    expect(ids(result.current.selected)).toEqual(['o2'])
  })

  it('shift without multiSelect replaces the selection', () => {
    const { result } = setUp({ select: 'both' })
    act(() => result.current.click('o1'))
    act(() => result.current.click('o2', { shift: true }))
    expect(ids(result.current.selected)).toEqual(['o2'])
  })

  it("selects only objects with 'objects' and only parts with 'parts'", () => {
    const objects = setUp({ select: 'objects' })
    act(() => objects.result.current.click('o1', { partId: 'o1.p1' }))
    act(() => objects.result.current.click('o1', { partId: 'o1.p1' }))
    expect(objects.result.current.mode).toBe('object')
    act(() => objects.result.current.clickPart('o1.p1'))
    expect(ids(objects.result.current.selected)).toEqual(['o1'])

    const parts = setUp({ select: 'parts' })
    act(() => parts.result.current.click('o1', { partId: 'o1.p2' }))
    expect(parts.result.current.mode).toBe('part')
    expect(ids(parts.result.current.selected)).toEqual(['o1.p2'])
    act(() => parts.result.current.box(['o1', 'o2']))
    expect(ids(parts.result.current.selected)).toEqual(['o1.p2'])
  })

  it('selects nothing when select is off', () => {
    const { result } = setUp({})
    act(() => result.current.click('o1', { partId: 'o1.p1' }))
    act(() => result.current.clickPart('o1.p1'))
    act(() => result.current.box(['o1']))
    expect(result.current.selected.size).toBe(0)
  })

  it('a box selects the objects in it, and adds them with shift', () => {
    const { result } = setUp({ select: 'both', multiSelect: true })
    act(() => result.current.click('o3'))
    act(() => result.current.box(['o1', 'o2']))
    expect(ids(result.current.selected)).toEqual(['o1', 'o2'])
    act(() => result.current.click('o3'))
    act(() => result.current.box(['o1'], { shift: true }))
    expect(ids(result.current.selected)).toEqual(['o1', 'o3'])
    act(() => result.current.clear())
    expect(result.current.selected.size).toBe(0)
  })
})
