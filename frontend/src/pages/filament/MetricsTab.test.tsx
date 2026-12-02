import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { inventory, materialNumbers } from '../../mocks/features/filament/metrics'
import { T } from '../../mocks/features/filament/seed'
import { server } from '../../mocks/server'
import { choose } from '../../test/select'
import { renderPage } from '../../test/utils'
import { bucketsBetween } from '../../components/filament/metricsQuery'
import { MetricsTab } from './MetricsTab'

// The burn, and so the days of stock, depend on today: fixed at the day the backend's own
// `metrics` functions were run on the seed's plates (SpoolForecast.test.tsx).
beforeEach(() => {
  window.localStorage.clear()
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime('2026-11-18T12:00:00Z')
})
afterEach(() => {
  vi.useRealTimers()
})

const render = (route = '/filament/metrics') => renderPage(<MetricsTab />, { route })
const region = (name: string) => screen.getByRole('region', { name })

/** The query of every `GET /filament/metrics` the tab sent. */
function metricsRequests(): URLSearchParams[] {
  const seen: URLSearchParams[] = []
  server.events.on('request:start', ({ request }) => {
    const url = new URL(request.url)
    if (url.pathname === '/api/v1/filament/metrics') seen.push(url.searchParams)
  })
  return seen
}

afterEach(() => server.events.removeAllListeners())

describe('the Metrics tab (#6269)', () => {
  it('shows the stock, consumption, waste and days of stock from the mock, and links the purchasing metrics', async () => {
    render()
    expect(await within(region('Stock')).findByRole('list', { name: 'Stock by material' })).toBeInTheDocument()
    const stock = within(region('Stock')).getByRole('list', { name: 'Stock by material' })
    expect(within(stock).getByText('PLA')).toBeInTheDocument()
    // #2's 120 g (PETG) and #3's 20 g (PLA), by the one plate rule.
    const consumption = region('Consumption')
    expect(within(consumption).getByRole('img', { name: /^Grams used per month .* by material: PETG 120 g, PLA 20 g\. 140 g in all, 30 g of it wasted\.$/ })).toBeInTheDocument()
    const waste = within(region('Waste')).getByRole('list', { name: 'Waste by printer' })
    expect(within(waste).getByText('3DP-31B-598')).toBeInTheDocument()
    expect(within(waste).getByText('25% of 120 g')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'purchasing metrics' })).toHaveAttribute('href', '/inventory/metrics/purchasing')
    expect(within(region('Days of stock')).getByRole('table', { name: 'Days of stock by type' })).toBeInTheDocument()
  })

  it('shows non-print waste in a block of its own, apart from the print waste (#7167)', async () => {
    server.use(
      http.get('*/api/v1/filament/metrics', ({ request }) => {
        const url = new URL(request.url)
        return HttpResponse.json({
          currency: 'USD',
          dimension: 'material',
          bucket: 'month',
          since: url.searchParams.get('since'),
          until: url.searchParams.get('until'),
          stock: [],
          consumption: [{ bucket: '2026-11-01', key: 'pla', label: 'PLA', used_g: 100, wasted_g: 10 }],
          waste: [{ dimension: 'material', key: 'pla', label: 'PLA', used_g: 100, wasted_g: 10, rate: 0.1 }],
          non_print_waste_g: 75.5,
          non_print_waste: [
            { dimension: 'material', key: 'pla', label: 'PLA', wasted_g: 75.5 },
            { dimension: 'type', key: 't1', label: 'BL-PLA-WHITE', wasted_g: 50 },
          ],
        })
      }),
    )
    render()
    const waste = region('Waste')
    const block = await within(waste).findByRole('group', { name: 'Non-print waste' })
    expect(within(block).getByText(/^76 g thrown away/)).toBeInTheDocument()
    expect(within(within(block).getByRole('list', { name: 'Non-print waste by material' })).getByText('PLA')).toBeInTheDocument()
    expect(within(block).getByRole('list', { name: 'Non-print waste by type' })).toBeInTheDocument()
    expect(within(waste).getByRole('list', { name: 'Waste by material' })).toBeInTheDocument()
    expect(within(waste).getByText('10% of 100 g')).toBeInTheDocument()
  })

  it('shows no non-print waste block when there is none (#7167)', async () => {
    render()
    await within(region('Waste')).findByRole('list', { name: 'Waste by printer' })
    expect(within(region('Waste')).queryByRole('group', { name: 'Non-print waste' })).not.toBeInTheDocument()
  })

  it('shows the stats by material number, each type linked, the untyped spools last (#7152)', async () => {
    render()
    const table = await within(region('By material number')).findByRole('table', { name: 'Stats by material number' })
    const rows = within(table).getAllByRole('row').slice(1)
    const jade = rows.find((row) => row.dataset.key === 'BL-PLA-BASIC-JADE-WHITE')!
    expect(within(jade).getByRole('link', { name: 'BL-PLA-BASIC-JADE-WHITE' })).toHaveAttribute('href', `/filament/types/${T.JADE}`)
    expect(rows.at(-1)).toHaveAttribute('data-key', '')
    expect(within(rows.at(-1)!).getByText('No material number')).toBeInTheDocument()
  })

  it('says the value is unknown, in the stock note and the material number rows, when the cost service did not answer', async () => {
    server.use(
      http.get('/api/v1/filament/metrics', ({ request }) => {
        const url = new URL(request.url)
        const body = inventory('material', 'month', url.searchParams.get('since') ?? '2026-05-22', url.searchParams.get('until') ?? '2026-11-18')
        return HttpResponse.json({ ...body, value_unknown: true, stock: body.stock.map((row) => ({ ...row, value: null })) })
      }),
      http.get('/api/v1/filament/metrics/material-numbers', ({ request }) => {
        const url = new URL(request.url)
        const body = materialNumbers(url.searchParams.get('since') ?? '2026-05-22', url.searchParams.get('until') ?? '2026-11-18')
        return HttpResponse.json({ ...body, value_unknown: true, rows: body.rows.map((row) => ({ ...row, value: null })) })
      }),
    )
    render()
    expect(await within(region('Stock')).findByText(/left by material; value unknown \(the cost service did not answer, reload to try again\)\./)).toBeInTheDocument()
    const table = await within(region('By material number')).findByRole('table', { name: 'Stats by material number' })
    expect(within(table).getAllByText('Unknown').length).toBeGreaterThan(0)
    expect(within(table).queryByText('No cost')).not.toBeInTheDocument()
  })

  it('asks the material number stats for the range on screen', async () => {
    const seen: URLSearchParams[] = []
    server.events.on('request:start', ({ request }) => {
      const url = new URL(request.url)
      if (url.pathname === '/api/v1/filament/metrics/material-numbers') seen.push(url.searchParams)
    })
    const { user } = render()
    await within(region('By material number')).findByRole('table', { name: 'Stats by material number' })
    await user.click(within(screen.getByRole('group', { name: 'Range' })).getByRole('button', { name: '90 days' }))
    await waitFor(() => expect(seen.map((one) => one.get('since'))).toEqual(['2026-05-22', '2026-08-20']))
    expect(seen.every((one) => one.get('until') === '2026-11-18')).toBe(true)
  })

  it('opens the consumption table behind "Show the numbers"', async () => {
    const { user } = render()
    await within(region('Consumption')).findByRole('img', { name: /140 g in all/ })
    expect(screen.queryByRole('table', { name: 'Consumption' })).not.toBeInTheDocument()
    await user.click(within(region('Consumption')).getByText('Show the numbers'))
    const table = await screen.findByRole('table', { name: 'Consumption' })
    const petg = within(table).getByText('PETG').closest('tr')
    expect(petg).not.toBeNull()
    expect(within(petg as HTMLElement).getByText('120 g')).toBeInTheDocument()
  })

  it('asks again with dimension=brand when the grouping changes to Brand', async () => {
    const seen = metricsRequests()
    const { user } = render()
    await within(region('Consumption')).findByRole('list', { name: 'Consumption by material' })
    expect(seen.at(-1)?.get('dimension')).toBe('material')
    await choose(user, screen.getByRole('combobox', { name: 'Group by' }), 'By brand')
    const legend = await within(region('Consumption')).findByRole('list', { name: 'Consumption by brand' })
    expect(within(legend).getByText('Bambu Lab')).toBeInTheDocument()
    expect(seen.at(-1)?.get('dimension')).toBe('brand')
    expect(seen.at(-1)?.get('since')).toBe('2026-05-22')
    expect(seen.at(-1)?.get('until')).toBe('2026-11-18')
  })

  it('says "Reorder now" for the type whose reorder day is past', async () => {
    render()
    const table = await within(region('Days of stock')).findByRole('table', { name: 'Days of stock by type' })
    const row = within(table).getByRole('link', { name: 'BL-PETG-HF-TRANSLUCENT-ORANGE' }).closest('tr')!
    expect(within(row).getAllByText('Reorder now').length).toBeGreaterThan(0)
  })

  it('keeps the view across a remount while "Remember my view" is on', async () => {
    const { user, unmount } = render()
    await user.click(await screen.findByRole('switch', { name: 'Remember my view' }))
    await user.click(within(screen.getByRole('group', { name: 'Range' })).getByRole('button', { name: '90 days' }))
    await user.click(within(screen.getByRole('group', { name: 'Columns per' })).getByRole('button', { name: 'Weeks' }))
    unmount()
    render()
    await waitFor(() => expect(within(screen.getByRole('group', { name: 'Range' })).getByRole('button', { name: '90 days' })).toHaveAttribute('aria-pressed', 'true'))
    expect(within(screen.getByRole('group', { name: 'Columns per' })).getByRole('button', { name: 'Weeks' })).toHaveAttribute('aria-pressed', 'true')
  })

  it("keeps a value's colour when the range changes: colours follow the 365-day rank (R-T8-1)", async () => {
    // PLA uses most in the last 90 days, PETG over the year: ranked by the range, PLA would be blue at 90 days and orange at 365.
    server.use(
      http.get('*/api/v1/filament/metrics', ({ request }) => {
        const url = new URL(request.url)
        const since = url.searchParams.get('since')!
        const consumption = [
          ...(since < '2026-04-01' ? [{ bucket: '2026-03-01', key: 'petg', label: 'PETG', used_g: 450, wasted_g: 0 }] : []),
          { bucket: '2026-11-01', key: 'petg', label: 'PETG', used_g: 50, wasted_g: 0 },
          { bucket: '2026-11-01', key: 'pla', label: 'PLA', used_g: 100, wasted_g: 0 },
        ]
        return HttpResponse.json({ currency: 'USD', dimension: 'material', bucket: 'month', since, until: url.searchParams.get('until'), stock: [], consumption, waste: [], non_print_waste_g: 0, non_print_waste: [] })
      }),
    )
    const swatch = async (name: string) => {
      const legend = await within(region('Consumption')).findByRole('list', { name: 'Consumption by material' })
      return within(legend).getByText(name).closest('li')!.querySelector('span[aria-hidden="true"]')!.getAttribute('class')
    }
    const { user } = render('/filament/metrics?range=90d')
    await within(region('Consumption')).findByRole('img', { name: /150 g in all/ })
    const pla = await swatch('PLA')
    const petg = await swatch('PETG')
    expect(petg).toContain('text-series-1')
    await user.click(within(screen.getByRole('group', { name: 'Range' })).getByRole('button', { name: '365 days' }))
    await within(region('Consumption')).findByRole('img', { name: /600 g in all/ })
    expect(await swatch('PLA')).toBe(pla)
    expect(await swatch('PETG')).toBe(petg)
  })

  it('draws the consumption as soon as the range request returns, before the 365-day rank does (R-T8-12)', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.get('*/api/v1/filament/metrics', async ({ request }) => {
        const url = new URL(request.url)
        const since = url.searchParams.get('since')!
        const until = url.searchParams.get('until')!
        if (Date.parse(until) - Date.parse(since) > 300 * 86_400_000) await held
        return HttpResponse.json({
          currency: 'USD',
          dimension: 'material',
          bucket: 'month',
          since,
          until,
          stock: [],
          consumption: [{ bucket: '2026-11-01', key: 'pla', label: 'PLA', used_g: 100, wasted_g: 0 }],
          waste: [],
          non_print_waste_g: 0,
          non_print_waste: [],
        })
      }),
    )
    render()
    expect(await within(region('Consumption')).findByRole('img', { name: /100 g in all/ })).toBeInTheDocument()
    release()
  })

  it('opens the default view after a remount while "Remember my view" is off', async () => {
    const { user, unmount } = render()
    await user.click(within(await screen.findByRole('group', { name: 'Range' })).getByRole('button', { name: '90 days' }))
    unmount()
    render()
    expect(within(await screen.findByRole('group', { name: 'Range' })).getByRole('button', { name: '180 days' })).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('the consumption buckets', () => {
  it('starts a week on Monday and a month on its first day, through the last day', () => {
    expect(bucketsBetween('2026-11-04', '2026-11-18', 'week')).toEqual(['2026-11-02', '2026-11-09', '2026-11-16'])
    expect(bucketsBetween('2026-09-15', '2026-11-18', 'month')).toEqual(['2026-09-01', '2026-10-01', '2026-11-01'])
  })
})
