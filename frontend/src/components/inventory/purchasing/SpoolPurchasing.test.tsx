import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SpoolTypeSupplier } from '../../../api/purchasing'
import { api } from '../../../api/client'
import { SpoolPurchasing } from './SpoolPurchasing'

afterEach(() => vi.restoreAllMocks())

const seller = (over: Partial<SpoolTypeSupplier>): SpoolTypeSupplier => ({
  supplier_id: 's-1',
  supplier_name: 'Shop',
  sku: 'A-1',
  product_url: null,
  newest_price: '20',
  price_per_kg: '20',
  currency: 'USD',
  ...over,
})

const show = (suppliers: SpoolTypeSupplier[], pricesUnknown?: boolean) =>
  render(
    <MemoryRouter>
      <SpoolPurchasing invoice={null} suppliers={suppliers} pricesUnknown={pricesUnknown} />
    </MemoryRouter>,
  )

describe('SpoolPurchasing (#9301)', () => {
  it("shows each price per kg in that price's currency, not the shop's", async () => {
    const book = vi.spyOn(api, 'priceBook').mockResolvedValue({ currency: 'USD', minor_exponent: 2 } as never)
    show([seller({ supplier_id: 's-1', supplier_name: 'Euro shop', price_per_kg: '18.5', currency: 'EUR' })])
    await waitFor(() => expect(book).toHaveBeenCalled())
    expect(await screen.findByText(/€18\.50 per kg/)).toBeInTheDocument()
    expect(screen.queryByText(/\$18\.50/)).not.toBeInTheDocument()
    expect(screen.queryByText(/did not answer/)).not.toBeInTheDocument()
  })

  it('lists the suppliers without prices when the cost service did not answer', async () => {
    vi.spyOn(api, 'priceBook').mockResolvedValue({ currency: 'USD', minor_exponent: 2 } as never)
    show([seller({ newest_price: null, price_per_kg: null, currency: null })], true)
    expect(await screen.findByText('Price unknown, the cost service did not answer.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Shop' })).toBeInTheDocument()
    expect(screen.queryByText(/per kg/)).not.toBeInTheDocument()
  })
})
