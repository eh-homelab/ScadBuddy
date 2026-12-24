import { PANEL_DEFAULT, PANEL_MIN, clampWidth, panelMax, readPanelWidth, rememberPanelWidth, widthStyle } from './panelWidth'

// #11491 — the assistant panel's width.
describe('the assistant panel’s width (#11491)', () => {
  afterEach(() => window.localStorage.clear())

  it('leaves the page its room, and never takes less than the first width', () => {
    expect(panelMax(1400)).toBe(1000)
    // A 768 px window with the sidebar folded: the panel keeps the width it always had.
    expect(panelMax(720)).toBe(PANEL_DEFAULT)
    expect(clampWidth(2000, 1400)).toBe(1000)
    expect(clampWidth(100, 1400)).toBe(PANEL_MIN)
    expect(clampWidth(512.4, 1400)).toBe(512)
  })

  it('is held to the same room by the browser, so a narrower window takes it from the panel', () => {
    expect(widthStyle(700)).toBe('min(700px, max(380px, 100% - 400px))')
  })

  it('is remembered in this browser, and reads as the first width when it is not a width', () => {
    expect(readPanelWidth()).toBe(PANEL_DEFAULT)
    rememberPanelWidth(640)
    expect(readPanelWidth()).toBe(640)
    for (const wrong of ['wide', '-3', '12', 'NaN']) {
      window.localStorage.setItem('scadbuddy.assistant.width', wrong)
      expect(readPanelWidth(), wrong).toBe(PANEL_DEFAULT)
    }
  })
})
