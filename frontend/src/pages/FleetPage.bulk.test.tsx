import { screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { expect, it, onTestFinished, vi } from 'vitest'
import { isUserOnly } from '../agent/dom'
import type { FleetSession } from '../api/fleet'
import { CONTINUE_TEXT } from '../components/fleet/ContinueDialog'
import { QUEUE_WAIT_MS } from '../components/fleet/bulk'
import { FLEET_SESSIONS, LAPTOP, setFleetSessions } from '../mocks/features/fleet'
import { runAgain } from '../mocks/features/fleetArchive'
import { putInTmux, setFleetTmux, tmuxCommands } from '../mocks/features/fleetTmux'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { FleetPage } from './FleetPage'

/** #11536 — the checkboxes of the Fleet page's lists and the bar that acts on the ticked rows. */

const CILIUM = '3c9bebac'
const BOTH = 'c8b24e1d'
const STALE = '5d1e9a04'
const WAITS = '9a8b7c6d'
const LABEL_PRINT = 'e1a7c0de'

const tick = (label: string, ended = false) => screen.getByRole('checkbox', { name: ended ? new RegExp(`^Select session ${label} on `) : `Select session ${label}` })
const bar = () => screen.getByRole('region', { name: 'Actions on the selected sessions' })
const action = (name: string) => within(bar()).getByRole('button', { name: new RegExp(`^${name} \\d+ of the \\d+ selected$`) })

/** Opens the page with both lists read, and the bodies of the writes it sends to paths that end in `end`. */
async function open(end = '/continue') {
  const sent: unknown[] = []
  const seen = ({ request }: { request: Request }) => {
    if (request.method === 'GET' || !new URL(request.url).pathname.endsWith(end)) return
    void request
      .clone()
      .text()
      .then((body) => sent.push(body ? JSON.parse(body) : new URL(request.url).pathname))
  }
  server.events.on('request:start', seen)
  onTestFinished(() => server.events.removeListener('request:start', seen))
  const view = renderPage(<FleetPage />)
  await screen.findByRole('list', { name: 'Sessions' })
  await screen.findByRole('checkbox', { name: `Select session ${LABEL_PRINT} on ${LAPTOP.hostname}` })
  return { ...view, sent }
}

it('shows the bar while rows are ticked, with how many of them each action reaches', async () => {
  setFleetTmux({ send: true })
  const { user } = await open()
  await screen.findByRole('button', { name: `Type into session ${CILIUM} on ${LAPTOP.hostname}` })
  expect(screen.queryByRole('region', { name: 'Actions on the selected sessions' })).not.toBeInTheDocument()

  await user.click(tick(CILIUM))
  await user.click(tick(STALE))
  await user.click(tick(LABEL_PRINT, true))
  expect(within(bar()).getByText('3 selected')).toBeInTheDocument()
  expect(action('Refresh')).toHaveTextContent('Refresh 3')
  expect(action('Continue')).toHaveTextContent('Continue 1')
  expect(action('Type')).toHaveTextContent('Type 1')
  expect(action('Archive')).toHaveTextContent('Archive 1')
  // As its row's button, "Type" is the person's own: no assistant presses it.
  expect(isUserOnly(action('Type'))).toBe(true)

  // An action that reaches none of them says why.
  await user.click(tick(LABEL_PRINT, true))
  await user.click(tick(CILIUM))
  expect(action('Archive')).toBeDisabled()
  expect(action('Archive')).toHaveAccessibleDescription(/Archive: not ended\./)
  expect(action('Continue')).toHaveAccessibleDescription(/Continue: not seen lately\./)

  await user.click(within(bar()).getByRole('button', { name: 'Clear selection' }))
  expect(tick(STALE)).not.toBeChecked()
  expect(screen.queryByRole('region', { name: 'Actions on the selected sessions' })).not.toBeInTheDocument()
})

it('ticks every row a list shows, and leaves alone the ticked ones that a filter hides', async () => {
  const { user, sent } = await open()
  const all = screen.getByRole('checkbox', { name: 'Select all sessions shown' })
  await user.click(tick(CILIUM))
  expect(all).toHaveAttribute('data-state', 'indeterminate')
  await user.click(all)
  expect(all).toBeChecked()
  expect(within(bar()).getByText('6 selected')).toBeInTheDocument()

  await user.type(screen.getByRole('searchbox', { name: 'Search the sessions' }), 'cilium')
  expect(within(bar()).getByText('1 selected')).toBeInTheDocument()
  expect(await within(bar()).findByText('3 more hidden by the filters, and left alone.')).toBeInTheDocument()
  await user.click(action('Continue'))
  await user.click(within(await screen.findByRole('dialog', { name: 'Continue 1 session?' })).getByRole('button', { name: 'Send' }))
  expect(await within(bar()).findByText('Sent the message to 1 session.')).toBeInTheDocument()
  expect(sent).toEqual([{ session_id: FLEET_SESSIONS[0]!.session_id }])

  // The others are still ticked once the filter goes.
  await user.clear(screen.getByRole('searchbox', { name: 'Search the sessions' }))
  expect(within(bar()).getByText('3 selected')).toBeInTheDocument()
  await screen.findByRole('link', { name: 'label-print' })
  const again = screen.getByRole('checkbox', { name: 'Select all sessions shown' })
  await user.click(again)
  await user.click(again)
  expect(within(bar()).queryByText(/selected$/)).not.toBeInTheDocument()

  await user.click(await screen.findByRole('button', { name: 'Ended 2' }))
  await user.click(screen.getByRole('checkbox', { name: 'Select all sessions shown' }))
  expect(within(bar()).getByText('2 selected')).toBeInTheDocument()
})

it('archives the ended ones of a mixed selection and names the running ones it skipped', async () => {
  const { user, sent } = await open('/archived')
  await user.click(tick(CILIUM))
  await user.click(tick(LABEL_PRINT, true))
  await user.click(tick('b0b5ca1e', true))
  await user.click(action('Archive'))
  expect(await within(bar()).findByText('Archived 2 sessions.')).toBeInTheDocument()
  expect(within(bar()).getByText('Skipped 1, not ended: clusters-ad')).toBeInTheDocument()
  expect(sent).toEqual([{ archived: true }, { archived: true }])
  expect(await screen.findByRole('button', { name: 'Ended 0' })).toBeInTheDocument()
  // The one it skipped stays ticked, for another action.
  expect(tick(CILIUM)).toBeChecked()

  // An archived one can be refreshed there, and not archived again.
  await user.click(screen.getByRole('button', { name: 'Archived 3' }))
  await screen.findByRole('link', { name: 'dns-cleanup' })
  await user.click(tick(LABEL_PRINT, true))
  expect(action('Archive')).toHaveAccessibleDescription(/Archive: already archived\./)
  await user.click(within(bar()).getByRole('button', { name: 'Clear selection' }))
  await user.click(within(bar()).getByRole('button', { name: 'Dismiss the result' }))
  expect(screen.queryByRole('region', { name: 'Actions on the selected sessions' })).not.toBeInTheDocument()
})

it('keeps ticked only the sessions an action failed on, and says why', async () => {
  const { user } = await open()
  await user.click(tick(LABEL_PRINT, true))
  await user.click(tick('b0b5ca1e', true))
  runAgain('e1a7c0de-1111-4000-8000-000000000001')
  await user.click(action('Archive'))
  expect(await within(bar()).findByText('Archived 1 session.')).toBeInTheDocument()
  expect(within(bar()).getByText('Failed 1, the session still runs on that machine: end it first: label-print')).toBeInTheDocument()
})

it('unticks a row that left its list, so that no filter counts it as hidden', async () => {
  const { user } = await open()
  await user.click(tick(LABEL_PRINT, true))
  await user.click(tick(CILIUM))
  await user.click(screen.getByRole('button', { name: `Archive session ${LABEL_PRINT} on ${LAPTOP.hostname}` }))
  expect(await within(bar()).findByText('1 selected')).toBeInTheDocument()
  setFleetSessions(FLEET_SESSIONS.slice(1))
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Actions on the selected sessions' })).not.toBeInTheDocument())
  await user.click(within(screen.getByRole('group', { name: 'Show the sessions of' })).getByRole('button', { name: /^builder-01 / }))
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Select session 9a8b7c6d' })).not.toBeInTheDocument())
  expect(screen.queryByRole('region', { name: 'Actions on the selected sessions' })).not.toBeInTheDocument()
})

it('refreshes each ticked session from each of its machines, and its row says where its files are', async () => {
  const { user, sent } = await open('/refresh')
  await user.click(tick(BOTH))
  await user.click(tick(LABEL_PRINT, true))
  await user.click(action('Refresh'))
  expect(await within(bar()).findByText('Asked for the files of 2 sessions. Each row says when they are in.')).toBeInTheDocument()
  expect(sent).toHaveLength(3)
  const sending = `Sending the files still on ${LAPTOP.hostname}`
  await waitFor(() => expect(screen.getAllByText(sending)).toHaveLength(2))
  expect(tick(BOTH)).not.toBeChecked()
})

it('continues the live ones with one message, and says which were told less than a minute ago', async () => {
  const { user, sent } = await open()
  await user.click(tick(CILIUM))
  await user.click(tick(WAITS))
  await user.click(tick(STALE))
  await user.click(action('Continue'))
  const dialog = await screen.findByRole('dialog', { name: 'Continue 2 sessions?' })
  expect(dialog).toHaveTextContent(`Skips ${STALE} (not seen lately)`)
  const message = within(dialog).getByLabelText('Message')
  expect(message).toHaveValue(CONTINUE_TEXT)
  await user.clear(message)
  expect(within(dialog).getByRole('button', { name: 'Send' })).toBeDisabled()
  await user.type(message, 'Merge it')
  expect(sent).toHaveLength(0)
  await user.click(within(dialog).getByRole('button', { name: 'Send' }))
  expect(await within(bar()).findByText('Sent the message to 2 sessions.')).toBeInTheDocument()
  expect(sent.map((body) => (body as { text: string }).text)).toEqual(['Merge it', 'Merge it'])

  await user.click(tick(CILIUM))
  await user.click(tick(BOTH))
  await user.click(action('Continue'))
  await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Send' }))
  expect(await within(bar()).findByText('Failed 1, told less than a minute ago: clusters-ad')).toBeInTheDocument()
  expect(within(bar()).getByText('Sent the message to 1 session.')).toBeInTheDocument()
  // Only the one it failed on is left, so a second try reaches no other.
  expect(tick(CILIUM)).toBeChecked()
  expect(tick(BOTH)).not.toBeChecked()
})

it('counts the ticked ended sessions that a machine hides, and unticks them for the archived ones', async () => {
  const { user } = await open()
  await user.click(tick(LABEL_PRINT, true))
  await user.click(tick('b0b5ca1e', true))
  const machines = screen.getByRole('group', { name: 'Show the sessions of' })
  await user.click(within(machines).getByRole('button', { name: /^builder-01 / }))
  expect(await within(bar()).findByText('1 selected')).toBeInTheDocument()
  expect(within(bar()).getByText('1 more hidden by the filters, and left alone.')).toBeInTheDocument()
  await user.click(within(machines).getByRole('button', { name: 'All machines' }))
  expect(await within(bar()).findByText('2 selected')).toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Archived 1' }))
  await screen.findByRole('link', { name: 'dns-cleanup' })
  expect(screen.queryByRole('region', { name: 'Actions on the selected sessions' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: /^All \d+$/ }))
  await screen.findByRole('link', { name: 'label-print' })
  expect(tick(LABEL_PRINT, true)).not.toBeChecked()
})

it('types one text into the sessions in tmux, and warns about one that waits for an answer', async () => {
  setFleetTmux({ send: true })
  const waits: FleetSession[] = FLEET_SESSIONS.map((session) => (session.handle === WAITS ? { ...session, hosts: session.hosts.map((host) => ({ ...host, status: 'waiting' })) } : session))
  setFleetSessions(waits)
  putInTmux(FLEET_SESSIONS.find((session) => session.handle === WAITS)!.session_id)
  const { user } = await open()
  await screen.findByRole('button', { name: `Type into session ${WAITS} on ${LAPTOP.hostname}` })
  await user.click(screen.getByRole('checkbox', { name: 'Select all sessions shown' }))
  await user.click(action('Type'))
  const dialog = await screen.findByRole('dialog', { name: 'Type into 2 sessions' })
  expect(isUserOnly(dialog)).toBe(true)
  expect(dialog).toHaveTextContent(`One waits for your answer, and this text answers it: ${WAITS}`)
  expect(dialog).toHaveTextContent(`Skips ${BOTH}, ${STALE} (not in tmux)`)
  await user.type(within(dialog).getByLabelText('Text'), 'run the tests')
  await user.click(within(dialog).getByRole('button', { name: 'Send' }))
  expect(await within(bar()).findByText('Sent the text to 2 sessions. Each row says when it is typed.')).toBeInTheDocument()
  expect(tmuxCommands().map((command) => [command.kind, command.text_length])).toEqual([
    ['send', 13],
    ['send', 13],
  ])
  expect(within(screen.getByRole('list', { name: 'Sessions' })).getAllByText('13 characters: waiting for fleetd')).toHaveLength(2)
})

it('waits for room in a machine’s full queue, and types then', async () => {
  setFleetTmux({ send: true })
  let full = 2
  server.use(
    http.post('/api/v1/fleet/sessions/:sessionId/tmux-send', () => {
      if (full-- <= 0) return undefined
      return HttpResponse.json({ status: 409, detail: 'that machine already has 20 commands waiting for its fleetd', reason: 'too-many-commands' }, { status: 409, headers: { 'Content-Type': 'application/problem+json' } })
    }),
  )
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => void vi.useRealTimers())
  const { user } = renderPage(<FleetPage />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
  await screen.findByRole('button', { name: `Type into session ${CILIUM} on ${LAPTOP.hostname}` })
  await user.click(tick(CILIUM))
  await user.click(action('Type'))
  const dialog = await screen.findByRole('dialog')
  await user.type(within(dialog).getByLabelText('Text'), 'go on')
  await user.click(within(dialog).getByRole('button', { name: 'Send' }))
  expect(await within(bar()).findByText('Sending the text, 0 of 1')).toBeInTheDocument()
  expect(action('Refresh')).toBeDisabled()
  await waitFor(() => expect(full).toBe(1))
  await vi.advanceTimersByTimeAsync(QUEUE_WAIT_MS)
  await waitFor(() => expect(full).toBe(0))
  await vi.advanceTimersByTimeAsync(QUEUE_WAIT_MS)
  expect(await within(bar()).findByText('Sent the text to 1 session. Each row says when it is typed.')).toBeInTheDocument()
  expect(tmuxCommands()).toHaveLength(1)
})
