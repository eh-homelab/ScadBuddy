import { expect, test } from '@playwright/test'

test.describe('library', () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  test('prints a library 3MF and reopens on its last choices', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('link', { name: 'Library' }).click()
    await expect(page.getByTestId('library-file-89')).toBeVisible()
    await expect(page.getByTestId('library-file-104')).toHaveCount(0)

    await page.getByTestId('library-print-89').click()
    let dialog = page.getByRole('dialog', { name: 'Print' })
    await dialog.getByRole('switch', { name: 'Advanced' }).click()
    await dialog.getByRole('radio', { name: /0\.2 mm/ }).check()
    await dialog.getByRole('button', { name: 'Print', exact: true }).click()
    await expect(dialog.getByTestId('queued-items')).toContainText('Queue #')
    await expect(dialog.getByRole('button', { name: 'Open in queue' })).toBeVisible()
    await dialog.getByRole('button', { name: 'Done' }).click()

    await page.getByTestId('library-print-89').click()
    dialog = page.getByRole('dialog', { name: 'Print' })
    // Simple mode again (#768): the summary row names the remembered size (#6885), and
    // Advanced's step has it chosen.
    await expect(dialog.getByTestId('print-summary-nozzle')).toContainText('0.2 mm')
    await dialog.getByRole('switch', { name: 'Advanced' }).click()
    await expect(dialog.getByRole('radio', { name: /0\.2 mm/ })).toBeChecked()
  })

  test("keeps the details' Delete off Print's line and smaller than Print (#9875)", async ({ page }) => {
    for (const width of [1705, 900, 420]) {
      await page.setViewportSize({ width, height: 900 })
      await page.goto('/library/MakerWorld?details=67')
      const drawer = page.getByRole('dialog', { name: "Clara's Wand.3mf" })
      const print = await drawer.getByRole('button', { name: 'Print', exact: true }).boundingBox()
      const del = await drawer.getByRole('button', { name: 'Delete', exact: true }).boundingBox()
      expect(print && del).toBeTruthy()
      if (!print || !del) return
      // On Print's line, at its right, and the smaller target.
      expect(Math.abs(del.y - print.y), `width ${width}`).toBeLessThan(4)
      expect(del.x, `width ${width}`).toBeGreaterThan(print.x + print.width)
      expect(del.width * del.height, `width ${width}`).toBeLessThan(print.width * print.height)
    }
  })

  test("opens a file's details, and prints and renames from them (#1031)", async ({ page }) => {
    await page.goto('/library/MakerWorld')
    await page.getByTestId('library-open-67').click()
    const drawer = page.getByRole('dialog', { name: "Clara's Wand.3mf" })
    await expect(drawer.getByTestId('library-details-plates').getByRole('img')).toHaveCount(3)
    await expect(drawer.getByTestId('library-details-objects')).toContainText('Wand')
    await expect(page).toHaveURL(/\/library\/MakerWorld\?details=67$/)

    // The print dialog opens over the drawer, and closing it leaves the drawer open.
    await drawer.getByRole('button', { name: 'Print', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Print' })
    await expect(dialog).toBeVisible()
    await dialog.getByRole('switch', { name: 'Advanced' }).click()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(drawer).toBeVisible()

    // A rename typed into its dialog keeps the drawer, now named anew.
    await drawer.getByRole('button', { name: 'Rename' }).click()
    const rename = page.getByRole('dialog', { name: /^Rename/ })
    await rename.getByRole('textbox').fill('Wand of Clara')
    await rename.getByTestId('library-rename-confirm').click()
    await expect(page.getByRole('dialog', { name: 'Wand of Clara.3mf' })).toBeVisible()

    await page.goBack()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page).toHaveURL(/\/library\/MakerWorld$/)
  })

  test('Advanced lists a sliced file with Print, and is remembered', async ({ page }) => {
    await page.goto('/library')
    await page.getByRole('switch', { name: 'Advanced' }).click()
    const sliced = page.getByTestId('library-file-104')
    // #2671 — a sliced file prints as it is.
    await expect(sliced.getByRole('button', { name: /^Print / })).toBeVisible()
    await expect(sliced).not.toContainText('Print it from Bambuddy')

    await page.reload()
    await expect(page.getByTestId('library-file-104')).toBeVisible()
  })

  test('fits a phone width with no horizontal scroll', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 })
    await page.goto('/library')
    await expect(page.getByTestId('library-file-89')).toBeVisible()
    const scrollWidth = await page.evaluate('document.documentElement.scrollWidth')
    expect(scrollWidth).toBeLessThanOrEqual(375)
  })

  // #935 — two uploads of one output share a long generated name, cut at the end to the
  // common prefix, and the cards showed nothing else: no date, no size.
  test('tells identically named files apart at phone width', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 })
    await page.goto('/library')
    const first = page.getByTestId('library-file-89')
    const second = page.getByTestId('library-file-91')
    await expect(first).toBeVisible()
    await expect(second).toBeVisible()
    expect(await first.innerText()).not.toEqual(await second.innerText())
    // The name is cut in the middle, so its end stays readable (#3634: two lines first).
    await expect(first.getByTestId('library-name-89')).toHaveText('bag-clip-3155628dc2bb…6dba164efc')
    await expect(first.getByTestId('library-name-89')).toBeVisible()
    await expect(first.locator('time')).toHaveAttribute('datetime', '2026-09-26T17:05:45Z')
    await expect(first).toContainText('110 kB')
  })

  // #2165 — the folders are a tree, and the URL follows the page.
  test('walks the folder tree by mouse and keyboard, with Back and Forward', async ({ page }) => {
    await page.goto('/library')
    const tree = page.getByRole('tree', { name: 'Library folders' })
    const spec = tree.getByRole('treeitem', { name: 'Spec' })
    await expect(spec).toHaveAttribute('aria-expanded', 'false')
    await page.getByTestId('library-folder-toggle-10').click()
    await expect(spec).toHaveAttribute('aria-expanded', 'true')
    await tree.getByRole('treeitem', { name: 'MakerWorld' }).nth(1).click()
    await expect(page).toHaveURL(/\/library\/Spec\/MakerWorld$/)

    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowRight')
    await expect(page.getByTestId('library-folder-12')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/library\/Spec\/MakerWorld\/Work$/)
    await expect(page.getByTestId('library-file-120')).toBeVisible()

    await page.goBack()
    await expect(page).toHaveURL(/\/library\/Spec\/MakerWorld$/)
    await expect(page.getByTestId('library-folder-11')).toHaveAttribute('aria-selected', 'true')
    await page.goForward()
    await expect(page.getByTestId('library-file-120')).toBeVisible()
  })

  test('deep links open a folder, a file and its print dialog', async ({ page }) => {
    await page.goto('/library/Spec/MakerWorld/Work')
    await expect(page.getByTestId('library-folder-12')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByTestId('library-file-121')).toBeVisible()

    await page.goto('/library?file=67')
    await expect(page).toHaveURL(/\/library\/MakerWorld\?file=67$/)
    await expect(page.getByTestId('library-file-67')).toHaveAttribute('aria-current', 'true')

    await page.getByTestId('library-print-67').click()
    await expect(page).toHaveURL(/print=67/)
    await expect(page.getByRole('dialog', { name: 'Print' })).toBeVisible()
    await page.goBack()
    await expect(page.getByRole('dialog', { name: 'Print' })).toHaveCount(0)
    await page.goForward()
    await expect(page.getByRole('dialog', { name: 'Print' })).toBeVisible()

    await page.goto('/library?print=89')
    await expect(page.getByRole('dialog', { name: 'Print' })).toBeVisible()
  })

  // #2167 — deletes go to Bambuddy's trash, through a confirmation, with Undo.
  test('deletes one file and undoes it, then several, reporting the one skipped', async ({ page }) => {
    await page.goto('/library/Spec/MakerWorld/Work')
    await page.getByRole('button', { name: 'Delete drawer-label.3mf' }).click()
    let dialog = page.getByRole('alertdialog', { name: 'Delete drawer-label.3mf?' })
    await expect(dialog).toContainText("It goes to Bambuddy's trash.")
    await dialog.getByRole('button', { name: 'Delete file' }).click()
    const toast = page.getByTestId('library-deleted')
    await expect(toast).toContainText("Moved 1 file to Bambuddy's trash.")
    await expect(page.getByTestId('library-file-120')).toHaveCount(0)
    await toast.getByRole('button', { name: 'Undo' }).click()
    await expect(toast).toContainText('Restored 1 file.')
    await expect(page.getByTestId('library-file-120')).toBeVisible()

    for (const name of ['drawer-label.3mf', 'alex-headphone-hook.3mf', 'nas-share-bracket.3mf']) {
      await page.getByRole('checkbox', { name: `Select ${name}` }).check()
    }
    await page.getByRole('button', { name: 'Delete selected (3)' }).click()
    dialog = page.getByRole('alertdialog', { name: 'Delete 3 files?' })
    await expect(dialog.getByTestId('library-delete-external')).toContainText('cannot be restored')
    await dialog.getByRole('button', { name: 'Delete 3 files' }).click()
    await expect(toast).toContainText('Removed 1 external file for good.')
    await expect(toast.getByTestId('library-skipped')).toContainText('alex-headphone-hook.3mf')
    await expect(page.getByTestId('library-file-121')).toBeVisible()
    await expect(page.getByTestId('library-file-122')).toHaveCount(0)
  })

  // #2368 — on a phone the tree folds behind a picker, so the files come first.
  test('puts the files first at phone width, with the folders behind a picker', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/library')
    const picker = page.getByRole('button', { name: /^Folder: Top level/ })
    const tree = page.getByRole('tree', { name: 'Library folders' })
    await expect(page.getByTestId('library-file-89')).toBeInViewport()
    await expect(picker).toHaveAttribute('aria-expanded', 'false')
    await expect(tree).toBeHidden()

    await picker.click()
    await expect(tree).toBeVisible()
    await tree.getByRole('treeitem', { name: 'Spec' }).click()
    await expect(page).toHaveURL(/\/library\/Spec$/)
    await expect(tree).toBeHidden()
    await expect(page.getByRole('button', { name: /^Folder: Spec/ })).toHaveAttribute('aria-expanded', 'false')
  })

  // #3637, #3638 — one file twice on a plate, a copy in other colours, filed under the
  // file's own model rather than an unrelated one.
  test('arranges a file twice in two colourings, filed under its own model', async ({ page }) => {
    await page.goto('/library/MakerWorld')
    await page.getByRole('checkbox', { name: "Select Clara's Wand.3mf" }).check()
    await page.getByRole('button', { name: 'Arrange selected (1)' }).click()
    const dialog = page.getByRole('dialog', { name: 'Arrange' })
    const wand = "Wand — Clara's Wand.3mf"
    await expect(dialog.getByLabel(`Copies of ${wand}`)).toHaveValue('1')
    await expect(dialog.getByLabel('File under')).toHaveText("A new model: Clara's Wand")

    await dialog.getByRole('button', { name: `Add a copy of ${wand} in other colours` }).click()
    const copy = `${wand}, copy 1 in other colours`
    await dialog.getByLabel(`#7B1FA2 of ${copy} prints in`).fill('#ff00ff')
    await expect(dialog.getByRole('img', { name: `${copy} prints in #FF00FF, #FFD54F` })).toBeVisible()
    await dialog.getByRole('button', { name: 'Arrange', exact: true }).click()

    const done = page.getByRole('status', { name: 'Arranged' })
    await expect(done).toContainText("in Clara's Wand's history.")
    await expect(page.getByRole('link', { name: 'Open in History' })).toHaveAttribute('href', '/m/clara-s-wand/history')
  })

  test('shows the tree beside the files on a wide screen, with no picker', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/library')
    await expect(page.getByRole('tree', { name: 'Library folders' })).toBeVisible()
    await expect(page.getByRole('button', { name: /^Folder: / })).toBeHidden()
  })

  // #10314 — the mocks' printer 1 is paused on "Bracket" (`mocks/features/printersNow.ts`).
  test('says in the print dialog that the printer is busy, and what Print does meanwhile', async ({ page }) => {
    await page.goto('/library')
    await page.getByTestId('library-print-89').click()
    const dialog = page.getByRole('dialog', { name: 'Print' })
    await expect(dialog.getByTestId('filament-slot-1')).toBeVisible()

    const notice = dialog.getByTestId('printer-now')
    await expect(notice).toContainText('3DP-31B-598 is paused on “Bracket”.')
    await expect(notice.getByRole('progressbar', { name: '3DP-31B-598 progress' })).toHaveAttribute('aria-valuenow', '32')
    await expect(notice).toContainText('Layer 9 of 90')
    await expect(notice).toContainText('1h 21m left')
    await expect(notice).toContainText("Print adds this print to Bambuddy's queue. It starts after the print that runs now.")
    // Bambuddy queues it, so Print is free.
    await expect(dialog.getByRole('button', { name: 'Print', exact: true })).toBeEnabled()

    // The notice stays inside the dialog at phone width.
    await page.setViewportSize({ width: 390, height: 844 })
    const box = (await notice.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(390)
  })
})
