import { chromium } from '@playwright/test'
const out = process.argv[2]
const after = out === 'after'
const b = await chromium.launch()
const errors = []
const shot = async (name, ctx, act) => {
  const c = await b.newContext({ deviceScaleFactor: 2, ...ctx })
  const p = await c.newPage()
  p.on('pageerror', (e) => errors.push(name + ': ' + e.message))
  await p.goto('http://127.0.0.1:4173/fleet')
  await p.getByRole('list', { name: 'Sessions', exact: true }).waitFor()
  await p.waitForTimeout(1500)
  if (act) await act(p)
  await p.waitForTimeout(400)
  await p.screenshot({ path: `out/${out}-${name}.png` })
  const wide = await p.evaluate(() => { const el = document.querySelector('[data-testid="fleet-page"]'); return el ? el.scrollWidth - el.clientWidth : 0 })
  if (wide > 0) errors.push(`${name}: ${wide}px too wide`)
  await c.close()
}
const desk = { viewport: { width: 1360, height: 900 }, colorScheme: 'dark' }
const phone = { viewport: { width: 390, height: 844 }, colorScheme: 'dark', hasTouch: true, isMobile: true }
const work = [shot('desktop', desk), shot('phone', phone)]
if (after) {
  work.push(shot('desktop-light', { ...desk, colorScheme: 'light' }))
  work.push(shot('desktop-1024', { ...desk, viewport: { width: 1024, height: 800 } }))
  work.push(shot('phone-sessions', phone, (p) => p.getByRole('heading', { name: 'Sessions', exact: true }).evaluate((el) => el.scrollIntoView())))
  work.push(shot('ended', desk, (p) => p.getByRole('heading', { name: 'Ended sessions' }).evaluate((el) => el.scrollIntoView())))
  work.push(shot('details', desk, async (p) => {
    const row = p.getByRole('listitem').filter({ has: p.getByRole('link', { name: 'Kafka upgrade' }) })
    await row.getByRole('button', { name: /^Refresh session/ }).click()
    await row.getByRole('button', { name: /^Details of/ }).click()
  }))
  work.push(shot('terminal', desk, async (p) => {
    await p.getByRole('listitem').filter({ has: p.getByRole('link', { name: 'Kafka upgrade' }) }).getByRole('link', { name: /^Terminal of/ }).click()
    await p.getByRole('tab', { name: 'Terminal' }).waitFor()
    await p.waitForTimeout(1500)
  }))
}
await Promise.all(work)
await b.close()
console.log(errors.length ? 'PROBLEMS\n' + errors.join('\n') : 'no page errors, nothing too wide')
