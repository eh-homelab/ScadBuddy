import { screen, waitFor, within } from '@testing-library/react'
import type * as Three from 'three'
import { useLocation } from 'react-router'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { server } from './mocks/server'
import { renderPage } from './test/utils'

// #2356 — whether three.js was evaluated: the mock's factory runs only on its first import.
const three = vi.hoisted(() => ({ loaded: false }))
vi.mock('three', async (actual) => {
  three.loaded = true
  return await actual<typeof Three>()
})

// The shell's ActivityBell reads settings, then the followed activity, on mount. A case
// that ends with either in flight lets it land after the environment is torn down, and
// its setState then throws "window is not defined" (#2983's CI). Counted per case, so
// each can wait until the shell's reads are answered.
function settled() {
  const started: string[] = []
  const answered: string[] = []
  const name = ({ request }: { request: Request }) =>
    `${request.method} ${new URL(request.url).pathname}`
  const onStart = (event: { request: Request }) => started.push(name(event))
  const onAnswer = (event: { request: Request }) => answered.push(name(event))
  server.events.on('request:start', onStart)
  server.events.on('response:mocked', onAnswer)
  onTestFinished(() => {
    server.events.removeListener('request:start', onStart)
    server.events.removeListener('response:mocked', onAnswer)
  })
  return () =>
    waitFor(() => {
      expect(answered).toContain('GET /api/v1/activity')
      expect(answered.length).toBe(started.length)
    })
}

/** Where the router is: its path, query and hash. */
function Location() {
  const location = useLocation()
  return <output data-testid="location">{`${location.pathname}${location.search}${location.hash}`}</output>
}

describe('App routes (#2356)', () => {
  it('loads no 3D code for a page that draws none, and loads a page’s own chunk on demand', async () => {
    // From a fresh module graph, so no case before this one has already imported three.
    vi.resetModules()
    three.loaded = false
    const { App } = await import('./App')
    const done = settled()
    renderPage(<App />, { route: '/settings' })
    // While the chunk loads, a screen reader is told so.
    expect(screen.getByRole('status')).toHaveTextContent('Loading')
    expect(await screen.findByRole('heading', { name: 'Printers › Printers', level: 1 })).toBeInTheDocument()
    expect(three.loaded).toBe(false)
    await done()
  })

  // A lazy page is looked up by its export's name, which no type checks: one renamed
  // would leave its route blank.
  it.each([
    ['/history', 'History'],
    ['/m/chunky-name-sign/prints', 'Prints'],
    // #6262 — `/filament` opens on the Spools tab.
    ['/filament', 'Filament'],
    ['/filament/ledger', 'Filament'],
    // #7067 — the Inventory area.
    ['/inventory', 'Inventory'],
    ['/inventory/kinds', 'Item kinds'],
    // #7067 — the old parts page opens the Inventory on the parts' kind (`PARTS_KIND`).
    ['/orders/parts', 'Inventory'],
    // The hand-held Scan mode (#7273): top-level, with a nav entry.
    ['/scan', 'Scan'],
  ])('renders %s through its lazy chunk', async (route, heading) => {
    const { App } = await import('./App')
    const done = settled()
    renderPage(<App />, { route })
    expect(await screen.findByRole('heading', { name: heading, level: 1 })).toBeInTheDocument()
    await done()
  })

  it('redirects /filament/scan to /scan, where the nav marks Scan current', async () => {
    const { App } = await import('./App')
    const done = settled()
    renderPage(<App />, { route: '/filament/scan' })
    expect(await screen.findByRole('heading', { name: 'Scan', level: 1 })).toBeInTheDocument()
    const nav = screen.getByRole('navigation', { name: 'Main' })
    const link = within(nav).getByRole('link', { name: 'Scan' })
    expect(link).toHaveAttribute('href', '/scan')
    await waitFor(() => expect(link).toHaveAttribute('aria-current', 'page'))
    await done()
  })

  it('marks Printers current on /printers/:id', async () => {
    const { App } = await import('./App')
    const done = settled()
    renderPage(<App />, { route: '/printers/00000000-0000-4000-8000-000000000001' })
    const nav = screen.getByRole('navigation', { name: 'Main' })
    const link = within(nav).getByRole('link', { name: 'Printers' })
    await waitFor(() => expect(link).toHaveAttribute('aria-current', 'page'))
    expect(await screen.findByRole('heading', { name: 'Printers', level: 1 })).toBeInTheDocument()
    await done()
  })

  it('marks History current on /history/35', async () => {
    const { App } = await import('./App')
    const done = settled()
    renderPage(<App />, { route: '/history/35' })
    const nav = screen.getByRole('navigation', { name: 'Main' })
    const link = within(nav).getByRole('link', { name: 'History' })
    expect(link).toHaveAttribute('href', '/history')
    await waitFor(() => expect(link).toHaveAttribute('aria-current', 'page'))
    await done()
  })
})

// #9561 — Prints became History; a saved `/prints…` link keeps its path, query and hash.
describe('the old /prints links', () => {
  it.each([
    ['redirects /prints?status=failed&view=list to /history with the same query', '/prints?status=failed&view=list', '/history?status=failed&view=list'],
    ['redirects /prints/35#photos to /history/35#photos', '/prints/35#photos', '/history/35#photos'],
    ['redirects /prints/queue/260 to /history/queue/260', '/prints/queue/260', '/history/queue/260'],
    ['keeps a percent-encoded segment encoded', '/prints/a%3Fb%23c?x=1#h', '/history/a%3Fb%23c?x=1#h'],
    ['strips the prefix in any case', '/Prints/35#photos', '/history/35#photos'],
  ])('%s', async (_name, from, to) => {
    const { App } = await import('./App')
    const done = settled()
    renderPage(
      <>
        <App />
        <Location />
      </>,
      { route: from },
    )
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(to))
    expect(screen.getByTestId('location').textContent).toBe(to)
    await done()
  })
})
