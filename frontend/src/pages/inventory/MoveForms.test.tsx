import { screen, waitFor, within } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { resetMockState } from '../../mocks/handlers'
import { INVENTORY, inventoryMock, seedLot, seedUnit } from '../../mocks/features/inventory'
import { SUPPLIER } from '../../mocks/features/purchasingSeed'
import { renderPage } from '../../test/utils'
import { choose } from '../../test/select'
import { ItemPage } from './ItemPage'
import { UnitPage } from './UnitPage'
import { kindsFor } from './moveKinds'
import type { StockMoveKind } from './api'

const bodyOf = (route: string) => inventoryMock.bodies.filter((b) => b.route === route).map((b) => b.body)

function renderItem(id: string) {
  return renderPage(
    <Routes>
      <Route path="/inventory/items/:id" element={<ItemPage />} />
    </Routes>,
    { route: `/inventory/items/${id}` },
  )
}

function renderUnit(id: string) {
  return renderPage(
    <Routes>
      <Route path="/inventory/units/:id" element={<UnitPage />} />
    </Routes>,
    { route: `/inventory/units/${id}` },
  )
}

const lotRows = () => within(screen.getByRole('table', { name: 'Lots' })).getAllByRole('row')

describe('moves of a configured kind (#7925)', () => {
  beforeEach(() => resetMockState())

  it('offers no move out of a lot with nothing on hand (#11297)', async () => {
    seedLot(INVENTORY.HOOK, 0, 10)
    renderItem(INVENTORY.HOOK)
    await waitFor(() => expect(lotRows()).toHaveLength(3))
    expect(await screen.findAllByRole('button', { name: /^Record a move of the lot received on/ })).toHaveLength(1)
  })

  it('returns part of a lot to its supplier, with the kind\'s details', async () => {
    const { user } = renderItem(INVENTORY.HOOK)
    await screen.findByRole('table', { name: 'Lots' })
    await user.click(await screen.findByRole('button', { name: /^Record a move of the lot received on/ }))
    const form = screen.getByRole('form', { name: /^Record a move of the lot received on/ })
    await user.type(within(form).getByLabelText(/^Quantity/), '8')
    await user.type(within(form).getByLabelText('Order or RMA number'), 'RMA-17')
    await choose(user, within(form).getByRole('combobox', { name: 'Outcome' }), 'refund')
    expect(within(form).queryByRole('textbox', { name: 'Supplier' })).toBeNull()
    await choose(user, within(form).getByRole('combobox', { name: 'Supplier' }), 'Amazon')
    await user.click(within(form).getByRole('button', { name: 'Record move' }))
    await waitFor(() => expect(screen.queryByRole('form', { name: /^Record a move/ })).toBeNull())
    expect(bodyOf('lotMove')).toEqual([{ kind: 'returned', qty: '8', details: { reference: 'RMA-17', outcome: 'refund', supplier_id: SUPPLIER.AMAZON } }])
    await waitFor(() => expect(within(lotRows()[1]!).getByText('192')).toBeInTheDocument())
  })

  it('says why a move is refused, in the form', async () => {
    const { user } = renderItem(INVENTORY.HOOK)
    await screen.findByRole('table', { name: 'Lots' })
    await user.click(await screen.findByRole('button', { name: /^Record a move of the lot received on/ }))
    const form = screen.getByRole('form', { name: /^Record a move of the lot received on/ })
    await user.type(within(form).getByLabelText(/^Quantity/), '500')
    await user.click(within(form).getByRole('button', { name: 'Record move' }))
    expect(await within(form).findByRole('alert')).toHaveTextContent(/more than the lot has on hand/)
  })

  it('brings a replacement lot in for the lot it replaces, at that lot\'s cost', async () => {
    const { user } = renderItem(INVENTORY.HOOK)
    await screen.findByRole('table', { name: 'Lots' })
    await user.click(await screen.findByRole('button', { name: 'Bring in' }))
    const form = screen.getByRole('form', { name: 'Bring stock in' })
    await user.type(within(form).getByLabelText('Quantity'), '8')
    await choose(user, within(form).getByRole('combobox', { name: 'Replaces' }), /^The lot received on/)
    expect(within(form).queryByLabelText(/^Cost of one/)).toBeNull()
    await user.click(within(form).getByRole('button', { name: 'Bring in' }))
    await waitFor(() => expect(lotRows()).toHaveLength(3))
    expect(bodyOf('itemMove')).toEqual([{ kind: 'replaced', qty: '8', replaces_lot_id: INVENTORY.HOOK_LOT }])
    const made = inventoryMock.lots.find((lot) => lot.origin === 'move')!
    expect(made.unit_cost).toBe('5.99')
  })

  it('brings one new unit in for each unit it replaces', async () => {
    const gone = seedUnit(INVENTORY.NOZZLE, { serial: 'HS-0009', status: 'returned', cost: '1999' })
    const { user } = renderItem(INVENTORY.NOZZLE)
    await screen.findByRole('table', { name: 'Units' })
    await user.click(await screen.findByRole('button', { name: 'Bring in' }))
    const form = screen.getByRole('form', { name: 'Bring stock in' })
    await user.click(within(form).getByRole('checkbox', { name: /HS-0009/ }))
    expect(within(form).queryByLabelText('Count')).toBeNull()
    await user.type(within(form).getByLabelText('Order or RMA number'), 'RMA-18')
    await user.click(within(form).getByRole('button', { name: 'Bring in' }))
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Bring stock in' })).toBeNull())
    expect(bodyOf('itemMove')).toEqual([{ kind: 'replaced', replaces_unit_ids: [gone.id], details: { reference: 'RMA-18' } }])
    expect(inventoryMock.units.filter((unit) => unit.origin === 'move').map((unit) => unit.cost)).toEqual(['1999'])
  })

  it('takes a unit out of stock by a kind, which gives it the kind\'s status, shown by its stored label (#11281)', async () => {
    const { user } = renderUnit(INVENTORY.NOZZLE_UNIT)
    await screen.findByRole('form', { name: 'Unit details' })
    await user.click(await screen.findByRole('button', { name: 'Record a move' }))
    const form = screen.getByRole('form', { name: /^Record a move of U-/ })
    await user.type(within(form).getByLabelText('Note'), 'Cracked tip')
    await user.click(within(form).getByRole('button', { name: 'Record move' }))
    await waitFor(() => expect(screen.getByTestId('unit-status')).toHaveTextContent(/^Returned to supplier$/))
    expect(bodyOf('unitMove')).toEqual([{ kind: 'returned', note: 'Cracked tip' }])
    expect(screen.queryByRole('button', { name: 'Record a move' })).toBeNull()
  })

  it('offers a kind only for its effect, its tracking and the item kinds it names', () => {
    const kinds = [
      { id: 'returned', effect: 'out', tracking: ['lot', 'unit'], kind_ids: null },
      { id: 'lent', effect: 'out', tracking: ['unit'], kind_ids: ['printer'] },
      { id: 'replaced', effect: 'in', tracking: ['lot', 'unit'], kind_ids: ['part'] },
    ] as StockMoveKind[]
    const nozzle = { kind_path: ['durable', 'part', 'nozzle'] }
    expect(kindsFor(kinds, 'out', 'unit', nozzle).map((k) => k.id)).toEqual(['returned'])
    expect(kindsFor(kinds, 'out', 'unit', { kind_path: ['durable', 'printer'] }).map((k) => k.id)).toEqual(['returned', 'lent'])
    expect(kindsFor(kinds, 'in', 'unit', nozzle).map((k) => k.id)).toEqual(['replaced'])
    expect(kindsFor(kinds, 'in', 'lot', { kind_path: ['consumable', 'hardware'] })).toEqual([])
  })
})
