import { chromium } from '@playwright/test'
const b = await chromium.launch()
const errors = []
const shot = async (name, path, viewport, scheme, act) => {
  try {
    const c = await b.newContext({ deviceScaleFactor: 2, viewport, colorScheme: scheme, hasTouch: viewport.width < 500, isMobile: viewport.width < 500 })
    const p = await c.newPage()
    p.on('pageerror', (e) => errors.push(name + ': ' + e.message))
    await p.goto('http://127.0.0.1:4173' + path)
    await act(p)
    await p.waitForTimeout(700)
    await p.screenshot({ path: `out/uploads-${name}.png` })
    await c.close()
  } catch (e) { errors.push(name + ': ' + e.message) }
}
const toList = async (p) => {
  await p.getByText('3 not uploaded').waitFor()
  await p.getByRole('heading', { name: 'Sessions', exact: true }).evaluate((el) => el.scrollIntoView({ block: 'start' }))
}
await Promise.all([
  shot('grid', '/fleet', { width: 1280, height: 860 }, 'dark', toList),
  shot('grid-light', '/fleet', { width: 1280, height: 860 }, 'light', toList),
  shot('phone', '/fleet', { width: 390, height: 844 }, 'dark', toList),
  shot('session', '/fleet/sessions/c8b24e1d-2d5f-4b20-a63e-32f21dc29980', { width: 1100, height: 420 }, 'dark', (p) => p.getByText(/Every file is in ScadBuddy|not uploaded yet/).first().waitFor()),
])
await b.close()
console.log(errors.length ? 'PROBLEMS\n' + errors.join('\n') : 'no page errors')
