import { screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { server } from '../../../mocks/server'
import { ScanPage } from '../../../pages/filament/ScanPage'
import { renderPage } from '../../../test/utils'
import { INTAKE_WRITES } from '../../../lib/intake'

const open = () => renderPage(<ScanPage />, { route: '/scan', path: '/scan' })

/** The run starts the page sends, with their bodies. */
function starts() {
  const bodies: unknown[] = []
  const listener = ({ request }: { request: Request }) => {
    if (request.method === 'POST' && /\/workflows\/[^/]+\/runs$/.test(new URL(request.url).pathname)) void request.clone().json().then((body) => bodies.push(body))
  }
  server.events.on('request:start', listener)
  return { bodies, off: () => server.events.removeListener('request:start', listener) }
}

describe('intake on the scan page (#9484)', () => {
  it('starts the intake flow with a grant for its writes and shows its question in place', async () => {
    const seen = starts()
    const { user } = open()
    await user.click(await screen.findByRole('button', { name: 'Start intake' }))
    expect(await screen.findByRole('heading', { name: 'Scan the items' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Open the run/ })).toHaveAttribute('href', expect.stringMatching(/^\/workflows\/runs\//))
    // The page's own readers stand down while the intake shows.
    expect(screen.queryByText('Open this page in Chrome on Android')).toBeNull()
    await waitFor(() => expect(seen.bodies).toHaveLength(1))
    const grant = (seen.bodies[0] as { grant: { rules: { fn: string; tool: string }[]; expires_at: string } }).grant
    expect(grant.rules.map((rule) => rule.tool)).toEqual(INTAKE_WRITES)
    expect(Date.parse(grant.expires_at)).toBeGreaterThan(Date.now())
    seen.off()
  })

  it('opens the open run again instead of starting a second one', async () => {
    const first = open()
    await first.user.click(await screen.findByRole('button', { name: 'Start intake' }))
    await screen.findByRole('heading', { name: 'Scan the items' })
    first.unmount()

    const seen = starts()
    const { user } = open()
    await user.click(await screen.findByRole('button', { name: 'Go on with intake' }))
    expect(await screen.findByRole('heading', { name: 'Scan the items' })).toBeInTheDocument()
    expect(seen.bodies).toHaveLength(0)
    seen.off()
  })

  it('leaves the run for later and shows the page again', async () => {
    const { user } = open()
    await user.click(await screen.findByRole('button', { name: 'Start intake' }))
    await screen.findByRole('heading', { name: 'Scan the items' })
    await user.click(screen.getByRole('button', { name: 'Leave it for later' }))
    expect(screen.queryByRole('heading', { name: 'Intake' })).toBeNull()
    expect(await screen.findByRole('button', { name: 'Go on with intake' })).toBeInTheDocument()
  })
})
