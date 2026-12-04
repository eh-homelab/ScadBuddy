import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { T } from '../../../mocks/features/filament/seed'
import { INVENTORY } from '../../../mocks/features/inventorySeed'
import { SUPPLIER } from '../../../mocks/features/purchasingSeed'
import { server } from '../../../mocks/server'
import { renderPage } from '../../../test/utils'
import { PurchasingMetrics } from './PurchasingMetrics'

// The range ends today: fixed, as the Filament Metrics tab's tests fix it.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime('2026-11-18T12:00:00Z')
})
afterEach(() => {
  vi.useRealTimers()
})

const render = (route = '/inventory/metrics/purchasing') => renderPage(<PurchasingMetrics />, { route })
const region = (name: string) => screen.getByRole('region', { name })

describe('the purchasing metrics (#9006 K3)', () => {
  it('shows the prices of every item, the spend and the spend by kind from the mock', async () => {
    // After the inventory seed's hook price (2026-11-20).
    vi.setSystemTime('2026-11-25T12:00:00Z')
    render()
    const prices = await within(await screen.findByRole('region', { name: 'Prices' })).findByRole('list', { name: 'Prices over time' })
    expect(within(prices).getByRole('img', { name: /^BL-PLA-BASIC-JADE-WHITE at Bambu Lab: .*\/kg/ })).toBeInTheDocument()
    expect(within(prices).getByRole('link', { name: 'Silver keychain hook' })).toHaveAttribute('href', `/inventory/items/${INVENTORY.HOOK}`)
    expect(within(prices).getByRole('img', { name: /^Silver keychain hook at Amazon: \$\d+\.\d{2} each on / })).toBeInTheDocument()
    expect(within(region('Spend')).getByRole('table', { name: 'Spend by supplier and month' })).toBeInTheDocument()
    expect(within(region('Spend by kind')).getByRole('table', { name: 'Spend by kind' })).toHaveTextContent('Filament')
    // The kind's name, once the kinds are read, not its id.
    expect(await within(region('Spend by kind')).findByRole('cell', { name: 'Filament' })).toBeInTheDocument()
  })

  it('shows each currency of the spend apart, with a total for each', async () => {
    server.use(
      http.get('*/api/v1/inventory/metrics/purchasing', () =>
        HttpResponse.json({
          prices: [],
          spend: [
            { supplier_id: SUPPLIER.BAMBU, supplier_name: 'Bambu Lab', month: '2026-10-01', currency: 'EUR', total: '12.0000', invoices: 1 },
            { supplier_id: SUPPLIER.BAMBU, supplier_name: 'Bambu Lab', month: '2026-10-01', currency: 'USD', total: '34.6100', invoices: 2 },
          ],
          spend_by_kind: [],
        }),
      ),
    )
    render()
    const table = await within(await screen.findByRole('region', { name: 'Spend' })).findByRole('table', { name: 'Spend by supplier and month' })
    const rows = within(table).getAllByRole('row').filter((row) => row.dataset.currency)
    expect(rows.map((row) => row.dataset.currency)).toEqual(['EUR', 'USD'])
    expect(within(rows[0]!).getByText('€12.00')).toBeInTheDocument()
    expect(within(rows[1]!).getByText('$34.61')).toBeInTheDocument()
    expect(within(table).getByText('Total in EUR')).toBeInTheDocument()
    expect(within(table).getByText('Total in USD')).toBeInTheDocument()
  })

  it('asks for the range in the address', async () => {
    const seen: URLSearchParams[] = []
    server.events.on('request:start', ({ request }) => {
      const url = new URL(request.url)
      if (url.pathname === '/api/v1/inventory/metrics/purchasing') seen.push(url.searchParams)
    })
    render('/inventory/metrics/purchasing?range=90d')
    await waitFor(() => expect(seen.length).toBeGreaterThan(0))
    expect([seen.at(-1)?.get('since'), seen.at(-1)?.get('until')]).toEqual(['2026-08-20', '2026-11-18'])
    server.events.removeAllListeners()
  })

  it('clears a failed read\'s alert when the range changes, and shows Loading', async () => {
    let calls = 0
    server.use(
      http.get('*/api/v1/inventory/metrics/purchasing', () => {
        calls += 1
        // The first read fails; the next never answers, so the page stays loading.
        return calls === 1 ? HttpResponse.json({ status: 500, detail: 'the metrics failed' }, { status: 500 }) : new Promise<Response>(() => undefined)
      }),
    )
    render()
    expect(await screen.findByRole('alert')).toHaveTextContent('the metrics failed')
    fireEvent.click(screen.getByRole('combobox', { name: 'Range' }))
    fireEvent.click(await screen.findByRole('option', { name: /Last 90 days/ }))
    await waitFor(() => expect(calls).toBe(2))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getAllByText('Loading…').length).toBeGreaterThan(0)
  })

  describe('a price line', () => {
    const zone = process.env.TZ
    beforeEach(() => {
      server.use(
        http.get('*/api/v1/inventory/metrics/purchasing', () =>
          HttpResponse.json({
            prices: [
              {
                item_id: T.PINK,
                item_name: 'Bambu Lab PLA Basic Hot Pink',
                kind_id: 'filament',
                type_id: T.PINK,
                type_label: 'BL-PLA-BASIC-HOT-PINK',
                supplier_id: SUPPLIER.BAMBU,
                supplier_name: 'Bambu Lab',
                currency: 'USD',
                pack_uom: 'each',
                points: [
                  { on_date: '2026-10-07', price_per_unit: '15.91', price_per_kg: '15.91' },
                  { on_date: '2026-11-10', price_per_unit: '17.305', price_per_kg: '17.305' },
                ],
              },
            ],
            spend: [],
            spend_by_kind: [],
          }),
        ),
      )
    })
    afterEach(() => {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    })

    const chart = async () => within(await screen.findByRole('region', { name: 'Prices' })).findByRole('img', { name: /^BL-PLA-BASIC-HOT-PINK at Bambu Lab/ })
    /** The Hot Pink chart, with the pointer at `clientX` of its 320-wide box. */
    async function hover(clientX: number) {
      const svg = await chart()
      svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 320, height: 90, right: 320, bottom: 90, x: 0, y: 0, toJSON: () => ({}) })
      fireEvent.pointerMove(svg, { clientX, clientY: 40 })
      return svg
    }
    /** The hover tooltip: the chart's one `aria-hidden` box outside its SVG. */
    const tip = () => [...region('Prices').querySelectorAll('div[aria-hidden="true"]')].find((one) => one.closest('svg') === null)

    it('shows the price at the minor unit in the tooltip, as the headline does (R-T8-2, #9276)', async () => {
      render()
      await hover(320)
      await waitFor(() => expect(tip()).toHaveTextContent('$17.31/kg'))
      const headline = within(region('Prices')).getByText('$17.31')
      expect(headline.parentElement).toHaveTextContent(/^\$17\.31\/kg$/)
      // The rounding dropped a digit: the headline gives it on focus.
      headline.focus()
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Exactly $17.305')
    })

    it('dates a price on its calendar day for a viewer west of UTC (R-T8-3)', async () => {
      process.env.TZ = 'America/New_York'
      render()
      const svg = await hover(0)
      await waitFor(() => expect(tip()).toHaveTextContent('Oct 7, 2026'))
      expect(tip()).not.toHaveTextContent('Oct 6')
      expect([...svg.querySelectorAll('text')].map((one) => one.textContent)).toContain('Oct 7')
    })

    it("holds the last price on to the range's last day (R-T8-7)", async () => {
      render()
      const svg = await chart()
      // After its last change the step goes level to the plot's right edge (320 - 8), the range's `until`.
      expect(svg.querySelector('path[data-line]')!.getAttribute('d')).toMatch(/V[\d.]+ H312\.0$/)
      expect([...svg.querySelectorAll('text')].map((one) => one.textContent)).toContain('Nov 18')
    })
  })
})
