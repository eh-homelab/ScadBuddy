import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { intersect, leave } from '../test/intersection'
import { useOnScreen } from './useOnScreen'

describe('useOnScreen (#9561)', () => {
  const made: Element[] = []
  afterEach(() => {
    made.splice(0).forEach((element) => element.remove())
    vi.unstubAllGlobals()
  })
  const element = () => {
    const e = document.createElement('div')
    document.body.appendChild(e)
    made.push(e)
    return e
  }

  it('follows the element in and out of view', () => {
    const target = element()
    const { result } = renderHook(() => useOnScreen({ current: target }))
    expect(result.current).toBe(false)
    intersect(target)
    expect(result.current).toBe(true)
    leave(target)
    expect(result.current).toBe(false)
    intersect(target)
    expect(result.current).toBe(true)
  })

  it('is true without an IntersectionObserver', () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const { result } = renderHook(() => useOnScreen({ current: element() }))
    expect(result.current).toBe(true)
  })
})
