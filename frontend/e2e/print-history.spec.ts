import { expect, test, type Page } from '@playwright/test'

function prints(page: Page) {
  return page.getByRole('region', { name: 'Prints' }).locator('[data-print]')
}

test.describe('print history (#310)', () => {
  test.skip(
    !!process.env.E2E_BASE_URL,
    'msw-backed; the real stack is covered by real-backend.spec.ts',
  )

  test('the nav opens the history, and a status filter follows the URL', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'History' }).click()
    await expect(page).toHaveURL(/\/history$/)
    await expect(prints(page)).toHaveCount(4)
    await expect(page.locator('[data-print="38"]')).toContainText('Deleted in Bambuddy')
    // #9561 — what prints now under Happening, above the finished prints under Happened.
    await expect(page.getByRole('list', { name: 'Happening' }).locator('[data-print]')).toHaveCount(1)
    await expect(page.getByRole('list', { name: 'Happened' }).locator('[data-print]')).toHaveCount(3)

    // #9487: the status is a key of the query box; `status:` lists its values.
    const search = page.getByRole('combobox', { name: 'Search prints' })
    await search.pressSequentially('status:')
    await page.getByRole('option', { name: 'Failed' }).click()
    await expect(page).toHaveURL(/\/history\?status=failed$/)
    await expect(prints(page)).toHaveCount(1)
    await expect(page.locator('[data-print="36"]')).toContainText('Failed')

    // Back undoes the filter; a reload restores it from the URL.
    await page.goBack()
    await expect(prints(page)).toHaveCount(4)
    await page.goForward()
    await page.reload()
    await expect(prints(page)).toHaveCount(1)
    await expect(page.getByRole('combobox', { name: 'Search prints' })).toHaveValue('status:failed')
  })

  test('text search and Clear filters', async ({ page }) => {
    await page.goto('/history')
    await expect(prints(page)).toHaveCount(4)
    await page.getByRole('combobox', { name: 'Search prints' }).pressSequentially('nova')
    await expect(page).toHaveURL(/\/history\?q=nova$/)
    await expect(prints(page)).toHaveCount(1)
    await page.getByRole('button', { name: 'Clear filters' }).first().click()
    await expect(page).toHaveURL(/\/history$/)
    await expect(prints(page)).toHaveCount(4)
  })

  test('the image opens the lightbox with the print’s media, and Esc closes it', async ({ page }) => {
    await page.goto('/history')
    await page.locator('[data-print="35"]').getByRole('button', { name: /^Open media of/ }).click()
    const lightbox = page.getByRole('dialog')
    await expect(lightbox).toBeVisible()
    await expect(lightbox).toContainText('Timelapse')
    await expect(page).toHaveURL(/\/history$/)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
  })

  test('a click on the row opens the print, and stays there', async ({ page }) => {
    await page.goto('/history')
    // Low on the card, away from the name and the image: the whole item is the link.
    const item = page.locator('[data-print="36"]')
    const box = await item.boundingBox()
    await item.click({ position: { x: 24, y: (box?.height ?? 0) - 12 } })
    // Settled on the print, not bounced back to the catalogue by the catch-all route.
    await expect(page.getByRole('heading', { name: 'Reagan', level: 1 })).toBeVisible()
    await expect(page).toHaveURL(/\/history\/36$/)
    await page.getByRole('main').getByRole('link', { name: 'History', exact: true }).click()
    await expect(page).toHaveURL(/\/history$/)
  })

  test('an old /prints link keeps its query and hash (#9561)', async ({ page }) => {
    await page.goto('/prints?status=failed')
    await expect(page).toHaveURL(/\/history\?status=failed$/)
    await expect(prints(page)).toHaveCount(1)
    await page.goto('/prints/36#photos')
    await expect(page).toHaveURL(/\/history\/36#photos$/)
    await expect(page.getByRole('heading', { name: 'Reagan', level: 1 })).toBeVisible()
  })

  test('the template’s Prints tab lists its prints, in the view last chosen', async ({ page }) => {
    await page.goto('/m/name-keychain')
    await page.getByRole('main').getByRole('link', { name: 'Prints', exact: true }).click()
    await expect(page).toHaveURL(/\/m\/name-keychain\/prints$/)
    await expect(page.getByRole('heading', { name: 'Prints' })).toBeVisible()
    await expect(prints(page)).toHaveCount(4)
    // A template's own tab has no template key.
    await page.getByRole('combobox', { name: 'Search prints' }).press('Control+Space')
    await expect(page.getByRole('option', { name: /^status:/ })).toBeVisible()
    await expect(page.getByRole('option', { name: /^template:/ })).toHaveCount(0)
    await page.getByRole('combobox', { name: 'Search prints' }).press('Escape')

    await page.getByRole('radiogroup', { name: 'View' }).getByRole('radio', { name: 'List' }).click()
    await expect(page).toHaveURL(/\/m\/name-keychain\/prints\?view=list$/)
    await page.goto('/m/name-keychain/prints')
    await expect(page.getByRole('region', { name: 'Prints' })).toHaveAttribute('data-view', 'list')
  })

  test('groups the history by same file and expands a stack (#9561)', async ({ page }) => {
    await page.goto('/history')
    await expect(prints(page)).toHaveCount(4)
    await page.getByRole('radiogroup', { name: 'Group by' }).getByRole('radio', { name: 'Same file' }).click()
    await expect(page).toHaveURL(/\/history\?group=file$/)
    const happened = page.getByRole('list', { name: 'Happened' })
    await expect(happened.locator('li[data-group]')).toHaveCount(3)
    // Happening stays flat.
    await expect(page.getByRole('list', { name: 'Happening' }).locator('[data-group]')).toHaveCount(0)

    const reagan = happened.locator('li[data-group]').filter({ has: page.getByRole('heading', { name: 'Reagan' }) })
    await expect(reagan.getByRole('img', { name: '1 done, 1 failed, 0 printing, 0 queued' })).toBeVisible()
    await reagan.getByRole('button', { name: 'Show copies' }).click()
    const copies = reagan.getByRole('list', { name: 'Copies of Reagan' })
    await expect(copies.getByRole('listitem')).toHaveCount(2)
    await copies.getByRole('link').first().click()
    await expect(page).toHaveURL(/\/history\/35$/)

    // The choice is remembered for a visit with no group in the URL.
    await page.goto('/history')
    await expect(page.getByRole('list', { name: 'Happened' }).locator('li[data-group]')).toHaveCount(3)
  })
})
