import { chromium } from '@playwright/test'
const b = await chromium.launch()
const errors = []
const shot = async (name, seeds, act) => {
  try {
    const c = await b.newContext({ deviceScaleFactor: 2, viewport: { width: 400, height: 980 }, colorScheme: 'dark', hasTouch: true, isMobile: true })
    const p = await c.newPage()
    p.on('pageerror', (e) => errors.push(name + ': ' + e.message))
    await p.addInitScript((keys) => { for (const k of keys) sessionStorage.setItem(k, '1') }, seeds)
    await p.goto('http://127.0.0.1:4173/activity#needs-you')
    await p.getByTestId('needs-you-item').filter({ hasText: 'S-11 came out of its tray' }).getByRole('button', { name: 'Choose the spool…' }).click()
    const d = p.getByRole('dialog', { name: 'Which spool goes into Dry box 2?' })
    await act(p, d)
    await p.waitForTimeout(700)
    await p.screenshot({ path: `out/drybox-${name}.png` })
    await c.close()
  } catch (e) { errors.push(name + ': ' + e.message) }
}
const home = 'scadbuddy.mock.home-return', tray = 'scadbuddy.mock.unknown-tray'
const pick = async (d) => {
  await d.getByRole('radio', { name: 'Pick by hand' }).click()
  await d.getByRole('searchbox', { name: 'Find a spool' }).fill('Mistletoe')
  await d.getByRole('radiogroup', { name: 'Spools' }).getByRole('radio', { name: /^S-11\b/ }).click()
}
const say = (d, a) => d.getByRole('radiogroup', { name: /What happened/ }).getByRole('radio', { name: a }).click()
await Promise.all([
  shot('likely', [home, tray], async (p, d) => { await pick(d); await d.getByRole('radio', { name: /Likely/ }).waitFor() }),
  shot('unknown', [home], async (p, d) => { await pick(d); await say(d, 'I don’t know') }),
  shot('empty', [home], async (p, d) => { await d.getByRole('button', { name: 'Leave Dry box 2 empty' }).click(); await say(d, 'It is empty, so remove it') }),
  shot('open', [home], async () => {}),
  shot('link', [home, tray], async (p, d) => { await pick(d); await d.getByRole('button', { name: 'Link S-9…' }).click(); await p.getByRole('dialog', { name: /Unknown spool/ }).waitFor() }),
])
await b.close()
console.log(errors.length ? 'PROBLEMS\n' + errors.join('\n') : 'no page errors')
