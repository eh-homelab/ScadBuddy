import { expect, test, type Locator, type Page } from '@playwright/test'
import { T } from '../src/mocks/features/filament/seed'
import { choose } from './select'

test.describe('template presets', () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  test('applies a preset, changes one value and saves the result as a new preset', async ({
    page,
  }) => {
    await page.goto('/m/name-keychain')
    const preset = page.getByRole('combobox', { name: 'Preset' })
    const name = page.getByRole('textbox', { name: 'Name on the tag' })

    await choose(page, preset, 'Mum')
    await expect(name).toHaveValue('Mum')

    await name.fill('Dad')
    await expect(page.getByTestId('preset-modified')).toHaveText('Changed from Mum')

    await page.getByRole('button', { name: 'Save as preset…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Save as preset' })
    await dialog.getByLabel('Preset name').fill('Dad')
    await dialog.getByRole('button', { name: 'Save' }).click()

    await expect(dialog).toBeHidden()
    await expect(preset).toHaveText('Dad')
    await expect(page.getByTestId('preset-modified')).toHaveCount(0)
  })

  test('a pick over unsaved edits asks once, and Cancel gives focus back (#1457)', async ({
    page,
  }) => {
    // #3672 — a Radix select opens on ArrowDown rather than changing its value per press
    // as Chromium's native one did, so the pick is made from the list.
    await page.goto('/m/name-keychain')
    const preset = page.getByRole('combobox', { name: 'Preset' })
    // Hidden from the accessibility tree while the question is open over it.
    const name = page.getByRole('textbox', { name: 'Name on the tag', includeHidden: true })
    // The list loads before the select takes keys (it is disabled until then).
    await expect(preset).toBeEnabled({ timeout: 20_000 })
    await name.fill('Emmalina')

    await preset.focus()
    await page.keyboard.press('ArrowDown')
    await page.getByRole('listbox').getByRole('option', { name: 'Tiny', exact: true }).click()

    const dialog = page.getByRole('alertdialog')
    await expect(dialog).toHaveCount(1)
    await expect(dialog).toHaveAccessibleName('Apply preset Tiny?')
    await expect(name).toHaveValue('Emmalina')
    await expect(page.getByRole('combobox', { name: 'Preset', includeHidden: true })).toHaveText('Choose a preset…')

    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    await expect(preset).toBeFocused()
    await expect(preset).toHaveText('Choose a preset…')
    await expect(name).toHaveValue('Emmalina')
  })

  test('Save as preset takes typing at once, keeps Tab inside, and gives focus back (#351)', async ({ page }) => {
    await page.goto('/m/name-keychain')
    const saveAs = page.getByRole('button', { name: 'Save as preset…' })
    // Save as waits for the preset list's first read (#11138); a key press does not.
    await expect(saveAs).toBeEnabled()
    await saveAs.focus()
    await page.keyboard.press('Enter')
    const dialog = page.getByRole('dialog', { name: 'Save as preset' })
    const field = dialog.getByLabel('Preset name')
    await expect(field).toBeFocused()
    await page.keyboard.type('Emma')
    await expect(field).toHaveValue(/Emma$/)

    for (let press = 0; press < 12; press += 1) {
      await page.keyboard.press('Tab')
      expect(await dialog.evaluate((panel) => panel.contains(panel.ownerDocument.activeElement))).toBe(true)
    }
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(saveAs).toBeFocused()
  })
})

test.describe('the "Changed from" note (#352)', () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  for (const width of [1440, 1024, 390]) {
    test(`stays one line inside the picker at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await page.goto('/m/name-keychain')
      await chooseOldEngraving(page, page.getByRole('combobox', { name: 'Preset' }))
      await page.getByRole('textbox', { name: 'Name on the tag' }).fill('Someone else')

      const note = page.getByTestId('preset-modified')
      await expect(note).toHaveText('Changed from Old engraving')
      const box = await note.boundingBox()
      const picker = await page.getByTestId('preset-picker').boundingBox()
      const update = await page.getByRole('button', { name: 'Update' }).boundingBox()
      if (!box || !picker || !update) throw new Error('not laid out')
      // One line, not a word per line beside the buttons.
      expect(box.height).toBeLessThan(24)
      // Inside the panel: a long name pushed its first letters off the left edge.
      expect(box.x).toBeGreaterThanOrEqual(picker.x)
      expect(box.x + box.width).toBeLessThanOrEqual(picker.x + picker.width)
      // Below the select and the buttons, on its own line (#1023).
      expect(box.y).toBeGreaterThanOrEqual(update.y + update.height)
    })
  }
})

/**
 * Picks "Old engraving" and waits until it is applied: it names a parameter the schema
 * dropped, so the pick applies once its migration answers, and typing before that is
 * overwritten by the preset's values (#6434).
 */
async function chooseOldEngraving(page: Page, combobox: Locator): Promise<void> {
  await choose(page, combobox, 'Old engraving')
  await expect(page.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Ada')
}

/** A box's vertical centre: buttons of different heights on one row share it. */
function centre(box: { y: number; height: number }): number {
  return box.y + box.height / 2
}

test.describe('the preset bar (#1023)', () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  for (const width of [1440, 1024, 390]) {
    test(`is one row with no preset chosen at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await page.goto('/m/name-keychain')
      const select = await page.getByRole('combobox', { name: 'Preset' }).boundingBox()
      const saveAs = await page.getByRole('button', { name: 'Save as preset…' }).boundingBox()
      if (!select || !saveAs) throw new Error('not laid out')
      // Save as preset sits beside the select, not on a row of its own under it.
      expect(saveAs.y).toBeLessThan(select.y + select.height)
      expect(saveAs.y + saveAs.height).toBeGreaterThan(select.y)
      expect(saveAs.x).toBeGreaterThan(select.x)
    })

    test(`keeps the select in place, and the buttons on one row, when a preset is chosen and edited at ${width}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 })
      await page.goto('/m/name-keychain')
      const combobox = page.getByRole('combobox', { name: 'Preset' })
      const unchosen = await combobox.boundingBox()
      await chooseOldEngraving(page, combobox)
      const saveAsButton = page.getByRole('button', { name: 'Save as preset…' })
      const chosen = await combobox.boundingBox()
      const before = await saveAsButton.boundingBox()
      const more = await page.getByRole('button', { name: 'More for preset Old engraving' }).boundingBox()
      if (!unchosen || !chosen || !before || !more) throw new Error('not laid out')
      // The select does not move down when a preset is chosen. The panel is too narrow
      // for the select, Save as and the preset's menu side by side, so the buttons wrap
      // to one row under it, together.
      expect(Math.abs(chosen.y - unchosen.y)).toBeLessThanOrEqual(1)
      expect(Math.abs(centre(more) - centre(before))).toBeLessThanOrEqual(1)

      await page.getByRole('textbox', { name: 'Name on the tag' }).fill('Someone else')
      await expect(page.getByRole('button', { name: 'Update' })).toBeVisible()
      const after = await saveAsButton.boundingBox()
      const update = await page.getByRole('button', { name: 'Update' }).boundingBox()
      if (!after || !update) throw new Error('not laid out')
      // Update appearing joins that row: nothing moves to another one.
      expect(Math.abs(centre(after) - centre(before))).toBeLessThanOrEqual(1)
      expect(Math.abs(centre(update) - centre(before))).toBeLessThanOrEqual(1)
    })
  }
})

test.describe('duplicating a preset', () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  test('copies a read-only preset the template ships, and the copy can be updated', async ({
    page,
  }) => {
    await page.goto('/m/name-keychain')
    const preset = page.getByRole('combobox', { name: 'Preset' })
    await choose(page, preset, 'Tiny')
    await expect(page.getByRole('button', { name: /^Update preset / })).toHaveCount(0)

    await page.getByRole('button', { name: 'More for preset Tiny' }).click()
    await page.getByRole('menuitem', { name: 'Duplicate preset Tiny' }).click()
    const dialog = page.getByRole('dialog', { name: 'Duplicate Tiny' })
    await expect(dialog.getByLabel('Preset name')).toHaveValue('Tiny copy')
    await dialog.getByRole('button', { name: 'Duplicate' }).click()

    await expect(dialog).toBeHidden()
    await expect(preset).toHaveText('Tiny copy')
    await page.getByRole('textbox', { name: 'Name on the tag' }).fill('Bo')
    await page.getByRole('button', { name: /^Update preset / }).click()
    await expect(page.getByTestId('preset-modified')).toHaveCount(0)
  })
})

test.describe('a link to a preset (#1022)', () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  test('opens the customizer with the preset applied, and a change keeps the link', async ({ page }) => {
    const mum = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
    await page.goto(`/m/name-keychain?preset=${mum}`)
    const preset = page.getByRole('combobox', { name: 'Preset' })
    const name = page.getByRole('textbox', { name: 'Name on the tag' })
    await expect(preset).toHaveText('Mum', { timeout: 20_000 })
    await expect(name).toHaveValue('Mum')

    await name.fill('Dad')
    await expect(page.getByTestId('preset-modified')).toHaveText('Changed from Mum')
    expect(new URL(page.url()).searchParams.get('preset')).toBe(mum)

    // A pick follows into the URL.
    await choose(page, preset, 'Tiny')
    await page.getByRole('button', { name: 'Replace my changes' }).click()
    await expect(page).toHaveURL(/[?&]preset=template-tiny$/)
  })

  test('an unknown preset opens the defaults with a notice', async ({ page }) => {
    await page.goto('/m/name-keychain?preset=template-gone')
    await expect(page.getByTestId('preset-link-missing')).toContainText('not on this model', { timeout: 20_000 })
    await expect(page.getByRole('textbox', { name: 'Name on the tag' })).toHaveValue('Reagan')
  })
})

test.describe('a preset\'s details (#327)', () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  test('shows a shipped preset\'s details, and a saved one\'s can be edited', async ({ page }) => {
    await page.goto('/m/name-keychain')
    const preset = page.getByRole('combobox', { name: 'Preset' })
    const details = page.getByTestId('preset-details')

    await choose(page, preset, 'Tiny')
    await expect(details.getByRole('listitem')).toHaveText(['small', 'zip pull'])
    await expect(details.locator('strong')).toHaveText('zip pull')

    await chooseOldEngraving(page, preset)
    await expect(details).toHaveCount(0)
    await page.getByRole('button', { name: 'More for preset Old engraving' }).click()
    await page.getByRole('menuitem', { name: 'Edit details of preset Old engraving' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit details of Old engraving' })
    await dialog.getByLabel('Preset name').fill('Engraved')
    await dialog.getByLabel('Description (optional, Markdown)').fill('Deep *engraving*.')
    await dialog.getByLabel('Tags (optional, comma-separated)').fill('engraved, Engraved, deep')
    await dialog.getByRole('button', { name: 'Save' }).click()

    await expect(dialog).toBeHidden()
    await expect(preset).toHaveText('Engraved')
    await expect(details.getByRole('listitem')).toHaveText(['engraved', 'deep'])
    await expect(details.locator('em')).toHaveText('engraving')
  })
})

test.describe("a filament preset's history (#9989)", () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  test('restores an older version with a commit message, as a new version', async ({ page }) => {
    await page.goto('/filament/presets/3')
    const versions = page.getByRole('list', { name: 'Versions' })
    const newest = versions.getByRole('listitem').first()
    await expect(newest).toContainText('v2')
    await expect(newest).toContainText('Slower for the 0.2 nozzle')
    await expect(newest.getByTitle('3b18e5120c4d9f7a6e1b0c2d3e4f5a6b7c8d9e0f')).toHaveText('3b18e51')
    await expect(newest.getByRole('button', { name: /^Restore/ })).toHaveCount(0)

    await versions.getByRole('button', { name: 'Restore this version, v1' }).click()
    const dialog = page.getByRole('alertdialog', { name: 'Restore v1?' })
    await dialog.getByRole('textbox', { name: 'Commit message' }).fill('Back to the slow one')
    await dialog.getByRole('button', { name: 'Restore' }).click()

    await expect(dialog).toBeHidden()
    await expect(page.getByText('Restored v1 as v3. Sent to Bambuddy.')).toBeVisible()
    await expect(newest).toContainText('v3')
    await expect(newest).toContainText('Current')
    await expect(newest).toContainText('Back to the slow one')
    await expect(page.getByRole('region', { name: 'Document' }).getByRole('row', { name: /nozzle_temperature/ })).toContainText('215')
  })
})

test.describe("a filament preset's forks (#9990)", () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  const editValue = async (page: Page, key: string, value: string) => {
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const form = page.getByRole('form', { name: 'Edit preset' })
    await form.getByRole('textbox', { name: `Value of ${key}` }).fill(value)
    await form.getByRole('button', { name: 'Save edit' }).click()
    await expect(form).toBeHidden()
  }

  test('forks a preset, falls behind its edited base and pulls it keeping its own value', async ({ page }) => {
    await page.goto('/filament/presets/3')
    await page.getByRole('button', { name: 'Fork', exact: true }).click()
    const form = page.getByRole('form', { name: 'Fork this preset' })
    await form.getByRole('textbox', { name: 'Name' }).fill('Slow PLA, red')
    await form.getByRole('button', { name: 'Create fork' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Slow PLA, red' })).toBeVisible()
    await expect(page.getByText('Fork of My PLA, slower at v2')).toBeVisible()

    // The fork sets its own nozzle temperature, then the base changes it too.
    await editValue(page, 'nozzle_temperature', '210')
    await expect(page.getByText(/^Saved as v2\./)).toBeVisible()
    await page.getByRole('link', { name: 'My PLA, slower' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'My PLA, slower' })).toBeVisible()
    await editValue(page, 'nozzle_temperature', '230')
    await expect(page.getByText(/^Saved as v3\./)).toBeVisible()

    await page.getByRole('link', { name: 'Presets', exact: true }).first().click()
    const row = page.getByRole('table', { name: 'Presets' }).getByRole('row', { name: /Slow PLA, red/ })
    await expect(row).toContainText('1 change behind')

    await row.getByRole('link', { name: 'Slow PLA, red' }).click()
    await page.getByRole('region', { name: 'Base changes' }).getByRole('button', { name: 'Pull v3' }).click()
    const dialog = page.getByRole('alertdialog', { name: 'Pull sb-3 v3?' })
    const mine = dialog.getByRole('radiogroup', { name: 'nozzle_temperature' }).getByRole('radio', { name: 'Keep mine' })
    await expect(mine).toBeChecked()
    await mine.click()
    await dialog.getByRole('button', { name: 'Pull' }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByText(/^Pulled sb-3 v3 as v3\./)).toBeVisible()
    await expect(page.getByRole('region', { name: 'Base changes' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Document' }).getByRole('row', { name: /nozzle_temperature/ })).toContainText('210')
  })

  test("forks a preset for two colours, replaces each type's H2C 0.4 binding and keeps the rest", async ({ page }) => {
    await page.goto('/filament/presets/6')
    await expect(page.getByRole('heading', { level: 1, name: 'Bambu PLA Matte @H2C 0.4' })).toBeVisible()
    // Each type also has a binding for another nozzle or printer, which the run must keep.
    const seeded = { printer_model: 'H2C', nozzle_diameter: '0.4', slicer_filament: 'GFA00', slicer_filament_name: 'Bambu PLA Basic @BBL H2C' }
    const other = {
      [T.JADE]: { printer_model: 'H2C', nozzle_diameter: '0.6', slicer_filament: 'GFA00', slicer_filament_name: 'Bambu PLA Basic @BBL H2C 0.6 nozzle' },
      [T.PINK]: { printer_model: 'P1S', nozzle_diameter: '0.4', slicer_filament: 'GFA00', slicer_filament_name: 'Bambu PLA Basic @BBL P1S' },
    }
    const statuses = await page.evaluate(
      async (rows) =>
        Promise.all(
          Object.entries(rows).map(async ([id, body]) => (await fetch(`/api/v1/filament/types/${id}/presets`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).status),
        ),
      { [T.JADE]: [seeded, other[T.JADE]], [T.PINK]: [seeded, other[T.PINK]] },
    )
    expect(statuses).toEqual([200, 200])

    await page.getByRole('button', { name: 'Fork for colours…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Fork for colours' })
    const search = dialog.getByRole('searchbox', { name: 'Search types' })
    await search.fill('jade')
    await dialog.getByRole('checkbox', { name: /Jade White/ }).click()
    await search.fill('pink')
    await dialog.getByRole('checkbox', { name: /Hot Pink/ }).click()
    await expect(dialog.getByRole('textbox', { name: 'Name of the Hot Pink fork' })).toHaveValue('Bambu PLA Matte Hot Pink @H2C 0.4')

    await dialog.getByRole('button', { name: 'Fork and bind' }).click()
    const jade = dialog.getByRole('listitem', { name: /Jade White/ })
    await expect(jade).toContainText('Bound')
    await expect(dialog.getByRole('listitem', { name: /Hot Pink/ })).toContainText('Bound')
    const jadeFork = (await jade.getByRole('link').textContent())!
    const done = dialog.getByRole('button', { name: 'Done' })
    await expect(done).toBeFocused()
    await done.click()

    await expect(dialog).toBeHidden()
    await expect(page.getByText(/^Made 2 forks\./)).toBeVisible()
    const forks = page.getByRole('region', { name: 'Forks' })
    await expect(forks.getByRole('link', { name: 'Bambu PLA Matte Jade White @H2C 0.4' })).toBeVisible()
    await expect(forks.getByRole('link', { name: 'Bambu PLA Matte Hot Pink @H2C 0.4' })).toBeVisible()

    // Jade White's page: one H2C 0.4 row, the fork's, and its 0.6 row as it was.
    await page.getByRole('link', { name: 'Type', exact: true }).click()
    const presets = page.getByRole('table', { name: 'Slicer presets' })
    const at04 = presets.getByRole('row', { name: 'Preset H2C 0.4', exact: true })
    await expect(at04).toHaveCount(1)
    await expect(at04.getByRole('textbox', { name: 'Slicer filament' })).toHaveValue(jadeFork)
    const at06 = presets.getByRole('row', { name: 'Preset H2C 0.6', exact: true })
    await expect(at06.getByRole('textbox', { name: 'Slicer filament' })).toHaveValue('GFA00')
    await expect(presets.getByRole('row', { name: /^Preset / })).toHaveCount(2)

    // Hot Pink's binding, read back: the fork's H2C 0.4 row and its P1S row.
    const pink = await page.evaluate(async (id) => (await (await fetch(`/api/v1/filament/types/${id}`)).json()) as { presets: { printer_model: string; nozzle_diameter: string; slicer_filament: string }[] }, T.PINK)
    expect(pink.presets.map((row) => `${row.printer_model} ${row.nozzle_diameter}`)).toEqual(['H2C 0.4', 'P1S 0.4'])
    expect(pink.presets[0]!.slicer_filament).toMatch(/^sb-\d+$/)
    expect(pink.presets[0]!.slicer_filament).not.toBe(jadeFork)
  })
})

test.describe('process presets (#9991)', () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  const saveEdit = async (page: Page, fill: (form: Locator) => Promise<void>) => {
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const form = page.getByRole('form', { name: 'Edit preset' })
    await fill(form)
    await form.getByRole('button', { name: 'Save edit' }).click()
    await expect(form).toBeHidden()
  }

  test('copies a Bambu process, sets a key, forks it, falls behind its edited base and pulls it', async ({ page }) => {
    await page.goto('/filament/presets?kind=process')
    await page.getByRole('button', { name: 'New from a Bambu process' }).click()
    const dialog = page.getByRole('dialog', { name: 'New from a Bambu process' })
    await dialog.getByRole('radio', { name: /^0\.16mm Optimal @BBL H2C/ }).click()
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Optimal, three walls')
    await dialog.getByRole('button', { name: 'Copy process' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Optimal, three walls' })).toBeVisible()
    await expect(page.getByText('Process preset', { exact: true })).toBeVisible()
    await expect(page.getByText(/^Inherits/)).toHaveText('Inherits 0.16mm Optimal @BBL H2C')
    await expect(page.getByRole('button', { name: 'Make a copy' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Send again' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Fork for colours…' })).toHaveCount(0)

    await saveEdit(page, async (form) => {
      await form.getByRole('textbox', { name: 'New key' }).fill('wall_loops')
      await form.getByRole('textbox', { name: 'New value' }).fill('3')
    })
    await expect(page.getByText('Saved as v2.', { exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'Fork', exact: true }).click()
    const fork = page.getByRole('form', { name: 'Fork this preset' })
    await fork.getByRole('textbox', { name: 'Name' }).fill('Optimal, light infill')
    await fork.getByRole('button', { name: 'Create fork' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Optimal, light infill' })).toBeVisible()
    await expect(page.getByText('Fork of Optimal, three walls at v2')).toBeVisible()

    // The base changes the key the fork does not set.
    await page.getByRole('link', { name: 'Optimal, three walls' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Optimal, three walls' })).toBeVisible()
    await saveEdit(page, (form) => form.getByRole('textbox', { name: 'Value of wall_loops' }).fill('4'))
    await expect(page.getByText('Saved as v3.', { exact: true })).toBeVisible()

    await page.getByRole('link', { name: 'Process presets', exact: true }).click()
    await expect(page.getByRole('radio', { name: 'Process' })).toBeChecked()
    const row = page.getByRole('table', { name: 'Presets' }).getByRole('row', { name: /Optimal, light infill/ })
    await expect(row).toContainText('1 change behind')

    await row.getByRole('link', { name: 'Optimal, light infill' }).click()
    await page.getByRole('region', { name: 'Base changes' }).getByRole('button', { name: 'Pull v3' }).click()
    const pull = page.getByRole('alertdialog', { name: /^Pull sb-\d+ v3\?$/ })
    await pull.getByRole('button', { name: 'Pull' }).click()
    await expect(pull).toBeHidden()
    await expect(page.getByText(/^Pulled sb-\d+ v3 as v2\.$/)).toBeVisible()
    await expect(page.getByRole('region', { name: 'Base changes' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Document' }).getByRole('row', { name: /wall_loops/ })).toContainText('4')
  })
})

test.describe('process values (#9992)', () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  const saveEdit = async (page: Page, fill: (form: Locator) => Promise<void>) => {
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const form = page.getByRole('form', { name: 'Edit preset' })
    await fill(form)
    await form.getByRole('button', { name: 'Save edit' }).click()
    await expect(form).toBeHidden()
  }
  const processRow = (page: Page, key: string) =>
    page.getByRole('region', { name: 'Document' }).getByRole('table', { name: 'Process values' }).getByRole('row', { name: new RegExp(`^${key}\\b`) })

  test('adds outer_wall_speed to a filament preset, forks it, changes it on the base and pulls it', async ({ page }) => {
    await page.goto('/filament/presets/3')
    await expect(page.getByRole('heading', { level: 1, name: 'My PLA, slower' })).toBeVisible()
    await expect(page.getByText('This preset sets no process values.')).toBeVisible()

    await saveEdit(page, async (form) => {
      await form.getByRole('textbox', { name: 'New process key' }).fill('outer_wall_speed')
      await form.getByRole('textbox', { name: 'New process value' }).fill('120')
    })
    await expect(page.getByText(/^Saved as v3\./)).toBeVisible()
    await expect(processRow(page, 'outer_wall_speed')).toContainText('120')

    await page.getByRole('button', { name: 'Fork', exact: true }).click()
    const fork = page.getByRole('form', { name: 'Fork this preset' })
    await fork.getByRole('textbox', { name: 'Name' }).fill('Slow PLA, quiet walls')
    await fork.getByRole('button', { name: 'Create fork' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Slow PLA, quiet walls' })).toBeVisible()
    await expect(processRow(page, 'outer_wall_speed')).toContainText('from sb-3 v3')

    // The base changes the value the fork takes from it.
    await page.getByRole('link', { name: 'My PLA, slower' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'My PLA, slower' })).toBeVisible()
    await saveEdit(page, (form) => form.getByRole('textbox', { name: 'Value of process value outer_wall_speed' }).fill('90'))
    await expect(page.getByText(/^Saved as v4\./)).toBeVisible()

    await page.getByRole('region', { name: 'Forks' }).getByRole('link', { name: 'Slow PLA, quiet walls' }).click()
    const changes = page.getByRole('region', { name: 'Base changes' })
    await expect(changes.getByRole('row', { name: /process_overrides\.outer_wall_speed/ })).toContainText('90')
    await changes.getByRole('button', { name: 'Pull v4' }).click()
    const pull = page.getByRole('alertdialog', { name: 'Pull sb-3 v4?' })
    await pull.getByRole('button', { name: 'Pull' }).click()
    await expect(pull).toBeHidden()
    await expect(page.getByText(/^Pulled sb-3 v4 as v2\./)).toBeVisible()
    await expect(page.getByRole('region', { name: 'Base changes' })).toHaveCount(0)
    await expect(processRow(page, 'outer_wall_speed')).toContainText('90')
    await expect(processRow(page, 'outer_wall_speed')).toContainText('from sb-3 v4')
  })
})
