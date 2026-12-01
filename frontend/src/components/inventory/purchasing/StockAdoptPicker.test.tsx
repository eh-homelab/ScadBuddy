import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import type { Adoptable } from '../../../api/purchasing'
import { StockAdoptPicker } from './StockAdoptPicker'

const lot = (id: string) => ({ lot_id: id, unit_id: null, item_id: 'item-hook', spool_id: null, costed: true, archived: false, invoice_line_id: null }) as unknown as Adoptable

describe('StockAdoptPicker (#9006 K3)', () => {
  it('draws a ticked id the candidates no longer list, so it can be unticked', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(
      <MemoryRouter>
        <StockAdoptPicker line={1} rows={[lot('lot-aaaaaa')]} max={2} value={['lot-aaaaaa', 'lot-gone01']} onChange={onChange} />
      </MemoryRouter>,
    )
    await user.click(screen.getByRole('button', { name: 'Adopts existing stock, line 1' }))
    const gone = screen.getByRole('checkbox', { name: 'Stock …gone01' })
    expect(gone).toBeChecked()
    expect(screen.getByText('no longer listed')).toBeInTheDocument()
    await user.click(gone)
    expect(onChange).toHaveBeenCalledWith(['lot-aaaaaa'])
  })
})
