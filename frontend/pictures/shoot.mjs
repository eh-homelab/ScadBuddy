import { chromium } from '@playwright/test'
import { mkdirSync } from 'node:fs'
mkdirSync('out', { recursive: true })
const b = await chromium.launch()
const errors = []
const shot = async (name, viewport, scheme, seed, act) => {
  try {
    const c = await b.newContext({ deviceScaleFactor: 2, viewport, colorScheme: scheme })
    const p = await c.newPage()
    p.setDefaultTimeout(25000)
    p.on('pageerror', (e) => errors.push(name + ': ' + e.message))
    if (seed) await p.addInitScript(() => sessionStorage.setItem('scadbuddy.mock.unknown-tray', '1'))
    await p.goto('http://127.0.0.1:4173/m/name-keychain')
    await p.getByTestId('bbox-readout').waitFor()
    await p.getByTestId('generate').click()
    await p.getByText(/^Saved /).waitFor()
    await p.getByTestId('print').click()
    const d = p.getByRole('dialog', { name: 'Print', exact: true })
    await d.getByTestId('filament-slot-1').waitFor()
    await act(p, d)
    await d.getByTestId('slice-summary').evaluate((el) => el.scrollIntoView({ block: 'center' }))
    await p.waitForTimeout(250)
    await p.screenshot({ path: `out/${name}.png` })
    await c.close()
  } catch (e) { errors.push(name + ': ' + e.message) }
}
const wide = { width: 1280, height: 860 }
const phone = { width: 390, height: 844 }
const done = async (d) => { await d.getByTestId('slice-time').waitFor(); await d.locator('[data-testid=reslice]:not([disabled])').waitFor() }
const spool = async (d, id) => { await d.getByTestId('change-slot-2').click(); await d.getByTestId('filament-slot-2').getByTestId(`spool-${id}`).click() }
await Promise.all([
  shot('sliced', wide, 'dark', false, async (p, d) => { await done(d) }),
  shot('changed', wide, 'dark', false, async (p, d) => { await done(d); await spool(d, 22); await d.getByTestId('slice-status').waitFor() }),
  shot('held', wide, 'dark', false, async (p, d) => { await done(d); await spool(d, 26); await d.getByTestId('slice-held').waitFor() }),
  shot('held-phone', phone, 'light', false, async (p, d) => { await done(d); await spool(d, 26); await d.getByTestId('slice-held').waitFor() }),
  shot('start-only', wide, 'dark', true, async (p, d) => { await done(d) }),
])
await b.close()
console.log(errors.length ? 'PROBLEMS\n' + errors.join('\n') : 'no page errors')
