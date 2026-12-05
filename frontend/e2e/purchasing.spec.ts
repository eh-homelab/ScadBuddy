import { expect, test, type Page } from '@playwright/test'

// #6266, #9006 K3 — purchasing for every item against the msw API (`src/mocks/features/purchasing.ts`):
// a supplier with a priced product, a pasted PDF typed in as lines with receipt-wide tax and
// shipping, the confirm, and the stock it made: spools for a filament line, a lot for a hardware
// one. The same flow, once for each kind.
test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

const pdf = { name: 'acme-receipt.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% an invoice\n') }

async function choose(page: Page, trigger: string, option: string) {
  await page.getByRole('combobox', { name: trigger, exact: true }).click()
  await page.getByRole('option', { name: option, exact: true }).click()
}

/** Picks an item of any kind in an item picker: its trigger, a search, then the option. */
async function pickItem(page: Page, trigger: string, search: string, name: RegExp) {
  await page.getByRole('combobox', { name: trigger, exact: true }).click()
  await page.getByPlaceholder('Search items').fill(search)
  await page.getByRole('option', { name }).first().click()
}

async function startDraft(page: Page) {
  // In-app navigation: a reload would reset the msw worker's in-memory data, and Acme with it.
  await page.getByRole('link', { name: 'Suppliers', exact: true }).first().click()
  await page.getByRole('navigation', { name: 'Purchasing' }).getByRole('link', { name: 'Invoices' }).click()
  await choose(page, 'Supplier', 'Acme')
  // A real paste: a ClipboardEvent whose DataTransfer carries the PDF, fired at the drop zone.
  // (A string: this file is type-checked without the DOM lib.)
  const file = JSON.stringify({ text: pdf.buffer.toString(), name: pdf.name, type: pdf.mimeType })
  await page.evaluate(`(() => {
    const zone = document.querySelector('[aria-label="Add an invoice file"]')
    const file = ${file}
    const transfer = new DataTransfer()
    transfer.items.add(new File([file.text], file.name, { type: file.type }))
    zone.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
  })()`)
  await expect(page).toHaveURL(/\/inventory\/invoices\/[0-9a-f-]+$/)
  await expect(page.getByText('Draft', { exact: true }).first()).toBeVisible()
}

async function typeLine(page: Page, n: number, line: { description: string; sku?: string; packs: string; unitPrice: string }) {
  await page.getByLabel(`Description, line ${n}`).fill(line.description)
  if (line.sku) {
    await page.getByLabel(`SKU, line ${n}`).fill(line.sku)
    await page.getByLabel(`SKU, line ${n}`).blur()
  }
  await page.getByLabel(`Packs, line ${n}`).fill(line.packs)
  await page.getByLabel(`Unit price, line ${n}`).fill(line.unitPrice)
  await page.getByLabel(`Unit price, line ${n}`).blur()
}

async function header(page: Page, figures: { number: string; subtotal: string; shipping: string; tax: string; total: string }) {
  for (const [label, value] of [
    ['Number', figures.number],
    ['Subtotal', figures.subtotal],
    ['Shipping', figures.shipping],
    ['Tax', figures.tax],
    ['Total', figures.total],
  ] as const) {
    await page.getByLabel(label, { exact: true }).fill(value)
    await page.getByLabel(label, { exact: true }).blur()
  }
}

/** Acme, with one offer of the item `search` names, at `price` a pack of `pack`. */
async function addSupplierAndProduct(page: Page, product: { search: string; name: RegExp; sku: string; pack?: string; price: string }) {
  await page.goto('/inventory/suppliers')
  await page.getByRole('button', { name: 'Add supplier' }).click()
  const drawer = page.getByRole('dialog', { name: 'Add supplier' })
  await drawer.getByLabel('Name').fill('Acme')
  await drawer.getByRole('button', { name: 'Add supplier' }).click()
  await page.getByRole('table', { name: 'Suppliers' }).getByRole('link', { name: 'Acme' }).click()

  await page.getByRole('button', { name: 'Add product' }).click()
  const sheet = page.getByRole('dialog', { name: 'Add product' })
  await pickItem(page, 'Item', product.search, product.name)
  await sheet.getByLabel('SKU').fill(product.sku)
  if (product.pack) await sheet.getByLabel('Pack size').fill(product.pack)
  await sheet.getByRole('button', { name: 'Add product' }).click()

  const products = page.getByRole('table', { name: 'Products' })
  await products.getByRole('button', { name: `Add price for ${product.sku}` }).click()
  await page.getByLabel(`Price with tax for ${product.sku}`).fill(product.price)
  await page.getByRole('form', { name: `Add price for ${product.sku}` }).getByRole('button', { name: 'Add price' }).click()
  await expect(products.locator('tr[data-product]', { hasText: product.sku })).toContainText(product.price)
}

const JADE = { search: 'jade', name: /Jade White/, sku: 'ACME-JADE', price: '20.00' }

async function confirm(page: Page) {
  const button = page.getByRole('button', { name: 'Confirm', exact: true })
  await expect(button).toBeEnabled()
  await button.click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Confirm invoice' }).click()
  await expect(page.getByText('Confirmed', { exact: true }).first()).toBeVisible()
  await expect(page.getByLabel('Description, line 1')).toHaveCount(0)
}

/**
 * From the draft's "Open the run", answers the run's confirm task on the run's page, then goes
 * back to the invoice. In-app: a reload would reset the msw worker's data. The address moves
 * before the run page's lazy chunks load, and until then the draft, with its own Confirm, is
 * still on screen: wait for the run's status before the click, and for its end before going back.
 */
async function answerConfirmOnRunPage(page: Page) {
  await page.getByRole('link', { name: 'Open the run' }).click()
  await expect(page).toHaveURL(/\/workflows\/runs\/run-new-\d+$/)
  const status = page.getByTestId('flow-run-status')
  await expect(status).toHaveText('Waiting')
  await page.getByRole('button', { name: 'Confirm', exact: true }).click()
  await expect(status).toHaveText('Succeeded')
  await expect(page.getByRole('button', { name: 'Confirm', exact: true })).toHaveCount(0)
  await page.goBack()
}

test('the parity flow for filament: a supplier, a price, an invoice and its spools', async ({ page }) => {
  await addSupplierAndProduct(page, JADE)
  await startDraft(page)

  await page.getByRole('button', { name: 'Add line' }).click()
  // The SKU names Acme's offer, and the offer its item.
  await typeLine(page, 1, { description: 'Jade White PLA', sku: 'ACME-JADE', packs: '2', unitPrice: '20.00' })
  await expect(page.getByRole('combobox', { name: 'Item, line 1' })).toContainText('Jade White')
  await page.getByRole('button', { name: 'Add line' }).click()
  await typeLine(page, 2, { description: 'Hot Pink PLA', packs: '1', unitPrice: '10.00' })
  await pickItem(page, 'Item, line 2', 'hot pink', /Hot Pink/)
  await header(page, { number: 'AC-1001', subtotal: '50.00', shipping: '5.00', tax: '4.00', total: '59.00' })

  await expect(page.getByRole('status').filter({ hasText: 'Reconciles with the lines' })).toBeVisible()
  await expect(page.getByText('Difference').locator('xpath=following-sibling::dd[1]')).toHaveText('$0.00')
  await confirm(page)

  const lines = page.getByRole('table', { name: 'Invoice lines' })
  await expect(lines).toContainText('Jade White PLA')
  await lines.getByRole('link', { name: /^Spool #/ }).first().click()

  await expect(page).toHaveURL(/\/filament\/spools\/[0-9a-f-]+$/)
  const link = page.getByRole('link', { name: /^Invoice AC-1001/ })
  await expect(link).toBeVisible()
  // Line 1: 2 x 20.00 = 40.00, plus 3.20 of the receipt's 4.00 tax and 4.00 of its 5.00 shipping: 47.20, so 23.60 a spool.
  await expect(link.locator('xpath=..')).toContainText('line 1, $23.60 each')
})

test('the parity flow for hardware: a supplier, a price, an invoice and its lot', async ({ page }) => {
  await addSupplierAndProduct(page, { search: 'hook', name: /Silver keychain hook/, sku: 'ACME-HOOK', pack: '50', price: '5.99' })
  await startDraft(page)

  await page.getByRole('button', { name: 'Add line' }).click()
  await typeLine(page, 1, { description: 'Keychain hooks', sku: 'ACME-HOOK', packs: '2', unitPrice: '5.99' })
  const row = page.getByRole('row', { name: /Keychain hooks/ })
  await expect(page.getByRole('combobox', { name: 'Item, line 1' })).toContainText('Silver keychain hook')
  await expect(row).toContainText('Billed 100 each')
  await page.getByLabel('Units received, line 1').fill('101')
  await page.getByLabel('Units received, line 1').blur()
  await expect(row).toContainText('1 free')
  await header(page, { number: 'AC-2001', subtotal: '11.98', shipping: '0', tax: '0', total: '11.98' })

  await expect(page.getByRole('status').filter({ hasText: 'Reconciles with the lines' })).toBeVisible()
  await confirm(page)

  const lines = page.getByRole('table', { name: 'Invoice lines' })
  const line = lines.getByRole('row', { name: /Keychain hooks/ })
  await expect(line).toContainText('2 × 50 = 100')
  await expect(line).toContainText('1 free')
  await line.getByRole('link', { name: 'Lot', exact: true }).click()

  await expect(page).toHaveURL(/\/inventory\/items\/[0-9a-f-]+#lot-[0-9a-f-]+$/)
  const bought = page.getByRole('link', { name: 'AC-2001, line 1' })
  await expect(bought).toBeVisible()
  await expect(bought).toHaveAttribute('href', /\/inventory\/invoices\/[0-9a-f-]+#line-[0-9a-f-]+$/)
})

test('the old invoice path redirects, with its id and line', async ({ page }) => {
  await page.goto('/filament/invoices')
  await expect(page).toHaveURL(/\/inventory\/invoices$/)
  const first = page.locator('tr[data-invoice]').first()
  const id = await first.getAttribute('data-invoice')
  await page.goto(`/filament/invoices/${id}#line-x`)
  await expect(page).toHaveURL(new RegExp(`/inventory/invoices/${id}#line-x$`))
  await expect(page.getByRole('heading', { level: 1, name: /^Invoice/ })).toBeVisible()
  await page.goto('/filament/shopping-list')
  await expect(page).toHaveURL(/\/inventory\/shopping-list$/)
})

// #6267 — "Import with the assistant": the start route (mocked) links a session to the draft and
// the assistant panel opens on it; a second visit to the draft shows it running, with Open.
test('an invoice is imported with the assistant, and a second visit shows the import running', async ({ page }) => {
  await addSupplierAndProduct(page, JADE)
  await startDraft(page)

  await page.getByRole('button', { name: 'Import with the assistant' }).click()
  const panel = page.getByRole('complementary', { name: 'Assistant' })
  await expect(panel.getByTestId('active-session-title')).toHaveText('Import invoice acme-receipt.pdf')
  await expect(page.getByText('Import running')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Import with the assistant' })).toHaveCount(0)

  // In-app: a reload would reset the msw worker's data. Away to the Invoices tab and back to the Acme draft.
  await page.getByRole('link', { name: 'Invoices', exact: true }).click()
  // The row links its supplier too (#6869): open the invoice's own link.
  await page.locator('tr[data-invoice]', { hasText: 'Acme' }).getByRole('link').filter({ hasNotText: 'Acme' }).click()
  await expect(page).toHaveURL(/\/inventory\/invoices\/[0-9a-f-]+$/)
  await expect(page.getByText('Import running')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Import with the assistant' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Open', exact: true }).click()
  await expect(panel.getByTestId('active-session-title')).toHaveText('Import invoice acme-receipt.pdf')
})

// #8774 — "Import" runs the built-in invoice-import flow (mocked: `flows.ts` hands the run to
// `purchasing.ts`, which asks to confirm the draft as it stands). Its confirm task is answered on
// the run's page, and the flow confirms the invoice.
test('Import runs the invoice-import flow, and its confirm task confirms the invoice', async ({ page }) => {
  await addSupplierAndProduct(page, JADE)
  await startDraft(page)
  await page.getByRole('button', { name: 'Add line' }).click()
  await typeLine(page, 1, { description: 'Jade White PLA', sku: 'ACME-JADE', packs: '2', unitPrice: '20.00' })
  await expect(page.getByRole('combobox', { name: 'Item, line 1' })).toContainText('Jade White')
  await header(page, { number: 'AC-3001', subtotal: '40.00', shipping: '0', tax: '0', total: '40.00' })
  await expect(page.getByRole('status').filter({ hasText: 'Reconciles with the lines' })).toBeVisible()

  await page.getByRole('button', { name: 'Import', exact: true }).click()
  await expect(page.getByText('The import waits for you')).toBeVisible()
  await expect(page.getByRole('list', { name: "The import's questions" })).toContainText('Confirm invoice AC-3001')
  await expect(page.getByRole('button', { name: 'Import with the assistant' })).toHaveCount(0)

  await answerConfirmOnRunPage(page)

  await expect(page).toHaveURL(/\/inventory\/invoices\/[0-9a-f-]+$/)
  await expect(page.getByText('Confirmed', { exact: true }).first()).toBeVisible()
  await expect(page.getByLabel('Description, line 1')).toHaveCount(0)
  await expect(page.getByRole('table', { name: 'Invoice lines' })).toContainText('Jade White PLA')
})

// #8778 — "Receive by RFID" runs the same flow with the input `receive` (mocked: no box is
// scanned; the confirm task confirms the draft, and the run ends with a tag on the second spool,
// the first spool to label, and one tag with no spool). Its end stays on the confirmed invoice.
test('Receive by RFID confirms the invoice, and its end says the tags bound and links the labels', async ({ page }) => {
  await addSupplierAndProduct(page, JADE)
  await startDraft(page)
  await page.getByRole('button', { name: 'Add line' }).click()
  await typeLine(page, 1, { description: 'Jade White PLA', sku: 'ACME-JADE', packs: '2', unitPrice: '20.00' })
  await expect(page.getByRole('combobox', { name: 'Item, line 1' })).toContainText('Jade White')
  await header(page, { number: 'AC-3002', subtotal: '40.00', shipping: '0', tax: '0', total: '40.00' })
  await expect(page.getByRole('status').filter({ hasText: 'Reconciles with the lines' })).toBeVisible()

  await page.getByRole('button', { name: 'Receive by RFID' }).click()
  await expect(page.getByText('Receive by RFID waits for you')).toBeVisible()
  await expect(page.getByRole('list', { name: "The import's questions" })).toContainText('Confirm invoice AC-3002')
  // While the run is open, neither button shows.
  await expect(page.getByRole('button', { name: 'Receive by RFID' })).toHaveCount(0)

  await answerConfirmOnRunPage(page)

  await expect(page).toHaveURL(/\/inventory\/invoices\/[0-9a-f-]+$/)
  await expect(page.getByText('Confirmed', { exact: true }).first()).toBeVisible()
  const note = page.getByRole('status', { name: 'What Receive by RFID did' })
  // Back on a remounted page the end is the confirmed invoice's stored end, with its date (Ruling T7-8).
  await expect(note).toContainText('Receive by RFID ended on')
  await expect(note).toContainText('1 tag is on its new spool.')
  await expect(note.getByRole('list', { name: 'Tags not on a spool' })).toContainText('its line made no spool for it')
  await expect(note.getByRole('link', { name: 'Print labels' })).toHaveAttribute('href', /^\/filament\/labels\?ids=[0-9a-f-]+$/)
  await expect(page.getByRole('button', { name: 'Receive by RFID' })).toHaveCount(0)
})

test('a total that does not add up cannot be confirmed', async ({ page }) => {
  await addSupplierAndProduct(page, JADE)
  await startDraft(page)

  await page.getByRole('button', { name: 'Add line' }).click()
  await typeLine(page, 1, { description: 'Jade White PLA', sku: 'ACME-JADE', packs: '2', unitPrice: '20.00' })
  await header(page, { number: 'AC-1002', subtotal: '40.00', shipping: '0', tax: '0', total: '45.00' })

  await expect(page.getByText('The total does not match the lines')).toBeVisible()
  await expect(page.getByText('$5.00 apart')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Confirm', exact: true })).toBeDisabled()
})

// #6889 — the file beside the lines: a PDF embedded in a same-origin frame (the page CSP has
// `object-src 'none'`), and a photo that zooms with the buttons, the wheel and a double-click.
test('a PDF invoice is embedded, and a photo zooms and fits again', async ({ page }) => {
  await addSupplierAndProduct(page, JADE)
  await startDraft(page)
  const frame = page.getByTitle(`Invoice PDF, ${pdf.name}`)
  await expect(frame).toBeVisible()
  await expect(frame).toHaveAttribute('src', /\/api\/v1\/inventory\/invoices\/[0-9a-f-]+\/file$/)
  await expect(page.locator('object')).toHaveCount(0)

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64')
  await page.getByLabel('Choose an invoice file').setInputFiles({ name: 'receipt.png', mimeType: 'image/png', buffer: png })
  const photo = page.getByRole('img', { name: 'Photo of the invoice, receipt.png' })
  await expect(photo).toBeVisible()
  const level = page.getByRole('group', { name: 'Zoom' }).getByLabel('Zoom level')
  await expect(level).toHaveText('100%')

  await page.getByRole('button', { name: 'Zoom in' }).click()
  await expect(level).toHaveText('150%')
  const viewport = page.getByTestId('invoice-photo-viewport')
  await viewport.hover()
  await page.mouse.wheel(0, -300)
  await expect.poll(async () => Number((await level.textContent())?.replace('%', ''))).toBeGreaterThan(150)
  await page.getByRole('button', { name: 'Fit to view' }).click()
  await expect(level).toHaveText('100%')
  await viewport.dblclick()
  await expect(level).toHaveText('250%')

  await expect(page.getByRole('link', { name: 'Open', exact: true })).toHaveAttribute('href', /\/file$/)
  await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeEnabled()
})
