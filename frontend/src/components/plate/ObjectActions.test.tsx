import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { PLATE_DOCUMENT } from '../../mocks/features/plateDocuments'
import type { Capabilities } from './capabilities'
import { ObjectActions } from './ObjectActions'
import { ObjectList } from './ObjectList'
import { plateObjects } from './plateModel'
import type { PlateOp } from './usePendingOps'
import { usePlateActions } from './usePlateActions'
import { useSelection } from './useSelection'

// The mock document's first plate: o1 "Body" (parts o1.p1 "Shell" in slot 1, o1.p2 "Inlay" in
// slot 2) and o2 "Lid" (one part, o2.p1, slot 1). Its two slots are #E8E4DC and #1F6FEB.
const OBJECTS = plateObjects(PLATE_DOCUMENT, 0)

const ALL: Capabilities = {
  select: 'both',
  multiSelect: true,
  delete: true,
  duplicate: true,
  split: { toObjects: true, toParts: true },
  merge: true,
  filament: true,
}

function Harness({ capabilities, push }: { capabilities: Capabilities; push: (op: PlateOp) => void }) {
  const selection = useSelection(capabilities)
  const { actions, dialog } = usePlateActions({
    doc: PLATE_DOCUMENT,
    objects: OBJECTS,
    selection,
    slots: PLATE_DOCUMENT.filaments.length,
    capabilities,
    push,
  })
  return (
    <>
      <ObjectActions actions={actions} />
      <ObjectList doc={PLATE_DOCUMENT} objects={OBJECTS} selection={selection} actions={actions} />
      {dialog}
    </>
  )
}

function setup(capabilities: Capabilities = ALL) {
  const push = vi.fn<(op: PlateOp) => void>()
  render(<Harness capabilities={capabilities} push={push} />)
  return { push, user: userEvent.setup() }
}

const toolbar = () => screen.getByRole('group', { name: 'Object actions' })
const tool = (name: string) => within(toolbar()).getByRole('button', { name })

describe('ObjectActions (#6279)', () => {
  it('delete emits delete with the selected objects', async () => {
    const { push, user } = setup()
    expect(tool('Delete')).toBeDisabled()
    await user.click(screen.getByTestId('plate-object-o1'))
    await user.click(tool('Delete'))
    expect(push).toHaveBeenCalledExactlyOnceWith({ op: 'delete', ids: ['o1'] })
    // The deleted object is no longer selected.
    expect(screen.getByTestId('plate-object-o1')).toHaveAttribute('aria-pressed', 'false')
  })

  it('a row the selection cannot pick has no context menu', async () => {
    setup({ ...ALL, select: 'objects' })
    fireEvent.contextMenu(screen.getByTestId('plate-part-o1.p2'))
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.contextMenu(screen.getByTestId('plate-object-o2'))
    expect(await screen.findByRole('menu', { name: 'Lid' })).toBeInTheDocument()
  })

  it('with parts only, a multi-part object row has no menu and a one-part object row has', async () => {
    setup({ ...ALL, select: 'parts' })
    fireEvent.contextMenu(screen.getByTestId('plate-object-o1'))
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.contextMenu(screen.getByTestId('plate-object-o2'))
    expect(await screen.findByRole('menu', { name: 'Lid' })).toBeInTheDocument()
    expect(screen.getByTestId('plate-object-o2')).toHaveAttribute('aria-pressed', 'false')
  })

  it('delete from a part row’s context menu emits delete with that part', async () => {
    const { push, user } = setup()
    fireEvent.contextMenu(screen.getByTestId('plate-part-o1.p2'))
    const menu = await screen.findByRole('menu', { name: 'Inlay' })
    // Right-click selected the part the menu names.
    expect(screen.getByTestId('plate-part-o1.p2')).toHaveAttribute('aria-pressed', 'true')
    await user.click(within(menu).getByRole('menuitem', { name: 'Delete' }))
    expect(push).toHaveBeenCalledExactlyOnceWith({ op: 'delete', ids: ['o1.p2'] })
  })

  it('duplicate emits duplicate with the count asked for', async () => {
    const { push, user } = setup()
    await user.click(screen.getByTestId('plate-object-o2'))
    await user.click(tool('Duplicate…'))
    const dialog = await screen.findByRole('dialog', { name: 'Duplicate Lid' })
    const copies = within(dialog).getByLabelText('Copies')
    await user.clear(copies)
    await user.type(copies, '0')
    expect(within(dialog).getByRole('button', { name: 'Duplicate' })).toBeDisabled()
    expect(within(dialog).getByText('Enter a whole number from 1 to 100.')).toBeInTheDocument()
    await user.clear(copies)
    await user.type(copies, '3')
    await user.click(within(dialog).getByRole('button', { name: 'Duplicate' }))
    expect(push).toHaveBeenCalledExactlyOnceWith({ op: 'duplicate', id: 'o2', count: 3 })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('split to objects and split to parts emit their ops for one object', async () => {
    const { push, user } = setup()
    expect(tool('Split to objects')).toBeDisabled()
    await user.click(screen.getByTestId('plate-object-o1'))
    await user.click(tool('Split to objects'))
    await user.click(tool('Split to parts'))
    expect(push.mock.calls).toEqual([[{ op: 'split_to_objects', id: 'o1' }], [{ op: 'split_to_parts', id: 'o1' }]])
  })

  it('merge emits merge with the selected objects in print order', async () => {
    const { push, user } = setup()
    await user.click(screen.getByTestId('plate-object-o2'))
    expect(tool('Merge')).toBeDisabled()
    await user.keyboard('{Shift>}')
    await user.click(screen.getByTestId('plate-object-o1'))
    await user.keyboard('{/Shift}')
    await user.click(tool('Merge'))
    expect(push).toHaveBeenCalledExactlyOnceWith({ op: 'merge', ids: ['o1', 'o2'] })
  })

  it('filament menu lists the plate’s slots with their spool colours', async () => {
    const { push, user } = setup()
    expect(tool('Filament')).toBeDisabled()
    await user.click(screen.getByTestId('plate-part-o1.p2'))
    await user.click(tool('Filament'))
    const menu = await screen.findByRole('menu', { name: 'Filament' })
    const slots = within(menu).getAllByRole('menuitemradio')
    expect(slots.map((slot) => slot.textContent)).toEqual(['Slot 1', 'Slot 2'])
    expect(slots.map((slot) => (slot.querySelector('[data-swatch]') as HTMLElement).style.background)).toEqual([
      'rgb(232, 228, 220)',
      'rgb(31, 111, 235)',
    ])
    // The part prints with slot 2 now.
    expect(slots[1]).toHaveAttribute('aria-checked', 'true')
    await user.click(slots[0]!)
    expect(push).toHaveBeenCalledExactlyOnceWith({ op: 'set_filament', part: 'o1.p2', slot: 1 })
  })

  it('filament sets a one-part object’s part from its object row', async () => {
    const { push, user } = setup()
    await user.click(screen.getByTestId('plate-object-o2'))
    await user.click(tool('Filament'))
    const menu = await screen.findByRole('menu', { name: 'Filament' })
    await user.click(within(menu).getByRole('menuitemradio', { name: 'Slot 2' }))
    expect(push).toHaveBeenCalledExactlyOnceWith({ op: 'set_filament', part: 'o2.p1', slot: 2 })
  })

  it('actions hidden when the capability is off', async () => {
    const { rerender } = render(<Harness capabilities={{ select: 'both', multiSelect: true }} push={vi.fn()} />)
    expect(screen.queryByRole('group', { name: 'Object actions' })).toBeNull()
    fireEvent.contextMenu(screen.getByTestId('plate-object-o1'))
    expect(screen.queryByRole('menu')).toBeNull()

    rerender(<Harness capabilities={{ select: 'both', delete: true, split: { toParts: true } }} push={vi.fn()} />)
    expect(within(toolbar()).getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([
      'Delete',
      'Split to parts',
    ])
  })
})
