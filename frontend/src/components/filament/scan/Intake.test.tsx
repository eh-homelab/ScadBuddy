import { readFileSync } from 'node:fs'
import { screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { api } from '../../../api/client'
import { server } from '../../../mocks/server'
import { ScanPage } from '../../../pages/filament/ScanPage'
import { renderPage } from '../../../test/utils'
import { INTAKE_WRITES } from '../../../lib/intake'

const open = () => renderPage(<ScanPage />, { route: '/scan', path: '/scan' })

/** The run starts the page sends, with their bodies and paths. */
function starts() {
  const bodies: unknown[] = []
  const paths: string[] = []
  const listener = ({ request }: { request: Request }) => {
    const path = new URL(request.url).pathname
    if (request.method === 'POST' && /\/workflows\/[^/]+\/runs$/.test(path)) {
      paths.push(path)
      void request.clone().json().then((body) => bodies.push(body))
    }
  }
  server.events.on('request:start', listener)
  return { bodies, paths, off: () => server.events.removeListener('request:start', listener) }
}

const WRITES = JSON.parse(readFileSync(`${import.meta.dirname}/../../../../../test-fixtures/flows/intake-writes.json`, 'utf8')) as { writes: string[] }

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
    expect(seen.paths).toEqual(['/api/v1/workflows/def-intake/runs'])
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

  it('grants exactly the writes the server checks against the script', () => {
    expect(INTAKE_WRITES).toEqual(WRITES.writes)
  })

  it('starts an edited intake flow without a grant and says why each write asks', async () => {
    await api.registerFlow({ name: 'intake', script: 'async def main():\n    return {"rows": []}\n' })
    const seen = starts()
    const { user } = open()
    await user.click(await screen.findByRole('button', { name: 'Start intake' }))
    expect(await screen.findByRole('note')).toHaveTextContent('edited version of the flow, so it has no grant')
    await waitFor(() => expect(seen.bodies).toHaveLength(1))
    expect(seen.paths).toEqual(['/api/v1/workflows/def-intake-2/runs'])
    expect(seen.bodies[0]).not.toHaveProperty('grant')
    seen.off()
  })
})
