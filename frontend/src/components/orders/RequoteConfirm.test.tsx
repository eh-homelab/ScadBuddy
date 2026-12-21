import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { Quote } from '../../api/types'
import { RequoteConfirm } from './RequoteConfirm'
import { requoteMargin } from './requote'

function quote(fields: Partial<Quote>): Quote {
  return {
    id: 'q',
    order_item_id: 'i',
    created_at: '2026-12-21T00:00:00Z',
    source: 'slice',
    accepted: false,
    sliced_sha256: null,
    sliced_blob_key: null,
    plates: [{ index: 1, print_seconds: 3600, filaments: [{ used_g: '20' }] }],
    lines: [],
    unit_cost_minor: 0,
    unit_price_minor: 0,
    quantity: 1,
    total_minor: 0,
    created_by: { kind: 'browser', id: null },
    ...fields,
  } as Quote
}

const AGREED = quote({ id: 'agreed', accepted: true, unit_price_minor: 1000, total_minor: 1000, unit_cost_minor: 500 })

function shown(made: Quote, policy: 'absorb' | 'update_charge') {
  render(
    <RequoteConfirm agreed={AGREED} quote={made} currency="USD" exponent={2} thinMarginPercent="15" policy={policy} storedPolicy="absorb" onPolicy={() => undefined} disabled={false} />,
  )
}

// #9090 — the thin-margin warning judges the charge under the policy against the new
// quote's cost, as `orders/history.py` `warns` judges a price: advice that never blocks.
describe('RequoteConfirm', () => {
  it('judges the charge under each policy against the new cost', () => {
    const made = quote({ unit_price_minor: 1200, total_minor: 1200, unit_cost_minor: 900 })
    // Kept at 10.00 over a cost of 9.00: a 10 % margin, under 15 %.
    expect(requoteMargin(AGREED, made, 'absorb', '15')).toMatchObject({ charged: 1000, cost: 900, thin: true, belowCost: false })
    // Charged 12.00 over 9.00: 25 %.
    expect(requoteMargin(AGREED, made, 'update_charge', '15')).toMatchObject({ charged: 1200, thin: false, belowCost: false })
    expect(requoteMargin(AGREED, quote({ total_minor: 1200, unit_cost_minor: 1100 }), 'absorb', '15')).toMatchObject({ belowCost: true })
  })

  it('warns of a thin margin and of a charge below the cost, and says nothing past them', () => {
    shown(quote({ unit_price_minor: 1200, total_minor: 1200, unit_cost_minor: 900 }), 'absorb')
    expect(screen.getByTestId('requote-margin-warning')).toHaveTextContent('$10.00 leaves a thin margin, below 15 %, over the new quote\'s cost, $9.00.')
    expect(screen.getByTestId('requote-policy-absorb')).toHaveTextContent('The shop absorbs $2.00.')
  })

  it('warns of a charge below the new cost', () => {
    shown(quote({ unit_price_minor: 1300, total_minor: 1300, unit_cost_minor: 1100 }), 'absorb')
    expect(screen.getByTestId('requote-margin-warning')).toHaveTextContent("$10.00 is below the new quote's cost, $11.00.")
  })

  it('shows no warning for a margin over the threshold', () => {
    shown(quote({ unit_price_minor: 1200, total_minor: 1200, unit_cost_minor: 600 }), 'update_charge')
    expect(screen.queryByTestId('requote-margin-warning')).toBeNull()
    expect(screen.getByTestId('requote-customer-untold')).toBeInTheDocument()
  })
})
