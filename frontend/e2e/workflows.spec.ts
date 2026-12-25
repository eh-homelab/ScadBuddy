import { expect, test, type Page } from '@playwright/test'

// #1057 — the Workflows page over the msw flow runs (src/mocks/features/flows.ts).

test.describe('workflows (#1057)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

  test('the nav opens the runs, and an answered run moves on', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Workflows' }).click()
    await expect(page).toHaveURL(/\/workflows$/)
    const runs = page.getByRole('list', { name: 'Flow runs' })
    await expect(runs.locator('[data-run]')).toHaveCount(6)
    await expect(page.locator('[data-run="run-ask"]')).toContainText('Waiting for your answer: Swap to pink?')

    await page.locator('[data-run="run-ask"]').getByRole('link', { name: 'swap v1' }).click()
    await expect(page).toHaveURL(/\/workflows\/runs\/run-ask$/)
    await page.getByRole('textbox', { name: 'Your answer' }).fill('yes')
    await page.getByRole('button', { name: 'Answer' }).click()
    await expect(page.getByTestId('flow-run-status')).toHaveText('Running')
    await expect(page.getByRole('textbox', { name: 'Your answer' })).toHaveCount(0)
  })

  test('an event found in the library opens a new trigger for a flow (#11614)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/workflows/flows')
    await page.getByRole('navigation', { name: 'Workflows' }).getByRole('link', { name: 'Events' }).click()
    await page.getByRole('searchbox', { name: 'Search events' }).fill('customer.changed')
    await page.locator('[data-event="customer.changed"]').getByRole('button').click()
    const choose = page.getByRole('dialog', { name: 'Start a flow on this event' })
    await choose.getByRole('link', { name: /^swap/ }).click()
    const dialog = page.getByRole('dialog', { name: 'New trigger' })
    await expect(dialog.getByRole('radio', { name: 'On an event' })).toBeChecked()
    await expect(dialog.getByRole('combobox', { name: 'Event' })).toContainText('customer')
  })

  // #7364 — a prompt is answered from its task's schema; the server's check speaks by field.
  test('a prompt asks for its fields, and an answered run moves on', async ({ page }) => {
    await page.goto('/workflows/runs/run-prompt')
    const email = page.getByRole('textbox', { name: /^Email/ })
    await email.fill('jo')
    await page.getByLabel('Pickup time').fill('2026-12-01T17:30')
    await page.getByRole('button', { name: 'Answer' }).click()
    await expect(page.getByText('not a valid email')).toBeVisible()
    await expect(email).toHaveValue('jo')
    await expect(email).toBeFocused()
    await email.fill('jo@example.com')
    await page.getByRole('button', { name: 'Answer' }).click()
    await expect(page.getByTestId('flow-run-status')).toHaveText('Running')
    await expect(email).toHaveCount(0)
  })

  test('Enter in a text input sends the answer', async ({ page }) => {
    await page.goto('/workflows/runs/run-prompt')
    const email = page.getByRole('textbox', { name: /^Email/ })
    await email.fill('jo@example.com')
    await email.press('Enter')
    await expect(page.getByTestId('flow-run-status')).toHaveText('Running')
    await expect(email).toHaveCount(0)
  })

  test('Enter in a text input starts the run', async ({ page }) => {
    await page.goto('/workflows/flows/def-coasters')
    await page.getByRole('button', { name: 'Start run' }).click()
    const template = page.getByRole('dialog', { name: 'Start coasters' }).getByRole('textbox', { name: /^Template/ })
    await template.fill('coaster')
    await template.press('Enter')
    await expect(page).toHaveURL(/\/workflows\/runs\/run-new-1$/)
  })

  test('a phone shows every value of a long context, in a box that grows with the page (#8527)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/workflows/runs/run-prompt')
    const context = page.getByRole('group', { name: 'Context' })
    const value = context.getByText('Ring the side bell')
    await value.scrollIntoViewIfNeeded()
    const box = (await value.boundingBox())!
    // Its column has room for the text, inside the screen.
    expect(box.width).toBeGreaterThan(120)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    expect(await page.evaluate<number>('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390)
    // The box does not scroll inside itself, so it takes no tab stop: the page scrolls to its last line.
    expect(await context.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1)
    await expect(context).not.toHaveAttribute('tabindex')
    const last = context.getByText(/Oct 10: packed/)
    await last.scrollIntoViewIfNeeded()
    await expect(last).toBeInViewport()
  })
})

// #2350 — the Flows tab, a flow's script and Start run, a run's reset preview, and
// forgetting a run, on a laptop and a phone. #2487 — the script editor: an error by
// line, Save as a new version, a diff of two versions and Restore; on a phone the
// script and the diff are read only.
for (const { name, viewport } of [
  { name: '1440×900', viewport: { width: 1440, height: 900 } },
  { name: '390×844', viewport: { width: 390, height: 844 } },
]) {
  test.describe(`flows at ${name} (#2350)`, () => {
    test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')
    test.use({ viewport })

    const phone = viewport.width < 640
    // The script check's verdict, not a part of the page still loading (a skeleton's status).
    const checkStatus = (page: Page) => page.getByRole('status').filter({ hasText: /problem|Checking|Could not check/ })
    const noSideScroll = async (page: Page) =>
      expect(await page.evaluate<number>('document.documentElement.scrollWidth')).toBeLessThanOrEqual(viewport.width)

    test('lists a flow, shows its script, and starts a run of it', async ({ page }) => {
      await page.goto('/workflows')
      await page.getByRole('navigation', { name: 'Workflows' }).getByRole('link', { name: 'Flows' }).click()
      await expect(page).toHaveURL(/\/workflows\/flows$/)
      const plates = page.locator('[data-flow="plates"]')
      await expect(plates).toContainText('latest v2')
      await expect(plates).toContainText('Registered by you, in the browser')
      await noSideScroll(page)

      await page.locator('[data-flow="swap"]').getByRole('link', { name: 'swap' }).click()
      await expect(page).toHaveURL(/\/workflows\/flows\/def-swap$/)
      if (phone) {
        // #2487 — read only on a phone: highlighted text, no editor.
        const script = page.getByLabel('Script', { exact: true })
        await expect(script).toContainText('await wait_for_human("Swap to pink?", 600)')
        await expect(script.locator('[data-token="keyword"]').first()).toHaveText('async')
        await expect(script).toBeInViewport()
      } else {
        const script = page.locator('.monaco-editor .view-lines')
        await expect(script).toContainText('await wait_for_human("Swap to pink?", 600)')
        await expect(script).toBeInViewport()
      }
      await noSideScroll(page)

      await page.getByRole('button', { name: 'Start run' }).click()
      await expect(page).toHaveURL(/\/workflows\/runs\/run-new-1$/)
      await expect(page.getByTestId('flow-run-status')).toHaveText('Running')
      await expect(page.getByRole('link', { name: 'swap v1' })).toHaveAttribute('href', '/workflows/flows/def-swap')
      await expect(page.getByLabel('Script', { exact: true })).toContainText('wait_for_human')
    })

    // #2481 — a run grant: attached at Start run, shown on the run, revoked once
    // confirmed; and an agent's requested grant approved narrowed.
    test('starts a run with a grant and revokes it', async ({ page }) => {
      await page.goto('/workflows/flows/def-swap')
      await page.getByRole('button', { name: 'Start with a grant…' }).click()
      const dialog = page.getByRole('dialog', { name: 'Start with a grant' })
      const print = dialog.getByRole('group', { name: 'Rule queue_print' })
      await print.getByRole('checkbox', { name: 'Allow without asking' }).check()
      await expect(print.getByText('No bounds: any printer, any model, any number of prints.')).toBeVisible()
      await print.getByRole('checkbox', { name: 'Any printer' }).uncheck()
      await print.getByRole('checkbox', { name: '3DP-31B-598' }).check()
      await print.getByRole('textbox', { name: 'Max prints' }).fill('4')
      await expect(print.getByText(/^No bounds/)).toHaveCount(0)
      await noSideScroll(page)
      await dialog.getByRole('button', { name: 'Start run', exact: true }).click()

      await expect(page).toHaveURL(/\/workflows\/runs\/run-new-1$/)
      const grant = page.getByRole('region', { name: 'Grant' })
      await expect(grant.getByTestId('grant-status')).toHaveText('In force')
      await expect(grant.getByRole('table', { name: 'Grant rules' })).toContainText('0 / 4 prints')
      await expect(grant.getByRole('table', { name: 'Grant rules' })).toContainText('printers 1')
      await noSideScroll(page)
      await grant.getByRole('button', { name: 'Revoke grant' }).click()
      await page.getByRole('alertdialog', { name: 'Revoke this grant?' }).getByRole('button', { name: 'Revoke grant' }).click()
      await expect(grant.getByTestId('grant-status')).toHaveText('Revoked')
      await expect(grant.getByRole('button', { name: 'Revoke grant' })).toHaveCount(0)
    })

    test("approves an agent's requested grant, narrowed", async ({ page }) => {
      await page.goto('/workflows/runs/run-ask')
      const grant = page.getByRole('region', { name: 'Grant' })
      await expect(grant.getByTestId('grant-status')).toHaveText('Requested')
      await grant.getByRole('button', { name: 'Approve grant…' }).click()
      const dialog = page.getByRole('dialog', { name: 'Approve this grant' })
      const maxPrints = dialog.getByRole('group', { name: 'Rule queue_print' }).getByRole('textbox', { name: 'Max prints' })
      await expect(maxPrints).toHaveValue('12')
      await maxPrints.fill('3')
      await noSideScroll(page)
      await dialog.getByRole('button', { name: 'Approve grant' }).click()
      await expect(grant.getByTestId('grant-status')).toHaveText('In force')
      await expect(grant.getByRole('table', { name: 'Grant rules' })).toContainText('0 / 3 prints')
    })

    test('previews a reset with the outward call flagged, and resets once confirmed', async ({ page }) => {
      await page.goto('/workflows/runs/run-done')
      await page.getByRole('button', { name: 'Preview a reset' }).click()
      await page.getByRole('combobox', { name: 'Reset point' }).click()
      await page.getByRole('option', { name: 'Event 11: before step 1 (render)' }).click()
      const again = page.getByRole('list', { name: 'Calls that run again' })
      await expect(again.getByRole('listitem')).toHaveCount(3)
      await expect(again.locator('[data-outward]')).toHaveText(/queue_print\s*Outward: sent again/)
      await noSideScroll(page)

      await page.getByRole('button', { name: 'Reset to this point…' }).click()
      const dialog = page.getByRole('alertdialog', { name: 'Reset this run?' })
      await expect(dialog.getByRole('list', { name: 'Outward calls sent again' })).toContainText('#2 queue_print')
      await expect(dialog.getByRole('button', { name: 'Reset run' })).toBeInViewport()
      await dialog.getByRole('button', { name: 'Reset run' }).click()
      await expect(page.getByText('Reset. The run continues from that point.')).toBeVisible()
      await expect(page.getByTestId('flow-run-status')).toHaveText('Running')
    })

    test('edits a script, sees an error by line, saves a new version, diffs two versions and restores one', async ({
      page,
    }) => {
      test.skip(phone, 'a phone reads the script; the next test')
      await page.goto('/workflows/flows/def-swap')
      const lines = page.locator('.monaco-editor .view-lines')
      // The editor is Monaco's lazy chunk, fetched on this first visit.
      await expect(lines).toContainText('await wait_for_human("Swap to pink?", 600)', { timeout: 15_000 })
      // A new line 3, under the comment: Monaco keeps the indent and closes the brackets.
      await lines.click()
      await expect(page.getByRole('textbox', { name: /^Script\./ })).toBeFocused()
      await page.keyboard.press('ControlOrMeta+Home')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('End')
      await page.keyboard.press('Enter')
      await page.keyboard.type('await sleep("soon"')
      const problems = page.getByRole('list', { name: 'Problems' })
      await expect(problems.getByRole('listitem')).toHaveText([/^Line 3.*sleep/])
      await expect(page.locator('.monaco-editor .squiggly-error').first()).toBeVisible()
      await noSideScroll(page)

      await page.keyboard.press('Home')
      await page.keyboard.press('Shift+End')
      await page.keyboard.type('await sleep(5')
      await expect(lines).toContainText('await sleep(5)')
      await expect(checkStatus(page)).toHaveText('No problems')
      await expect(problems).toHaveCount(0)
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(page).toHaveURL(/\/workflows\/flows\/def-swap-2$/)
      await expect(page.getByRole('heading', { name: 'swap v2' })).toBeVisible()
      const versions = page.getByRole('region', { name: 'Versions' })
      await expect(versions.getByRole('listitem').first()).toContainText('v2 Update script you, in the browser')

      const compare = page.getByRole('region', { name: 'Compare versions' })
      await expect(compare.getByRole('combobox', { name: 'From' })).toHaveText(/^v1 /)
      await compare.getByRole('button', { name: 'Compare' }).click()
      await expect(compare.getByRole('heading', { name: 'v1 → v2' })).toBeVisible()
      const diff = page.locator('.monaco-diff-editor')
      await expect(diff.locator('.line-insert').first()).toBeVisible()
      await expect(diff.locator('.modified-in-monaco-diff-editor .view-lines')).toContainText('await sleep(5)')
      await noSideScroll(page)

      await versions.getByRole('link', { name: /^v1 / }).click()
      await expect(page).toHaveURL(/\/workflows\/flows\/def-swap$/)
      await page.getByRole('button', { name: 'Restore v1' }).click()
      await expect(page).toHaveURL(/\/workflows\/flows\/def-swap-3$/)
      await expect(page.getByRole('heading', { name: 'swap v3' })).toBeVisible()
      await expect(lines).toContainText('await wait_for_human("Swap to pink?", 600)')
      await expect(lines).not.toContainText('sleep(5)')
      await expect(page.getByRole('button', { name: /^Restore/ })).toHaveCount(0)
    })

    test('on a phone, reads a script and diffs two versions, with nothing to edit', async ({ page }) => {
      test.skip(!phone, 'the laptop edits; the test before')
      await page.goto('/workflows/flows/def-plates-1')
      const script = page.getByLabel('Script', { exact: true })
      await expect(script).toContainText('return 1')
      await expect(page.locator('.monaco-editor')).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Save' })).toHaveCount(0)
      await expect(page.getByRole('button', { name: /^Restore/ })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Start run' })).toBeVisible()

      const compare = page.getByRole('region', { name: 'Compare versions' })
      await compare.getByRole('combobox', { name: 'To' }).click()
      await page.getByRole('option', { name: /^v2 / }).click()
      await compare.getByRole('button', { name: 'Compare' }).click()
      await expect(compare.getByRole('heading', { name: 'v1 → v2' })).toBeVisible()
      const diff = page.locator('.monaco-diff-editor')
      await expect(diff).toBeVisible()
      await expect(diff).toContainText('queue_print')
      await noSideScroll(page)
    })

    test('forgets a run once confirmed', async ({ page }) => {
      await page.goto('/workflows/runs/run-done')
      await page.getByRole('button', { name: 'Forget run' }).click()
      const dialog = page.getByRole('alertdialog', { name: 'Forget this run?' })
      await expect(dialog).toContainText("This can't be undone.")
      await expect(dialog.getByRole('button', { name: 'Forget run' })).toBeInViewport()
      await dialog.getByRole('button', { name: 'Forget run' }).click()
      await expect(page).toHaveURL(/\/workflows$/)
      await expect(page.locator('[data-run]')).toHaveCount(5)
      await expect(page.locator('[data-run="run-done"]')).toHaveCount(0)
    })

    test('archives a flow from the Flows tab, and Show archived lists it to unarchive (#2485)', async ({ page }) => {
      await page.goto('/workflows/flows')
      const swap = page.locator('[data-flow="swap"]')
      await expect(swap).toHaveCount(1)
      // Counted from the page, not the mock: the mock's flow list grows with each built-in flow.
      const listed = await page.locator('[data-flow]').count()
      await swap.getByRole('button', { name: 'Archive' }).click()
      const dialog = page.getByRole('alertdialog', { name: 'Archive swap?' })
      await expect(dialog).toContainText('Runs in progress keep running')
      await expect(dialog.getByRole('button', { name: 'Archive' })).toBeInViewport()
      await dialog.getByRole('button', { name: 'Archive' }).click()
      await expect(swap).toHaveCount(0)
      await expect(page.locator('[data-flow]')).toHaveCount(listed - 1)

      await page.getByRole('switch', { name: 'Show archived' }).click()
      await expect(swap).toContainText('Archived by you, in the browser')
      // The list may run past a phone's screen: the row's own button shows once the row does.
      await swap.scrollIntoViewIfNeeded()
      await expect(swap.getByRole('button', { name: 'Unarchive' })).toBeInViewport()
      await noSideScroll(page)
      await swap.getByRole('button', { name: 'Unarchive' }).click()
      await expect(swap).not.toContainText('Archived')
    })

    test('deletes a flow from its page; its finished run still shows its script, and Restore brings it back (#2485)', async ({
      page,
    }) => {
      await page.goto('/workflows/flows/def-plates-2')
      await page.getByRole('button', { name: 'Delete', exact: true }).click()
      const dialog = page.getByRole('alertdialog', { name: 'Delete plates?' })
      await expect(dialog).toContainText('Runs in progress keep running on the version they started with')
      await expect(dialog).toContainText('Finished runs still show the script they ran')
      await expect(dialog.getByRole('button', { name: 'Delete flow' })).toBeInViewport()
      await dialog.getByRole('button', { name: 'Delete flow' }).click()
      await expect(page.getByText(/Deleted by you, in the browser/)).toBeVisible()
      await expect(page.getByRole('button', { name: 'Start run' })).toBeDisabled()
      await noSideScroll(page)

      // In-app, so the mocked delete stands: the run of v2 still shows the script it ran.
      await page.getByRole('main').getByRole('link', { name: 'Workflows', exact: true }).click()
      await page.locator('[data-run="run-print"]').getByRole('link', { name: 'plates v2' }).click()
      await expect(page.getByLabel('Script', { exact: true })).toContainText('queue_print')

      await page.getByRole('link', { name: 'plates v2' }).click()
      await expect(page).toHaveURL(/\/workflows\/flows\/def-plates-2$/)
      await page.getByRole('button', { name: 'Restore v2' }).click()
      await expect(page).toHaveURL(/\/workflows\/flows\/def-plates-3$/)
      await expect(page.getByText(/Deleted by/)).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Start run' })).toBeEnabled()
    })

    // #2483 — typed inputs: Start run asks for them in a form drawn from the flow's
    // schema, and the run shows the ones it started with.
    test('starts a flow with inputs from the Flows tab through its form (#2483)', async ({ page }) => {
      await page.goto('/workflows/flows')
      await page.locator('[data-flow="coasters"]').getByRole('button', { name: 'Start run' }).click()
      const dialog = page.getByRole('dialog', { name: 'Start coasters' })
      await expect(dialog.getByRole('spinbutton', { name: /Copies/ })).toHaveValue('2')
      await expect(dialog.getByText('The template to render')).toBeVisible()
      const start = dialog.getByRole('button', { name: 'Start run' })
      await start.click()
      await expect(dialog.getByText('Required')).toBeVisible()
      await dialog.getByRole('textbox', { name: /Template/ }).fill('coaster')
      await dialog.getByRole('radio', { name: 'blue' }).click()
      await dialog.getByRole('spinbutton', { name: /Copies/ }).fill('99')
      await expect(start).toBeInViewport()
      await noSideScroll(page)
      await start.click()
      await expect(dialog.getByRole('alert')).toContainText('copies: 99 is greater than the maximum of 12')
      await dialog.getByRole('spinbutton', { name: /Copies/ }).fill('3')
      await start.click()

      await expect(page).toHaveURL(/\/workflows\/runs\/run-new-1$/)
      const inputs = page.getByRole('region', { name: 'Inputs' })
      await expect(inputs).toContainText('slug"coaster"')
      await expect(inputs).toContainText('copies3')
      await expect(inputs).toContainText('colour"blue"')
      await noSideScroll(page)
    })

    test("shows a flow's inputs schema beside its script, and edits it on a laptop (#2483)", async ({ page }) => {
      await page.goto('/workflows/flows/def-coasters')
      if (phone) {
        await expect(page.getByLabel('Inputs', { exact: true })).toContainText('"slug"')
        await expect(page.getByRole('textbox', { name: 'Inputs (JSON Schema)' })).toHaveCount(0)
        await noSideScroll(page)
        return
      }
      const schema = page.getByRole('textbox', { name: 'Inputs (JSON Schema)' })
      await expect(schema).toHaveValue(/"slug"/)
      await expect(checkStatus(page)).toHaveText('No problems', { timeout: 15_000 })
      await schema.fill('{"type": "array"}')
      const problems = page.getByRole('list', { name: 'Problems' })
      await expect(problems.getByRole('listitem')).toHaveText([/^Inputs.*top level/])
      await schema.fill('{"type": "object", "properties": {"slug": {"type": "string"}}, "required": ["slug"]}')
      await expect(checkStatus(page)).toHaveText('No problems')
      await noSideScroll(page)
      await page.getByRole('button', { name: 'Save' }).click()
      await expect(page).toHaveURL(/\/workflows\/flows\/def-coasters-2$/)
      await expect(page.getByRole('heading', { name: 'coasters v2' })).toBeVisible()
      await expect(schema).toHaveValue(/"required"/)
      await expect(schema).not.toHaveValue(/"copies"/)
    })
  })
}
