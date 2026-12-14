import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { describe, expect, it } from 'vitest'
import type { RegistryRackUsage } from '../../api/rackUsage'
import type { RackHotendUsage } from '../../api/types'
import { server } from '../../mocks/server'
import { renderPage } from '../../test/utils'
import { HotendUsagePanel, type RackPrinter } from './HotendUsagePanel'

const H2C = '00000000-0000-4000-8000-0000000000c1'
const H3C = '7f6876fe-546e-432b-b155-9e4cb6a6eab7'
const P1S = '00000000-0000-4000-8000-0000000000c2'

const PRINTERS: RackPrinter[] = [
  { id: H2C, name: 'H2C', bambuddyId: 1, path: 'native' },
  { id: P1S, name: 'P1S', bambuddyId: 2, path: 'native' },
]

const USED: RackHotendUsage = {
  position: 2,
  serial: 'TEST-HOTEND-17',
  nozzle_diameter: '0.4',
  nozzle_type: 'HH01',
  high_flow: true,
  wear: 12,
  filament_id: 'GFA00',
  filament_name: 'Bambu PLA Basic',
  filament_material: 'PLA',
  filament_colour: '#3F8E43',
  prints: 14,
  print_seconds: 151200,
  grams: 812.5,
  pending: 1,
  first_seen_at: '2026-10-01T12:00:00Z',
  last_used_at: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString(),
  spools: [
    { spool_id: 7, label: 'Mistletoe Green PLA', material: 'PLA', colour: '#3F8E43', prints: 3, grams: 120.4, last_used_at: null },
    { spool_id: 8, label: 'Inland Black PLA', material: 'PLA', colour: '#000000', prints: 1, grams: 0, last_used_at: null },
  ],
}

const UNUSED: RackHotendUsage = {
  position: 4,
  serial: null,
  nozzle_diameter: '0.2',
  nozzle_type: 'HS00',
  high_flow: false,
  wear: 128,
  filament_id: null,
  filament_name: null,
  filament_material: null,
  filament_colour: null,
  prints: 0,
  print_seconds: 0,
  grams: 0,
  pending: 0,
  first_seen_at: null,
  last_used_at: null,
  spools: [],
}

const rack = (printer_id: string, hotends: RackHotendUsage[]): RegistryRackUsage => ({ printer_id, hotends })

/** Fails a test that reads Python's Bambuddy route when it should not. */
function noBambuddyRead() {
  let asked = 0
  server.use(
    http.get('/api/v1/print/printers/:id/rack-usage', () => {
      asked += 1
      return HttpResponse.json({ detail: 'Bambuddy was asked' }, { status: 500 })
    }),
  )
  return () => asked
}

describe('HotendUsagePanel (#1298, #2170, #10307)', () => {
  it('lists each rack hotend with its serial, wear, loaded filament, usage and spools', async () => {
    const asked = noBambuddyRead()
    server.use(
      http.get(`/api/v1/printers/${H2C}/rack-usage`, () => HttpResponse.json(rack(H2C, [USED, UNUSED]))),
      http.get(`/api/v1/printers/${P1S}/rack-usage`, () => HttpResponse.json(rack(P1S, []))),
    )
    renderPage(<HotendUsagePanel printers={PRINTERS} />)

    const region = await screen.findByRole('region', { name: 'Hotend usage for H2C' })
    const used = within(region).getByRole('listitem', { name: 'Position 2' })
    expect(used).toHaveTextContent('0.4 mm High Flow')
    expect(used).toHaveTextContent('Serial TEST-HOTEND-17')
    expect(used).toHaveTextContent('Wear12%')
    expect(within(used).getByRole('img', { name: 'Bambu PLA Basic #3F8E43' })).toBeInTheDocument()
    expect(used).toHaveTextContent('14 (+1 queued)')
    expect(used).toHaveTextContent('42h 0m')
    expect(used).toHaveTextContent('3 days ago')
    const spools = within(used).getAllByRole('listitem')
    expect(spools.map((spool) => spool.textContent)).toEqual(['Mistletoe Green PLA×3 · 120 g', 'Inland Black PLA×1'])

    const unused = within(region).getByRole('listitem', { name: 'Position 4' })
    expect(unused).toHaveTextContent('0.2 mm Standard')
    expect(unused).toHaveTextContent('No serial reported')
    expect(unused).toHaveTextContent('Nothing loaded')
    expect(unused).toHaveTextContent('Wearnot reported')
    expect(unused).toHaveTextContent('Never')
    expect(within(unused).queryByRole('list', { name: /Spools run through/ })).not.toBeInTheDocument()
    // A printer with no rack gets nothing, and a printer read over the LAN asks Bambuddy nothing.
    expect(screen.queryByText(/P1S/)).not.toBeInTheDocument()
    expect(asked()).toBe(0)
  })

  it('reads a LAN-only printer by its registry id, nine positions and all (#10307)', async () => {
    const asked = noBambuddyRead()
    const nine = Array.from({ length: 9 }, (_, i) => ({ ...UNUSED, position: i + 1, serial: `H3C-${i + 1}` }))
    server.use(http.get(`/api/v1/printers/${H3C}/rack-usage`, () => HttpResponse.json(rack(H3C, nine))))
    renderPage(<HotendUsagePanel printers={[{ id: H3C, name: '3DP-32X-898', bambuddyId: null, path: 'native' }]} />)

    const region = await screen.findByRole('region', { name: 'Hotend usage for 3DP-32X-898' })
    expect(within(region).getAllByRole('listitem', { name: /^Position \d$/ })).toHaveLength(9)
    expect(within(region).getByRole('listitem', { name: 'Position 9' })).toHaveTextContent('Serial H3C-9')
    expect(asked()).toBe(0)
  })

  it('reads a printer ScadBuddy reads through Bambuddy from Bambuddy when its report has no rack', async () => {
    server.use(
      http.get(`/api/v1/printers/${H2C}/rack-usage`, () => HttpResponse.json(rack(H2C, []))),
      http.get('/api/v1/print/printers/1/rack-usage', () => HttpResponse.json({ printer_id: 1, hotends: [USED] })),
    )
    renderPage(<HotendUsagePanel printers={[{ id: H2C, name: 'H2C', bambuddyId: 1, path: 'bambuddy' }]} />)

    const region = await screen.findByRole('region', { name: 'Hotend usage for H2C' })
    expect(within(region).getByRole('listitem', { name: 'Position 2' })).toHaveTextContent('Serial TEST-HOTEND-17')
  })

  it('shows nothing for a LAN-only printer when core does not serve the route', async () => {
    let read = false
    server.use(
      http.get(`/api/v1/printers/${H3C}/rack-usage`, () => {
        read = true
        return HttpResponse.json({ detail: 'Not Found' }, { status: 404 })
      }),
    )
    const drawn: string[] = []
    renderPage(
      <HotendUsagePanel
        printers={[{ id: H3C, name: '3DP-32X-898', bambuddyId: null, path: 'native' }]}
        onDrawn={() => drawn.push('drawn')}
      />,
    )
    await waitFor(() => expect(read).toBe(true))
    await waitFor(() => expect(screen.queryByText('Loading hotend usage')).toBeNull())
    expect(screen.queryByText(/could not be read/)).toBeNull()
    expect(drawn).toEqual([])
  })

  it('reads a Bambuddy-linked printer from Bambuddy while core does not serve the route', async () => {
    // Core forwards a route it does not serve to Python, whose 404 for no route names no reason.
    const notServed = { type: 'about:blank', title: 'Not Found', status: 404, detail: 'Not Found', instance: `/api/v1/printers/${H2C}/rack-usage` }
    server.use(
      http.get(`/api/v1/printers/${H2C}/rack-usage`, () => HttpResponse.json(notServed, { status: 404 })),
      http.get('/api/v1/print/printers/1/rack-usage', () => HttpResponse.json({ printer_id: 1, hotends: [USED] })),
    )
    renderPage(<HotendUsagePanel printers={[{ id: H2C, name: 'H2C', bambuddyId: 1, path: 'native' }]} />)

    const region = await screen.findByRole('region', { name: 'Hotend usage for H2C' })
    expect(within(region).getByRole('listitem', { name: 'Position 2' })).toHaveTextContent('Serial TEST-HOTEND-17')
  })

  it('lists no rack for a printer core no longer has, and asks Bambuddy nothing', async () => {
    const asked = noBambuddyRead()
    let read = false
    server.use(
      http.get(`/api/v1/printers/${H2C}/rack-usage`, () => {
        read = true
        return HttpResponse.json(
          { type: 'about:blank', title: 'Not Found', status: 404, detail: 'no printer has this id', reason: 'printer_not_found' },
          { status: 404 },
        )
      }),
    )
    const drawn: string[] = []
    renderPage(
      <HotendUsagePanel printers={[{ id: H2C, name: 'H2C', bambuddyId: 1, path: 'bambuddy' }]} onDrawn={() => drawn.push('drawn')} />,
    )
    await waitFor(() => expect(read).toBe(true))
    await waitFor(() => expect(screen.queryByText('Loading hotend usage')).toBeNull())
    expect(screen.queryByRole('region', { name: 'Hotend usage for H2C' })).toBeNull()
    expect(screen.queryByText(/could not be read/)).toBeNull()
    expect(drawn).toEqual([])
    expect(asked()).toBe(0)
  })

  it('names a failed read in one quiet note, not an alert (#2102)', async () => {
    server.use(
      http.get(`/api/v1/printers/${H2C}/rack-usage`, () => HttpResponse.json(rack(H2C, [USED]))),
      http.get(`/api/v1/printers/${P1S}/rack-usage`, () =>
        HttpResponse.json({ title: 'Service Unavailable', status: 503, detail: 'The database is out of reach.' }, { status: 503 }),
      ),
    )
    renderPage(<HotendUsagePanel printers={PRINTERS} />)

    expect(await screen.findByText(/Hotend usage could not be read for P1S \(The database is out of reach\.\)/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Hotend usage for H2C' })).toBeInTheDocument()
  })
})
