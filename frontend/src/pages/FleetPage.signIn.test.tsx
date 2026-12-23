import { screen } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { expect, it, vi } from 'vitest'
import { mockLoginEnabled } from '../mocks/features/auth'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { FleetPage } from './FleetPage'
import { signIn } from '../lib/signIn'
import type * as SignIn from '../lib/signIn'

// The sign-in itself (a popup in Bambuddy's frame) is lib/signIn's; here it only answers.
vi.mock('../lib/signIn', async (original) => {
  const actual = await original<typeof SignIn>()
  return { ...actual, signIn: vi.fn(actual.signIn) }
})

// #9430 — off the LAN host, core's forward answers a caller who is not a person signed in
// themselves with the gate's 403 not_a_person (tools/go/core/fleet_proxy.go).
const NOT_A_PERSON = {
  type: 'https://scadbuddy.dev/problems/auth/forbidden',
  title: 'Error',
  status: 403,
  detail: 'Only a person signed in themselves may do this.',
  reason: 'not_a_person',
}

/**
 * Core answers every fleet read as `fleet.mode` says: `refuse` is the 403, `fail` a 503 and
 * `pass` lets the mock fleet answer. `sessionReads` counts the sessions reads.
 */
function refuseFleet(mode: 'refuse' | 'fail' | 'pass' = 'refuse') {
  const fleet = { mode, sessionReads: 0 }
  server.use(
    http.get('/fleet/api/:route', ({ params }) => {
      if (params.route === 'sessions') fleet.sessionReads++
      if (fleet.mode === 'refuse') return HttpResponse.json(NOT_A_PERSON, { status: 403, headers: { 'Content-Type': 'application/problem+json' } })
      if (fleet.mode === 'fail')
        return HttpResponse.json({ status: 503, detail: 'the fleet server did not answer' }, { status: 503, headers: { 'Content-Type': 'application/problem+json' } })
      return undefined
    }),
  )
  return fleet
}

it('asks a person to sign in when core refuses the fleet, with no raw 403 (#9430)', async () => {
  mockLoginEnabled()
  refuseFleet()
  renderPage(<FleetPage />)
  expect(await screen.findByRole('heading', { name: 'Sign in to see the fleet' })).toBeInTheDocument()
  expect(await screen.findByRole('button', { name: 'Sign in' })).toBeEnabled()
  expect(screen.queryByText(/Could not read the sessions/)).not.toBeInTheDocument()
  expect(screen.queryByText(/HTTP 403|Only a person signed in themselves/)).not.toBeInTheDocument()
})

it('shows the fleet once a read is let through (#9430)', async () => {
  const fleet = refuseFleet()
  const { user } = renderPage(<FleetPage />)
  await screen.findByRole('heading', { name: 'Sign in to see the fleet' })
  fleet.mode = 'pass'
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await screen.findByRole('list', { name: 'Sessions' })).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'Sign in to see the fleet' })).not.toBeInTheDocument()
})

it('shows no Continue all beside the sign-in view after an earlier read passed (#9913)', async () => {
  const fleet = refuseFleet('pass')
  const { user } = renderPage(<FleetPage />)
  await screen.findByRole('list', { name: 'Sessions' })
  expect(screen.getByRole('button', { name: 'Continue all live sessions' })).toBeInTheDocument()
  fleet.mode = 'refuse'
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  await screen.findByRole('heading', { name: 'Sign in to see the fleet' })
  expect(screen.queryByRole('button', { name: 'Continue all live sessions' })).not.toBeInTheDocument()
})

it('shows a later failure that is not a sign-in refusal in place of the sign-in view (#9913)', async () => {
  const fleet = refuseFleet()
  const { user } = renderPage(<FleetPage />)
  await screen.findByRole('heading', { name: 'Sign in to see the fleet' })
  fleet.mode = 'fail'
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await screen.findByText(/^Could not read the sessions/)).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'Sign in to see the fleet' })).not.toBeInTheDocument()
})

it('reads the fleet again once Sign in answers signed in, as it does in a frame (#9913)', async () => {
  mockLoginEnabled()
  const fleet = refuseFleet()
  vi.mocked(signIn).mockImplementationOnce(() => {
    fleet.mode = 'pass'
    return Promise.resolve({ login_enabled: true, signed_in: true } as Awaited<ReturnType<typeof signIn>>)
  })
  const { user } = renderPage(<FleetPage />)
  await screen.findByRole('heading', { name: 'Sign in to see the fleet' })
  const reads = fleet.sessionReads
  await user.click(await screen.findByRole('button', { name: 'Sign in' }))
  expect(await screen.findByRole('list', { name: 'Sessions' })).toBeInTheDocument()
  expect(fleet.sessionReads).toBeGreaterThan(reads)
  expect(screen.queryByRole('heading', { name: 'Sign in to see the fleet' })).not.toBeInTheDocument()
})
