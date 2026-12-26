import { expect, test, type Locator } from '@playwright/test'

/**
 * `locator`'s box, once it shows: a missing element fails naming the locator, not as a
 * TypeError on a null box (#3984).
 */
async function visibleBox(locator: Locator) {
  await expect(locator).toBeVisible()
  return (await locator.boundingBox())!
}

/** How far `left`'s right edge reaches past `right`'s left edge, in CSS pixels. */
async function overlap(left: Locator, right: Locator): Promise<number> {
  const [a, b] = [await left.boundingBox(), await right.boundingBox()]
  if (!a || !b) throw new Error('not laid out')
  return a.x + a.width - b.x
}

test.describe('assistant panel (#256)', () => {
  // Driven by the scripted mock agent (src/mocks/agent.ts), which only the mocked
  // build has. The real agent is real-agent.spec.ts.
  test.skip(!!process.env.E2E_BASE_URL, 'mock-agent-backed')

  test('streams a reply, shows a tool call, and waits for approval of an outward step', async ({
    page,
  }) => {
    await page.goto('/m/name-keychain')

    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await expect(composer).toBeFocused()

    await composer.fill('Make the name bigger and send two to Bambuddy')
    await composer.press('Enter')

    const log = panel.getByRole('log', { name: 'Conversation' })
    await expect(log.getByText('Make the name bigger and send two to Bambuddy')).toBeVisible()
    await expect(log.getByText(/so it reads from across the room/)).toBeVisible()

    // #782: the write and the render view are one group: the view's image shows with it closed.
    const steps = panel.getByRole('button', { name: /2 steps/ })
    await expect(steps).toHaveAttribute('aria-expanded', 'false')
    const image = panel.getByRole('img', { name: 'Look at the render (iso)' })
    await expect(image).toBeVisible()
    expect(await image.evaluate((img) => (img as unknown as { naturalWidth: number }).naturalWidth)).toBe(192)
    await steps.click()
    const write = panel.getByTestId('agent-tool').filter({ hasText: 'Set text_size → 14 mm' })
    await expect(write).toContainText('write')
    await expect(write).toContainText('Done')
    await write.getByText(/^Why\?/).click()
    await expect(write.getByRole('link', { name: 'OpenSCAD customizer parameters' })).toBeVisible()
    // Arguments and the raw result are behind Details.
    await expect(write.getByTestId('agent-tool-arguments')).toBeHidden()
    await write.getByRole('button', { name: 'Details: Set text_size → 14 mm' }).click()
    await expect(write.getByTestId('agent-tool-arguments')).toContainText('"text_size": 14')
    await expect(write.getByTestId('agent-tool-result')).toContainText('Set text_size to 14 mm')

    const card = panel.getByRole('region', { name: 'Needs your approval' })
    await expect(card).toContainText('Send name-keychain to Bambuddy project "Keychains", 2 copies?')
    await expect(panel.getByTestId('agent-status')).toHaveText('Waiting for approval')
    await expect(panel.getByText('Queued 2 copies in the Keychains project.')).toHaveCount(0)

    const send = panel.getByTestId('agent-tool').filter({ hasText: 'Print name-keychain × 2' })
    await expect(send.getByTestId('agent-tool-status')).toHaveText('Waiting for approval')
    await card.getByRole('button', { name: 'Approve' }).click()
    await expect(send.getByTestId('agent-tool-status')).toHaveText('Done')
    await expect(log.getByText('Sent. Two copies are in the queue.')).toBeVisible()
    await expect(card).toContainText('Approved by You.')
    await expect(panel.getByTestId('agent-status')).toHaveText('Idle')
  })

  // #940: the agent asks a structured question: a draft to approve, or to edit.
  test('a draft to approve: Edit… returns the edited text, and the turn waits for it', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await composer.fill('Draft an issue about the thin name text')
    await composer.press('Enter')

    const card = panel.getByRole('region', { name: 'A question for you' })
    await expect(card.getByRole('heading', { name: 'Name text too thin' })).toBeVisible()
    await expect(panel.getByTestId('agent-status')).toHaveText('Waiting for input')
    const send = card.getByRole('button', { name: 'Send answer' })
    await expect(send).toBeDisabled()

    await card.getByRole('radio', { name: 'Edit…' }).check()
    const box = card.getByRole('textbox', { name: 'Your answer' })
    await expect(box).toHaveValue(/At \*\*10 mm\*\* the letters break off/)
    await box.fill('## Name text breaks off below 12 mm')
    await send.click()

    const log = panel.getByRole('log', { name: 'Conversation' })
    await expect(log.getByText('Updated the draft: "## Name text breaks off below 12 mm".')).toBeVisible()
    await expect(card.getByRole('status')).toHaveText('Answered by You: ## Name text breaks off below 12 mm')
    await expect(card.getByRole('radio')).toHaveCount(0)
    await expect(panel.getByTestId('agent-status')).toHaveText('Idle')
  })

  test('a draft to approve: Cancel declines it, the draft hides, and the turn ends', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await composer.fill('Draft an issue about the thin name text')
    await composer.press('Enter')

    const card = panel.getByRole('region', { name: 'A question for you' })
    await expect(card.getByTestId('agent-question-preview')).toBeVisible()
    await card.getByRole('radio', { name: /Cancel/ }).check()
    await expect(card.getByTestId('agent-question-preview')).toHaveCount(0)
    await card.getByRole('button', { name: 'Send answer' }).click()

    await expect(panel.getByRole('log', { name: 'Conversation' }).getByText("OK, I won't file it.")).toBeVisible()
    await expect(card.getByRole('status')).toHaveText('Answered by You: Cancel')
    await expect(panel.getByTestId('agent-status')).toHaveText('Idle')
  })

  // Spec §8.2: an outward step waits for a human. Deny must send nothing and say so;
  // the card keeps the decision, and its buttons do not come back (#259).
  test('Deny on the confirmation sends nothing and the turn ends', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await composer.fill('Make the name bigger and send two to Bambuddy')
    await composer.press('Enter')

    const card = panel.getByRole('region', { name: 'Needs your approval' })
    await expect(card).toContainText('Send name-keychain to Bambuddy project "Keychains", 2 copies?')
    await expect(card).toContainText('outward')
    await expect(panel.getByTestId('agent-status')).toHaveText('Waiting for approval')
    // The outward call is shown, but no result for it exists while it waits.
    const send = panel.getByTestId('agent-tool').filter({ hasText: 'Print name-keychain × 2' })
    await expect(send).toContainText('outward')
    await expect(panel.getByText('Denied: nothing was sent.')).toHaveCount(0)

    await card.getByRole('button', { name: 'Deny' }).click()
    await expect(card).toContainText('Denied by You.')
    await expect(card.getByRole('button', { name: 'Approve' })).toHaveCount(0)
    await expect(card.getByRole('button', { name: 'Deny' })).toHaveCount(0)
    // The call reads as not run; its refusal result is the model's, not shown (#2149).
    await expect(send.getByTestId('agent-tool-status')).toHaveText('Not run')
    await expect(panel.getByText('Denied: nothing was sent.')).toHaveCount(0)
    const log = panel.getByRole('log', { name: 'Conversation' })
    await expect(log.getByText("OK, I didn't send it.")).toBeVisible()
    await expect(panel.getByTestId('agent-status')).toHaveText('Idle')
    await expect(panel.getByText('Queued 2 copies in the Keychains project.')).toHaveCount(0)
  })

  test('Stop while a confirmation waits withdraws it without sending', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await composer.fill('Make the name bigger and send two to Bambuddy')
    await composer.press('Enter')

    const card = panel.getByRole('region', { name: 'Needs your approval' })
    await expect(card.getByRole('button', { name: 'Approve' })).toBeVisible()
    await panel.getByRole('button', { name: 'Stop', exact: true }).click()

    // An interrupted approval is cancelled, not denied: nobody decided it (#979).
    await expect(card).toContainText('Cancelled: interrupted by You.')
    await expect(card).not.toContainText('Denied')
    await expect(card.getByRole('button', { name: 'Approve' })).toHaveCount(0)
    await expect(panel.getByTestId('agent-status')).toHaveText('Idle')
    await expect(panel.getByText('Queued 2 copies in the Keychains project.')).toHaveCount(0)
  })

  test('queues messages sent while a turn runs: each can be edited or removed, then runs after it (#6386)', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await composer.fill('Make the name bigger and send two to Bambuddy')
    await composer.press('Enter')
    const card = panel.getByRole('region', { name: 'Needs your approval' })
    await expect(card.getByRole('button', { name: 'Approve' })).toBeVisible()

    // The turn waits for approval: what is sent now waits in the queue.
    await expect(panel.getByText('Sent now, it waits and runs after this turn.')).toBeVisible()
    await composer.fill('Also make it blue')
    await composer.press('Enter')
    await composer.fill('And a hole for the ring')
    await panel.getByRole('button', { name: 'Queue', exact: true }).click()
    const queued = panel.getByRole('list', { name: 'Queued messages' }).getByRole('listitem')
    await expect(queued).toHaveCount(2)
    await expect(queued.first()).toContainText('Queued, runs next')
    await expect(queued.first()).toContainText('Also make it blue')

    await queued.nth(1).getByRole('button', { name: 'Edit queued message' }).click()
    await queued.nth(1).getByRole('textbox', { name: 'Queued message' }).fill('And a 4 mm hole for the ring')
    await queued.nth(1).getByRole('button', { name: 'Save' }).click()
    await expect(queued.nth(1)).toContainText('And a 4 mm hole for the ring')
    await queued.first().getByRole('button', { name: 'Remove queued message' }).click()
    await expect(queued).toHaveCount(1)

    // Once the turn ends, the queued message runs as its own turn and moves into the transcript.
    await card.getByRole('button', { name: 'Approve' }).click()
    const log = panel.getByRole('log', { name: 'Conversation' })
    await expect(log.getByText('Noted: "And a 4 mm hole for the ring". Anything else on this model?')).toBeVisible()
    await expect(queued).toHaveCount(0)
    await expect(log.getByText('Also make it blue')).toHaveCount(0)
    await expect(panel.getByTestId('agent-status')).toHaveText('Idle')
  })

  test('comes out of the customizer’s full screen for Ctrl+`', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await expect(page.getByTestId('bbox-readout')).toBeVisible({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Full screen', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Exit full screen' })).toBeVisible()
    expect(await page.evaluate('document.fullscreenElement !== null')).toBe(true)

    // Full screen hides the panel with the rest of the page, so the shortcut leaves it.
    await page.keyboard.press('Control+Backquote')
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    await expect(panel.getByRole('textbox', { name: 'Message the assistant' })).toBeFocused()
    await expect(page.getByRole('button', { name: 'Full screen', exact: true })).toBeVisible()
    expect(await page.evaluate('document.fullscreenElement')).toBeNull()
  })

  test('brings back a panel full screen had hidden, focused', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await expect(page.getByTestId('bbox-readout')).toBeVisible({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await expect(composer).toBeFocused()

    // Open behind full screen, where the page around the view is inert.
    await page.getByRole('button', { name: 'Full screen', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Exit full screen' })).toBeVisible()
    await page.keyboard.press('Control+Backquote')
    await expect(composer).toBeFocused()
    await expect(page.getByRole('button', { name: 'Full screen', exact: true })).toBeVisible()
    expect(await page.evaluate('document.fullscreenElement')).toBeNull()
  })

  test('toggles with Ctrl+` and keeps the transcript while closed', async ({ page }) => {
    await page.goto('/')
    // The app mounts after the msw worker starts; the shortcut listener with it.
    await expect(page.getByRole('button', { name: 'Assistant' })).toBeVisible()
    await page.keyboard.press('Control+Backquote')
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    await expect(panel).toBeVisible()
    await panel.getByRole('button', { name: 'Find a model for a name tag' }).click()
    await expect(panel.getByText(/so it reads from across the room/)).toBeVisible()

    await page.keyboard.press('Control+Backquote')
    await expect(panel).toBeHidden()
    await page.keyboard.press('Control+Backquote')
    await expect(panel.getByText(/so it reads from across the room/)).toBeVisible()
  })

  // #931: what a session touched, each entry a link to its page.
  test('Touched lists what a session changed and opens its page', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    await panel.getByRole('button', { name: 'Sessions (1)' }).click()
    await panel.getByRole('button', { name: /Tune the gridfinity bin/ }).click()
    await expect(panel.getByText('Done: the bin is now 3 units (21 mm) tall.')).toBeVisible()

    await panel.getByRole('button', { name: 'Touched' }).click()
    const touched = panel.getByRole('region', { name: 'What this session touched' })
    await expect(touched.getByRole('group', { name: 'Presets' })).toContainText('preset-tall')
    await touched.getByRole('group', { name: 'Revisions' }).getByRole('link', { name: /3f9c2a1/ }).click()
    await expect(page).toHaveURL(/\/m\/gridfinity-bin\?version=3f9c2a1b7d4e3f9c2a1b7d4e3f9c2a1b7d4e3f9c$/)
  })

  // #931: the one-line summary, and putting a model back to before the session.
  test('Touched sums up a session and undoes its changes to a model', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    await panel.getByRole('button', { name: 'Sessions (1)' }).click()
    await panel.getByRole('button', { name: /Tune the gridfinity bin/ }).click()
    await panel.getByRole('button', { name: 'Touched' }).click()
    const touched = panel.getByRole('region', { name: 'What this session touched' })
    await expect(touched.getByText('1 new version of gridfinity-bin, 1 preset saved')).toBeVisible()

    await touched.getByRole('button', { name: 'Undo changes to gridfinity-bin' }).click()
    const dialog = page.getByRole('alertdialog', { name: "Undo this chat's changes to gridfinity-bin?" })
    await dialog.getByRole('button', { name: 'Undo changes' }).click()
    await expect(touched.getByRole('status')).toHaveText('gridfinity-bin is back to how it was before this chat.')
  })

  // #792: fork from a reply by keyboard, the parent link, the fork nested under its
  // parent in Sessions, and a rename.
  test('forks a chat from a reply, nests the fork under it, and renames it', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    await panel.getByRole('button', { name: 'Sessions (1)' }).click()
    await panel.getByRole('button', { name: /^Tune the gridfinity bin/ }).click()
    const log = panel.getByRole('log', { name: 'Conversation' })
    const reply = log.locator('[data-feed-item="assistant"]').filter({ hasText: 'Done: the bin is now 3 units' })

    // Shown on hover, and to the keyboard when it has focus.
    const forkHere = reply.getByRole('button', { name: 'Fork from here' })
    await forkHere.focus()
    await expect(forkHere).toHaveCSS('opacity', '1')
    await page.keyboard.press('Enter')
    await expect(panel.getByTestId('active-session-title')).toHaveText('Tune the gridfinity bin (fork)')
    await expect(log.getByText('Done: the bin is now 3 units (21 mm) tall.')).toBeVisible()
    await expect(panel.getByRole('textbox', { name: 'Message the assistant' })).toBeEnabled()

    await panel.getByRole('button', { name: 'Sessions (2)' }).click()
    const sessions = panel.getByRole('navigation', { name: 'Sessions' })
    const forks = sessions.getByRole('list', { name: 'Forks of Tune the gridfinity bin' })
    await forks.getByRole('button', { name: 'Actions for Tune the gridfinity bin (fork)' }).click()
    await page.getByRole('menuitem', { name: 'Rename Tune the gridfinity bin (fork)' }).click()
    const title = sessions.getByRole('textbox', { name: 'Chat title' })
    await title.fill('Bin, taller')
    await title.press('Enter')
    await expect(forks.getByRole('button', { name: /^Bin, taller/ })).toBeVisible()
    await expect(panel.getByTestId('active-session-title')).toHaveText('Bin, taller')

    await panel.getByRole('button', { name: 'Forked from Tune the gridfinity bin' }).click()
    await expect(panel.getByTestId('active-session-title')).toHaveText('Tune the gridfinity bin')
  })
})

test.describe('the assistant beside a dialog (#798)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'mock-agent-backed')

  test('stays visible and usable while the Print dialog is open', async ({ page }) => {
    // Narrow enough that a dialog centred in the whole window would run under the panel.
    await page.setViewportSize({ width: 1100, height: 800 })
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await expect(composer).toBeFocused()

    await expect(page.getByTestId('generate')).toBeEnabled()
    await page.getByTestId('generate').click()
    await expect(page.getByTestId('print')).toBeEnabled()
    await page.getByTestId('print').click()
    const dialog = page.getByRole('dialog', { name: 'Print' })
    await expect(dialog).toBeVisible()

    // Side by side, not on top of each other, and nothing covers the chat. Polled: the
    // dialog's open animation and the panel's first layout settle after it shows.
    await expect.poll(() => overlap(dialog, panel)).toBeLessThanOrEqual(0)
    const composerBox = await composer.boundingBox()
    if (!composerBox) throw new Error('composer not laid out')
    const [x, y] = [composerBox.x + composerBox.width / 2, composerBox.y + composerBox.height / 2]
    expect(await page.evaluate(`document.elementFromPoint(${x}, ${y})?.id`)).toBe('assistant-composer')

    await composer.click()
    await composer.fill('Which spool is the grey one?')
    await expect(composer).toHaveValue('Which spool is the grey one?')
    await expect(dialog).toBeVisible()
  })

  // #1897 — a click on the toggle closed the dialog instead: the dialog's overlay covered
  // it. The toggle is above the overlay now.
  test('opens from its button while the Print dialog is open', async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 800 })
    await page.goto('/m/name-keychain')
    await expect(page.getByTestId('generate')).toBeEnabled()
    await page.getByTestId('generate').click()
    await expect(page.getByTestId('print')).toBeEnabled()
    await page.getByTestId('print').click()
    const dialog = page.getByRole('dialog', { name: 'Print' })
    await expect(dialog).toBeVisible()

    // A real click: Playwright refuses one on a button the overlay covers, and a click
    // on the overlay closes the dialog.
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await expect(composer).toBeFocused()
    await expect(dialog).toBeVisible()

    // Then as when it was open first: side by side, and the chat takes typing.
    await expect.poll(() => overlap(dialog, panel)).toBeLessThanOrEqual(0)
    await composer.fill('Which spool is the grey one?')
    await expect(composer).toHaveValue('Which spool is the grey one?')
    await expect(dialog).toBeVisible()

    // Clicked again beside the dialog, it brings the focus back to the chat rather than
    // closing it (AppShell's `open && besideDialog`): the click itself took the focus.
    await dialog.getByRole('button').first().focus()
    await page.getByRole('button', { name: 'Assistant', exact: true }).click()
    await expect(composer).toBeFocused()
    await expect(panel).toBeVisible()
    await expect(dialog).toBeVisible()
  })

  // #3675 — the activity drawer is a Radix Sheet, not ui/dialog: the same #798/#1897
  // behaviour on another mechanism (pointer events off outside a Radix modal, and its
  // content remounting when it turns non-modal beside the panel).
  test('opens from its button while the activity drawer is open', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    // The mocks' rows are from 2026-10-09: inside the default last 7 days at this time.
    await page.clock.setFixedTime(new Date('2026-10-10T00:00:00Z'))
    await page.goto('/activity')
    await page.getByTestId(/activity-row-/).first().getByRole('button').first().click()
    const drawer = page.locator('[data-slot="sheet-content"]')
    await expect(drawer).toBeVisible()

    // A real click on the raised button: Radix turns pointer events off outside the
    // sheet, and a press outside it closes the sheet. (Radix also hides the rest of the
    // page from the accessibility tree while modal, hence the attribute, not the role.)
    await page.locator('[data-modal-companion-toggle]').click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await expect(composer).toBeFocused()
    await expect(drawer).toBeVisible()
    await expect(drawer).not.toHaveAttribute('aria-modal', 'true')

    // Polled: the sheet remounts non-modal beside the panel and slides in again.
    await expect
      .poll(async () => {
        const drawerBox = await drawer.boundingBox()
        const panelBox = await panel.boundingBox()
        if (!drawerBox || !panelBox) return Infinity
        return drawerBox.x + drawerBox.width - panelBox.x
      })
      .toBeLessThanOrEqual(1)

    await composer.fill('What failed here?')
    await expect(composer).toHaveValue('What failed here?')
    await expect(composer).toBeFocused()

    // Escape in the composer is the assistant's, not the drawer's.
    await composer.press('Escape')
    await expect(drawer).toBeVisible()
  })

  test('the activity drawer opened beside it leaves the chat usable', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    // The mocks' rows are from 2026-10-09: inside the default last 7 days at this time.
    await page.clock.setFixedTime(new Date('2026-10-10T00:00:00Z'))
    await page.goto('/activity')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await expect(composer).toBeFocused()

    await page.getByTestId(/activity-row-/).first().getByRole('button').first().click()
    const drawer = page.locator('[data-slot="sheet-content"]')
    await expect(drawer).toBeVisible()
    await expect(drawer).not.toHaveAttribute('aria-modal', 'true')

    // A click in the chat neither closes the drawer nor is blocked by it.
    await composer.click()
    await composer.fill('Why did it fail?')
    await expect(composer).toHaveValue('Why did it fail?')
    await expect(drawer).toBeVisible()
  })
})

// #795 — a fork's row, and its actions menu (#3673), fit the panel at phone width.
test.describe('the session switcher at 390 px (#795)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'mock-agent-backed')
  test.use({ viewport: { width: 390, height: 844 } })

  test('keeps a fork row and its actions on screen', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    await panel.getByRole('button', { name: 'Sessions (1)' }).click()
    await panel.getByRole('button', { name: /^Tune the gridfinity bin/ }).click()
    await panel.getByRole('button', { name: 'Fork', exact: true }).click()
    await expect(panel.getByTestId('active-session-title')).toHaveText('Tune the gridfinity bin (fork)')
    await panel.getByRole('button', { name: 'Sessions (2)' }).click()

    const sessions = panel.getByRole('navigation', { name: 'Sessions' })
    const actions = sessions.getByRole('button', { name: 'Actions for Tune the gridfinity bin (fork)' })
    const row = await visibleBox(actions)
    expect(row.x + row.width).toBeLessThanOrEqual(390)
    await actions.click()
    for (const name of [
      'Rename Tune the gridfinity bin (fork)',
      'Mark Tune the gridfinity bin (fork) done',
      'Archive Tune the gridfinity bin (fork)',
    ]) {
      const box = await visibleBox(page.getByRole('menuitem', { name }))
      expect(box.x, name).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width, name).toBeLessThanOrEqual(390)
    }
    await page.keyboard.press('Escape')
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390)
  })

  // #1885 — archive a chat, find it in Archived, open it read-only, and unarchive it.
  test('archives a chat, lists it under Archived, opens it read-only and unarchives it', async ({ page }) => {
    const OWN = 'Tune the gridfinity bin (fork)'
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    await panel.getByRole('button', { name: 'Sessions (1)' }).click()
    await panel.getByRole('button', { name: /^Tune the gridfinity bin/ }).click()
    await panel.getByRole('button', { name: 'Fork', exact: true }).click()
    await expect(panel.getByTestId('active-session-title')).toHaveText(OWN)
    await panel.getByRole('button', { name: 'Sessions (2)' }).click()
    const sessions = panel.getByRole('navigation', { name: 'Sessions' })

    await sessions.getByRole('button', { name: `Actions for ${OWN}` }).click()
    await page.getByRole('menuitem', { name: `Archive ${OWN}` }).click()
    await expect(panel.getByRole('button', { name: 'Sessions (1)' })).toBeVisible()
    await expect(sessions.getByRole('button', { name: `Actions for ${OWN}` })).toHaveCount(0)
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await expect(composer).toBeDisabled()

    await panel.getByRole('button', { name: 'New chat' }).click()
    await expect(composer).toBeEnabled()
    await panel.getByRole('button', { name: 'Sessions (1)' }).click()
    await sessions.getByRole('tab', { name: 'Archived' }).click()
    const archived = sessions.getByRole('list', { name: 'Archived chats' })
    for (const name of [`Open ${OWN}`, `Unarchive ${OWN}`]) {
      const box = await visibleBox(archived.getByRole('button', { name }))
      expect(box.x + box.width, name).toBeLessThanOrEqual(390)
    }
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390)

    await archived.getByRole('button', { name: `Open ${OWN}` }).click()
    await expect(panel.getByTestId('active-session-title')).toHaveText(OWN)
    await expect(panel.getByRole('log', { name: 'Conversation' }).getByText('Done: the bin is now 3 units (21 mm) tall.')).toBeVisible()
    await expect(composer).toBeDisabled()
    await expect(panel.getByText(/This chat is archived, so it is read-only/)).toBeVisible()

    await panel.getByRole('button', { name: 'Unarchive', exact: true }).click()
    await expect(composer).toBeEnabled()
    await expect(composer).toBeFocused()
    await expect(panel.getByRole('button', { name: 'Sessions (2)' })).toBeVisible()
  })
})

// #1038 — at 768 px the header's buttons outgrew the 380 px panel once the session count
// reached two digits, and Close sat past the viewport's edge.
test.describe('assistant panel header at 768 px (#1038)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'mock-agent-backed')
  test.use({ viewport: { width: 768, height: 1024 } })

  test('keeps every button inside the panel however many sessions there are', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const sessions = panel.getByRole('button', { name: /^Sessions \(/ })
    await expect(sessions).toBeVisible()
    // The mock agent seeds a handful of sessions; a long-lived install has hundreds. Grow
    // the label in place to that width rather than starting a hundred chats.
    await sessions.evaluate((el) => {
      el.textContent = 'Sessions (999)'
    })

    const edge = await visibleBox(panel)
    for (const button of await panel.locator('header').getByRole('button').all()) {
      const box = await visibleBox(button)
      expect(box.x + box.width, await button.innerText()).toBeLessThanOrEqual(edge.x + edge.width + 0.5)
    }
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(768)
  })

  // #2380, #2443 (#2962 review) — laid out, not only classed: in the 380 px panel the
  // chat's title keeps its floor rather than squeezing to "q…", and the composer's
  // actions wrap inside the panel with "Read replies aloud" whole.
  test('keeps the chat title readable and the composer actions inside the panel', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const composer = panel.getByRole('textbox', { name: 'Message the assistant' })
    await composer.fill('Make the name bigger and send two to Bambuddy')
    await composer.press('Enter')

    const header = panel.getByTestId('active-session-header')
    const title = panel.getByTestId('active-session-title')
    const row = await visibleBox(header)
    const box = await visibleBox(title)
    const padding = await header.evaluate((el) => {
      const style = el.ownerDocument.defaultView!.getComputedStyle(el)
      return parseFloat(style.paddingLeft) + parseFloat(style.paddingRight)
    })
    // 12rem, or the whole row when the row is narrower; less the row's padding.
    expect(box.width).toBeGreaterThanOrEqual(Math.min(192, row.width - padding) - 0.5)

    const edge = await visibleBox(panel)
    const actions = panel.getByTestId('composer-actions')
    let measured = 0
    for (const child of await actions.locator(':scope > *').all()) {
      // A child with nothing rendered (an empty slot) has no box.
      const b = await child.boundingBox()
      if (!b) continue
      measured += 1
      expect(b.x + b.width).toBeLessThanOrEqual(edge.x + edge.width + 0.5)
    }
    // Not vacuous: the actions rendered something to measure.
    expect(measured).toBeGreaterThan(0)
    const speak = panel.getByText('Read replies aloud')
    await expect(speak).toBeVisible()
    expect(await speak.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  })
})

// A long chat title pushed every row's "…" (and so Done and Archive) off the panel:
// Radix's ScrollArea wrapped the list in a `display: table` div as wide as that title.
test.describe('the session switcher with a long title', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'mock-agent-backed')

  test("keeps every row's actions in the panel, and the header offers Done and Archive", async ({ page }) => {
    const LONG = 'Import the coaster from MakerWorld, make the rim thicker and send two copies in the blue and white spools'
    await page.goto('/m/name-keychain')
    await page.getByRole('button', { name: 'Assistant' }).click()
    const panel = page.getByRole('complementary', { name: 'Assistant' })
    const sessions = panel.getByRole('navigation', { name: 'Sessions' })
    await panel.getByRole('button', { name: 'Sessions (1)' }).click()
    await panel.getByRole('button', { name: /^Tune the gridfinity bin/ }).click()
    await panel.getByRole('button', { name: 'Fork', exact: true }).click()
    await panel.getByRole('button', { name: 'Sessions (2)' }).click()
    await sessions.getByRole('button', { name: 'Actions for Tune the gridfinity bin (fork)' }).click()
    await page.getByRole('menuitem', { name: 'Rename Tune the gridfinity bin (fork)' }).click()
    await sessions.getByRole('textbox', { name: 'Chat title' }).fill(LONG)
    await sessions.getByRole('textbox', { name: 'Chat title' }).press('Enter')
    // A short chat of its own beside it: the long title widened every row, not only its own.
    await panel.getByRole('button', { name: 'New chat' }).click()
    await panel.getByRole('textbox', { name: 'Message the assistant' }).fill('hello')
    await panel.getByRole('textbox', { name: 'Message the assistant' }).press('Enter')
    await panel.getByRole('button', { name: 'Sessions (3)' }).click()

    const right = await panel.evaluate((el) => el.getBoundingClientRect().right)
    for (const title of ['hello', LONG]) {
      const actions = sessions.getByRole('button', { name: `Actions for ${title}` })
      const box = await visibleBox(actions)
      expect(box.x + box.width, title).toBeLessThanOrEqual(right)
    }
    await sessions.getByRole('button', { name: `Actions for ${LONG}` }).click()
    for (const name of [`Mark ${LONG} done`, `Archive ${LONG}`]) await expect(page.getByRole('menuitem', { name })).toBeVisible()
    await page.keyboard.press('Escape')

    // The idle long chat, opened: its header offers both without the "…".
    await sessions.getByRole('button', { name: new RegExp(`^${LONG}`) }).click()
    const header = panel.getByTestId('active-session-header')
    await expect(header.getByRole('button', { name: 'Done', exact: true })).toBeVisible()
    await expect(header.getByRole('button', { name: 'Archive', exact: true })).toBeVisible()
  })
})
