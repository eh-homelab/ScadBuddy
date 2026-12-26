import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { KEPT_MAX, keptLog, useKeptGeneration } from './keptLog'

describe('keptLog', () => {
  it('keeps the newest rows, at most KEPT_MAX', () => {
    const log = keptLog<number>()
    for (let row = 0; row <= KEPT_MAX; row += 1) log.set((now) => [row, ...now])
    expect(log.get()).toHaveLength(KEPT_MAX)
    expect(log.get()[0]).toBe(KEPT_MAX)
    expect(log.get().at(-1)).toBe(1)
  })

  it('drops a write that began before a forget, and takes one that began after it (#11586)', () => {
    const log = keptLog<string>()
    const before = log.generation()
    log.set((now) => ['listed', ...now], before)
    expect(log.get()).toEqual(['listed'])
    log.forget()
    expect(log.get()).toEqual([])
    const changed = vi.fn()
    log.subscribe(changed)
    log.set((now) => ['late', ...now], before)
    expect(log.get()).toEqual([])
    expect(changed).not.toHaveBeenCalled()
    log.set((now) => ['next', ...now], log.generation())
    expect(log.get()).toEqual(['next'])
    expect(changed).toHaveBeenCalledOnce()
  })

  it('tells a page of a forget while the log is empty (#11586)', () => {
    const log = keptLog<string>()
    const { result } = renderHook(() => useKeptGeneration(log))
    const before = result.current
    act(() => log.forget())
    expect(result.current).not.toBe(before)
    expect(result.current).toBe(log.generation())
  })
})
