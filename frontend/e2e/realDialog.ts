import { expect, type Locator, type Page } from '@playwright/test'

/**
 * The real stack's print dialog on the Name Keychain's two-colour output, shared by the
 * specs that print it on the fake H2C (`real-hot-path.spec.ts`, `real-process-values.spec.ts`).
 */

/** The fake printer's trays (`e2e-stack/fake-printer/report.json`), by the tile's label and tray index. */
export const PINK = { label: 'PLA pink in AMS-A slot 1', tray: 0 }
export const WHITE = { label: 'PLA white in AMS-A slot 2', tray: 1 }

/** Renders the Name Keychain with real OpenSCAD and saves its output. */
export async function savedKeychain(page: Page): Promise<void> {
  await page.goto('/')
  await page.getByRole('link', { name: /Name Keychain/ }).first().click()
  await expect(page.getByTestId('bbox-readout')).toContainText('mm', { timeout: 180_000 })
  const generate = page.getByTestId('generate')
  await expect(generate).toBeEnabled({ timeout: 180_000 })
  await generate.click()
  await expect(page.getByText(/^Saved /)).toBeVisible({ timeout: 180_000 })
}

/** Opens the print dialog on the saved output, once it says the run goes over the LAN. */
export async function lanDialog(page: Page): Promise<Locator> {
  await page.getByTestId('print').click()
  const dialog = page.getByRole('dialog', { name: 'Print' })
  await expect(dialog.getByText('ScadBuddy slices it and sends it to the printer over the LAN.')).toBeVisible({
    timeout: 60_000,
  })
  return dialog
}

/**
 * Slot 2 on the pink tray, which the dialog matches, and slot 1 on the white. Where the
 * dialog suggests a shelf spool for slot 1 (the recorder's "Neon City", #8683), which the
 * fake printer never loads, slot 1 is changed by hand to the white tray.
 */
export async function pinkAndWhite(dialog: Locator): Promise<void> {
  const first = dialog.getByTestId('filament-slot-1')
  const second = dialog.getByTestId('filament-slot-2')
  await expect(second.getByRole('radio', { name: new RegExp(PINK.label, 'i') })).toBeChecked({ timeout: 60_000 })
  const white = first.getByRole('radio', { name: new RegExp(WHITE.label, 'i') })
  await expect(first.getByRole('radio', { name: new RegExp(`${WHITE.label}|Neon City`, 'i'), checked: true })).toBeVisible({
    timeout: 60_000,
  })
  if ((await first.getByRole('radio', { name: /Neon City/i, checked: true }).count()) > 0) {
    await first.getByTestId('change-slot-1').click()
    await white.click()
  }
  await expect(white).toBeChecked()
}

/**
 * Waits for the dialog's background slice of the plan on screen: its time is shown, none
 * runs and the one shown is not out of date (`usePreviewSlice` `stale`).
 */
export async function settledSlice(dialog: Locator): Promise<void> {
  await expect(dialog.getByTestId('slice-time')).toHaveText(/\d/, { timeout: 300_000 })
  await expect(dialog.getByTestId('slice-status')).toHaveCount(0, { timeout: 300_000 })
}
