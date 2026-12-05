import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import type { Spool } from '../../../api/filament'
import type { InvoiceLine } from '../../../api/purchasing'
import { formatCost } from '../../../lib/decimal'
import { spoolId } from '../../../mocks/features/filament/seed'
import { INVENTORY } from '../../../mocks/features/inventorySeed'
import type { Offer } from '../../../pages/inventory/api'
import { InvoiceLinesTable } from './InvoiceLinesTable'
import { blankLine, bodyOfLines, type LineDraft, type LineItem } from './invoiceLines'

const money = (amount: string) => formatCost(amount, 'USD', 2)

const spool = (id: string, number: number, cost: string | null, line: string | null = null) =>
  ({ id, number, cost_per_kg: cost, invoice_line_id: line, type_id: null, archived_at: null, rgba: null, colour_name: null }) as unknown as Spool

const HOOK: LineItem = { id: INVENTORY.HOOK, name: 'Silver keychain hook', kind_id: 'hardware', tracking: 'lot', uom: 'each', archived_at: null, manufacturer: 'Generic' }
const NOZZLE: LineItem = { id: INVENTORY.NOZZLE, name: 'Hardened steel nozzle 0.4', kind_id: 'nozzle', tracking: 'unit', uom: 'each', archived_at: null, manufacturer: 'Bambu Lab' }
const JADE: LineItem = { id: 'type-jade', name: 'Bambu Lab PLA Basic Jade White', kind_id: 'filament', tracking: 'filament', uom: 'g', archived_at: null, manufacturer: 'Bambu Lab' }
const ITEMS = [HOOK, NOZZLE, JADE]

/** The editable table with its rows held as the page holds them. */
function Editing({ first, spools = [], offers = [], seen }: { first: LineDraft; spools?: Spool[]; offers?: Offer[]; seen?: (rows: LineDraft[]) => void }) {
  const [rows, setRows] = useState([first])
  seen?.(rows)
  return (
    <InvoiceLinesTable
      editable
      rows={rows}
      computed={new Map()}
      errors={{}}
      offers={offers}
      items={ITEMS}
      kinds={[]}
      candidates={new Map()}
      spools={spools}
      money={money}
      onChange={setRows}
      onCommit={() => undefined}
    />
  )
}

const edit = (first: LineDraft, spools?: Spool[], offers?: Offer[], seen?: (rows: LineDraft[]) => void) =>
  render(
    <MemoryRouter>
      <Editing first={first} spools={spools} offers={offers} seen={seen} />
    </MemoryRouter>,
  )

const offer = (id: string, itemId: string, sku: string) => ({ id, item_id: itemId, sku, archived_at: null, supplier_id: 'sup-1', pack_size: '1', pack_uom: 'each' }) as unknown as Offer

describe('the invoice lines table, for every item (#9006 K3)', () => {
  it('a hardware line picks its item and shows billed 100 for 2 packs of 50', async () => {
    const user = userEvent.setup()
    edit({ ...blankLine(), description: 'Keychain hooks', unitPrice: '5.99' })
    await user.click(screen.getByRole('combobox', { name: 'Item, line 1' }))
    await user.type(screen.getByPlaceholderText('Search items'), 'hook')
    await user.click(await screen.findByRole('option', { name: /Silver keychain hook/ }))
    expect(screen.getByRole('combobox', { name: 'Item, line 1' })).toHaveTextContent('Silver keychain hook')
    await user.clear(screen.getByLabelText('Packs, line 1'))
    await user.type(screen.getByLabelText('Packs, line 1'), '2')
    await user.type(screen.getByLabelText('Pack size, line 1'), '50')
    const row = screen.getByRole('row', { name: /Keychain hooks/ })
    expect(row).toHaveTextContent('Billed 100 each')
  })

  it("leaving the SKU takes an offer of the line's own item only, and none on a line that proposes an item", async () => {
    const user = userEvent.setup()
    let rows: LineDraft[] = []
    const offers = [offer('offer-nozzle', NOZZLE.id, 'HS-04'), offer('offer-hook', HOOK.id, 'HOOK-50')]
    const view = edit({ ...blankLine(), description: 'Hooks', unitPrice: '5.99', itemId: HOOK.id }, [], offers, (next) => (rows = next))
    await user.type(screen.getByLabelText('SKU, line 1'), 'HS-04')
    await user.tab()
    expect(rows[0]).toMatchObject({ itemId: HOOK.id, offerId: '' })
    await user.clear(screen.getByLabelText('SKU, line 1'))
    await user.type(screen.getByLabelText('SKU, line 1'), 'HOOK-50')
    await user.tab()
    expect(rows[0]).toMatchObject({ itemId: HOOK.id, offerId: 'offer-hook' })
    view.unmount()

    edit({ ...blankLine(), description: 'New nozzle', unitPrice: '9', proposedItem: { kind: 'nozzle', name: 'New nozzle', manufacturer: '' } } as LineDraft, [], offers, (next) => (rows = next))
    await user.type(screen.getByLabelText('SKU, line 1'), 'HS-04')
    await user.tab()
    expect(rows[0]).toMatchObject({ itemId: '', offerId: '' })
  })

  it('units received 11 for 10 billed shows 1 free', () => {
    edit({ ...blankLine(), description: 'Nozzles', quantity: '10', unitPrice: '19.99', itemId: NOZZLE.id, receivedUnits: '11' })
    const row = screen.getByRole('row', { name: /Nozzles/ })
    expect(row).toHaveTextContent('1 free')
    expect(row).not.toHaveTextContent('short')
  })

  it('units received 9 for 10 billed shows 1 short', () => {
    edit({ ...blankLine(), description: 'Nozzles', quantity: '10', unitPrice: '19.99', itemId: NOZZLE.id, receivedUnits: '9' })
    expect(screen.getByRole('row', { name: /Nozzles/ })).toHaveTextContent('1 short')
  })

  // #8778: owed units are billed and still to come; the short gap leaves them out.
  it('shows owed units on a line and edits them', async () => {
    const user = userEvent.setup()
    let rows: LineDraft[] = []
    edit({ ...blankLine(), description: 'Nozzles', quantity: '5', unitPrice: '19.99', itemId: NOZZLE.id, receivedUnits: '2', owedUnits: '2' }, [], [], (next) => (rows = next))
    const row = screen.getByRole('row', { name: /Nozzles/ })
    expect(row).toHaveTextContent('2 owed')
    expect(row).toHaveTextContent('1 short')
    await user.clear(screen.getByLabelText('Units owed, line 1'))
    await user.type(screen.getByLabelText('Units owed, line 1'), '3')
    expect(row).toHaveTextContent('3 owed')
    expect(row).not.toHaveTextContent('short')
    expect(bodyOfLines(rows)[0]).toMatchObject({ received_units: '2', owed_units: '3' })
  })

  it('a confirmed line shows its owed units', () => {
    const line = {
      id: 'l1',
      invoice_id: 'i1',
      position: 1,
      description: 'PLA white',
      sku: 'A00-W1',
      colour_code: null,
      kind: 'stock',
      quantity: 3,
      pack_size: '1',
      billed_units: '3',
      received_units: '1.000000',
      owed_units: '2.000000',
      free_units: '0',
      short_units: '0',
      unit_price: '20.0000',
      item_id: JADE.id,
      offer_id: 'p1',
      allocated_cost: '60.0000',
      unit_cost: '20.0000',
      line_tax: '0.0000',
      tax_basis: 'none',
      made: [],
      links: [],
    } as unknown as InvoiceLine
    render(
      <MemoryRouter>
        <InvoiceLinesTable editable={false} lines={[line]} supplierId="s1" items={ITEMS} spools={[]} money={money} />
      </MemoryRouter>,
    )
    expect(screen.getByRole('row', { name: /PLA white/ })).toHaveTextContent('2 owed')
  })

  // #9149 (ruling 4): a line adopts at most the units it received, short or free.
  it.each([
    ['8', 'up to 8'],
    ['11', 'up to 11'],
  ])('units received %s for 10 billed offers adoptions %s', async (received, bound) => {
    const user = userEvent.setup()
    edit({ ...blankLine(), description: 'Nozzles', quantity: '10', unitPrice: '19.99', itemId: NOZZLE.id, receivedUnits: received, adoptIds: [INVENTORY.NOZZLE_UNIT] })
    await user.click(screen.getByRole('button', { name: 'Adopts existing stock, line 1' }))
    expect(within(screen.getByRole('dialog')).getByText(new RegExp(`${bound}\\.`))).toBeInTheDocument()
  })

  // #6700 R-6700-5: a filled spool that has its own cost says what the line replaces.
  it('marks an adopted spool that has a cost with the cost per kg the line replaces', () => {
    edit({ ...blankLine(), description: 'PLA white', quantity: '2', unitPrice: '20', itemId: JADE.id, adoptIds: ['a', 'b'] }, [spool('a', 12, '9.0000'), spool('b', 13, null)])
    const line = screen.getByRole('row', { name: /PLA white/ })
    expect(line).toHaveTextContent('Spool #12 replaces $9.00/kg')
    expect(line).not.toHaveTextContent('Spool #13 replaces')
  })

  // R-6700-7: the picker offers a costed spool with no invoice line, and never one on another invoice.
  it('offers a filament line the spools on no invoice line', async () => {
    const user = userEvent.setup()
    edit({ ...blankLine(), description: 'PLA white', quantity: '2', unitPrice: '20', itemId: JADE.id, adoptIds: [spoolId(2)] }, [spool(spoolId(1), 1, null), spool(spoolId(2), 2, '9.0000'), spool(spoolId(3), 3, '8.0000', 'line-x')])
    await user.click(screen.getByRole('button', { name: 'Adopts existing stock, line 1' }))
    const list = await within(screen.getByRole('dialog')).findByRole('group', { name: 'Spools' })
    expect(await within(list).findByRole('checkbox', { name: /S-1\b/ })).toBeInTheDocument()
    expect(within(list).getByRole('checkbox', { name: /S-2\b/ })).toBeChecked()
    expect(within(list).queryByRole('checkbox', { name: /S-3\b/ })).toBeNull()
  })

  it('a confirmed hardware line lists its lot', () => {
    const line = {
      id: 'l1',
      invoice_id: 'i1',
      position: 1,
      description: 'Keychain hooks',
      sku: 'B0HOOK100',
      colour_code: null,
      kind: 'stock',
      quantity: 2,
      pack_size: '50',
      billed_units: '100',
      received_units: null,
      owed_units: '0',
      free_units: '0',
      short_units: '0',
      unit_price: '5.9900',
      item_id: INVENTORY.HOOK,
      offer_id: INVENTORY.HOOK_OFFER,
      allocated_cost: '11.9800',
      unit_cost: '0.1198',
      line_tax: '0.0000',
      tax_basis: 'none',
      made: [{ kind: 'lot', id: 'lot-1', spool_id: null }],
      links: [],
    } as unknown as InvoiceLine
    render(
      <MemoryRouter>
        <InvoiceLinesTable editable={false} lines={[line]} supplierId="s1" items={ITEMS} spools={[]} money={money} />
      </MemoryRouter>,
    )
    const row = screen.getByRole('row', { name: /Keychain hooks/ })
    expect(within(row).getByRole('link', { name: 'Silver keychain hook' })).toHaveAttribute('href', `/inventory/items/${INVENTORY.HOOK}`)
    expect(within(row).getByRole('link', { name: 'Lot' })).toHaveAttribute('href', `/inventory/items/${INVENTORY.HOOK}#lot-lot-1`)
    expect(row).toHaveTextContent('$0.12 each')
    expect(row).toHaveTextContent('2 × 50 = 100')
  })

  it('links a confirmed filament line to its spools, marks a deleted spool and the line a link names (#6869)', () => {
    const line = {
      id: 'l1',
      invoice_id: 'i1',
      position: 1,
      description: 'PLA white',
      sku: 'A00-W1',
      colour_code: null,
      kind: 'stock',
      quantity: 2,
      pack_size: '1',
      billed_units: '2',
      received_units: null,
      owed_units: '0',
      free_units: '0',
      short_units: '0',
      unit_price: '20.0000',
      item_id: JADE.id,
      offer_id: 'p1',
      allocated_cost: '40.0000',
      unit_cost: '20.0000',
      line_tax: '0.0000',
      tax_basis: 'none',
      made: [
        { kind: 'unit', id: 'u1', spool_id: 'a' },
        { kind: 'unit', id: 'u2', spool_id: 'gone' },
      ],
      links: [],
    } as unknown as InvoiceLine
    render(
      <MemoryRouter initialEntries={['/inventory/invoices/i1#line-l1']}>
        <InvoiceLinesTable editable={false} lines={[line]} supplierId="s1" items={ITEMS} spools={[spool('a', 12, null)]} spoolsCurrent money={money} />
      </MemoryRouter>,
    )
    const row = screen.getByRole('row', { name: /PLA white/ })
    expect(row).toHaveAttribute('id', 'line-l1')
    expect(row).toHaveAttribute('aria-current', 'location')
    expect(within(row).getByRole('link', { name: 'Spool #12' })).toHaveAttribute('href', '/filament/spools/a')
    expect(within(row).getByRole('link', { name: 'A00-W1' })).toHaveAttribute('href', '/inventory/suppliers/s1#product-p1')
    expect(within(row).getAllByRole('link').map((one) => one.getAttribute('href'))).not.toContain('/filament/spools/gone')
    expect(row).toHaveTextContent('Spool (deleted)')
  })
})
