import { devices, expect, test, type Page } from '@playwright/test'

test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

// #9085 — the shell's <main> clips its page, so the page must scroll itself, or the
// sessions below the fold cannot be reached.
test('the fleet page scrolls with the wheel', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 400 })
  await page.goto('/fleet')
  await expect(page.getByRole('list', { name: 'Sessions', exact: true })).toBeVisible()
  const scroller = page.getByTestId('fleet-page')
  await expect.poll(() => scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
  const box = (await scroller.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + 50)
  await page.mouse.wheel(0, 400)
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
})

// #9465, #11663 — the Chat: the height of the window, a channel's messages as text, paged back, and another channel opened.
test('the fleet page reads fleet chat', async ({ page }) => {
  await page.goto('/fleet')
  await page.getByRole('tab', { name: 'Chat' }).click()
  const channels = page.getByRole('list', { name: 'Channels', exact: true })
  await expect(channels.getByRole('button', { name: /^agent-fleet/ })).toHaveAttribute('aria-pressed', 'true')
  const messages = page.getByRole('list', { name: 'Messages in agent-fleet, oldest first' })
  await expect(messages.getByRole('listitem')).toHaveCount(50)
  // It opens at the newest, and the page itself does not scroll.
  await expect(messages.getByText('Pushed the first commit.')).toBeInViewport()
  const scroller = page.getByTestId('fleet-page')
  expect(await scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(0)
  await page.getByRole('button', { name: 'Show older messages' }).click()
  await expect(messages.getByRole('listitem')).toHaveCount(60)

  await channels.getByRole('button', { name: /^scadbuddy #9465/ }).click()
  await expect(page.getByRole('link', { name: /^scadbuddy #9465/ })).toHaveAttribute('href', 'https://github.com/eh-homelab/scadbuddy/issues/9465')
  await expect(page.getByRole('list', { name: 'Messages in scadbuddy #9465, oldest first' }).getByText('github')).toBeVisible()
})

// #11663, #11664 — on a phone the list of chats and the open chat take turns.
test('the chat fits a phone, on the fleet page and on a session page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/fleet?view=chat')
  await page.getByRole('button', { name: /^agent-fleet/ }).click()
  await expect(page.getByText('Pushed the first commit.', { exact: true })).toBeInViewport()
  const scroller = page.getByTestId('fleet-page')
  expect(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
  await page.getByRole('button', { name: 'Back to the chats' }).click()
  await expect(page.getByRole('button', { name: /^agent-fleet/ })).toBeVisible()

  await page.goto('/fleet/sessions/c8b24e1d-2d5f-4b20-a63e-32f21dc29980?tab=chat')
  await expect(page.getByRole('list', { name: 'Messages in About this session, oldest first' })).toBeVisible()
  const session = page.getByTestId('fleet-session-page')
  expect(await session.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
})

// #11673 — a session's messages open at the newest one, and a result opened there stays in view.
test('a session page opens its messages at the newest one', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 480 })
  await page.goto('/fleet/sessions/c8b24e1d-2d5f-4b20-a63e-32f21dc29980')
  const pane = page.getByRole('region', { name: 'The session’s messages' })
  await expect(pane.getByRole('listitem').last()).toBeVisible()
  await expect.poll(() => pane.evaluate((el) => el.scrollHeight > el.clientHeight && el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1)
  const session = page.getByTestId('fleet-session-page')
  expect(await session.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
})

// Every row carries its actions: Refresh gets the missing files there, and the pages at a phone's
// width stay inside the screen.
test('the fleet page refreshes a session from its row, and keeps its filters over a session page', async ({ page }) => {
  await page.goto('/fleet')
  const list = page.getByRole('list', { name: 'Sessions', exact: true })
  await page.getByRole('searchbox', { name: 'Search the sessions' }).fill('cilium')
  await expect(list.getByRole('heading', { level: 3 })).toHaveText(['clusters-ad'])
  await list.getByRole('button', { name: 'Refresh session 3c9bebac from newoldboy' }).click()
  await expect(list.getByText('Sending the files still on newoldboy')).toBeVisible()

  await list.getByRole('link', { name: 'clusters-ad' }).click()
  await expect(page).toHaveURL(/\/fleet\/sessions\/3c9bebac/)
  await page.goBack()
  await expect(page.getByRole('searchbox', { name: 'Search the sessions' })).toHaveValue('cilium')
  await expect(list.getByRole('heading', { level: 3 })).toHaveText(['clusters-ad'])
})

test('the fleet page’s rows fit a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/fleet')
  const refresh = page.getByRole('button', { name: 'Refresh session 3c9bebac from newoldboy' })
  await refresh.scrollIntoViewIfNeeded()
  // Finger-sized, and nothing pushes the page sideways.
  expect((await refresh.boundingBox())!.height).toBeGreaterThanOrEqual(36)
  const scroller = page.getByTestId('fleet-page')
  expect(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
})

// #11537, #11538, #11548 — a machine's login is chosen and locked, at a phone's width too.
test('the fleet page chooses and locks a machine’s login', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/fleet')
  const row = page.getByRole('list', { name: 'Machines' }).getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'newoldboy' }) })
  await expect(row.getByText('Work …9f2c')).toBeVisible()
  await row.getByRole('button', { name: 'Login on newoldboy' }).click()
  const dialog = page.getByRole('dialog', { name: 'Login on newoldboy' })
  await dialog.getByRole('combobox', { name: 'Login' }).click()
  // #11623 — a login at its usage limit can be picked, with a note on what follows.
  await page.getByRole('option', { name: /^Team/ }).click()
  await expect(dialog.getByRole('note').filter({ hasText: 'This login is at its usage limit' })).toBeVisible()
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
  await dialog.getByRole('combobox', { name: 'Login' }).click()
  await page.getByRole('option', { name: /^Weekend/ }).click()
  await dialog.getByRole('switch', { name: 'Lock this machine to its login' }).click()
  await dialog.getByRole('checkbox', { name: /Spare/ }).click()
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(dialog).toBeHidden()
  await expect(row.getByText('Locked to Spare …07ab, Weekend …51de')).toBeVisible()
  await expect(row.getByRole('status').filter({ hasText: 'Moving to Weekend …51de' })).toBeVisible()
  const scroller = page.getByTestId('fleet-page')
  expect(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
})

// #11414, #11662 — an ended session is archived from the one list, found under "Archived" and brought back.
test('the fleet page archives and unarchives an ended session', async ({ page }) => {
  await page.goto('/fleet')
  const region = page.getByRole('region', { name: 'Sessions', exact: true })
  await region.getByRole('button', { name: 'Archive session e1a7c0de on newoldboy', exact: true }).click()
  await expect(region.getByText('Session e1a7c0de is archived.')).toBeVisible()
  await region.getByRole('button', { name: 'Archived 2', exact: true }).click()
  const list = region.getByRole('list', { name: 'Sessions', exact: true })
  await expect(list.getByRole('listitem')).toHaveCount(2)
  await list.getByRole('button', { name: 'Unarchive session e1a7c0de on newoldboy' }).click()
  await expect(list.getByRole('listitem')).toHaveCount(1)
})

// #11536 — ticked rows, running and ended, share one bar, which stays in sight over a long list and fits a phone.
test('the fleet page archives the ended ones of the ticked sessions', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/fleet')
  await page.getByRole('checkbox', { name: 'Select session 3c9bebac' }).click()
  const bar = page.getByRole('region', { name: 'Actions on the selected sessions' })
  await expect(bar).toBeInViewport({ ratio: 1 })
  await page.getByRole('checkbox', { name: 'Select session e1a7c0de on newoldboy' }).click()
  await page.getByRole('checkbox', { name: /^Select session b0b5ca1e on / }).click()
  const archive = bar.getByRole('button', { name: 'Archive 2 of the 3 selected' })
  await expect(bar).toBeInViewport({ ratio: 1 })
  expect((await archive.boundingBox())!.height).toBeGreaterThanOrEqual(36)
  const scroller = page.getByTestId('fleet-page')
  expect(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
  await archive.click()
  await expect(bar.getByText('Archived 2 sessions.')).toBeVisible()
  await expect(bar.getByText('Skipped 1, not ended: clusters-ad')).toBeVisible()
})

// #11495 — a recorded shell opens from the list and plays, at a phone's width too.
test('the fleet page plays a recorded shell', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/fleet')
  await page.getByRole('list', { name: 'Shells' }).getByRole('link', { name: 'Command on newoldboy' }).click()
  const recording = page.getByRole('region', { name: 'Recording on newoldboy' })
  // It opens at the end of the recording.
  await expect(recording.getByText('last line')).toBeVisible()
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
  await expect(recording.getByText('last line')).toBeVisible()
  const scroller = page.getByTestId('fleet-shell-page')
  expect(await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
})

// #11806 — the live terminal in a real browser: its links and its keys, with a mouse and by touch.
const LIVE_SHELL = '/fleet/shells/5e110000-0000-4000-8000-000000000002'

async function liveShell(page: Page) {
  await page.addInitScript(() => localStorage.setItem('sb-mock-live-shell', '1'))
  // The links open nothing on the network.
  await page.context().route('https://links.example/**', (route) => route.fulfill({ contentType: 'text/plain', body: 'opened' }))
  await page.goto(LIVE_SHELL)
  await expect(page.getByText('Live: what you type goes to the shell')).toBeVisible()
  return page.getByRole('region', { name: 'Live terminal on newoldboy' })
}

test('a click on a link in the live terminal opens it, and Ctrl+C reaches the shell', async ({ page }) => {
  const terminal = await liveShell(page)
  await terminal.click()
  await page.keyboard.type('see https://links.example/plain ')
  const rows = terminal.locator('.xterm-rows')
  await expect(rows).toContainText('https://links.example/plain')
  const cell = async (column: number) => {
    const box = (await rows.locator('> div').first().boundingBox())!
    const width = await page.evaluate(() => document.querySelector('.xterm-rows span')!.getBoundingClientRect().width / document.querySelector('.xterm-rows span')!.textContent!.length)
    return { x: box.x + (column + 0.5) * width, y: box.y + box.height / 2 }
  }
  const link = await cell(10)
  const [plain] = await Promise.all([page.waitForEvent('popup'), page.mouse.click(link.x, link.y)])
  await expect(plain).toHaveURL('https://links.example/plain')
  await plain.close()

  // A drag over it opens nothing.
  const end = await cell(20)
  let popups = 0
  page.on('popup', () => (popups += 1))
  await page.mouse.move(link.x, link.y)
  await page.mouse.down()
  await page.mouse.move(end.x, end.y, { steps: 4 })
  await page.mouse.up()
  await page.mouse.click(end.x + 400, end.y + 100)
  expect(popups).toBe(0)

  await page.keyboard.press('Control+c')
  await expect(rows).toContainText('^C')
  for (const letter of ['a', 'd', 'l', 'r', 'z']) {
    await page.keyboard.press(`Control+${letter}`)
    await expect(rows).toContainText(`^${letter.toUpperCase()}`)
  }
})

test('a link that the program marks opens its own address', async ({ page }) => {
  const terminal = await liveShell(page)
  await terminal.click()
  // The mock echoes what is typed, so typing OSC 8 (ESC ] 8 ; ; URL BEL) writes one.
  const mark = async (uri: string) => {
    await page.keyboard.press('Escape')
    await page.keyboard.type(`]8;;${uri}`)
    await page.keyboard.press('Control+g')
  }
  await mark('https://links.example/marked')
  await page.keyboard.type('the pull request')
  await mark('')
  const text = terminal.locator('.xterm-rows').getByText('the pull request')
  const [marked] = await Promise.all([page.waitForEvent('popup'), text.click({ force: true, position: { x: 20, y: 5 } })])
  await expect(marked).toHaveURL('https://links.example/marked')
})

test('on a phone the live terminal takes Ctrl keys, a whole word and a tap on a link', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ ...devices['Pixel 7'], baseURL })
  const page = await context.newPage()
  const terminal = await liveShell(page)
  const rows = terminal.locator('.xterm-rows')
  const keys = page.getByRole('group', { name: 'Keys' })
  const keyboard = await context.newCDPSession(page)
  // A phone's keyboard: the word stays a composition until it ends.
  const compose = (text: string) => keyboard.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })

  await keys.getByRole('button', { name: 'Ctrl+C' }).tap()
  await expect(rows).toHaveText(/\^C\s*$/)

  await keys.getByRole('button', { name: 'Ctrl', exact: true }).tap()
  await compose('d')
  await expect(rows).toHaveText(/\^C\^D\s*$/)
  await expect(keys.getByRole('button', { name: 'Ctrl', exact: true })).toHaveAttribute('aria-pressed', 'false')

  // A key of the bar ends the word that is being typed, which goes first.
  await compose('mak')
  await compose('make')
  await keys.getByRole('button', { name: 'Ctrl+C' }).tap()
  await expect(rows).toHaveText(/\^C\^Dmake\^C\s*$/)

  await compose('https://links.example/tap')
  await keyboard.send('Input.insertText', { text: 'https://links.example/tap ' })
  await expect(rows).toContainText('make^Chttps://links.example/tap')
  const box = (await rows.locator('> div').first().boundingBox())!
  const [tapped] = await Promise.all([page.waitForEvent('popup'), page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)])
  await expect(tapped).toHaveURL('https://links.example/tap')
  await context.close()
})
