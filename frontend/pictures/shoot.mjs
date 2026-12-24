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
    await p.screenshot({ path: `out/colour-${name}.png` })
    await c.close()
  } catch (e) { errors.push(name + ': ' + e.message) }
}
const table = (name) => async (p) => { const t = p.getByRole('table', { name }); await t.waitFor(); await t.evaluate((el) => el.scrollIntoView({ block: 'center' })) }
const wide = { width: 1280, height: 900 }
await Promise.all([
  shot('cards', '/filament/spools?view=cards&sort=colour', wide, 'dark', async (p) => { await p.getByRole('region', { name: 'Spools' }).waitFor(); await p.getByRole('button', { name: /^Sort:/ }).evaluate((el) => el.scrollIntoView({ block: 'start' })) }),
  shot('family', '/filament/spools?view=cards&group=family&sort=colour', wide, 'dark', async (p) => { await p.getByRole('region', { name: /^Red/ }).waitFor(); await p.getByRole('button', { name: /^Sort:/ }).evaluate((el) => el.scrollIntoView({ block: 'start' })) }),
  shot('hex', '/filament/spools?group=colour', { width: 1280, height: 1100 }, 'light', async (p) => { const t = p.getByRole('table', { name: 'Spools' }); await t.waitFor(); await t.evaluate((el) => el.scrollIntoView({ block: 'start' })) }),
  shot('types', '/filament/types?sort=colour', wide, 'dark', table('Types')),
  shot('catalog', '/filament/catalog?kind=colours&sort=colour', wide, 'dark', table('Colours')),
  shot('phone', '/filament/spools?view=cards&sort=colour', { width: 390, height: 844 }, 'dark', async (p) => { await p.getByRole('region', { name: 'Spools' }).waitFor(); await p.getByRole('button', { name: /^Sort:/ }).evaluate((el) => el.scrollIntoView({ block: 'start' })) }),
])
await b.close()
console.log(errors.length ? 'PROBLEMS\n' + errors.join('\n') : 'no page errors')
