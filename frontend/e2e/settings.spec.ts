import { expect, test } from '@playwright/test'
import { GROUPS, pagesOf } from '../src/pages/settings/areas'

// #322 — a settings round-trip against the msw API: a value saved in one section
// keeps its source across navigation, a reset puts the deployment's value back, and
// unsaved edits hold an in-app link until the user decides.

test.describe('settings', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

  test('saves a section, keeps it across navigation, and resets it to the deployment', async ({ page }) => {
    await page.goto('/settings/library/rendering')
    const rendering = page.getByRole('region', { name: 'Rendering' })
    // By role: the reset button's name also says "Render timeout" (#2346, label in name).
    const timeout = page.getByRole('spinbutton', { name: 'Render timeout' })
    const source = page.getByTestId('source-render_timeout')
    await expect(timeout).toHaveValue('300')
    await expect(source).toHaveText(/From SCADBUDDY_RENDER_TIMEOUT/)

    await timeout.fill('45')
    await expect(rendering.getByText('Unsaved')).toBeVisible()
    await rendering.getByRole('button', { name: 'Save Rendering' }).click()
    await expect(rendering.getByText('Unsaved')).toHaveCount(0)
    await expect(source).toHaveText(/Set here/)

    // Away and back inside the app: the mock backend holds what was saved.
    await page.getByRole('link', { name: 'Models', exact: true }).click()
    // The catalogue writes its view to the URL (#534, lib/catalogueQuery.ts).
    await expect(page).toHaveURL(/\/(\?view=cards)?$/)
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    await expect(page).toHaveURL(/\/settings\/printers\/printers$/)
    const tree = page.getByRole('navigation', { name: 'Settings pages' })
    await tree.getByRole('link', { name: 'Library', exact: true }).click()
    await tree.getByRole('link', { name: 'Rendering & preview', exact: true }).click()
    await expect(timeout).toHaveValue('45')
    await expect(source).toHaveText(/Set here/)

    await source.getByRole('button', { name: 'Reset to deployment value: Render timeout' }).click()
    await expect(source).toHaveText(/From SCADBUDDY_RENDER_TIMEOUT/)
    await expect(timeout).toHaveValue('300')
  })

  test('holds an in-app link while a section is unsaved, and discards on request', async ({ page }) => {
    await page.goto('/settings/library/rendering')
    const preview = page.getByRole('region', { name: 'Preview' })
    await page.getByLabel('Show dimensions in').click()
    await page.getByRole('option', { name: 'Inches (in)' }).click()
    await expect(preview.getByText('Unsaved')).toBeVisible()

    await page.getByRole('link', { name: 'Models', exact: true }).click()
    const dialog = page.getByRole('alertdialog', { name: 'Leave without saving?' })
    await expect(dialog).toContainText('Preview')
    await dialog.getByRole('button', { name: 'Stay' }).click()
    await expect(page).toHaveURL(/\/settings\/library\/rendering$/)

    await preview.getByRole('button', { name: 'Discard Preview changes' }).click()
    await expect(page.getByLabel('Show dimensions in')).toHaveText('Millimetres (mm)')
    await page.getByRole('link', { name: 'Models', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    // The catalogue writes its view to the URL (#534, lib/catalogueQuery.ts).
    await expect(page).toHaveURL(/\/(\?view=cards)?$/)
  })

  // #4840 — switching pages while a section is unsaved keeps the leave guard's sentinel
  // on top: Back walks the pages, Forward never bounces, and once saved one Back per page
  // leaves Settings.
  test('switches pages while unsaved, then Back walks them and saving leaves no stray entry', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('link', { name: 'Settings', exact: true }).click()
    await expect(page).toHaveURL(/\/settings\/printers\/printers$/)
    const tree = page.getByRole('navigation', { name: 'Settings pages' })
    await tree.getByRole('link', { name: 'Library', exact: true }).click()
    await expect(page).toHaveURL(/\/settings\/library\/projects$/)
    await tree.getByRole('link', { name: 'Rendering & preview', exact: true }).click()
    const rendering = page.getByRole('region', { name: 'Rendering' })
    const timeout = page.getByRole('spinbutton', { name: 'Render timeout' })
    await expect(timeout).toHaveValue('300')
    await timeout.fill('45')
    await expect(rendering.getByText('Unsaved')).toBeVisible()

    const dialog = page.getByRole('alertdialog', { name: 'Leave without saving?' })
    await tree.getByRole('link', { name: 'Printing', exact: true }).click()
    await expect(page).toHaveURL(/\/settings\/printing\/defaults$/)
    await page.goBack()
    await expect(page).toHaveURL(/\/settings\/library\/rendering$/)
    await expect(dialog).toHaveCount(0)
    await page.goForward()
    await expect(page).toHaveURL(/\/settings\/library\/rendering$/)
    await expect(dialog).toHaveCount(0)
    await expect(timeout).toHaveValue('45')

    await rendering.getByRole('button', { name: 'Save Rendering' }).click()
    await expect(rendering.getByText('Unsaved')).toHaveCount(0)
    await page.goBack()
    await expect(page).toHaveURL(/\/settings\/library\/projects$/)
    await page.goBack()
    await expect(page).toHaveURL(/\/settings\/printers\/printers$/)
    await page.goBack()
    await expect(page).toHaveURL(/\/(\?view=cards)?$/)
  })

  // #969, #9493 — every row of the tree stays on one line inside the column: none wraps or
  // runs past the column, and the column never scrolls sideways.
  for (const group of GROUPS) {
    test(`shows every group, and the ${group.id} group's pages, on one line each at desktop width`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(`/settings/${group.id}`)
      const tree = page.getByRole('navigation', { name: 'Settings pages' })
      const links = tree.getByRole('link')
      await expect(links).toHaveCount(GROUPS.length + pagesOf(group.id).length)
      await expect(tree.locator('[aria-current="page"]')).toHaveText(pagesOf(group.id)[0]!.title)
      const navBox = (await tree.boundingBox())!
      for (const link of await links.all()) {
        const box = (await link.boundingBox())!
        const name = await link.textContent()
        expect(box.x, `${name} starts inside the tree`).toBeGreaterThanOrEqual(navBox.x)
        expect(box.x + box.width, `${name} ends inside the tree`).toBeLessThanOrEqual(navBox.x + navBox.width)
        expect(box.height, `${name} is one line`).toBeLessThanOrEqual(32)
      }
      const overflow = await tree.evaluate((el) => el.scrollWidth - el.clientWidth)
      expect(overflow, 'the tree does not scroll sideways').toBeLessThanOrEqual(0)
      await expect(page.getByRole('navigation', { name: 'Settings sections' })).toHaveCount(0)
    })
  }

  test('moves between pages with a draft, and asks only when leaving Settings', async ({ page }) => {
    await page.goto('/settings/library/rendering')
    const timeout = page.getByRole('spinbutton', { name: 'Render timeout' })
    await timeout.fill('45')
    await expect(page.getByRole('region', { name: 'Rendering' }).getByText('Unsaved')).toBeVisible()

    const tree = page.getByRole('navigation', { name: 'Settings pages' })
    await tree.getByRole('link', { name: 'Bambuddy', exact: true }).click()
    await expect(page).toHaveURL(/\/settings\/bambuddy\/connection$/)
    await expect(page.getByRole('alertdialog')).toHaveCount(0)

    // The group with the draft carries its dot.
    await tree.getByRole('link', { name: /^Library/ }).click()
    await tree.getByRole('link', { name: /^Rendering & preview/ }).click()
    await expect(timeout).toHaveValue('45')

    await page.getByRole('link', { name: 'Models', exact: true }).click()
    await expect(page.getByRole('alertdialog', { name: 'Leave without saving?' })).toContainText('Rendering')
  })

  test('old anchors land on their pages (#781)', async ({ page }) => {
    for (const [from, to] of [
      ['/settings/audits', '/activity/audit'],
      ['/settings/printers/hotend-usage', '/printers#hotend-usage'],
      ['/settings#assistant-mcp', '/settings/access/mcp#mcp-auth-mode'],
      ['/settings/general', '/settings/bambuddy/connection'],
    ]) {
      await page.goto(from)
      await expect(page).toHaveURL(new RegExp(`${to}$`))
      if (to === '/activity/audit') {
        await expect(page.getByRole('tab', { name: 'AI activity' })).toHaveAttribute('aria-selected', 'true')
      }
    }
  })

  // #6262 — the spool inventory and "ScadBuddy's spools" moved to the Filament page; their
  // old anchor lands on the Filament section, which stays configuration.
  test('/settings#native-spools lands on the Filament section (#6262)', async ({ page }) => {
    await page.goto('/settings#native-spools')
    await expect(page).toHaveURL(/\/settings\/filament\/filament#filament$/)
    await expect(page.getByRole('region', { name: 'Filament' })).toBeVisible()
  })

  // #9493 — on a phone the tree is in a sheet behind one button, and nothing scrolls sideways.
  test('opens the tree in a sheet at 390 px, and a page choice closes it', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/settings/library/rendering')
    await expect(page.getByRole('spinbutton', { name: 'Render timeout' })).toBeVisible()
    const sideways = () => page.locator('html').evaluate((root) => root.scrollWidth > root.clientWidth)
    expect(await sideways()).toBe(false)
    await expect(page.getByRole('navigation', { name: 'Settings pages' })).toBeHidden()

    await page.getByRole('button', { name: 'Library › Rendering & preview' }).click()
    const sheet = page.getByRole('dialog', { name: 'Settings' })
    const sheetSideways = () => sheet.evaluate((el) => el.scrollWidth > el.clientWidth)
    const search = sheet.getByRole('combobox', { name: 'Search settings' })
    await expect(search).toBeVisible()
    expect(await sideways()).toBe(false)
    // The sheet itself, with Library's pages open under it and with search results.
    await expect(sheet.getByRole('link', { name: 'Off-box history', exact: true })).toBeVisible()
    expect(await sheetSideways()).toBe(false)
    await search.fill('render')
    await expect(sheet.getByRole('listbox')).toBeVisible()
    expect(await sheetSideways()).toBe(false)
    await search.fill('')
    await sheet.getByRole('link', { name: 'Fonts', exact: true }).click()
    await expect(sheet).toHaveCount(0)
    await expect(page).toHaveURL(/\/settings\/library\/fonts$/)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Library › Fonts')
    await expect(page.getByRole('button', { name: 'Library › Fonts' })).toBeFocused()
    expect(await sideways()).toBe(false)
  })
})

// #1035 — the About section's deployment-values table held unbroken tokens (a comma-joined
// origin list, long variable names), so it ran past the card at every width and panned the
// whole page sideways below the desktop.
test.describe('About at every width (#1035)', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

  for (const [width, height] of [
    [1440, 900],
    [768, 1024],
    [390, 844],
  ] as const) {
    test(`the deployment values stay inside the About card at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height })
      await page.goto('/settings#about')
      await expect(page).toHaveURL(/\/settings\/system\/about#about$/)
      const table = page.getByRole('table', { name: 'Deployment values' })
      await expect(table).toContainText('SCADBUDDY_ALLOWED_ORIGINS')
      const about = page.getByRole('region', { name: 'About' })
      const card = (await about.boundingBox())!
      const box = (await table.boundingBox())!
      expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width + 0.5)
      // The page's own scroller, which CSS lets scroll sideways once anything is too wide.
      const sideways = await page.evaluate(`[...document.querySelectorAll('[class~="overflow-y-auto"]')]
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.className + ' ' + el.scrollWidth + '>' + el.clientWidth)`)
      expect(sideways).toEqual([])
    })
  }
})
