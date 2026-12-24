import { chromium } from '@playwright/test'
const b = await chromium.launch()
const errors = []
const shot = async (name, ctx, act) => {
  try {
    const c = await b.newContext({ deviceScaleFactor: 2, ...ctx })
    const p = await c.newPage()
    p.on('pageerror', (e) => errors.push(name + ': ' + e.message))
    await p.goto('http://127.0.0.1:4173/fleet')
    await p.getByRole('list', { name: 'Sessions', exact: true }).waitFor()
    await p.waitForTimeout(1500)
    await act(p)
    await p.waitForTimeout(500)
    await p.screenshot({ path: `out/bulk-${name}.png` })
    const wide = await p.evaluate(() => { const el = document.querySelector('[data-testid="fleet-page"]'); return el ? el.scrollWidth - el.clientWidth : 0 })
    if (wide > 0) errors.push(`${name}: ${wide}px too wide`)
    await c.close()
  } catch (e) { errors.push(name + ': ' + e.message) }
}
const desk = { viewport: { width: 1360, height: 900 }, colorScheme: 'dark' }
const phone = { viewport: { width: 390, height: 844 }, colorScheme: 'dark', hasTouch: true, isMobile: true }
const tick = async (p, ...ids) => { for (const id of ids) await p.getByRole('checkbox', { name: new RegExp(`^Select session ${id}`) }).click() }
const some = (p) => tick(p, '5feceb66', '6b86b273', '4b227777', 'd4735e3a', 'e629fa65')
const press = (p, n) => p.getByRole('region', { name: 'Actions on the selected sessions' }).getByRole('button', { name: new RegExp(`^${n} \\d`) }).click()
const top = (p, h = 'Sessions') => p.getByRole('heading', { name: h, exact: true }).evaluate((el) => el.scrollIntoView())
await Promise.all([
  shot('desktop', desk, async (p) => { await some(p); await top(p) }),
  shot('desktop-light', { ...desk, colorScheme: 'light' }, async (p) => { await some(p); await top(p) }),
  shot('mixed', desk, async (p) => { await some(p); await tick(p, 'e1a7c0de', 'b0b5ca1e'); await top(p, 'Ended sessions') }),
  shot('archived', desk, async (p) => { await some(p); await tick(p, 'e1a7c0de', 'b0b5ca1e'); await press(p, 'Archive'); await p.waitForTimeout(800); await top(p, 'Ended sessions') }),
  shot('type', desk, async (p) => { await some(p); await press(p, 'Type'); await p.getByLabel('Text', { exact: true }).fill('run the tests') }),
  shot('phone', phone, async (p) => { await some(p); await top(p) }),
  shot('phone-ended', phone, async (p) => { await tick(p, 'e1a7c0de', '5feceb66'); await press(p, 'Archive'); await p.waitForTimeout(800); await top(p, 'Ended sessions') }),
])
await b.close()
console.log(errors.length ? 'PROBLEMS\n' + errors.join('\n') : 'no page errors, nothing too wide')
