import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import { exactCost, formatCost } from '../../../lib/decimal'
import { Money } from './Money'

const show = (amount: string) => render(<Money text={formatCost(amount, 'USD', 2)} exact={exactCost(amount, 'USD', 2)} />)

describe('Money (#9276)', () => {
  it('shows a rounded amount and gives every digit on focus', async () => {
    show('2353.9869')
    const shown = screen.getByText('$2,353.99')
    expect(shown).toHaveClass('decoration-dashed')
    await userEvent.tab()
    expect(shown).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Exactly $2,353.9869')
  })

  it('marks a quotient the server rounded, though its digits fit (#9800)', async () => {
    render(<Money text={formatCost('3.3333', 'USD', 2)} exact={exactCost('3.3333', 'USD', 2)} rounded />)
    const shown = screen.getByText('≈$3.33')
    expect(shown).toHaveClass('decoration-dashed')
    await userEvent.tab()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('About $3.3333: the exact amount has more digits than are kept.')
  })

  it('marks a rounded quotient that shows every digit it keeps (#9800)', async () => {
    render(<Money text={formatCost('2.5', 'USD', 2)} exact={exactCost('2.5', 'USD', 2)} rounded />)
    await userEvent.tab()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('About $2.50: the exact amount has more digits than are kept.')
  })

  it('is plain text when nothing was rounded', () => {
    const { container } = show('20.32')
    expect(container).toHaveTextContent('$20.32')
    expect(container.querySelector('[tabindex]')).toBeNull()
  })
})
