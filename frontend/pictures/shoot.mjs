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
      localStorage.setItem('sb-mock-footage', '1')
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
const REC = '/recordings/20000000-0000-4000-8000-000000000002'
const rec = (p) => p.getByTestId('recorded-player')
const at = async (p, t) => { await p.locator('[data-testid=recorded-player][data-state=playing]').waitFor(); await rec(p).locator('video').evaluate((v, t) => { v.pause(); v.currentTime = t }, t); await p.waitForTimeout(500) }
const float = async (p) => { await p.getByRole('button', { name: 'Mini player' }).first().click(); await p.getByTestId('mini-player').waitFor() }
const go = async (p, phone, name) => { if (phone) await p.getByRole('button', { name: /Toggle Sidebar/i }).first().click(); await p.getByRole('navigation', { name: 'Main' }).getByRole('link', { name, exact: true }).click(); await p.waitForTimeout(700) }
await Promise.all([
  shot('mini-library', { path: REC }, async (p) => { await at(p, 9); await float(p); await go(p, false, 'Library') }),
  shot('mini-history-light', { path: REC, scheme: 'light' }, async (p) => { await at(p, 9); await float(p); await go(p, false, 'History') }),
  shot('mini-page', { path: REC }, async (p) => { await at(p, 9); await float(p) }),
  shot('mini-phone', { path: REC, phone: true }, async (p) => { await at(p, 9); await float(p); await go(p, true, 'Library') }),
  shot('mini-phone-camera', { path: SPARE, phone: true, scheme: 'light' }, async (p) => { await ready(p); await float(p); await go(p, true, 'Models') }),
  shot('camera-button', { path: SPARE }, ready),
])
await b.close()
console.log(errors.length ? 'PROBLEMS\n' + errors.join('\n') : 'no page errors')
