import { expect, test, type Page } from '@playwright/test'
import { choose } from './select'

test.describe('print dialog', () => {
  // These drive the msw worker; the real stack is covered by real-backend.spec.ts.
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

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

  test('opens in Simple mode on the spools and Print alone, and prints (#768)', async ({ page }) => {
    const dialog = await openDialog(page)
    // No pipelines any more, and no options, project or copies until Advanced is on. The
    // summary row names the nozzle, bed plate and quality, whose steps stay shut (#6885).
    await expect(dialog.getByText(/pipeline/i)).toHaveCount(0)
    await expect(dialog.getByTestId('print-summary-plate')).toHaveText('Textured PEI Plate')
    await expect(dialog.getByTestId('print-summary-quality')).toHaveText('0.20mm Standard @BBL H2C')
    await expect(dialog.getByRole('group', { name: 'Nozzles' })).toHaveCount(0)
    await expect(dialog.getByLabel('Copies')).toHaveCount(0)
    await expect(dialog.getByLabel('Plate')).toHaveCount(0)
    await expect(dialog.getByTestId('print-checks')).toBeVisible()
    // The footer keeps the estimate beside Print.
    await expect(dialog.getByTestId('footer-time')).toBeVisible({ timeout: 15_000 })

    await dialog.getByRole('button', { name: 'Print', exact: true }).click()
    await expect(dialog.getByTestId('queued-items')).toContainText('Queue #')
  })

  test('picks 0.2 mm and Fine in Advanced, prints and reports the queue entry', async ({ page }) => {
    const dialog = await openDialog(page)
    await dialog.getByRole('switch', { name: 'Advanced' }).click()

    await dialog.getByRole('radio', { name: /0\.2 mm/ }).check()
    await choose(page, dialog.getByRole('combobox', { name: 'Process' }), '0.08mm High Quality @BBL H2C 0.2 nozzle')
    await dialog.getByRole('button', { name: 'Print', exact: true }).click()

    const queued = dialog.getByTestId('queued-items')
    await expect(queued).toContainText('Sliced and queued for 3DP-31B-598')
    await expect(queued).toContainText('Queue #')
  })

  test('picks the filaments per slot and queues the print for one printer', async ({ page }) => {
    const dialog = await openDialog(page)
    // Both slots arrive pre-selected: the server auto-matches the plate's colors against
    // the inventory, so the common case is a read rather than four clicks.
    const slotOne = dialog.getByTestId('filament-slot-1')
    const slotTwo = dialog.getByTestId('filament-slot-2')
    await expect(slotOne.getByTestId('spool-21')).toBeChecked()
    await expect(slotTwo.getByTestId('spool-27')).toBeChecked()

    // The suggestion for slot 2 is on a shelf, so it comes with a "load this in" advisory.
    await expect(dialog.getByTestId('filament-warnings-2')).toContainText('Load Elegoo')
    // Swap it for the pink already in the AMS-HT: the slot shows only its spool until
    // Change opens the list.
    await dialog.getByTestId('change-slot-2').click()
    await slotTwo.getByTestId('spool-22').check()
    await expect(dialog.getByTestId('filament-warnings-2')).toBeHidden()

    await dialog.getByRole('button', { name: 'Print', exact: true }).click()
    await expect(dialog.getByTestId('queued-items')).toContainText('Queue #')
  })

  test('slices again for each filament picked, and on the button (#11630)', async ({ page }) => {
    const spools: number[] = []
    page.on('request', (request) => {
      if (request.method() !== 'POST' || !new URL(request.url()).pathname.endsWith('/preview-slice')) return
      const body = request.postDataJSON() as { filament_plan: { slots: { slot_id: number; spool_id: number }[] } }
      spools.push(body.filament_plan.slots.find((slot) => slot.slot_id === 2)!.spool_id)
    })
    const dialog = await openDialog(page)
    const summary = dialog.getByTestId('slice-summary')
    const again = summary.getByRole('button', { name: 'Slice again' })
    await expect(again).toBeEnabled({ timeout: 15_000 })
    expect(spools).toEqual([27])

    await dialog.getByTestId('change-slot-2').click()
    await dialog.getByTestId('filament-slot-2').getByTestId('spool-22').check()
    await expect(summary.getByTestId('slice-status')).toBeVisible()
    await expect.poll(() => spools, { timeout: 15_000 }).toEqual([27, 22])

    await expect(again).toBeEnabled({ timeout: 15_000 })
    await again.click()
    await expect.poll(() => spools, { timeout: 15_000 }).toEqual([27, 22, 22])
  })

  test('lists the checks, previews a fix, suppresses one, and still prints', async ({ page }) => {
    const dialog = await openDialog(page)
    const checks = dialog.getByTestId('print-checks')
    await expect(checks.getByTestId('checks-headline')).toHaveText('2 suggestions')

    const overhang = checks.getByTestId('diagnostic-SB1003')
    await expect(overhang).toContainText('Overhangs past the support threshold')
    await expect(overhang).toContainText('Where: a 18.0 × 8.0 × 1.0 mm region')
    const source = overhang.getByRole('link', {
      name: 'Bambu Studio PrintConfig.cpp: support_threshold_angle',
    })
    await expect(source).toHaveAttribute('target', '_blank')

    // Its fix previews as a diff that lands in the print's process settings.
    await overhang.getByRole('button', { name: 'Preview fix: Turn on supports' }).click()
    const fix = overhang.getByTestId('fix-preview-enable-support')
    await expect(fix.getByTestId('change-enable_support')).toContainText('Process settings')
    await expect(fix.getByTestId('fix-blockers')).toHaveCount(0)
    await expect(fix.getByRole('button', { name: 'Apply' })).toBeEnabled()
    await fix.getByRole('button', { name: 'Close' }).click()

    // Suppressed at a scope, with the reason a suppression requires.
    const edges = checks.getByTestId('diagnostic-SB1002:part-2')
    await edges.getByRole('button', { name: 'Suppress…' }).click()
    const form = edges.getByRole('form', { name: 'Suppress SB1002:part-2' })
    await expect(form.getByRole('button', { name: 'Suppress' })).toBeDisabled()
    await choose(page, form.getByLabel('Scope'), 'This template')
    await form.getByLabel('Reason').fill('the seam is inside the ring')
    await form.getByRole('button', { name: 'Suppress' }).click()
    await expect(edges).toHaveCount(0)
    await expect(checks.getByTestId('checks-headline')).toHaveText('1 suggestion')
    await checks.getByText('1 not shown').click()
    await expect(checks.getByTestId('checks-set-aside')).toContainText(
      'suppressed for This template: the seam is inside the ring',
    )

    // Advisory: Print is not held back by what the checks found.
    await dialog.getByRole('button', { name: 'Print', exact: true }).click()
    await expect(dialog.getByTestId('queued-items')).toContainText('Queue #')
  })

  test('names a process and a slot preset in Advanced mode', async ({ page }) => {
    const dialog = await openDialog(page)
    await expect(dialog.getByRole('combobox', { name: 'Process' })).toHaveCount(0)

    await dialog.getByRole('switch', { name: 'Advanced' }).click()
    await choose(page, dialog.getByRole('combobox', { name: 'Process' }), '0.24mm Standard @BBL H2C')
    await choose(page, dialog.getByLabel('Filament preset for slot 1'), 'Bambu ABS @BBL H2C')
    // High Flow is offered per side, and sliced as High Flow (#484): nothing says otherwise.
    await dialog.getByRole('radio', { name: 'Left High Flow' }).check()
    await expect(dialog.getByText(/slices this as Standard flow/)).toHaveCount(0)

    await dialog.getByRole('button', { name: 'Print', exact: true }).click()
    await expect(dialog.getByTestId('queued-items')).toBeVisible()
    await expect(dialog.getByText(/slices this as Standard flow/)).toHaveCount(0)
  })

  // #3628 — a multi-colour print with the prime tower on and "No sparse layers".
  test('turns the prime tower on with No sparse layers in Advanced, and prints with them', async ({ page }) => {
    const dialog = await openDialog(page)
    await expect(dialog.getByLabel('Prime tower', { exact: true })).toHaveCount(0)

    await dialog.getByRole('switch', { name: 'Advanced' }).click()
    const tower = dialog.getByLabel('Prime tower', { exact: true })
    await choose(page, tower, 'Off')
    await expect(dialog.getByRole('checkbox', { name: /No sparse layers/ })).toHaveCount(0)
    await expect(dialog.getByText(/Without a tower/)).toBeVisible()
    await choose(page, tower, 'On')
    const noSparse = dialog.getByRole('checkbox', { name: /No sparse layers/ })
    await noSparse.uncheck()
    await noSparse.check()

    const run = page.waitForRequest((request) => request.method() === 'POST' && /\/print\/(outputs|library)\/[^/]+\/run$/.test(request.url()))
    await dialog.getByRole('button', { name: 'Print', exact: true }).click()
    expect((await run).postDataJSON()).toMatchObject({
      prime_tower: { enabled: true, no_sparse_layers: true },
    })
    await expect(dialog.getByTestId('queued-items')).toContainText('Queue #')
  })

  test('sets one colour’s top shell layers, showing the process value, and prints with them (#5627, #2998)', async ({
    page,
  }) => {
    const dialog = await openDialog(page)
    await dialog.getByTestId('part-settings-toggle-2').click()
    const settings = dialog.getByTestId('part-settings-2')
    const top = settings.getByTestId('part-settings-2-top_shell_layers-value')
    await expect(top).toHaveAttribute('placeholder', '5')
    await top.fill('8')
    await expect(dialog.getByTestId('part-settings-toggle-2')).toContainText('(1 changed)')

    const run = page.waitForRequest((request) => request.method() === 'POST' && /\/print\/(outputs|library)\/[^/]+\/run$/.test(request.url()))
    await dialog.getByRole('button', { name: 'Print', exact: true }).click()
    expect((await run).postDataJSON()).toMatchObject({ part_settings: { '2': { top_shell_layers: '8' } } })
    await expect(dialog.getByTestId('queued-items')).toContainText('Queue #')
  })

  // #9179 — a filament key per slot is set in Advanced only. Simple sends none, unless
  // remembered ones apply, and then it names them.
  test('sets a filament key for one slot in Advanced, prints with it, and Simple names it next time (#9179)', async ({
    page,
  }) => {
    const dialog = await openDialog(page)
    await expect(dialog.getByTestId('filament-settings-toggle')).toHaveCount(0)
    await expect(dialog.getByTestId('simple-filament-settings')).toHaveCount(0)

    await dialog.getByRole('switch', { name: 'Advanced' }).click()
    await dialog.getByTestId('filament-settings-toggle').click()
    await dialog.getByTestId('filament-settings-1-toggle').click()
    await dialog.getByTestId('filament-settings-1-new-key').fill('cooling_slowdown_logic')
    await dialog.getByTestId('filament-settings-1-new-value').fill('1')
    await dialog.getByTestId('filament-settings-1-add').click()
    await expect(dialog.getByTestId('filament-settings-toggle')).toContainText('(1 changed)')
    // The section's summary shows only while the section is closed.
    await dialog.getByRole('button', { name: 'Slicer settings', exact: true }).click()
    await expect(dialog.getByTestId('print-section-slicer')).toContainText('1 filament setting')

    const run = page.waitForRequest((request) => request.method() === 'POST' && /\/print\/(outputs|library)\/[^/]+\/run$/.test(request.url()))
    await dialog.getByRole('button', { name: 'Print', exact: true }).click()
    expect((await run).postDataJSON()).toMatchObject({ filament_settings: { '1': { cooling_slowdown_logic: '1' } } })
    await expect(dialog.getByTestId('queued-items')).toContainText('Queue #')

    // Opened again, the dialog is in Simple and names the remembered key. The mocks'
    // slicer is Bambuddy's, which refuses filament settings, so Simple leaves it out
    // (#9230; `PrintPicker.filamentSettings.test.tsx` sends it on the native slicer).
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await page.getByTestId('print').click()
    const again = page.getByRole('dialog', { name: 'Print' })
    await expect(again.getByTestId('filament-slot-1')).toBeVisible()
    await expect(again.getByRole('switch', { name: 'Advanced' })).not.toBeChecked()
    await expect(again.getByTestId('simple-filament-settings')).toContainText('slot 1 cooling_slowdown_logic 1')
    await expect(again.getByTestId('simple-filament-settings')).toContainText("Bambuddy's slicer takes none")
    await expect(again.getByTestId('filament-settings-toggle')).toHaveCount(0)
    const second = page.waitForRequest((request) => request.method() === 'POST' && /\/print\/(outputs|library)\/[^/]+\/run$/.test(request.url()))
    await again.getByRole('button', { name: 'Print', exact: true }).click()
    expect((await second).postDataJSON()).not.toHaveProperty('filament_settings')
  })

  test('sends no filament settings from Simple when none are remembered (#9179)', async ({ page }) => {
    const dialog = await openDialog(page)
    await expect(dialog.getByTestId('simple-filament-settings')).toHaveCount(0)

    const run = page.waitForRequest((request) => request.method() === 'POST' && /\/print\/(outputs|library)\/[^/]+\/run$/.test(request.url()))
    await dialog.getByRole('button', { name: 'Print', exact: true }).click()
    expect((await run).postDataJSON()).not.toHaveProperty('filament_settings')
    await expect(dialog.getByTestId('queued-items')).toContainText('Queue #')
  })

  // #1723 — at phone width, Advanced on and then off again must leave every control
  // reachable: nothing past the screen's edge, and Print on screen, with the choices kept.
  test('stays usable at phone width with Advanced on, and after it is switched off', async ({ page }) => {
    const dialog = await openDialog(page)
    await dialog.getByTestId('change-slot-1').click()
    await page.setViewportSize({ width: 390, height: 844 })
    const fits = async (state: string) => {
      const scrollWidth = Number(await page.evaluate('document.documentElement.scrollWidth'))
      expect(scrollWidth, `${state}: nothing scrolls sideways`).toBeLessThanOrEqual(390)
      const panel = (await dialog.boundingBox())!
      expect(panel.y, `${state}: the title is on screen`).toBeGreaterThanOrEqual(0)
      expect(panel.y + panel.height, `${state}: the dialog ends on screen`).toBeLessThanOrEqual(844)
      await expect(dialog.getByRole('button', { name: 'Print', exact: true })).toBeInViewport({ ratio: 1 })
    }
    await fits('Advanced off')
    // Headless Chromium has no toolbars, so dvh and vh measure the same here: pin the unit.
    const cap = await dialog.evaluate((panel) => panel.className)
    expect(cap, 'bounded by the visible height').toContain('100dvh')
    const chosen = dialog.getByTestId('filament-slot-1').getByRole('radio', { checked: true })
    const spool = await chosen.getAttribute('value')
    expect(spool, 'a spool is chosen for slot 1').not.toBeNull()

    await dialog.getByRole('switch', { name: 'Advanced' }).click()
    await expect(dialog.getByRole('group', { name: 'Nozzles' })).toBeVisible()
    await fits('Advanced on')

    await dialog.getByRole('switch', { name: 'Advanced' }).click()
    await expect(dialog.getByRole('group', { name: 'Nozzles' })).toHaveCount(0)
    await fits('Advanced off again')
    await expect(dialog.getByTestId('filament-slot-1').getByRole('radio', { checked: true })).toHaveAttribute(
      'value',
      spool!,
    )
  })

  // #1723 — the plate in 3D: Colors by default, Layers on the switch, over the dialog; on a
  // phone it covers the screen, and closing it leaves every choice as it was.
  test('previews the plate in 3D over the dialog at phone width, and keeps the choices', async ({ page }) => {
    const dialog = await openDialog(page)
    await page.setViewportSize({ width: 390, height: 844 })
    const spool = await dialog.getByTestId('filament-slot-1').getByRole('radio', { checked: true }).getAttribute('value')
    expect(spool, 'a spool is chosen for slot 1').not.toBeNull()

    await dialog.getByTestId('plate-preview-open').click()
    const preview = page.getByRole('dialog', { name: /in 3D$/ })
    await expect(preview.getByRole('radio', { name: 'Colors' })).toHaveAttribute('aria-checked', 'true')
    const canvas = preview.getByTestId('plate-scene').locator('canvas')
    await expect(canvas).toBeVisible()
    const box = (await preview.boundingBox())!
    expect(box.x, 'the preview fits the screen').toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
    expect(box.y + box.height).toBeLessThanOrEqual(844)

    await preview.getByRole('radio', { name: 'Layers' }).click()
    const slider = preview.getByRole('slider', { name: 'Layer height' })
    await expect(slider).toBeEnabled()
    // A Radix slider: moved by keyboard, a step at a time, from the lowest layer up to 2 mm.
    await slider.press('Home')
    for (let i = 0; i < 200 && Number(await slider.getAttribute('aria-valuenow')) < 2 - 1e-6; i++) {
      await slider.press('ArrowRight')
    }
    await expect(preview.getByText(/^Up to 2\.00 of /)).toBeVisible()

    await preview.getByRole('button', { name: 'Close' }).click()
    await expect(preview).toHaveCount(0)
    await expect(dialog.getByTestId('filament-slot-1').getByRole('radio', { checked: true })).toHaveAttribute(
      'value',
      spool!,
    )
    await expect(dialog.getByRole('button', { name: 'Print', exact: true })).toBeInViewport({ ratio: 1 })
  })

  // #10077 — at phone width the Re-arrange button wraps below the Arrange select
  // rather than overlapping it, and the select keeps its width. At desktop width the two share one row.
  test('keeps the Arrange select and its button apart at phone width (#10077)', async ({ page }) => {
    const dialog = await openDialog(page)
    const select = dialog.getByLabel('Arrange for')
    const button = dialog.getByRole('button', { name: 'Re-arrange for these spools' })
    await button.scrollIntoViewIfNeeded()
    const wide = { select: (await select.boundingBox())!, button: (await button.boundingBox())! }
    expect(wide.select.y < wide.button.y + wide.button.height && wide.button.y < wide.select.y + wide.select.height, 'one row at desktop width').toBe(true)
    expect(wide.select.x + wide.select.width, 'side by side at desktop width').toBeLessThanOrEqual(wide.button.x)
    await page.setViewportSize({ width: 390, height: 844 })
    await button.scrollIntoViewIfNeeded()
    const a = (await select.boundingBox())!
    const b = (await button.boundingBox())!
    const apart = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y
    expect(apart, `select ${JSON.stringify(a)} and button ${JSON.stringify(b)} do not overlap`).toBe(true)
    expect(a.width, 'the select stays wide enough to read').toBeGreaterThanOrEqual(200)
  })

  // #10220 — a long filament preset name made its select wider than the slot card, so
  // the card clipped the end of the name and the select's arrow.
  test('cuts a long filament preset name inside the slot card at phone width (#10220)', async ({ page }) => {
    const long = 'Cookiecad PETG Magic Dark Magic (3DFP 7JdoWkaDB) @H2C 0.2n'
    const dialog = await openDialog(page)
    await dialog.getByRole('switch', { name: 'Advanced' }).click()
    await dialog.getByRole('radio', { name: /0\.2 mm/ }).check()
    const select = dialog.getByLabel('Filament preset for slot 1')
    await choose(page, select, long)
    await page.setViewportSize({ width: 390, height: 844 })
    await select.scrollIntoViewIfNeeded()

    const card = (await dialog.getByTestId('filament-slot-1').boundingBox())!
    const right = Math.min(390, card.x + card.width)
    for (const trigger of await dialog.getByTestId('filament-slot-1').getByRole('combobox').all()) {
      const box = (await trigger.boundingBox())!
      expect(box.x, 'the select starts inside the card').toBeGreaterThanOrEqual(card.x)
      expect(box.x + box.width, 'the select ends inside the card').toBeLessThanOrEqual(right)
      const arrow = (await trigger.locator('svg').last().boundingBox())!
      expect(arrow.x + arrow.width, 'the arrow is inside the select').toBeLessThanOrEqual(box.x + box.width)
    }
    const settings = (await dialog.getByTestId('slot-settings-1').boundingBox())!
    expect(settings.x + settings.width, 'the rows under the spool fit the card').toBeLessThanOrEqual(right)
    // The name is cut with an ellipsis, and the whole name stays readable.
    const value = select.locator('[data-slot="select-value"]')
    const cut = await value.evaluate((node) => ({
      clipped: node.scrollWidth > node.clientWidth,
      ellipsis: node.ownerDocument.defaultView!.getComputedStyle(node).textOverflow,
    }))
    expect(cut).toEqual({ clipped: true, ellipsis: 'ellipsis' })
    await expect(select).toHaveAttribute('title', long)
  })

  test('cuts a long value of a spool filter inside the dialog at phone width (#10220)', async ({ page }) => {
    const dialog = await openDialog(page)
    await page.setViewportSize({ width: 390, height: 844 })
    await dialog.getByTestId('change-slot-1').click()
    const frame = (await dialog.boundingBox())!
    const right = Math.min(390, frame.x + frame.width)
    for (const filter of ['filter-material', 'filter-subtype', 'filter-brand']) {
      const trigger = dialog.getByTestId(filter)
      await trigger.scrollIntoViewIfNeeded()
      const value = trigger.locator('[data-slot="select-value"]')
      // The mock inventory has no long name, so the value's text is made long in place:
      // the select's own styles then have to cut it.
      const cut = await value.evaluate((node) => {
        node.textContent = 'A filament maker with a very long name, and a longer product line (2026 edition)'
        return {
          clipped: node.scrollWidth > node.clientWidth,
          ellipsis: node.ownerDocument.defaultView!.getComputedStyle(node).textOverflow,
        }
      })
      expect(cut, filter).toEqual({ clipped: true, ellipsis: 'ellipsis' })
      const box = (await trigger.boundingBox())!
      expect(box.x, `${filter} starts inside the dialog`).toBeGreaterThanOrEqual(frame.x)
      expect(box.x + box.width, `${filter} ends inside the dialog`).toBeLessThanOrEqual(right)
    }
  })

  // #944 — at phone width every slot's fieldset and spool rows ran past the screen's
  // right edge, cutting off the grams, the "rests on" badge and the "prints in" colour.
  test('keeps the slots and spool rows inside the screen at phone width', async ({ page }) => {
    // Opened at desktop width: reaching the Print button on a phone is #362's problem.
    const dialog = await openDialog(page)
    await page.setViewportSize({ width: 390, height: 844 })
    const right = 390
    for (const slot of await dialog.locator('[data-testid^="filament-slot-"]').all()) {
      const box = (await slot.boundingBox())!
      expect(box.x + box.width, 'the slot fits the screen').toBeLessThanOrEqual(right)
    }
    const printsIn = dialog.getByTestId('slot-prints-in-1')
    const printsInBox = (await printsIn.boundingBox())!
    expect(printsInBox.x + printsInBox.width, '"prints in" fits').toBeLessThanOrEqual(right)
    const rows = dialog.getByTestId('filament-slot-1').getByRole('listitem')
    for (const row of await rows.all()) {
      for (const part of await row.locator('label > *').all()) {
        const box = await part.boundingBox()
        if (!box) continue
        expect(box.x + box.width, `${await part.textContent()} fits`).toBeLessThanOrEqual(right)
      }
    }
  })

  // #10312 — a dialog opened after another sent the new file a preview slice with the
  // choices of the file before it, 0.2 s after the click.
  test('sends a file opened after another only its own choices, in every request', async ({ page }) => {
    interface Sent {
      file: number
      kind: string
      body: { choices_for?: string; copies?: number; choices?: { nozzles?: { size: string }[] } }
    }
    const sent: Sent[] = []
    page.on('request', (request) => {
      if (request.method() !== 'POST') return
      const path = new URL(request.url()).pathname
      const print = /^\/api\/v1\/print\/library\/(\d+)\/(check|preview-slice|run)$/.exec(path)
      if (print) {
        sent.push({ file: Number(print[1]), kind: print[2]!, body: request.postDataJSON() as Sent['body'] })
      } else if (path === '/api/v1/analyzers/run') {
        const body = request.postDataJSON() as { target: { library_file_id?: number }; request: Sent['body'] }
        if (body.target.library_file_id !== undefined) {
          sent.push({ file: body.target.library_file_id, kind: 'analysis', body: body.request })
        }
      }
    })
    const of = (file: number, kind?: string) =>
      sent.filter((entry) => entry.file === file && (kind === undefined || entry.kind === kind))

    await page.goto('/library')
    await expect(page.getByTestId('library-file-91')).toBeVisible()

    // The first file: Advanced, a 0.2 mm nozzle and three copies, sliced in the background.
    await page.getByTestId('library-print-89').click()
    let dialog = page.getByRole('dialog', { name: 'Print' })
    await dialog.getByRole('switch', { name: 'Advanced' }).click()
    await dialog.getByRole('radio', { name: /0\.2 mm/ }).check()
    await dialog.getByRole('spinbutton', { name: 'Copies' }).fill('3')
    await expect
      .poll(() => of(89, 'preview-slice').at(-1)?.body.choices?.nozzles?.[0]?.size, { timeout: 15_000 })
      .toBe('0.2')
    await expect(dialog.getByTestId('footer-time')).toBeVisible({ timeout: 15_000 })

    // The second file, at once, with no page load between.
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await page.getByTestId('library-print-91').click()
    dialog = page.getByRole('dialog', { name: 'Print' })
    await expect(dialog.getByTestId('filament-slot-1')).toBeVisible()
    await expect(dialog.getByRole('switch', { name: 'Advanced' })).not.toBeChecked()
    await expect(dialog.getByTestId('print-summary-nozzle')).not.toContainText('0.2 mm')
    await expect.poll(() => of(91, 'preview-slice').length, { timeout: 15_000 }).toBeGreaterThan(0)
    await expect(dialog.getByTestId('footer-time')).toBeVisible({ timeout: 15_000 })
    await dialog.getByRole('button', { name: 'Print', exact: true }).click()
    await expect(dialog.getByTestId('queued-items')).toContainText('Queue #')

    expect(of(91, 'run')).toHaveLength(1)
    expect(of(91, 'check').length).toBeGreaterThan(0)
    for (const entry of of(91)) {
      const where = `${entry.kind} of file 91`
      expect(entry.body.choices_for, where).toBe('library:91')
      expect(entry.body.choices?.nozzles?.[0]?.size, where).not.toBe('0.2')
      expect(entry.body.copies ?? 1, where).not.toBe(3)
    }
    for (const entry of of(89)) expect(entry.body.choices_for, `${entry.kind} of file 89`).toBe('library:89')
    expect(of(89, 'run')).toHaveLength(0)
  })
})
