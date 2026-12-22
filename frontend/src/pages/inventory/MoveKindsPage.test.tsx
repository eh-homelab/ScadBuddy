import { screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { resetMockState } from '../../mocks/handlers'
import { inventoryMock } from '../../mocks/features/inventory'
import { renderPage } from '../../test/utils'
import { choose, optionsOf } from '../../test/select'
import { MoveKindsPage } from './MoveKindsPage'
import { idFrom } from './moveKinds'

const bodyOf = (route: string) => inventoryMock.bodies.filter((b) => b.route === route).map((b) => b.body)
const kindList = () => screen.findByRole('list', { name: 'Kinds of move' })
const row = (list: HTMLElement, label: string) => within(list).getByText(label, { selector: 'span.font-medium' }).closest('li') as HTMLElement

describe('MoveKindsPage (#7925)', () => {
  beforeEach(() => resetMockState())

  it('lists the kinds people record, and names the ones ScadBuddy writes', async () => {
    renderPage(<MoveKindsPage />)
    const list = await kindList()
    expect(row(list, 'Returned to supplier')).toHaveTextContent('Takes stock out')
    expect(row(list, 'Returned to supplier')).toHaveTextContent('a unit becomes Returned to supplier')
    expect(row(list, 'Replacement received')).toHaveTextContent('Brings stock in')
    expect(within(list).queryByText('Received')).toBeNull()
    expect(screen.getByText(/ScadBuddy writes these itself: Received, Used/)).toBeInTheDocument()
  })

  it('adds an out kind for units with a new status, for one item kind, with a detail', async () => {
    const { user } = renderPage(<MoveKindsPage />)
    await kindList()
    await user.click(screen.getByRole('button', { name: 'Add kind of move' }))
    const form = screen.getByRole('form', { name: 'Add a kind of move' })
    await user.type(within(form).getByLabelText('Name'), 'Lent out')
    expect(within(form).getByText('Its id is lent_out. It does not change.')).toBeInTheDocument()
    await user.click(within(form).getByRole('checkbox', { name: 'Lots' }))
    await user.click(within(form).getByRole('checkbox', { name: 'Tool' }))
    await user.click(within(form).getByRole('button', { name: /Add key|Add a key/ }))
    await user.type(within(form).getAllByRole('textbox', { name: /Key/ }).at(-1)!, 'borrower')
    await user.click(within(form).getByRole('button', { name: 'Add kind of move' }))
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Add a kind of move' })).toBeNull())
    expect(bodyOf('createMoveKind')).toEqual([
      {
        id: 'lent_out',
        effect: 'out',
        label: 'Lent out',
        tracking: ['unit'],
        kind_ids: ['tool'],
        fields: { type: 'object', properties: { borrower: { type: 'string' } } },
        unit_status: 'lent_out',
        unit_status_label: 'Lent out',
      },
    ])
    expect(row(await kindList(), 'Lent out')).toHaveTextContent('a unit becomes Lent out')
  })

  it('adds a kind named like a status that exists with that status, and sends no label for it', async () => {
    const { user } = renderPage(<MoveKindsPage />)
    await kindList()
    await user.click(screen.getByRole('button', { name: 'Add kind of move' }))
    const form = screen.getByRole('form', { name: 'Add a kind of move' })
    await user.type(within(form).getByLabelText('Name'), 'Sold')
    expect(within(form).getByText('A unit becomes the status Sold, which exists.')).toBeInTheDocument()
    await user.click(within(form).getByRole('button', { name: 'Add kind of move' }))
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Add a kind of move' })).toBeNull())
    const [sent] = bodyOf('createMoveKind') as Record<string, unknown>[]
    expect(sent).toMatchObject({ id: 'sold', unit_status: 'sold' })
    expect(sent).not.toHaveProperty('unit_status_label')
    expect(row(await kindList(), 'Sold')).toHaveTextContent('a unit becomes Sold')
  })

  it('refuses a typed status of a unit in stock, and sends nothing', async () => {
    const { user } = renderPage(<MoveKindsPage />)
    await kindList()
    await user.click(screen.getByRole('button', { name: 'Add kind of move' }))
    const form = screen.getByRole('form', { name: 'Add a kind of move' })
    await user.type(within(form).getByLabelText('Name'), 'Back on the shelf')
    await user.type(within(form).getByLabelText('New status'), 'In stock')
    expect(within(form).queryByText(/which exists/)).toBeNull()
    await user.click(within(form).getByRole('button', { name: 'Add kind of move' }))
    expect(await within(form).findByText('A unit that leaves stock is not in stock or in service. Name another status.')).toBeInTheDocument()
    expect(bodyOf('createMoveKind')).toEqual([])
  })

  it('edits a kind without its effect, and gives it a status it already has', async () => {
    const { user } = renderPage(<MoveKindsPage />)
    await kindList()
    await user.click(screen.getByRole('button', { name: 'Edit Returned to supplier' }))
    const form = screen.getByRole('form', { name: 'Edit Returned to supplier' })
    expect(within(form).queryByRole('combobox', { name: 'It' })).toBeNull()
    const becomes = within(form).getByRole('combobox', { name: 'A unit becomes' })
    // Core refuses a status that keeps a unit in stock as an out kind's.
    const offered = await optionsOf(user, becomes)
    expect(offered).toContain('Scrapped')
    expect(offered).not.toContain('In stock')
    expect(offered).not.toContain('In service')
    await choose(user, becomes, 'Scrapped')
    await user.click(within(form).getByRole('button', { name: 'Save kind of move' }))
    await waitFor(() => expect(bodyOf('patchMoveKind')).toHaveLength(1))
    const sent = bodyOf('patchMoveKind')[0] as Record<string, unknown>
    expect(sent).not.toHaveProperty('effect')
    expect(sent).toMatchObject({ label: 'Returned to supplier', unit_status: 'scrapped' })
    expect(sent).not.toHaveProperty('unit_status_label')
  })

  it('shows an archived item kind the kind names, so it can be unticked (#11297)', async () => {
    inventoryMock.moveKinds.find((kind) => kind.id === 'returned')!.kind_ids = ['nozzle', 'hotend']
    inventoryMock.kinds.find((kind) => kind.id === 'nozzle')!.archived_at = '2026-12-01T00:00:00Z'
    inventoryMock.kinds.find((kind) => kind.id === 'belt')!.archived_at = '2026-12-01T00:00:00Z'
    const { user } = renderPage(<MoveKindsPage />)
    await kindList()
    await user.click(screen.getByRole('button', { name: 'Edit Returned to supplier' }))
    const form = screen.getByRole('form', { name: 'Edit Returned to supplier' })
    const archived = await within(form).findByRole('checkbox', { name: 'Nozzle (archived)' })
    expect(archived).toBeChecked()
    // An archived kind the kind does not name is not offered.
    expect(within(form).queryByRole('checkbox', { name: /^Belt/ })).toBeNull()
    await user.click(archived)
    await user.click(within(form).getByRole('button', { name: 'Save kind of move' }))
    await waitFor(() => expect(bodyOf('patchMoveKind')).toHaveLength(1))
    expect(bodyOf('patchMoveKind')[0]).toMatchObject({ kind_ids: ['hotend'] })
  })

  it('archives a kind, hides it, and restores it from the archived list', async () => {
    const { user } = renderPage(<MoveKindsPage />)
    await kindList()
    await user.click(screen.getByRole('button', { name: 'Archive Replacement received' }))
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Kinds of move' })).queryByText('Replacement received')).toBeNull())
    await user.click(screen.getByRole('checkbox', { name: 'Show archived kinds of move' }))
    await user.click(await screen.findByRole('button', { name: 'Restore Replacement received' }))
    await waitFor(() => expect(inventoryMock.moveKinds.find((kind) => kind.id === 'replaced')!.archived_at).toBeNull())
  })

  it('makes an id from a name, as the server takes it', () => {
    expect(idFrom('Lent out')).toBe('lent_out')
    expect(idFrom('3D-printed swap!')).toBe('d_printed_swap')
    expect(idFrom('Rücksendung')).toBe('rucksendung')
    expect(idFrom('!!!')).toBe('')
  })
})
