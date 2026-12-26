import { expect, test, type Page } from '@playwright/test'

/**
 * #3818 (plan 2026-10-18 Task 11, AC3 and AC6) — the hot path with no Bambuddy, msw-mocked
 * (`src/mocks/features/hotPath.ts`): render, the print dialog's native slice with its
 * progress, the trays with the SB spools they hold (#6262), a print to a LAN-linked H2C and
 * its row on History and its state on the Printers page. The mock answers every Bambuddy-only route 409, so any 409
 * is a component still asking Bambuddy.
 */
test.describe('native hot path (msw)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is real-hot-path.spec.ts')
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('sb-mock-hot-path', '1'))
  })

  /**
   * The mock's own refusals of a Bambuddy-only route: a 409 it marked
   * (`hotPath.ts` `NO_BAMBUDDY_HEADER`), so a 409 of any other kind is not counted as one.
   */
  function bambuddyCalls(page: Page): string[] {
    const calls: string[] = []
    page.on('response', (response) => {
      if (response.status() === 409 && response.headers()['x-mock-no-bambuddy'] === '1') calls.push(response.url())
    })
    return calls
  }

  async function openDialog(page: Page) {
    await page.goto('/m/name-keychain')
    await expect(page.getByTestId('bbox-readout')).toBeVisible({ timeout: 15_000 })
    await page.getByTestId('generate').click()
    await expect(page.getByText(/^Saved /)).toBeVisible()
    await page.getByTestId('print').click()
    const dialog = page.getByRole('dialog', { name: 'Print' })
    await expect(dialog.getByTestId('filament-slot-1')).toBeVisible()
    return dialog
  }

  test('renders, slices with progress, prints on a LAN printer and follows it, with no Bambuddy', async ({
    page,
  }) => {
    const bambuddy = bambuddyCalls(page)
    const dialog = await openDialog(page)

    // The native slicer says how far it has got (slicer Task 14), then what it came to.
    const progress = dialog.getByTestId('slice-progress')
    await expect(progress).toHaveAttribute('value', '20')
    await expect(progress).toHaveAttribute('value', '60')
    await expect(dialog.getByTestId('slice-time')).toHaveText('30m')

    // The trays, each with the SB spool it holds (D1, #6262).
    // One name per tray (#6885): the SB spool's own colour name, the tray's code, its grams.
    const tray = dialog.getByTestId('filament-slot-1').getByRole('radio', { name: /PLA Blue in AMS-A slot 1/ })
    await expect(tray).toBeChecked()
    await expect(dialog.getByTestId('filament-slot-1')).toContainText('A1')
    await expect(dialog.getByTestId('filament-slot-1')).toContainText('812 g')
    await expect(dialog.getByTestId('filament-slot-1').getByTestId('sb-spool--1')).toHaveText('#1')
    // Projects are Bambuddy's (D6): none is named, asked for or offered.
    await expect(dialog.getByText(/project/i)).toHaveCount(0)
    await expect(dialog.getByText('Filed under:')).toContainText('the template’s folder')

    // The untagged tray's question places the shelf's SB spool through ScadBuddy's route.
    const question = dialog.getByTestId('tray-question-0-1')
    await expect(question).toContainText('AMS-A slot 2 has pink PLA, but no spool record is linked to it.')
    const link = page.waitForRequest(
      (request) => request.method() === 'PUT' && /\/printers\/[^/]+\/trays\/0\/1\/spool$/.test(request.url()),
    )
    await question.getByRole('button', { name: 'Yes, that one' }).click()
    expect((await link).postDataJSON()).toEqual({ spool_id: '7a2c1f0e-0000-4000-8000-000000000002' })
    await expect(question).toHaveCount(0)
    await expect(dialog.getByTestId('filament-slot-2').getByTestId('sb-spool--2')).toHaveText('#2')
    await expect(dialog.getByTestId('filament-slot-2')).toContainText('640 g')

    await dialog.getByRole('button', { name: 'Print', exact: true }).click()
    await expect(dialog.getByTestId('queued-items')).toContainText('Sliced and sent to H2C over the LAN')
    await expect(dialog.getByRole('button', { name: 'Open in queue' })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Done' }).click()

    // In-app, so the mock keeps the run: a full navigation would start it again.
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'History' }).click()
    // #3745 — the job is a row of the History list; the printer is on /printers. The
    // LAN watch's reports follow it on the `printers` topic: 30 %, 80 %, then done.
    const prints = page.getByRole('region', { name: 'Prints' })
    await expect(prints).toContainText('Printing 30%')
    await prints.getByRole('link', { name: 'On H2C' }).click()
    await expect(page).toHaveURL(/\/printers\//)
    const card = page.getByRole('region', { name: 'H2C' })
    await expect(card).toContainText('LAN')
    const row = page.getByRole('navigation', { name: 'Printers' }).getByRole('link', { name: /H2C/ })
    await expect(row).toContainText(/finished/i, { timeout: 15_000 })
    expect(bambuddy).toEqual([])
  })

  /**
   * #9984 — a click in the middle of a tray tile picks the tray (#9980, #10014,
   * `FilamentPicker.tsx` `SpoolTile`). jsdom lays nothing out, so only a browser shows
   * which element is on top under the pointer: here the tile shows both of its spool
   * links, the SB number and "Needs type".
   */
  test('a click in the middle of a tray tile picks the tray, never a spool link', async ({ page, context }) => {
    const opened: Page[] = []
    context.on('page', (popup) => opened.push(popup))
    const dialog = await openDialog(page)
    // Linking the untagged tray gives its tile an SB number and a "Needs type" badge
    // (`hotPath.ts` `trayOptions`).
    const question = dialog.getByTestId('tray-question-0-1')
    await question.getByRole('button', { name: 'Yes, that one' }).click()
    await expect(question).toHaveCount(0)

    const slot = dialog.getByTestId('filament-slot-1')
    await slot.getByTestId('change-slot-1').click()
    const radio = slot.getByTestId('spool--2')
    await expect(radio).not.toBeChecked()
    // `has` is matched inside each label, so it names the radio from the page, not the slot.
    const tile = slot.locator('label').filter({ has: page.getByTestId('spool--2') })
    await expect(tile.getByRole('link', { name: '#2' })).toBeVisible()
    await expect(tile.getByRole('link', { name: 'Needs type' })).toBeVisible()

    // The middle of the whole tile, footer included. The footer that holds the links is
    // one line, so the middle stays on the face, the box the invisible radio fills.
    await tile.scrollIntoViewIfNeeded()
    const box = await tile.boundingBox()
    expect(box).not.toBeNull()
    const x = box!.x + box!.width / 2
    const y = box!.y + box!.height / 2
    const hit = await tile.evaluate(
      (label, [px, py]) => {
        const top = label.ownerDocument.elementFromPoint(px, py)
        return { inTile: top !== null && label.contains(top), link: top?.closest('a')?.textContent ?? null }
      },
      [x, y] as const,
    )
    expect(hit).toEqual({ inTile: true, link: null })

    const before = page.url()
    await page.mouse.click(x, y)
    await expect(slot.getByTestId('spool--2')).toBeChecked()
    await expect(dialog.getByTestId('slot-prints-in-1')).toContainText(/pink/i)
    expect(page.url()).toBe(before)
    expect(opened).toEqual([])
  })

  test("counts the mock's refusals, and only those", async ({ page }) => {
    const bambuddy = bambuddyCalls(page)
    await page.goto('/printers')
    // The worker is serving once the page has drawn the H2C from it.
    await expect(page.getByRole('navigation', { name: 'Printers' }).getByText('H2C', { exact: true })).toBeVisible()
    // One Bambuddy-only route asked on purpose, and one 409 of another kind.
    const statuses = await page.evaluate(async () => {
      const refused = await fetch('/api/v1/print/printers/1/camera')
      // A name already taken: the duplicate route's own 409, nothing to do with Bambuddy.
      const other = await fetch('/api/v1/models/name-keychain/duplicate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'name-keychain' }),
      })
      return [refused.status, other.status]
    })
    expect(statuses).toEqual([409, 409])
    await expect.poll(() => bambuddy).toEqual([expect.stringMatching(/\/api\/v1\/print\/printers\/1\/camera$/)])
  })
})
