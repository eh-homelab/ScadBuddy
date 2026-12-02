import { expect, test, type Page } from '@playwright/test'
import { GROUPS, pagesOf } from '../src/pages/settings/areas'

// #1035 — Settings at a phone's and a tablet's width: every control a finger has to hit is
// at least 24 px each way (WCAG 2.2 target size). Inline text links are exempt, as there.
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

async function smallTargets(page: Page): Promise<string[]> {
  return (await page.evaluate(`(() => {
    const out = []
    // A shadcn switch, checkbox or radio is drawn small and hit through a larger ::after
    // (after:-inset-x-3 after:-inset-y-2): its target is the box plus that overhang.
    const overhang = (el, side) => {
      const after = getComputedStyle(el, '::after')
      if (after.content === 'none' || after.position !== 'absolute') return 0
      return Math.max(0, -parseFloat(after[side]) || 0)
    }
    for (const el of document.querySelectorAll('button, input[type="checkbox"], input[type="radio"], summary')) {
      if (el.closest('[aria-hidden="true"], [hidden], nav')) continue
      const box = el.getBoundingClientRect()
      if (box.width === 0 || box.height === 0) continue
      if (getComputedStyle(el).visibility === 'hidden') continue
      const width = box.width + overhang(el, 'left') + overhang(el, 'right')
      const height = box.height + overhang(el, 'top') + overhang(el, 'bottom')
      if (width < 24 || height < 24) {
        const label = el.getAttribute('aria-label') || el.id || el.textContent.trim().slice(0, 40) || el.tagName
        out.push(el.tagName.toLowerCase() + ' ' + label + ' ' + Math.round(width) + 'x' + Math.round(height))
      }
    }
    return out
  })()`)) as string[]
}

/** Readies the page at `path` once it shows: waits for what loads late, and opens what only a click shows. */
async function prepare(page: Page, path: string): Promise<void> {
  // The page before stays shown until this one has rendered: wait for this one alone.
  const shown = page.locator(`main [data-page="${path}"]`)
  await expect(shown).toBeVisible()
  await expect(page.locator('main [data-page]:visible')).toHaveCount(1)
  if (path === 'system/about') await expect(page.getByRole('table', { name: 'Deployment values' })).toBeAttached()
  if (path === 'tools/builtin') {
    await expect(page.getByRole('region', { name: 'Source ScadBuddy skills and subagents' })).toBeAttached({ timeout: 20_000 })
  }
  if (path === 'tools/packages') {
    // An installed package, so its card, its files and its rows (#4757) are measured too.
    const packages = page.getByRole('region', { name: 'Plugin packages' })
    await expect(packages.getByLabel('Repository URL')).toBeVisible({ timeout: 20_000 })
    await packages.getByLabel('Repository URL').fill('https://git.example/greeter.git')
    await packages.getByRole('button', { name: 'Fetch and review' }).click()
    await expect(packages.getByRole('region', { name: 'Source greeter' })).toBeAttached()
  }
  if (path === 'tools/hosted') {
    // A hosted plugin open in its editor (#6937), a draft file open in it, so the file
    // list, the file's actions, the Executable box, Publish and Offer are measured too.
    const hosted = page.getByRole('region', { name: 'Your plugins' })
    await hosted.getByRole('button', { name: 'Edit print-notes' }).click()
    const editor = hosted.getByRole('region', { name: 'Hosted plugin print-notes' })
    await editor.getByRole('button', { name: 'skills/print-notes/SKILL.md' }).click()
    await expect(editor.getByRole('checkbox', { name: 'Executable' })).toBeVisible()
    await expect(editor.getByRole('button', { name: 'Offer version 1' })).toBeVisible()
  }
  // A page whose sections all hid themselves says why, in place of a region.
  await expect(page.locator('main').getByRole('region').or(page.locator('main [role="status"]')).locator('visible=true').first()).toBeVisible()
  // Open every fold of this page, a plugin package's files (#1029) included, so what is inside
  // one is measured too. Each closed fold is opened once: it is marked, then clicked by its
  // mark. So one that opens more (nested ones) leads on to those, one that closes another (a
  // credential's Replace key, one at a time) does not loop, and a section that re-renders
  // during the loop does not move the click onto another fold.
  const closed = shown.locator('[data-slot="collapsible-trigger"][aria-expanded="false"]:visible:not([data-tap-opened])')
  for (let n = 0; n < 200 && (await closed.count()) > 0; n++) {
    await closed.first().evaluate((fold, mark) => fold.setAttribute('data-tap-opened', mark), String(n))
    await shown.locator(`[data-tap-opened="${n}"]`).click()
  }
  if (path === 'tools/packages') {
    await expect(page.getByRole('list', { name: 'Files to read in greeter' })).toBeVisible()
    await expect(page.getByRole('combobox', { name: 'Access of hello' })).toBeVisible()
  }
}

// One load per group and width: the test opens the group's first page, then goes to each of
// its other pages through the tree (in the sheet below md), as a person would.
for (const [width, height] of [
  [390, 844],
  [768, 1024],
] as const) {
  for (const group of GROUPS) {
    test(`Settings ${group.id} pages' controls are at least 24 px at ${width} px`, async ({ page }) => {
      await page.setViewportSize({ width, height })
      for (const [i, settingsPage] of pagesOf(group.id).entries()) {
        const path = `${group.id}/${settingsPage.id}`
        if (i === 0) {
          await page.goto(`/settings/${path}`)
        } else {
          let tree = page.getByRole('navigation', { name: 'Settings pages' })
          const sheet = page.getByRole('dialog', { name: 'Settings' })
          if (width < 768) {
            await page.getByRole('button', { name: /›/ }).click()
            tree = sheet.getByRole('navigation', { name: 'Settings pages' })
          }
          await tree.getByRole('link', { name: settingsPage.title, exact: true }).click()
          await expect(sheet).toHaveCount(0)
        }
        await expect(page).toHaveURL(new RegExp(`/settings/${path}$`))
        await prepare(page, path)
        expect(await smallTargets(page), path).toEqual([])
      }
    })
  }
}

// #9493 — below md the tree is in a sheet: its search, its rows and its Close button are
// fingers' targets too. The rows are links in a nav, which the check above skips, so they
// are measured here.
test("the Settings sheet's controls and rows are at least 24 px at 390 px", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/settings/library/fonts')
  await page.getByRole('button', { name: 'Library › Fonts' }).click()
  const sheet = page.getByRole('dialog', { name: 'Settings' })
  await expect(sheet.getByRole('navigation', { name: 'Settings pages' })).toBeVisible()
  expect(await smallTargets(page)).toEqual([])
  for (const link of await sheet.getByRole('link').all()) {
    const box = (await link.boundingBox())!
    const name = (await link.textContent()) ?? ''
    expect(box.height, name).toBeGreaterThanOrEqual(24)
    expect(box.width, name).toBeGreaterThanOrEqual(24)
  }
})
