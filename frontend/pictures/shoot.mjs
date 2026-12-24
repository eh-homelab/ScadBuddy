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
const seen = (p) => p.evaluate(() => localStorage.setItem('scadbuddy.fleet.chat.seen', JSON.stringify({ 'agent-fleet': 48, 'prod-slowness': 1, 'eh-homelab/clusters#1804': 99, 'eh-homelab/scadbuddy#9465': 99 })))
const tall = { width: 1280, height: 760 }
const phone = { width: 390, height: 844 }
await Promise.all([
  shot('one-list', '/fleet', { width: 1280, height: 900 }, 'dark', async (p) => { await p.getByRole('button', { name: /^Restart session e1a7c0de/ }).waitFor(); await top(p, 'Sessions') }),
  shot('one-list-ended', '/fleet?state=ended', wide, 'dark', async (p) => { await p.getByRole('button', { name: /^Restart session e1a7c0de/ }).waitFor(); await top(p, 'Sessions') }),
  shot('one-list-phone', '/fleet', phone, 'dark', async (p) => { await p.getByRole('button', { name: /^Restart session e1a7c0de/ }).waitFor(); await top(p, 'Sessions') }),
  shot('chat', '/fleet?view=chat', tall, 'dark', async (p) => { await seen(p); await p.reload(); await p.getByText('Pushed the first commit.', { exact: true }).waitFor() }),
  shot('chat-light', '/fleet?view=chat', tall, 'light', async (p) => { await p.getByText('Pushed the first commit.', { exact: true }).waitFor() }),
  shot('chat-members', '/fleet?view=chat', tall, 'dark', async (p) => { await p.getByRole('button', { name: /members/ }).click(); await p.getByRole('list', { name: 'Members' }).waitFor() }),
  shot('chat-phone', '/fleet?view=chat', phone, 'dark', async (p) => { await p.getByRole('button', { name: /^agent-fleet/ }).click(); await p.getByText('Pushed the first commit.', { exact: true }).waitFor() }),
  shot('session-chat', '/fleet/sessions/c8b24e1d-2d5f-4b20-a63e-32f21dc29980?tab=chat', { width: 1280, height: 900 }, 'dark', async (p) => { await p.getByText('Pushed the first commit.', { exact: true }).waitFor() }),
])
await b.close()
console.log(errors.length ? 'PROBLEMS\n' + errors.join('\n') : 'no page errors')
