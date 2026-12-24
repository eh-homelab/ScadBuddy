import { chromium } from '@playwright/test'
const b = await chromium.launch()
const errors = []
const shot = async (name, path, viewport, scheme, act) => {
  try {
    const c = await b.newContext({ deviceScaleFactor: 2, viewport, colorScheme: scheme })
    const p = await c.newPage()
    p.setDefaultTimeout(20000)
    p.on('pageerror', (e) => errors.push(name + ': ' + e.message))
    await p.goto('http://127.0.0.1:4173' + path)
    await act(p)
    await p.waitForTimeout(700)
    await p.screenshot({ path: `out/${name}.png` })
    await c.close()
  } catch (e) { errors.push(name + ': ' + e.message) }
}
const top = (p, name) => p.getByRole('heading', { name, exact: true }).evaluate((el) => el.scrollIntoView({ block: 'start' }))
const wide = { width: 1280, height: 620 }
await Promise.all([
  shot('sessions', '/fleet', wide, 'dark', async (p) => { await p.getByRole('button', { name: /^Open a copy of session/ }).first().waitFor(); await top(p, 'Sessions') }),
  shot('open-terminal', '/fleet', wide, 'dark', async (p) => { await p.getByRole('button', { name: /^Open terminal of session 9a8b7c6d/ }).click(); await p.getByRole('dialog').waitFor() }),
  shot('open-a-copy', '/fleet', wide, 'dark', async (p) => { await p.getByRole('button', { name: /^Open a copy of session/ }).first().click(); await p.getByRole('dialog').waitFor() }),
  shot('restart', '/fleet', { width: 1280, height: 420 }, 'dark', async (p) => { await p.getByRole('button', { name: /^Restart session e1a7c0de/ }).waitFor(); await top(p, 'Ended sessions') }),
  shot('search-by-id', '/fleet?q=0ddba115-3333-4000-8000-000000000003', wide, 'dark', async (p) => { await p.getByRole('link', { name: 'dns-cleanup' }).waitFor(); await top(p, 'Sessions') }),
])
await b.close()
console.log(errors.length ? 'PROBLEMS\n' + errors.join('\n') : 'no page errors')
