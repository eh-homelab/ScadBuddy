import { chromium } from '@playwright/test'
import { mkdirSync } from 'node:fs'
mkdirSync('out', { recursive: true })
const b = await chromium.launch()
const errors = []
const TESLA = 'Mozilla/5.0 (X11; GNU/Linux) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0 Safari/537.36 Tesla/2025.20'
const shot = async (name, { phone = false, scheme = 'dark', path, view }, act) => {
  try {
    const c = await b.newContext({
      deviceScaleFactor: 2, colorScheme: scheme, userAgent: TESLA,
      ...(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1280, height: 860 } }),
    })
    const p = await c.newPage()
    p.setDefaultTimeout(20000)
    p.on('pageerror', (e) => errors.push(name + ': ' + e.message))
    await p.addInitScript((view) => {
      localStorage.setItem('scadbuddy.printers.camera', 'shown')
      localStorage.setItem('sb-mock-camera-frames', '1')
      if (view) localStorage.setItem('scadbuddy.prints.jobView', view)
    }, view)
    await p.goto('http://127.0.0.1:4173' + path)
    await act(p)
    await p.waitForTimeout(400)
    await p.screenshot({ path: `out/${name}.png` })
    await c.close()
  } catch (e) { errors.push(name + ': ' + e.message) }
}
const SPARE = '/printers/00000000-0000-4000-8000-000000000003'
const player = (p) => p.getByTestId('live-player')
const ready = async (p) => { await p.locator('[data-testid=live-player][data-state=mjpeg]').waitFor(); await player(p).getByText('Connecting').waitFor({ state: 'hidden' }) }
const zoom = async (p, n) => { for (let i = 0; i < n; i++) await player(p).getByRole('button', { name: 'Zoom in' }).click() }
await Promise.all([
  shot('camera', { path: SPARE }, ready),
  shot('camera-zoomed', { path: SPARE, scheme: 'light' }, async (p) => { await ready(p); await zoom(p, 2) }),
  shot('camera-full', { path: SPARE }, async (p) => { await ready(p); await player(p).getByRole('button', { name: 'Full screen', exact: true }).click(); await zoom(p, 1) }),
  shot('camera-phone', { path: SPARE, phone: true }, async (p) => { await ready(p); await zoom(p, 1); await player(p).scrollIntoViewIfNeeded() }),
  shot('history', { path: '/history', view: 'camera' }, async (p) => { await p.getByText('Camera paused off screen').first().scrollIntoViewIfNeeded(); const g = p.getByRole('group', { name: /^Camera of/ }).first(); await g.waitFor(); await g.scrollIntoViewIfNeeded() }),
  shot('history-phone', { path: '/history', view: 'camera', phone: true }, async (p) => { await p.getByText('Camera paused off screen').first().scrollIntoViewIfNeeded(); const g = p.getByRole('group', { name: /^Camera of/ }).first(); await g.waitFor(); await g.scrollIntoViewIfNeeded() }),
])
await b.close()
console.log(errors.length ? 'PROBLEMS\n' + errors.join('\n') : 'no page errors')
