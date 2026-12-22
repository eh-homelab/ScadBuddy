import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { resetMockState } from '../../mocks/handlers'
import { INVENTORY, inventoryMock } from '../../mocks/features/inventory'
import { L } from '../../mocks/features/filament/seed'
import { renderPage } from '../../test/utils'
import { choose } from '../../test/select'
import { confirmInvoice, createInvoice } from '../../api/purchasing'
import { SUPPLIER } from '../../mocks/features/purchasingSeed'
import { filamentLinks } from '../../lib/filamentLinks'
import { UnitPage } from './UnitPage'
import { dayStart, dayText } from './format'

const PRINTER = '00000000-0000-4000-8000-000000000001'

function render(id: string) {
  return renderPage(
    <Routes>
      <Route path="/inventory/units/:id" element={<UnitPage />} />
    </Routes>,
    { route: `/inventory/units/${id}` },
  )
}

/** The unit's page, past "Loading the unit…", whose heading is a level-one heading too. */
const loaded = () => screen.findByRole('form', { name: 'Unit details' })

describe('UnitPage (#7067)', () => {
  beforeEach(() => resetMockState())

  it('names the unit by its item and serial, with its cost and a link back to the item', async () => {
    render(INVENTORY.NOZZLE_UNIT)
    expect(await screen.findByRole('heading', { level: 1, name: 'Hardened steel nozzle 0.4 HS-0001' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Hardened steel nozzle 0.4' })).toHaveAttribute('href', `/inventory/items/${INVENTORY.NOZZLE}`)
    expect(screen.getByText('$19.99')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Files, links and properties' })).toBeInTheDocument()
  })

  it('shows the unit\'s code and links its label (#8419)', async () => {
    render(INVENTORY.NOZZLE_UNIT)
    await loaded()
    const unit = inventoryMock.units.find((one) => one.id === INVENTORY.NOZZLE_UNIT)!
    expect(screen.getByTitle("The unit's code")).toHaveTextContent(unit.code)
    expect(screen.getByRole('link', { name: 'Print label' })).toHaveAttribute('href', filamentLinks.unitLabel(INVENTORY.NOZZLE_UNIT))
  })

  it('says the invoice line a unit was bought on, with its unit cost (#9006 K3)', async () => {
    const made = await createInvoice({
      supplier_id: SUPPLIER.BAMBU,
      number: 'NZ-1',
      invoice_date: '2026-11-16',
      currency: 'USD',
      subtotal: '19.99',
      total: '19.99',
      lines: [{ description: 'Nozzle', quantity: 1, unit_price: '19.99', item_id: INVENTORY.NOZZLE }],
    })
    const line = (await confirmInvoice(made.id)).lines[0]!
    render(line.made[0]!.id)
    const bought = await screen.findByRole('link', { name: 'NZ-1, line 1' })
    expect(bought).toHaveAttribute('href', `/inventory/invoices/${made.id}#line-${line.id}`)
    expect(bought.closest('dd')).toHaveTextContent('on 2026-11-16, $19.99 each')
  })

  it('changes its status with a note', async () => {
    const { user } = render(INVENTORY.NOZZLE_UNIT)
    await loaded()
    await choose(user, screen.getByRole('combobox', { name: 'New status' }), 'Retired')
    await user.type(screen.getByLabelText('Note'), 'worn out')
    await user.click(screen.getByRole('button', { name: 'Change status' }))
    await waitFor(() => expect(screen.getByTestId('unit-status')).toHaveTextContent('Retired'))
    expect(inventoryMock.bodies.filter((b) => b.route === 'unitStatus').map((b) => b.body)).toEqual([{ status: 'retired', note: 'worn out' }])
  })

  it('asks for a status when the unit has ended, as ended is not one a person picks (#8256)', async () => {
    inventoryMock.units.find((u) => u.id === INVENTORY.NOZZLE_UNIT)!.status = 'ended'
    render(INVENTORY.NOZZLE_UNIT)
    await loaded()
    expect(screen.getByRole('combobox', { name: 'New status' })).toHaveTextContent('Pick a status')
    expect(screen.getByRole('button', { name: 'Change status' })).toBeDisabled()
  })

  it('says when there is no such unit', async () => {
    render('ab710000-0000-4000-8000-0000000000ff')
    expect(await screen.findByRole('alert')).toHaveTextContent('No such unit')
  })

  it('edits its name, serial and place after it was received (R-P2-38)', async () => {
    const { user } = render(INVENTORY.NOZZLE_UNIT)
    await loaded()
    const form = screen.getByRole('form', { name: 'Unit details' })
    await user.type(within(form).getByLabelText('Name'), 'Left nozzle')
    const serial = within(form).getByLabelText('Serial')
    await user.clear(serial)
    await user.type(serial, 'HS-0009')
    await choose(user, within(form).getByRole('combobox', { name: 'Place' }), 'Workshop / Shelf A')
    await user.click(within(form).getByRole('button', { name: 'Save unit' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Hardened steel nozzle 0.4 HS-0009' })).toBeInTheDocument()
    expect(inventoryMock.bodies.filter((b) => b.route === 'patchUnit').map((b) => b.body)).toEqual([{ name: 'Left nozzle', serial: 'HS-0009', location_id: L.SHELF_A }])
    expect(screen.getByRole('link', { name: 'Workshop / Shelf A' })).toHaveAttribute('href', `/filament/locations/${L.SHELF_A}`)
  })

  it('moves its received date, and sends none when the day is unchanged (#7915)', async () => {
    const { user } = render(INVENTORY.NOZZLE_UNIT)
    await loaded()
    const form = screen.getByRole('form', { name: 'Unit details' })
    await user.click(within(form).getByRole('button', { name: 'Save unit' }))
    await waitFor(() => expect(inventoryMock.bodies.filter((b) => b.route === 'patchUnit')).toHaveLength(1))
    expect(inventoryMock.bodies.find((b) => b.route === 'patchUnit')?.body).not.toHaveProperty('received_at')
    fireEvent.change(within(form).getByLabelText('Received on'), { target: { value: '2026-09-28' } })
    await user.click(within(form).getByRole('button', { name: 'Save unit' }))
    const at = dayStart('2026-09-28')!
    await waitFor(() => expect(inventoryMock.bodies.filter((b) => b.route === 'patchUnit')).toHaveLength(2))
    expect(inventoryMock.bodies.filter((b) => b.route === 'patchUnit')[1]?.body).toMatchObject({ received_at: at })
    expect(await screen.findByText(dayText(at))).toBeInTheDocument()
    expect(inventoryMock.moves.find((m) => m.unit_id === INVENTORY.NOZZLE_UNIT && m.kind === 'receive')?.at).toBe(at)
  })

  it('shows no Printer field on a unit that is not a printer (#10937)', async () => {
    render(INVENTORY.NOZZLE_UNIT)
    await loaded()
    expect(within(screen.getByRole('form', { name: 'Unit details' })).queryByRole('combobox', { name: 'Printer' })).toBeNull()
    expect(screen.queryByTestId('unit-printer')).toBeNull()
  })

  it('sets and clears the printer a unit is, and sends it only when it changed (#10937)', async () => {
    inventoryMock.units.find((u) => u.id === INVENTORY.NOZZLE_UNIT)!.printer_id = PRINTER
    const { user } = render(INVENTORY.NOZZLE_UNIT)
    expect(await screen.findByRole('link', { name: '3DP-31B-598' })).toHaveAttribute('href', `/printers/${PRINTER}`)
    const form = screen.getByRole('form', { name: 'Unit details' })
    await user.click(within(form).getByRole('button', { name: 'Save unit' }))
    await waitFor(() => expect(inventoryMock.bodies.filter((b) => b.route === 'patchUnit')).toHaveLength(1))
    expect(inventoryMock.bodies.find((b) => b.route === 'patchUnit')?.body).not.toHaveProperty('printer_id')
    await choose(user, within(form).getByRole('combobox', { name: 'Printer' }), 'None')
    await user.click(within(form).getByRole('button', { name: 'Save unit' }))
    await waitFor(() => expect(inventoryMock.bodies.filter((b) => b.route === 'patchUnit')).toHaveLength(2))
    expect(inventoryMock.bodies.filter((b) => b.route === 'patchUnit')[1]?.body).toMatchObject({ printer_id: null })
    // A nozzle is not a printer, so once cleared it shows no Printer field.
    await waitFor(() => expect(screen.queryByTestId('unit-printer')).toBeNull())
  })

  it('links a unit of a printer kind to a registry printer (#10937)', async () => {
    inventoryMock.items.find((i) => i.id === INVENTORY.NOZZLE)!.kind_id = 'printer'
    const { user } = render(INVENTORY.NOZZLE_UNIT)
    expect(await screen.findByTestId('unit-printer')).toHaveTextContent('none')
    const form = screen.getByRole('form', { name: 'Unit details' })
    await choose(user, within(form).getByRole('combobox', { name: 'Printer' }), '3DP-31B-598')
    await user.click(within(form).getByRole('button', { name: 'Save unit' }))
    await waitFor(() => expect(inventoryMock.bodies.filter((b) => b.route === 'patchUnit')).toHaveLength(1))
    expect(inventoryMock.bodies.find((b) => b.route === 'patchUnit')?.body).toMatchObject({ printer_id: PRINTER })
    expect(await screen.findByRole('link', { name: '3DP-31B-598' })).toHaveAttribute('href', `/printers/${PRINTER}`)
  })
})
