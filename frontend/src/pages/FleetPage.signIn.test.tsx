import { screen } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { expect, it } from 'vitest'
import { mockLoginEnabled } from '../mocks/features/auth'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { FleetPage } from './FleetPage'

// #9430 — off the LAN host, core's forward answers a caller who is not a person signed in
// themselves with the gate's 403 not_a_person (tools/go/core/fleet_proxy.go).
const NOT_A_PERSON = {
  type: 'https://scadbuddy.dev/problems/auth/forbidden',
  title: 'Error',
  status: 403,
  detail: 'Only a person signed in themselves may do this.',
  reason: 'not_a_person',
}

/** Core refuses every fleet read while `refusing.on`; then the mock fleet answers. */
function refuseFleet() {
  const refusing = { on: true }
  server.use(
    http.get('/fleet/api/:route', () =>
      refusing.on ? HttpResponse.json(NOT_A_PERSON, { status: 403, headers: { 'Content-Type': 'application/problem+json' } }) : undefined,
    ),
  )
  return refusing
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
  const refusing = refuseFleet()
  const { user } = renderPage(<FleetPage />)
  await screen.findByRole('heading', { name: 'Sign in to see the fleet' })
  refusing.on = false
  await user.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByRole('list', { name: 'Sessions' })).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'Sign in to see the fleet' })).not.toBeInTheDocument()
})
