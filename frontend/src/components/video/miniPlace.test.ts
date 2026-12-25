import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MINI_MIN, cornerAt, cornerBy, fitWidth, readMiniPlace, rememberMiniPlace } from './miniPlace'

const DESKTOP = { width: 1000, height: 800 }
const PHONE = { width: 360, height: 690 }

describe('the mini player’s place (#11644)', () => {
  beforeEach(() => localStorage.clear())

  it('starts in the bottom left, away from the toasts, and remembers the last place', () => {
    expect(readMiniPlace()).toEqual({ corner: 'bottom-left', width: null })
    rememberMiniPlace({ corner: 'top-right', width: 420 })
    expect(readMiniPlace()).toEqual({ corner: 'top-right', width: 420 })
  })

  it('ignores a place it cannot read', () => {
    localStorage.setItem('scadbuddy.miniPlayer', '{"corner":"middle","width":"wide"}')
    expect(readMiniPlace()).toEqual({ corner: 'bottom-left', width: null })
    localStorage.setItem('scadbuddy.miniPlayer', 'not json')
    expect(readMiniPlace()).toEqual({ corner: 'bottom-left', width: null })
    const refuse = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(readMiniPlace()).toEqual({ corner: 'bottom-left', width: null })
    refuse.mockRestore()
  })

  it('leaves a phone’s page usable, and never grows past the page', () => {
    expect(fitWidth(null, DESKTOP)).toBe(340)
    expect(fitWidth(null, PHONE)).toBe(223)
    expect(fitWidth(900, PHONE)).toBe(336)
    // A phone on its side: the height is what runs out.
    expect(fitWidth(900, { width: 740, height: 310 })).toBeLessThan(340)
    expect(fitWidth(10, DESKTOP)).toBe(MINI_MIN)
  })

  it('goes to the nearest corner, and to the one an arrow points at', () => {
    expect(cornerAt(900, 100, DESKTOP)).toBe('top-right')
    expect(cornerAt(100, 700, DESKTOP)).toBe('bottom-left')
    expect(cornerBy('ArrowUp', 'bottom-left')).toBe('top-left')
    expect(cornerBy('ArrowRight', 'top-left')).toBe('top-right')
    expect(cornerBy('ArrowLeft', 'top-left')).toBe('top-left')
    expect(cornerBy('Enter', 'top-left')).toBeNull()
  })
})
