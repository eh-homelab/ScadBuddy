import { screen, within } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Spool } from '../../../api/filament'
import { spoolId } from '../../../mocks/features/filament/seed'
import { resetMockState } from '../../../mocks/handlers'
import { server } from '../../../mocks/server'
import { renderPage } from '../../../test/utils'
import { fillable } from './invoiceLines'
import { SpoolMatchPicker } from './SpoolMatchPicker'

const open = { id: spoolId(1), number: 1, type_id: null, cost_per_kg: null, invoice_line_id: null, archived_at: null, rgba: '#FF0000FF', colour_name: 'Red' } as Spool
const spent = { ...open, id: spoolId(19), number: 19, archived_at: '2026-11-12T08:00:00Z' } as Spool
const costed = { ...open, id: spoolId(2), number: 2, cost_per_kg: '21.40' } as Spool

describe('the spools a line may fill (#6707)', () => {
  beforeEach(() => resetMockState())

  it('offers a used-up (archived) spool, since it was still bought', () => {
    expect(fillable([costed, open, spent], '', new Set()).map((one) => one.id)).toEqual([open.id, spent.id, costed.id])
  })

  /** The picker with its own `value`, so a click shows; `onChange` sees every new list. */
  function Held({ candidates, quantity, start = [], onChange }: { candidates: Spool[]; quantity: number; start?: string[]; onChange: (next: string[]) => void }) {
    const [value, setValue] = useState(start)
    return (
      <SpoolMatchPicker
        line={1}
        candidates={candidates}
        quantity={quantity}
        value={value}
        money={(amount) => amount}
        onChange={(next) => {
          setValue(next)
          onChange(next)
        }}
      />
    )
  }

  async function show(props: Parameters<typeof Held>[0]) {
    const view = renderPage(<Held {...props} />)
    await view.user.click(screen.getByRole('button', { name: 'Fills existing spools, line 1' }))
    const dialog = await screen.findByRole('dialog')
    const list = await within(dialog).findByRole('group', { name: 'Spools' })
    return { ...view, dialog, list }
  }

  it("lists only the line's candidates, in a dialog", async () => {
    const { list } = await show({ candidates: [open], quantity: 2, onChange: vi.fn() })
    await within(list).findByRole('checkbox', { name: /S-1\b/ })
    expect(within(list).queryByRole('checkbox', { name: /S-2\b/ })).toBeNull()
  })

  it('ticks up to the quantity and disables the rest', async () => {
    const onChange = vi.fn()
    const { user, list } = await show({ candidates: [open, costed], quantity: 1, onChange })
    await user.click(await within(list).findByRole('checkbox', { name: /S-1\b/ }))
    expect(onChange).toHaveBeenLastCalledWith([open.id])
    expect(within(list).getByRole('checkbox', { name: /S-2\b/ })).toBeDisabled()
    expect(within(list).getByRole('checkbox', { name: /S-1\b/ })).toBeEnabled()
  })

  it('drops a ticked id that is no longer a candidate', async () => {
    const onChange = vi.fn()
    const { user, list } = await show({ candidates: [open, costed], quantity: 3, start: ['gone', open.id], onChange })
    await user.click(await within(list).findByRole('checkbox', { name: /S-2\b/ }))
    expect(onChange).toHaveBeenLastCalledWith([open.id, costed.id])
  })

  it('offers a used-up candidate under Show archived, says so, and restores nothing', async () => {
    const writes: string[] = []
    const listen = ({ request }: { request: Request }) => {
      if (request.method !== 'GET') writes.push(`${request.method} ${new URL(request.url).pathname}`)
    }
    server.events.on('request:start', listen)
    try {
      const onChange = vi.fn()
      const { user, dialog, list } = await show({ candidates: [open, spent], quantity: 2, onChange })
      await within(list).findByRole('checkbox', { name: /S-1\b/ })
      expect(within(list).queryByRole('checkbox', { name: /S-19\b/ })).toBeNull()
      await user.click(within(dialog).getByRole('switch', { name: 'Show archived' }))
      await user.click(await within(list).findByRole('checkbox', { name: /S-19\b/ }))
      expect(onChange).toHaveBeenLastCalledWith([spent.id])
      expect(within(dialog).getByText('S-19 is used up. It takes the cost and stays archived.')).toBeInTheDocument()
      expect(writes).toEqual([])
    } finally {
      server.events.removeListener('request:start', listen)
    }
  })

  it('shows a ticked used-up spool when the quantity is reached', async () => {
    const { dialog, list } = await show({ candidates: [open, spent], quantity: 1, start: [spent.id], onChange: vi.fn() })
    expect(within(dialog).getByRole('switch', { name: 'Show archived' })).toBeChecked()
    expect(await within(list).findByRole('checkbox', { name: /S-19\b/ })).toBeChecked()
    expect(within(list).getByRole('checkbox', { name: /S-1\b/ })).toBeDisabled()
  })

  it('keeps Show archived off when every ticked spool is open', async () => {
    const { dialog, list } = await show({ candidates: [open, spent], quantity: 1, start: [open.id], onChange: vi.fn() })
    expect(within(dialog).getByRole('switch', { name: 'Show archived' })).not.toBeChecked()
    // The open spool's row is drawn first, so the used-up spool's absence is checked on a filled list.
    expect(await within(list).findByRole('checkbox', { name: /S-1\b/ })).toBeChecked()
    expect(within(list).queryByRole('checkbox', { name: /S-19\b/ })).toBeNull()
  })

  it('counts only the candidates in the trigger', () => {
    renderPage(<Held candidates={[open]} quantity={2} start={['gone', open.id]} onChange={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Fills existing spools, line 1' })).toHaveTextContent('Fills existing spools (1)')
  })

  it('stays enabled with only a stale id, so the next change can clear it', () => {
    renderPage(<Held candidates={[]} quantity={2} start={['gone']} onChange={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Fills existing spools, line 1' })).toBeEnabled()
  })

  it('keeps "replaces <cost>/kg" visible for a ticked costed spool', async () => {
    const { user, dialog, list } = await show({ candidates: [open, costed], quantity: 2, onChange: vi.fn() })
    await user.click(await within(list).findByRole('checkbox', { name: /S-2\b/ }))
    expect(within(dialog).getByText('S-2: the line replaces 21.40/kg.')).toBeInTheDocument()
  })
})
