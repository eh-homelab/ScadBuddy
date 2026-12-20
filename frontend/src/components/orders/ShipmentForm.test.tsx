import { screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { Shipment } from '../../api/types'
import { renderPage } from '../../test/utils'
import { ShipmentForm } from './ShipmentForm'

const shipment = (over: Partial<Shipment>): Shipment => ({
  id: 's1',
  order_id: 'o1',
  carrier: null,
  service: null,
  tracking: null,
  tracking_url: null,
  shipped_at: null,
  address: null,
  cost_minor: null,
  notes: '',
  created_at: '2026-12-20T09:00:00Z',
  items: [],
  ...over,
})

describe('ShipmentForm', () => {
  it("links a tracking number to the carrier's page when the API gives one (#9411)", () => {
    const ups = shipment({ id: 's1', carrier: 'UPS', tracking: '1Z999AA10123456784', tracking_url: 'https://www.ups.com/track?tracknum=1Z999AA10123456784' })
    const post = shipment({ id: 's2', carrier: 'Post', tracking: 'T1' })
    renderPage(<ShipmentForm orderId="o1" currency="USD" exponent={2} items={[]} shipments={[ups, post]} enabled={false} onChanged={() => {}} />)
    const list = screen.getByRole('list', { name: 'Shipments recorded' })
    const link = within(list).getByRole('link', { name: '1Z999AA10123456784' })
    expect(link).toHaveAttribute('href', 'https://www.ups.com/track?tracknum=1Z999AA10123456784')
    expect(link).toHaveAttribute('target', '_blank')
    expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent('UPS · 1Z999AA10123456784: nothing listed')
    expect(within(list).getAllByRole('listitem')[1]).toHaveTextContent('Post · T1: nothing listed')
    expect(within(list).queryByRole('link', { name: 'T1' })).toBeNull()
  })
})
