import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, expect, it } from 'vitest'
import { resetRealtime } from '../lib/realtime'
import { BUILDER, LAPTOP } from '../mocks/features/fleet'
import { answerPush, endFleetSession, endedSession } from '../mocks/features/fleetArchive'
import { FLEET_SESSION_ID } from '../mocks/features/fleetSession'
import { setUploads } from '../mocks/features/fleetUploads'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { FleetPage } from './FleetPage'
import { FleetSessionPage, PUSH_REREAD_MS } from './FleetSessionPage'

/** #11588 — the badge of a session's files that are only on its machine, on the Fleet page's lists and on the session's own page. */

afterEach(() => resetRealtime())

const CILIUM = '3c9bebac-e652-4625-a8da-5b721515d93c'
const BOTH = 'c8b24e1d-2d5f-4b20-a63e-32f21dc29980'
const LABEL_PRINT = 'e1a7c0de-1111-4000-8000-000000000001'
const row = async (list: string, label: string) => {
  const box = await within(await screen.findByRole('list', { name: list })).findByRole('checkbox', { name: new RegExp(`^Select session ${label}`) })
  return box.closest('li')!
}

it('marks each running and ended session whose files are not all uploaded', async () => {
  setUploads(CILIUM, LAPTOP.id, { files: 12, unsent: 3 })
  setUploads(BOTH, LAPTOP.id)
  setUploads(BOTH, BUILDER.id, { counted_at: null })
  setUploads(LABEL_PRINT, LAPTOP.id, { files: 2, unsent: 2 })
  const { user } = renderPage(<FleetPage />)
  expect(await within(await row('Sessions', '3c9bebac')).findByText('3 not uploaded')).toBeInTheDocument()
  // Every file of its first machine is in, and the second machine never said.
  const both = await row('Sessions', 'c8b24e1d')
  expect(within(both).getByText(`Uploads not known on ${BUILDER.hostname}`)).toBeInTheDocument()
  expect(within(both).queryByText(/not uploaded/)).not.toBeInTheDocument()
  expect(within(await row('Ended sessions, not archived', 'e1a7c0de')).getByText('2 not uploaded')).toBeInTheDocument()

  // The next read takes it away once the files are in; a failed one keeps the badges.
  setUploads(CILIUM, LAPTOP.id)
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  await waitFor(() => expect(screen.queryByText('3 not uploaded')).not.toBeInTheDocument())
  server.use(http.get('/api/v1/fleet/uploads', () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Reload list' })).toBeEnabled())
  expect(screen.getByText(`Uploads not known on ${BUILDER.hostname}`)).toBeInTheDocument()
})

const open = () => renderPage(<FleetSessionPage />, { route: `/fleet/sessions/${FLEET_SESSION_ID}`, path: '/fleet/sessions/:id' })

it('says on the session’s page how many files are left, or that every one is in', async () => {
  setUploads(FLEET_SESSION_ID, LAPTOP.id, { files: 12, unsent: 3 })
  const { unmount } = open()
  expect(await screen.findByText(`3 of its 12 files are not uploaded yet, only on ${LAPTOP.hostname}.`)).toBeInTheDocument()
  unmount()
  setUploads(FLEET_SESSION_ID, LAPTOP.id)
  open()
  expect(await screen.findByText('Every file is in ScadBuddy.')).toBeInTheDocument()
})

it('leaves the word to a refresh while it runs, and takes it back after', async () => {
  endFleetSession(endedSession(FLEET_SESSION_ID))
  setUploads(FLEET_SESSION_ID, LAPTOP.id, { files: 5, unsent: 2 })
  const { user } = open()
  await screen.findByText(/^2 of its 5 files are not uploaded yet/)
  await user.click(screen.getByRole('button', { name: /^Refresh/ }))
  expect(await screen.findByText(`Sending the files still on ${LAPTOP.hostname}`)).toBeInTheDocument()
  expect(screen.queryByText(/not uploaded yet/)).not.toBeInTheDocument()
  answerPush(FLEET_SESSION_ID, 5, 0)
  setUploads(FLEET_SESSION_ID, LAPTOP.id)
  expect(await screen.findByText('Every file is in ScadBuddy.', undefined, { timeout: PUSH_REREAD_MS + 3_000 })).toBeInTheDocument()
  expect(screen.queryByText('All 5 files are in ScadBuddy')).not.toBeInTheDocument()
}, PUSH_REREAD_MS + 10_000)
