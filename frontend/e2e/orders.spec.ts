import { expect, test } from '@playwright/test'
import { orderNumberMatcher } from '../src/test/orderNumber'
import { choose } from './select'

// Orders phase 1 (#4249) over the mocks (src/mocks/features/orders/): a customer, an
// order, an item from Customize, a typed price, accept, fulfil, ship, close.

test.describe('orders', () => {
  test.skip(!!process.env.E2E_BASE_URL, 'msw-backed; the real stack is covered by real-backend.spec.ts')

  test('a customer, then an order all the way to closed', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('link', { name: 'Orders' }).click()
    await expect(page.getByRole('heading', { name: 'Orders' })).toBeVisible()
    await expect(page.getByRole('table', { name: 'Orders' })).toBeVisible()

    // A customer of our own.
    await page.goto('/customers')
    await page.getByRole('button', { name: 'New customer' }).click()
    const drawer = page.getByRole('dialog', { name: 'New customer' })
    await drawer.getByLabel('Name').fill('Grace Hopper')
    await drawer.getByRole('button', { name: 'Create customer' }).click()
    await expect(page.getByRole('heading', { name: 'Grace Hopper' })).toBeVisible()

    // The draft order with its item: price it, accept it, fulfil, ship and close.
    await page.goto('/orders')
    await page.getByRole('link', { name: 'ORD-2026-3', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'ORD-2026-3', exact: true })).toBeVisible()
    await page.getByRole('table', { name: 'Line items' }).getByRole('button', { name: 'Name Keychain' }).click()
    const item = page.getByRole('dialog', { name: 'Name Keychain' })
    await item.getByLabel(/Price per unit/).fill('12.50')
    await item.getByRole('button', { name: 'Record and accept' }).click()
    await expect(item.getByText('Accepted')).toBeVisible()
    await item.getByRole('button', { name: 'Close' }).click()
    await page.getByRole('button', { name: 'Accept order' }).click()
    await expect(page.getByTestId('order-totals')).toContainText('25.00')

    await page.getByRole('table', { name: 'Line items' }).getByRole('button', { name: 'Name Keychain' }).click()
    const again = page.getByRole('dialog', { name: 'Name Keychain' })
    await again.getByRole('button', { name: 'Record attempt' }).click()
    await again.getByRole('button', { name: 'Accept attempt 1' }).click()
    await expect(again.getByText('Fulfilled')).toBeVisible()
    await again.getByRole('button', { name: 'Close' }).click()
    await page.getByRole('button', { name: 'Add shipment' }).click()
    await expect(page.getByText('Shipped', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Close order' }).click()
    await expect(page.getByText('Closed', { exact: true })).toBeVisible()
  })

  test('reopens a closed order, and unarchives a customer (#4725)', async ({ page }) => {
    // ORD-2026-1 closed on 2026-10-18 in the mocks: still listed on this pinned day (#6605).
    await page.clock.setFixedTime(new Date('2026-11-01T12:00:00Z'))
    await page.goto('/orders')
    await page.getByRole('link', { name: 'ORD-2026-1', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'ORD-2026-1', exact: true })).toBeVisible()
    await expect(page.getByText('Closed', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Reopen order' }).click()
    await expect(page.getByRole('button', { name: 'Reopen order' })).toBeHidden()
    await expect(page.getByText('Closed', { exact: true })).toBeHidden()

    await page.getByRole('link', { name: 'Bob Builder' }).click()
    await expect(page.getByRole('heading', { name: 'Bob Builder' })).toBeVisible()
    await page.getByRole('button', { name: 'Archive', exact: true }).click()
    await page.getByRole('button', { name: 'Unarchive' }).click()
    await expect(page.getByRole('button', { name: 'Archive', exact: true })).toBeVisible()
    await expect(page.getByText(/^Archived /)).toBeHidden()
  })

  test('prices an item in the items table', async ({ page }) => {
    await page.goto('/orders')
    await page.getByRole('link', { name: 'ORD-2026-3', exact: true }).click()
    const items = page.getByRole('table', { name: 'Line items' })
    const unit = items.getByRole('textbox', { name: 'Unit price for Name Keychain' })
    await unit.fill('12.50')
    await unit.press('Enter')
    await expect(items.getByRole('button', { name: 'Accept unit price' })).toBeDisabled()
    await expect(items.getByText('not accepted')).toHaveCount(0)
    await expect(page.getByTestId('order-totals')).toContainText('25.00')
    await page.getByRole('button', { name: 'Accept order' }).click()
    await expect(unit).toHaveCount(0)
    await expect(items.getByText('$12.50', { exact: true })).toBeVisible()
    // #4955: the accepted price is pinned, and the row says why.
    await expect(items.getByText(/^Locked: the customer accepted this price/)).toBeVisible()
  })

  // #4954 — a custom item, typed in the row under the items: priced and accepted on Enter.
  test('adds a custom item from the row under the items', async ({ page }) => {
    await page.goto('/orders')
    await page.getByRole('link', { name: 'ORD-2026-3', exact: true }).click()
    const items = page.getByRole('table', { name: 'Line items' })
    await page.getByRole('button', { name: 'Add custom item' }).click()
    const title = items.getByRole('textbox', { name: 'Custom item title' })
    await expect(title).toBeFocused()
    await title.fill('Rush fee')
    await items.getByRole('textbox', { name: 'Custom item unit price' }).fill('5')
    await items.getByRole('textbox', { name: 'Custom item unit price' }).press('Enter')
    await expect(items.getByRole('button', { name: 'Rush fee' })).toBeVisible()
    await expect(items.getByRole('img', { name: 'Rush fee is a custom item' })).toBeVisible()
    await expect(title).toHaveValue('')
    await expect(page.getByTestId('order-totals')).toContainText('5.00')
  })

  // #4251: the customer made inside the New order dialog, with the order's due date.
  test('a new order for a customer made in the dialog', async ({ page }) => {
    await page.goto('/orders')
    await page.getByRole('button', { name: 'New order' }).click()
    const dialog = page.getByRole('dialog', { name: 'New order' })
    await choose(page, dialog.getByRole('combobox', { name: 'Customer for the new order' }), 'New customer…')
    await dialog.getByLabel('Customer name').fill('Grace Hopper')
    await dialog.getByLabel('Email').fill('grace@example.com')
    await dialog.getByLabel('Due').fill('2026-12-01')
    await dialog.getByRole('button', { name: 'Create order' }).click()
    await expect(page).toHaveURL(/\/orders\/o-/)
    // The mocks live in the page, so the customer is checked on the order, not after a reload.
    await expect(page.getByRole('link', { name: 'Grace Hopper' })).toBeVisible()
    await expect(page.getByLabel('Due')).toHaveValue('2026-12-01')
  })

  test('adds the generated output to an order from Customize', async ({ page }) => {
    await page.goto('/m/name-keychain')
    const generate = page.getByTestId('generate')
    await expect(generate).toBeEnabled()
    await generate.click()
    await expect(page.getByText(/^Saved /)).toBeVisible()
    await page.getByRole('button', { name: 'More to generate' }).click()
    await page.getByRole('menuitem', { name: /Add to order/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Add to order' })
    await dialog.getByRole('combobox', { name: 'Customer' }).click()
    await page.getByRole('option', { name: 'Ada Lovelace' }).click()
    await expect(dialog.getByRole('combobox', { name: 'Order' })).toContainText(orderNumberMatcher('ORD-2026-3'))
    await dialog.getByRole('button', { name: 'Add to order' }).click()
    await expect(page).toHaveURL(/\/orders\/0e5a3c1e-1111-4222-8333-944455556661$/)
    await expect(page.getByRole('table', { name: 'Line items' }).getByRole('row')).toHaveCount(4)
  })

  // #4250 — a quote from a slice: the print dialog in its quote mode, a price-book
  // filament per slot, and the quote with its lines on the item.
  test('quotes an item from a slice of its output', async ({ page }) => {
    await page.goto('/orders')
    await page.getByRole('link', { name: 'ORD-2026-3', exact: true }).click()
    await page.getByRole('table', { name: 'Line items' }).getByRole('button', { name: 'Name Keychain' }).click()
    const item = page.getByRole('dialog', { name: 'Name Keychain' })
    await item.getByTestId('quote-from-slice').click()
    const dialog = page.getByRole('dialog', { name: 'Quote from a slice' })
    const slots = dialog.getByRole('group', { name: /^Price for slot/ })
    await expect(slots.first()).toBeVisible()
    const count = await slots.count()
    // Each slot is priced with its spool's price-book filament unless unticked; unticked, a
    // modal picks the filament.
    for (let index = 0; index < count; index++) {
      await slots.nth(index).getByRole('checkbox', { name: 'Price with this spool' }).click()
      const picker = page.getByRole('dialog', { name: /^Price slot \d+ with$/ })
      await picker.getByRole('option', { name: index % 2 === 0 ? /^Bambu PLA/ : /^Bambu PETG/ }).click()
      await expect(picker).toBeHidden()
    }
    await expect(dialog.getByRole('button', { name: 'Print' })).toHaveCount(0)
    await dialog.getByTestId('run-quote').click()
    await expect(dialog).toBeHidden()
    await expect(item.getByText(/^From a slice ·/)).toBeVisible()
    const lines = item.getByRole('list', { name: 'Quote lines' })
    await expect(lines.getByRole('listitem')).toHaveCount(count)
    await expect(lines).toContainText('Filament')
  })

  // The item drawer is a modal Sheet, whose scroll lock cancels every wheel outside it:
  // the dialog it opens is portalled beside it, and its body must still scroll.
  test('the quote dialog opened from the item drawer scrolls with the wheel', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 600 })
    await page.goto('/orders')
    await page.getByRole('link', { name: 'ORD-2026-3', exact: true }).click()
    await page.getByRole('table', { name: 'Line items' }).getByRole('button', { name: 'Name Keychain' }).click()
    await page.getByRole('dialog', { name: 'Name Keychain' }).getByTestId('quote-from-slice').click()
    const dialog = page.getByRole('dialog', { name: 'Quote from a slice' })
    await expect(dialog.getByRole('group', { name: /^Price for slot/ }).first()).toBeVisible()
    const body = dialog.getByTestId('print-body')
    await expect.poll(() => body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
    const box = (await body.boundingBox())!
    await page.mouse.move(box.x + 10, box.y + 50)
    await page.mouse.wheel(0, 300)
    await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  })

  // #4693 — a link to a line item opens the order with that item marked and open, and
  // opening a row puts it in the URL.
  test('opens a line item from a link to it', async ({ page }) => {
    await page.goto('/orders/0e5a3c1e-1111-4222-8333-944455556661?item=7b1c2d3e-4f50-4617-8829-aabbccddee01')
    await expect(page.getByRole('dialog', { name: 'Name Keychain' })).toBeVisible()
    await expect(page.locator('#item-7b1c2d3e-4f50-4617-8829-aabbccddee01')).toHaveAttribute('aria-current', 'true')
    await page.getByRole('dialog', { name: 'Name Keychain' }).getByRole('button', { name: 'Close' }).click()
    await expect(page).toHaveURL(/\/orders\/0e5a3c1e-1111-4222-8333-944455556661$/)
    await page.getByRole('table', { name: 'Line items' }).getByRole('button', { name: 'Name Keychain' }).click()
    await expect(page).toHaveURL(/\?item=7b1c2d3e-4f50-4617-8829-aabbccddee01$/)
  })

  test('estimates an output from Add to order', async ({ page }) => {
    await page.goto('/m/name-keychain')
    const generate = page.getByTestId('generate')
    await expect(generate).toBeEnabled()
    await generate.click()
    await expect(page.getByText(/^Saved /)).toBeVisible()
    await page.getByRole('button', { name: 'More to generate' }).click()
    await page.getByRole('menuitem', { name: /Add to order/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Add to order' })
    await choose(page, dialog.getByRole('combobox', { name: 'Estimate with' }), /Sunflower Yellow/)
    await expect(dialog.getByTestId('order-estimate')).toContainText(/An estimate: about [\d.]+ g/)
  })

  // #4251 — "Add product" on the order page (its dialog is "Add item"): an output of a template, then a template's
  // current version with its defaults, without leaving the order.
  test('adds items from the order page', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/orders')
    await page.getByRole('link', { name: 'ORD-2026-3', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'ORD-2026-3', exact: true })).toBeVisible()
    const rows = page.getByRole('table', { name: 'Line items' }).getByRole('row')
    await expect(rows).toHaveCount(3)

    await page.getByRole('button', { name: 'Add product' }).click()
    let dialog = page.getByRole('dialog', { name: 'Add item' })
    await dialog.getByLabel('Template').fill('keychain')
    await dialog.getByRole('button', { name: /Name Keychain/ }).click()
    await dialog.getByRole('radio', { name: 'Nova' }).click()
    await dialog.getByLabel('Quantity').fill('2')
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390)
    await dialog.getByRole('button', { name: 'Add item' }).click()
    await expect(dialog).toBeHidden()
    await expect(rows).toHaveCount(4)

    await page.getByRole('button', { name: 'Add product' }).click()
    dialog = page.getByRole('dialog', { name: 'Add item' })
    await dialog.getByLabel('Template').fill('maze')
    await dialog.getByRole('button', { name: /Ball Maze/ }).click()
    await expect(dialog.getByRole('radio', { name: 'Current version, default settings' })).toBeChecked()
    await dialog.getByRole('button', { name: 'Add item' }).click()
    await expect(dialog).toBeHidden()
    await expect(rows).toHaveCount(5)
    await expect(page.getByRole('table', { name: 'Line items' }).getByRole('button', { name: 'Ball Maze' })).toBeVisible()
  })

  // #10958 — in a short window the Add item dialog's body scrolls, and its actions, the
  // confirm warning on an accepted order included, stay on screen.
  test('the Add item dialog keeps its actions on screen in a short window', async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 500 })
    await page.goto('/orders')
    await page.getByRole('link', { name: 'ORD-2026-2', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'ORD-2026-2', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Add product' }).click()
    const dialog = page.getByRole('dialog', { name: 'Add item' })
    await dialog.getByRole('button', { name: 'Past prints' }).click()
    await dialog.getByTestId('past-9103').click()
    const body = dialog.getByTestId('add-item-body')
    await expect.poll(() => body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
    const add = dialog.getByRole('button', { name: 'Add item' })
    await expect(add).toBeInViewport()

    await add.click()
    await expect(dialog.getByRole('alert', { name: 'Confirm the change' })).toBeInViewport()
    await expect(dialog.getByRole('button', { name: 'Change the accepted order' })).toBeInViewport()
    await expect.poll(() => body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
  })

  // #5280 — a design request goes through a revision the customer accepts, then a quote,
  // to approved (design first).
  test('a design request through a revision to approved (#5280)', async ({ page }) => {
    await page.goto('/orders')
    await page.getByRole('link', { name: 'ORD-2026-3', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'ORD-2026-3', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Add product' }).click()
    const add = page.getByRole('dialog', { name: 'Add item' })
    await add.getByRole('button', { name: 'Design request' }).click()
    await add.getByLabel('Title').fill('A dragon')
    await add.getByLabel('What the customer asked for').fill('Green, about 10 cm')
    await add.getByRole('button', { name: 'Add item' }).click()
    await expect(add).toBeHidden()

    await page.getByRole('table', { name: 'Line items' }).getByRole('button', { name: 'A dragon' }).click()
    const item = page.getByRole('dialog', { name: 'A dragon' })
    const status = (text: RegExp) => item.getByText(text).first()
    await expect(item.getByRole('combobox', { name: 'Approval' })).toHaveText('Design first')

    // Revision 1 is a model's design, with a render.
    await item.getByRole('button', { name: 'New revision' }).click()
    await item.getByRole('button', { name: 'Change the design…' }).click()
    const picker = page.getByRole('dialog', { name: 'New revision' })
    await picker.getByLabel('Template').fill('keychain')
    await picker.getByRole('button', { name: /Name Keychain/ }).click()
    await picker.getByLabel('Note').fill('Closest thing in the catalogue')
    await picker.getByRole('button', { name: 'Add revision' }).click()
    await expect(picker).toBeHidden()
    const revision = item.getByTestId('revision')
    await expect(revision).toHaveAttribute('data-number', '1')
    await revision.getByLabel('Add render or photo').setInputFiles({
      name: 'render.png',
      mimeType: 'image/png',
      buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
    })
    await expect(revision.getByRole('listitem', { name: 'render.png' })).toBeVisible()
    await revision.getByRole('button', { name: 'Send to customer' }).click()
    await expect(revision.getByText(/^Sent /)).toBeVisible()

    await revision.getByRole('button', { name: 'Record answer' }).click()
    await revision.getByRole('button', { name: "Record the customer's answer" }).click()
    await expect(revision.getByTestId('revision-answer')).toHaveText('Accepted')

    // Quote by hand and accept it: the item is approved.
    await item.getByLabel(/Price per unit/).fill('30.00')
    await item.getByRole('button', { name: 'Record and accept' }).click()
    await expect(status(/^Approved$/)).toBeVisible()
  })

  // #4955 step 5, spec 2026-11-07 §4.2 — the items card end to end: add an item, edit it in
  // place, fulfil from the bulk bar's one dialog, and unfulfil from the row's ⋯ menu.
  test('the items card: add, edit in place, fulfil and unfulfil', async ({ page }) => {
    await page.goto('/orders')
    await page.getByRole('link', { name: 'ORD-2026-3', exact: true }).click()
    const card = page.getByRole('region', { name: 'Items' })
    const items = card.getByRole('table', { name: 'Line items' })
    await card.getByRole('button', { name: 'Add custom item' }).click()
    await items.getByRole('textbox', { name: 'Custom item title' }).fill('Rush fee')
    await items.getByRole('textbox', { name: 'Custom item unit price' }).fill('5')
    await items.getByRole('textbox', { name: 'Custom item unit price' }).press('Enter')
    await expect(items.getByRole('button', { name: 'Rush fee', exact: true })).toBeVisible()

    // Quantity: typed, Enter saves; the line total follows.
    const quantity = items.getByRole('textbox', { name: 'Quantity for Rush fee' })
    await quantity.fill('3')
    await quantity.press('Enter')
    await expect(page.getByTestId('order-totals')).toContainText('15.00')
    // Title: Escape keeps it, Enter saves the new one.
    // The row by its quantity box: while the title is typed, the title's button is gone.
    const row = items.getByRole('row').filter({ has: page.getByRole('textbox', { name: 'Quantity for Rush fee' }) })
    const title = items.getByRole('textbox', { name: 'Title for Rush fee' })
    await row.getByRole('button', { name: 'Edit title' }).click()
    await title.fill('Ignored')
    await title.press('Escape')
    await expect(items.getByRole('button', { name: 'Rush fee', exact: true })).toBeVisible()
    await row.getByRole('button', { name: 'Edit title' }).click()
    await title.fill('Rush fee, 24 hours')
    await title.press('Enter')
    await expect(items.getByRole('button', { name: 'Rush fee, 24 hours' })).toBeVisible()

    // An accepted order: fulfil from the bulk bar, then unfulfil from the row's menu.
    await page.goto('/orders')
    await page.getByRole('link', { name: 'ORD-2026-2', exact: true }).click()
    const accepted = page.getByRole('region', { name: 'Items' })
    const keychain = accepted.getByRole('row').filter({ has: page.getByRole('button', { name: 'Name Keychain', exact: true }) })
    await keychain.getByRole('checkbox', { name: 'Select Name Keychain' }).click()
    await accepted.getByTestId('bulk-actions').getByRole('button', { name: 'Fulfil…' }).click()
    const dialog = page.getByRole('dialog', { name: 'Fulfil items' })
    await expect(dialog.getByRole('textbox', { name: 'Quantity made of Name Keychain' })).toHaveValue('2')
    await dialog.getByRole('button', { name: 'Fulfil' }).click()
    await expect(dialog).toBeHidden()
    await expect(keychain.getByText('Fulfilled')).toBeVisible()
    await keychain.getByRole('button', { name: 'Row actions' }).click()
    await page.getByRole('menuitem', { name: 'Unfulfil…' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Unfulfil' }).click()
    await expect(keychain.getByText('Approved')).toBeVisible()
  })

  // #6334: the views, the closed orders hidden after N days, and the URL that keeps them.
  test('a view, closed orders hidden after 30 days, and All again', async ({ page }) => {
    // ORD-2026-1 closed on 2026-10-18 in the mocks: past 30 days on this pinned day.
    await page.clock.setFixedTime(new Date('2026-12-01T12:00:00Z'))
    await page.goto('/orders')
    const table = page.getByRole('table', { name: 'Orders' })
    await expect(table.getByRole('link', { name: 'ORD-2026-3', exact: true })).toBeVisible()
    await expect(table.getByRole('link', { name: 'ORD-2026-1', exact: true })).toHaveCount(0)
    await expect(page.getByTestId('orders-hidden-note')).toContainText('are hidden.')

    await page.getByRole('navigation', { name: 'Order views' }).getByRole('button', { name: 'Ready to ship' }).click()
    await expect(page).toHaveURL(/\/orders\?status=ready$/)
    await expect(page.getByText('No orders match.')).toBeVisible()
    // A reload keeps the view.
    await page.reload()
    await expect(page.getByRole('button', { name: 'Ready to ship' })).toHaveAttribute('aria-pressed', 'true')

    await page.getByRole('button', { name: 'Show all' }).click()
    await expect(page).toHaveURL(/\/orders$/)
    await page.getByRole('button', { name: 'Show them' }).click()
    await expect(page).toHaveURL(/\/orders\?old=1$/)
    await expect(table.getByRole('link', { name: 'ORD-2026-1', exact: true })).toBeVisible()
  })

  // #9487: the list's filters are keys of the query box; the made date is the time range.
  test('the query box filters by key, and the time range by the made date', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-10-25T12:00:00Z'))
    await page.goto('/orders?status=draft&customer=c1a00000-0000-4000-8000-000000000001')
    const search = page.getByRole('combobox', { name: 'Search orders' })
    // An old link reads as box text.
    await expect(search).toHaveValue('status:draft customer:c1a00000-0000-4000-8000-000000000001')
    await search.fill('')
    await expect(page).toHaveURL(/\/orders$/)
    await search.pressSequentially('customer:')
    await page.getByRole('option', { name: /^Bob Builder/ }).click()
    await expect(page).toHaveURL(/\/orders\?customer=c1a00000-0000-4000-8000-000000000002$/)
    await search.pressSequentially('is:')
    await page.getByRole('option', { name: /^Own model/ }).click()
    await expect(page).toHaveURL(/customer=c1a00000-0000-4000-8000-000000000002&own_model=1$/)
    const table = page.getByRole('table', { name: 'Orders' })
    await expect(table.getByRole('row')).toHaveCount(2)

    await page.getByRole('button', { name: 'Any time' }).click()
    await page.getByRole('button', { name: 'Last 5 minutes' }).click()
    await expect(page).toHaveURL(/&from=now-5m&to=now/)
    await expect(page.getByText('No orders match.')).toBeVisible()
    await expect(search).toHaveValue('customer:c1a00000-0000-4000-8000-000000000002 is:own_model ')
  })

  // #6334: a cancelled line leaves the live ones and waits, closed, in a group of its own.
  test("the items table's cancelled group", async ({ page }) => {
    await page.goto('/orders')
    await page.getByRole('link', { name: 'ORD-2026-3', exact: true }).click()
    const card = page.getByRole('region', { name: 'Items' })
    const items = card.getByRole('table', { name: 'Line items' })
    await card.getByRole('button', { name: 'Add custom item' }).click()
    await items.getByRole('textbox', { name: 'Custom item title' }).fill('Unicorn pencil cup holder, pink multicolour, a very long title')
    await items.getByRole('textbox', { name: 'Custom item unit price' }).fill('6')
    await items.getByRole('textbox', { name: 'Custom item unit price' }).press('Enter')
    const line = items.getByRole('row').filter({ has: page.getByRole('textbox', { name: /^Quantity for Unicorn/ }) })
    await line.getByRole('button', { name: 'Row actions' }).click()
    await page.getByRole('menuitem', { name: 'Cancel item' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel item' }).click()

    const group = items.getByTestId('row-group-cancelled')
    await expect(group).toContainText('1 cancelled line, not counted in the total ($6.00)')
    await expect(items.getByRole('button', { name: /^Unicorn pencil cup holder/ })).toHaveCount(0)
    await group.getByRole('button').click()
    await expect(items.getByRole('button', { name: /^Unicorn pencil cup holder/ })).toBeVisible()
    // The open group is remembered in this browser: away and back in the app (a reload
    // would start the mocks over, and the cancelled line with them).
    await page.getByRole('link', { name: 'Orders', exact: true }).first().click()
    await page.getByRole('link', { name: 'ORD-2026-3', exact: true }).click()
    await expect(items.getByTestId('row-group-cancelled').getByRole('button')).toHaveAttribute('aria-expanded', 'true')
  })

  test('on a phone the orders page fits', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/orders')
    await expect(page.getByRole('heading', { name: 'Orders' })).toBeVisible()
    expect(await page.evaluate('document.documentElement.scrollWidth')).toBeLessThanOrEqual(390)
  })
})
