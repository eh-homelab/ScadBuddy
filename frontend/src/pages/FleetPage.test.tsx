import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { Route, Routes } from 'react-router'
import { expect, it, onTestFinished, vi } from 'vitest'
import { isUserOnly } from '../agent/dom'
import type { FleetRotation, FleetSession } from '../api/fleet'
import { sendFleetText, spawnFleetSession } from '../api/fleetTmux'
import { BUILDER, FLEET_ROTATIONS, FLEET_SESSIONS, LAPTOP, failNextContinue, reset as resetFleet, setFleetAbsent, setFleetRotations, setFleetSessions, setRotationsAbsent } from '../mocks/features/fleet'
import { answerPush, endFleetSession, endedSession, latePush, refuseEndedSessions, runAgain } from '../mocks/features/fleetArchive'
import { captureLoginsOnBuilder, limitLogin, machineLoginChanges, planLogin, ranLoginChoice, refuseMachineLogins, setMachineLoginsAbsent } from '../mocks/features/fleetMachineLogins'
import { ranFleetRescan, refuseFleetRescans } from '../mocks/features/fleetRescans'
import { addShell, shellAsks } from '../mocks/features/fleetShells'
import { addIdleMachine, addKnownDir, paneLater, putInTmux, ranTmuxCommand, refuseTmux, setFleetTmux, tmuxCommands } from '../mocks/features/fleetTmux'
import { server } from '../mocks/server'
import { ENDED_PAGE } from '../components/fleet/useEndedSessions'
import { PUSH_POLL_MS } from '../components/fleet/useAskedPushes'
import { TMUX_POLL_MS } from '../components/fleet/useFleetTmux'
import { LOGINS_POLL_MS } from '../components/fleet/useMachineLogins'
import { renderPage } from '../test/utils'
import { FLEET_POLL_MS, FleetPage, ROTATIONS_PAGE, SESSIONS_PAGE } from './FleetPage'

const sessionList = async () => screen.findByRole('list', { name: 'Sessions' })
const allRows = (list: HTMLElement) => within(list).getAllByRole('listitem')
/** Whether a row is an ended session's: its checkbox names the machine it ended on. */
const isEnded = (row: HTMLElement) => within(row).queryByRole('checkbox', { name: /^Select session \S+ on / }) !== null
/** The running sessions' rows, and the ended ones' under them in the same list (#11662). */
const rows = (list: HTMLElement) => allRows(list).filter((row) => !isEnded(row))
const endedRows = (list: HTMLElement) => allRows(list).filter(isEnded)
/** The row whose session has this handle. */
const rowOf = (list: HTMLElement, label: string) => rows(list).find((row) => within(row).queryByRole('group', { name: `Actions on session ${label}` }))!
const heading = (row: HTMLElement) => within(row).getByRole('heading', { level: 3 }).textContent

const one = FLEET_SESSIONS[0]!
const manySessions = (n: number): FleetSession[] =>
  Array.from({ length: n }, (_, i) => ({
    ...one,
    session_id: `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`,
    handle: `s${String(i).padStart(3, '0')}`,
    hosts: one.hosts.map((host) => ({ ...host, name: null })),
  }))

const manyRotations = (n: number): FleetRotation[] =>
  Array.from({ length: n }, (_, i) => ({
    ...FLEET_ROTATIONS[0]!,
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    reason: `reason-${i}`,
    rotated_at: new Date(Date.now() - (i + 1) * 60_000).toISOString(),
    sessions: [],
  }))

it('lists the sessions by what they are doing, each with its name, its repository and branch, and its machine', async () => {
  const waiting: FleetSession = { ...one, session_id: '7e57ab1e-0000-4000-8000-000000000000', handle: '7e57ab1e', summary: null, hosts: [{ ...one.hosts[0]!, name: 'zebra-print', status: 'waiting' }] }
  const idle: FleetSession = { ...waiting, session_id: '1d1e0000-0000-4000-8000-000000000000', handle: '1d1e0000', hosts: [{ ...one.hosts[0]!, name: 'a-fix', status: 'idle' }] }
  setFleetSessions([idle, ...FLEET_SESSIONS, waiting])
  renderPage(<FleetPage />)
  const list = await sessionList()
  // What waits on the person, then the working ones, a background command, the idle ones, and the stale one.
  expect(rows(list).map(heading)).toEqual(['zebra-print', '9a8b7c6d', 'c8b24e1d', 'clusters-ad', 'a-fix', '5d1e9a04'])
  expect(within(rows(list)[0]!).getByText('Needs you')).toBeInTheDocument()
  expect(within(rows(list)[1]!).getByText('Working')).toBeInTheDocument()
  const shell = rows(list)[3]!
  expect(within(shell).getByText('Background command')).toBeInTheDocument()
  // Its name is the title, and its handle stays beside it.
  expect(within(shell).getByText('3c9bebac')).toBeInTheDocument()
  expect(within(shell).getByText('docs/primary-cilium-bgp-plan')).toBeInTheDocument()
  expect(within(shell).getByText(`on ${LAPTOP.hostname}`)).toBeInTheDocument()
  expect(within(rows(list)[4]!).getByText('Idle')).toBeInTheDocument()
  const stale = rows(list)[5]!
  expect(within(stale).getByText('Not seen lately')).toBeInTheDocument()
  expect(within(stale).getByText(/^Seen .* ago$/)).toBeInTheDocument()
  // A login limit that still holds shows on the row.
  expect(within(rowOf(list, 'c8b24e1d')).getByText(/^Login limited, resets in /)).toBeInTheDocument()
})

it('folds out what each machine reported and the issues the session named under "Details"', async () => {
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  const both = rowOf(list, 'c8b24e1d')
  expect(within(both).queryByLabelText(`On ${LAPTOP.hostname}`)).not.toBeInTheDocument()
  const details = within(both).getByRole('button', { name: 'Details of session c8b24e1d' })
  await user.click(details)
  expect(details).toHaveAttribute('aria-expanded', 'true')
  const laptop = within(both).getByLabelText(`On ${LAPTOP.hostname}`)
  expect(within(laptop).getByText('feat/7994-fleet-page')).toBeInTheDocument()
  expect(within(laptop).getByText('/home/elan/repos/eh-homelab/ScadBuddy')).toBeInTheDocument()
  expect(within(laptop).getByText('2.1.332')).toBeInTheDocument()
  expect(within(laptop).getByText('/home/elan/.claude')).toBeInTheDocument()
  expect(within(laptop).getByText('Work …9f2c')).toBeInTheDocument()
  expect(within(laptop).getByText(/^Limited .* ago$/)).toBeInTheDocument()
  expect(within(laptop).getByText(/^, resets in /)).toBeInTheDocument()
  const builder = within(both).getByLabelText(`On ${BUILDER.hostname}`)
  expect(within(builder).getByText('Spare …07ab')).toBeInTheDocument()
  expect(within(builder).queryByText('Rate limit')).not.toBeInTheDocument()
  const refs = await within(both).findByRole('list', { name: 'Issues and pull requests it named' })
  expect(within(refs).getByRole('link', { name: 'eh-homelab/ScadBuddy#9414' })).toHaveAttribute('href', 'https://github.com/eh-homelab/ScadBuddy/issues/9414')
  await user.click(details)
  expect(within(both).queryByLabelText(`On ${LAPTOP.hostname}`)).not.toBeInTheDocument()

  const stale = rowOf(list, '5d1e9a04')
  await user.click(within(stale).getByRole('button', { name: 'Details of session 5d1e9a04' }))
  expect(within(stale).getByText('None reported')).toBeInTheDocument()
  const removed = rowOf(list, '9a8b7c6d')
  await user.click(within(removed).getByRole('button', { name: 'Details of session 9a8b7c6d' }))
  expect(within(removed).getByText('A removed login')).toBeInTheDocument()
})

it('gets the missing files of a session from its row, and says there when they are in', async () => {
  const session = 'c8b24e1d-2d5f-4b20-a63e-32f21dc29980'
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => void vi.useRealTimers())
  const { user } = renderPage(<FleetPage />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
  const list = await sessionList()
  // Every row has one, for each of its machines.
  expect(rows(list).every((row) => within(row).queryAllByRole('button', { name: /^Refresh session / }).length > 0)).toBe(true)
  const row = rowOf(list, 'c8b24e1d')
  await user.click(within(row).getByRole('button', { name: `Refresh session c8b24e1d from ${LAPTOP.hostname}` }))
  expect(await within(row).findByText(`Sending the files still on ${LAPTOP.hostname}`)).toBeInTheDocument()

  answerPush(session, 5, 2)
  await vi.advanceTimersByTimeAsync(PUSH_POLL_MS)
  expect(await within(row).findByText(`Sending its files: 2 of 5 left on ${LAPTOP.hostname}`)).toBeInTheDocument()
  answerPush(session, 5, 0)
  await vi.advanceTimersByTimeAsync(PUSH_POLL_MS)
  expect(await within(row).findByText('All 5 files are in ScadBuddy; new ones follow')).toBeInTheDocument()
})

it('says no new files follow from a machine that no longer reports', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => void vi.useRealTimers())
  const session = FLEET_SESSIONS.find((known) => known.handle === 'c8b24e1d')!
  setFleetSessions([{ ...session, hosts: session.hosts.map((host) => ({ ...host, stale: true })) }])
  const { user } = renderPage(<FleetPage />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
  const row = rowOf(await sessionList(), 'c8b24e1d')
  await user.click(within(row).getByRole('button', { name: `Refresh session c8b24e1d from ${LAPTOP.hostname}` }))
  expect(await within(row).findByText(/^Sending the files still on /)).toBeInTheDocument()
  answerPush(session.session_id, 3, 0)
  await vi.advanceTimersByTimeAsync(PUSH_POLL_MS)
  expect(await within(row).findByText('All 3 files are in ScadBuddy')).toBeInTheDocument()
})

it('opens a session’s terminal from its row, and says why a session has none', async () => {
  setFleetTmux({ send: true })
  renderPage(<FleetPage />)
  const list = await sessionList()
  expect(await within(list).findByRole('link', { name: 'Open terminal of session 3c9bebac' })).toHaveAttribute('href', '/fleet/sessions/3c9bebac-e652-4625-a8da-5b721515d93c?tab=terminal')
  expect(within(list).getAllByRole('link', { name: /^Open terminal of session / })).toHaveLength(1)
  expect(within(rowOf(list, 'c8b24e1d')).getByRole('link', { name: 'Not in tmux: why session c8b24e1d shows no terminal' })).toHaveAttribute('href', '/fleet/sessions/c8b24e1d-2d5f-4b20-a63e-32f21dc29980?tab=terminal')
})

const ADOPTED = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
/** The list with session 9a8b7c6d, which runs outside tmux, as `over` has it. */
async function outsideTmux(over: Partial<FleetSession['hosts'][number]>) {
  setFleetTmux({ spawn: true, send: true })
  setFleetSessions(FLEET_SESSIONS.map((session) => (session.session_id === ADOPTED ? { ...session, hosts: session.hosts.map((host) => ({ ...host, ...over })) } : session)))
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => void vi.useRealTimers())
  const { user } = renderPage(<FleetPage />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
  return { user, row: rowOf(await sessionList(), '9a8b7c6d') }
}
const programRun = () => outsideTmux({ status: 'idle', entrypoint: 'sdk-cli' })
async function adoptable(over: Partial<FleetSession['hosts'][number]>) {
  const { user, row } = await outsideTmux(over)
  const button = await within(row).findByRole('button', { name: `Open terminal of session 9a8b7c6d on ${LAPTOP.hostname}` })
  return { user, row, button }
}

it('opens the terminal of an idle session outside tmux after it says what that takes, and "Type" then shows too', async () => {
  const { user, row, button } = await adoptable({ status: 'idle' })
  expect(within(row).queryByRole('link', { name: /why session/ })).not.toBeInTheDocument()
  paneLater()
  await user.click(button)
  const dialog = await screen.findByRole('dialog', { name: 'Open 9a8b7c6d here?' })
  expect(dialog).toHaveTextContent('fleetd closes it there and opens the same conversation again in tmux')
  expect(dialog).toHaveTextContent('It is idle, so nothing is lost.')
  expect(tmuxCommands()).toHaveLength(0)
  await user.click(within(dialog).getByRole('button', { name: 'Open terminal' }))
  expect(await within(row).findByText('Opening it in tmux: waiting for fleetd')).toBeInTheDocument()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(button).toBeDisabled()
  const [command] = tmuxCommands()
  expect(command).toMatchObject({ kind: 'adopt', session_id: ADOPTED, stop_work: false })

  ranTmuxCommand(command!.id, 'done')
  await vi.advanceTimersByTimeAsync(TMUX_POLL_MS)
  expect(await within(row).findByText(`In tmux as ${command!.tmux_session}. Its terminal shows here in a moment`)).toBeInTheDocument()
  // Fleetd's next scan reports the pane, which the page reads without a reload.
  putInTmux(ADOPTED)
  await vi.advanceTimersByTimeAsync(TMUX_POLL_MS)
  expect(await within(row).findByRole('link', { name: 'Open terminal of session 9a8b7c6d' })).toBeInTheDocument()
  expect(within(row).getByRole('button', { name: `Type into session 9a8b7c6d on ${LAPTOP.hostname}` })).toBeInTheDocument()
  expect(within(row).queryByRole('button', { name: /^Open terminal/ })).not.toBeInTheDocument()
})

it('says what stops before it opens the terminal of a session with work running', async () => {
  const { user, row, button } = await adoptable({ status: 'busy' })
  await user.click(button)
  const dialog = await screen.findByRole('dialog', { name: 'Open 9a8b7c6d here?' })
  expect(dialog).toHaveTextContent('Claude is working in it, and that turn stops.')
  expect(tmuxCommands()).toHaveLength(0)
  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  expect(tmuxCommands()).toHaveLength(0)

  await user.click(button)
  await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Stop it and open terminal' }))
  expect(await within(row).findByText('Opening it in tmux: waiting for fleetd')).toBeInTheDocument()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(tmuxCommands()[0]).toMatchObject({ kind: 'adopt', stop_work: true })
})

it('opens the terminal of a working background session with one press: nothing in it stops', async () => {
  const { user, row, button } = await adoptable({ status: 'busy', kind: 'bg' })
  await user.click(button)
  expect(await within(row).findByText('Opening it in tmux: waiting for fleetd')).toBeInTheDocument()
  expect(tmuxCommands()[0]).toMatchObject({ kind: 'adopt', stop_work: false })
})

it('asks after fleetd found an idle session working, and says how to reach one that waits in tmux', async () => {
  const { user, row, button } = await adoptable({ status: 'idle' })
  await user.click(button)
  await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Open terminal' }))
  await within(row).findByText('Opening it in tmux: waiting for fleetd')
  ranTmuxCommand(tmuxCommands()[0]!.id, 'failed', 'working')
  await vi.advanceTimersByTimeAsync(TMUX_POLL_MS)
  expect(await within(row).findByText('Not opened: it was working, and opening it here stops that work. Press Open terminal again to confirm')).toBeInTheDocument()

  await user.click(button)
  await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Stop it and open terminal' }))
  await within(row).findByText('Opening it in tmux: waiting for fleetd')
  const [again] = tmuxCommands()
  expect(again).toMatchObject({ stop_work: true })
  ranTmuxCommand(again!.id, 'failed', 'not-seen-in-tmux')
  await vi.advanceTimersByTimeAsync(TMUX_POLL_MS)
  expect(await within(row).findByText(new RegExp(`^Claude Code did not stay open in tmux.*tmux attach -t ${again!.tmux_session}$`))).toBeInTheDocument()
})

it('says why a session that a program runs has no terminal, and opens a copy of it (#11599)', async () => {
  const { user, row } = await programRun()
  expect(within(row).getByText('A program such as Remote Control runs it, so it has no terminal of its own.')).toBeInTheDocument()
  expect(within(row).queryByRole('button', { name: /^Open terminal/ })).not.toBeInTheDocument()
  await user.click(await within(row).findByRole('button', { name: `Open a copy of session 9a8b7c6d on ${LAPTOP.hostname}` }))
  const dialog = await screen.findByRole('dialog', { name: 'Open a copy of 9a8b7c6d?' })
  expect(dialog).toHaveTextContent('The copy is a new session, and this one goes on by itself.')
  expect(tmuxCommands()).toHaveLength(0)
  await user.click(within(dialog).getByRole('button', { name: 'Open a copy' }))
  expect(await within(row).findByText('Copy: waiting for fleetd')).toBeInTheDocument()
  const [command] = tmuxCommands()
  expect(command).toMatchObject({ kind: 'copy', session_id: ADOPTED })
  ranTmuxCommand(command!.id, 'done')
  await vi.advanceTimersByTimeAsync(TMUX_POLL_MS)
  expect(await within(row).findByRole('link', { name: 'Open its terminal' })).toHaveAttribute('href', `/fleet/sessions/${command!.copy_session_id}?tab=terminal`)
})

it('says once that terminals are off, not on every row', async () => {
  renderPage(<FleetPage />)
  const list = await sessionList()
  expect(await screen.findByText(/^No session shows its terminal here: typing into sessions is off/)).toBeInTheDocument()
  expect(within(list).queryByRole('link', { name: /terminal/i })).not.toBeInTheDocument()
})

it('filters the sessions by machine, by what they are doing and by text', async () => {
  const { user } = renderPage(<FleetPage />)
  await sessionList()
  const machines = screen.getByRole('list', { name: 'Machines' })
  const [laptopRow, builderRow] = rows(machines)
  expect(laptopRow).toHaveTextContent(LAPTOP.hostname)
  expect(laptopRow).toHaveTextContent('3 of 3 live')
  expect(laptopRow).toHaveTextContent('fleetd ba03e5c')
  expect(laptopRow).toHaveTextContent(LAPTOP.os)
  expect(builderRow).toHaveTextContent('1 of 2 live')

  const byMachine = screen.getByRole('group', { name: 'Show the sessions of' })
  const builder = within(byMachine).getByRole('button', { name: `${BUILDER.hostname} 2` })
  await user.click(builder)
  expect(builder).toHaveAttribute('aria-pressed', 'true')
  const list = await sessionList()
  expect(rows(list).map(heading)).toEqual(['c8b24e1d', '5d1e9a04'])
  // Only the chosen machine's host is shown.
  expect(within(list).queryByText(`on ${LAPTOP.hostname}`)).not.toBeInTheDocument()
  await user.click(within(byMachine).getByRole('button', { name: 'All machines' }))
  expect(rows(await sessionList())).toHaveLength(4)

  const byState = screen.getByRole('group', { name: 'Show the sessions that are' })
  await user.click(within(byState).getByRole('button', { name: 'Working 2' }))
  expect(rows(await sessionList()).map(heading)).toEqual(['9a8b7c6d', 'c8b24e1d'])
  await user.click(within(byState).getByRole('button', { name: 'Working 2' }))

  const search = screen.getByRole('searchbox', { name: 'Search the sessions' })
  await user.type(search, 'cilium clusters')
  expect(rows(await sessionList()).map(heading)).toEqual(['clusters-ad'])
  await user.type(search, ' nowhere')
  expect(await screen.findByText('No session matches “cilium clusters nowhere”.')).toBeInTheDocument()
})

it('takes the filters from the address', async () => {
  renderPage(<FleetPage />, { route: `/fleet?machine=${BUILDER.id}&state=stale` })
  expect(rows(await sessionList()).map(heading)).toEqual(['5d1e9a04'])
})

it('keeps a picked state pressed while the search leaves no session in it', async () => {
  const { user } = renderPage(<FleetPage />, { route: '/fleet?state=busy' })
  expect(rows(await sessionList()).map(heading)).toEqual(['9a8b7c6d', 'c8b24e1d'])
  const byState = screen.getByRole('group', { name: 'Show the sessions that are' })
  const search = screen.getByRole('searchbox', { name: 'Search the sessions' })
  await user.type(search, 'cilium')
  expect(within(byState).getByRole('button', { name: 'Working 0' })).toHaveAttribute('aria-pressed', 'true')
  expect(within(byState).getByRole('button', { name: /^All( |$)/ })).toHaveAttribute('aria-pressed', 'false')
  expect(screen.getByText(/^No session under “Working” matches “cilium”/)).toBeInTheDocument()
  expect(screen.queryByRole('list', { name: 'Sessions' })).not.toBeInTheDocument()

  // "All" takes it off, so clearing the search does not bring it back.
  await user.click(within(byState).getByRole('button', { name: /^All( |$)/ }))
  expect(rows(await sessionList()).map(heading)).toEqual(['clusters-ad'])
  await user.clear(search)
  expect(rows(await sessionList())).toHaveLength(4)
})

it('keeps a picked state pressed once no session is in it any more, and says so (#11479)', async () => {
  const { user } = renderPage(<FleetPage />, { route: '/fleet?state=busy' })
  expect(rows(await sessionList()).map(heading)).toEqual(['9a8b7c6d', 'c8b24e1d'])
  setFleetSessions(FLEET_SESSIONS.map((session) => ({ ...session, hosts: session.hosts.map((host) => (host.status === 'busy' ? { ...host, status: 'idle' } : host)) })))
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await screen.findByText('No session here is under “Working” now.')).toBeInTheDocument()
  const byState = screen.getByRole('group', { name: 'Show the sessions that are' })
  expect(within(byState).getByRole('button', { name: 'Working 0' })).toHaveAttribute('aria-pressed', 'true')
  expect(screen.queryByRole('list', { name: 'Sessions' })).not.toBeInTheDocument()
})

it('says the fleet is on the LAN host only where the path is absent, with no error', async () => {
  setFleetAbsent()
  renderPage(<FleetPage />)
  expect(await screen.findByRole('heading', { name: 'The fleet is reachable on the LAN host only' })).toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Reload list' })).not.toBeInTheDocument()
})

it('takes the page’s own HTML for the path as the path being absent', async () => {
  server.use(http.get('/fleet/api/sessions', () => new HttpResponse('<!doctype html><title>ScadBuddy</title>', { headers: { 'Content-Type': 'text/html' } })))
  renderPage(<FleetPage />)
  expect(await screen.findByRole('heading', { name: 'The fleet is reachable on the LAN host only' })).toBeInTheDocument()
})

it('shows a fleet server failure with its detail', async () => {
  server.use(http.get('/fleet/api/sessions', () => HttpResponse.json({ status: 502, detail: 'the session registry could not be read' }, { status: 502, headers: { 'Content-Type': 'application/problem+json' } })))
  renderPage(<FleetPage />)
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not read the sessions: the session registry could not be read')
  expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
})

it('says when the fleet server has no rotations route yet', async () => {
  setRotationsAbsent()
  renderPage(<FleetPage />, { route: '/fleet?view=rotations' })
  expect(await screen.findByText('This fleet server does not list rotations yet.')).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'The fleet is reachable on the LAN host only' })).not.toBeInTheDocument()
})

it('lists the rotations newest first with the logins, reason, times and each session check', async () => {
  renderPage(<FleetPage />, { route: '/fleet?view=rotations' })
  const list = await screen.findByRole('list', { name: 'Rotations, newest first' })
  const items = within(list).getAllByRole('listitem').filter((item) => item.parentElement === list)
  expect(items).toHaveLength(3)
  const first = items[0]!
  expect(first).toHaveTextContent('newoldboy')
  expect(first).toHaveTextContent('rate-limited')
  expect(first).toHaveTextContent('Spare …07abtoWork …9f2c')
  const checks = within(first).getByRole('list', { name: 'Session checks' })
  expect(within(checks).getAllByRole('listitem').map((check) => check.textContent)).toEqual(['c8b24e1d Passed', '3c9bebac No answer'])
  expect(items[1]).toHaveTextContent('A removed logintoSpare …07ab')
  expect(items[1]).toHaveTextContent('Not yet')
  expect(items[2]).toHaveTextContent('No logintoWork …9f2c')
})

it('pages the sessions by limit and the rotations by after', async () => {
  setFleetSessions(manySessions(SESSIONS_PAGE + 10))
  setFleetRotations(manyRotations(ROTATIONS_PAGE + 5))
  const afters: (string | null)[] = []
  const seen = ({ request }: { request: Request }) => {
    const url = new URL(request.url)
    if (url.pathname === '/fleet/api/rotations') afters.push(url.searchParams.get('after'))
  }
  server.events.on('request:start', seen)
  onTestFinished(() => server.events.removeListener('request:start', seen))
  const { user } = renderPage(<FleetPage />)
  expect(rows(await sessionList())).toHaveLength(SESSIONS_PAGE)
  await user.click(screen.getByRole('button', { name: 'Show more sessions' }))
  await waitFor(async () => expect(rows(await sessionList())).toHaveLength(SESSIONS_PAGE + 10))
  expect(screen.queryByRole('button', { name: 'Show more sessions' })).not.toBeInTheDocument()

  await user.click(screen.getByRole('tab', { name: 'Rotations' }))
  const rotations = await screen.findByRole('list', { name: 'Rotations, newest first' })
  expect(within(rotations).getAllByRole('listitem')).toHaveLength(ROTATIONS_PAGE)
  await user.click(screen.getByRole('button', { name: 'Show older rotations' }))
  await waitFor(() => expect(within(rotations).getAllByRole('listitem')).toHaveLength(ROTATIONS_PAGE + 5))
  expect(afters.at(-1)).toBe(`00000000-0000-4000-8000-${String(ROTATIONS_PAGE - 1).padStart(12, '0')}`)
  expect(screen.queryByRole('button', { name: 'Show older rotations' })).not.toBeInTheDocument()

  // A refresh keeps the older page already read.
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  await waitFor(() => expect(afters.at(-1)).toBeNull())
  await waitFor(() => expect(screen.getByRole('button', { name: 'Reload list' })).not.toBeDisabled())
  expect(within(rotations).getAllByRole('listitem')).toHaveLength(ROTATIONS_PAGE + 5)
})

it('shows the fleet server’s detail when "Show older rotations" answers a JSON 404', async () => {
  setFleetRotations(manyRotations(ROTATIONS_PAGE + 5))
  const { user } = renderPage(<FleetPage />, { route: '/fleet?view=rotations' })
  const rotations = await screen.findByRole('list', { name: 'Rotations, newest first' })
  // The fleet no longer holds the last rotation shown, so `after` names no rotation.
  setFleetRotations(manyRotations(ROTATIONS_PAGE - 1))
  await user.click(screen.getByRole('button', { name: 'Show older rotations' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not read the rotations: no rotation has that id')
  expect(screen.queryByRole('heading', { name: 'The fleet is reachable on the LAN host only' })).not.toBeInTheDocument()
  expect(within(rotations).getAllByRole('listitem')).toHaveLength(ROTATIONS_PAGE)
})

it('shows no read time when every read failed', async () => {
  const failed = () => HttpResponse.json({ status: 502, detail: 'the fleet could not be read' }, { status: 502, headers: { 'Content-Type': 'application/problem+json' } })
  server.use(http.get('/fleet/api/sessions', failed), http.get('/fleet/api/rotations', failed))
  const { user } = renderPage(<FleetPage />)
  expect(await screen.findByText('Could not read the sessions: the fleet could not be read')).toBeInTheDocument()
  await user.click(screen.getByRole('tab', { name: 'Rotations' }))
  expect(await screen.findByText('Could not read the rotations: the fleet could not be read')).toBeInTheDocument()
  expect(screen.queryByText(/^Read /)).not.toBeInTheDocument()
})

it('asks for the same limit again after a failed "Show more sessions"', async () => {
  setFleetSessions(manySessions(SESSIONS_PAGE * 3))
  let fail = true
  const limits: (string | null)[] = []
  const seen = ({ request }: { request: Request }) => {
    const url = new URL(request.url)
    if (url.pathname === '/fleet/api/sessions') limits.push(url.searchParams.get('limit'))
  }
  server.events.on('request:start', seen)
  onTestFinished(() => server.events.removeListener('request:start', seen))
  server.use(
    http.get('/fleet/api/sessions', ({ request }) => {
      if (fail && new URL(request.url).searchParams.get('limit') === String(SESSIONS_PAGE * 2)) {
        return HttpResponse.json({ status: 502, detail: 'the session registry could not be read' }, { status: 502, headers: { 'Content-Type': 'application/problem+json' } })
      }
      return undefined
    }),
  )
  const { user } = renderPage(<FleetPage />)
  expect(rows(await sessionList())).toHaveLength(SESSIONS_PAGE)
  await user.click(screen.getByRole('button', { name: 'Show more sessions' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not read the sessions: the session registry could not be read')
  expect(rows(await sessionList())).toHaveLength(SESSIONS_PAGE)

  // The next read asks for the limit on screen, not the one that failed.
  fail = false
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  expect(limits.at(-1)).toBe(String(SESSIONS_PAGE))

  // The next click asks for one more page, not two.
  await user.click(screen.getByRole('button', { name: 'Show more sessions' }))
  await waitFor(async () => expect(rows(await sessionList())).toHaveLength(SESSIONS_PAGE * 2))
  expect(limits.at(-1)).toBe(String(SESSIONS_PAGE * 2))
})

it('asks for the limit on screen after a poll that read the larger limit fails (#9157)', async () => {
  setFleetSessions(manySessions(SESSIONS_PAGE * 3))
  let fail = true
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const limits: (string | null)[] = []
  const seen = ({ request }: { request: Request }) => {
    const url = new URL(request.url)
    if (url.pathname === '/fleet/api/sessions') limits.push(url.searchParams.get('limit'))
  }
  server.events.on('request:start', seen)
  onTestFinished(() => server.events.removeListener('request:start', seen))
  server.use(
    http.get('/fleet/api/sessions', async ({ request }) => {
      if (fail && new URL(request.url).searchParams.get('limit') === String(SESSIONS_PAGE * 2)) {
        await held
        return HttpResponse.json({ status: 502, detail: 'the session registry could not be read' }, { status: 502, headers: { 'Content-Type': 'application/problem+json' } })
      }
      return undefined
    }),
  )
  const { user } = renderPage(<FleetPage />)
  expect(rows(await sessionList())).toHaveLength(SESSIONS_PAGE)
  // The click's read waits; a refresh starts meanwhile and reads the larger limit too.
  await user.click(screen.getByRole('button', { name: 'Show more sessions' }))
  // While its read is held, the button is disabled: a second click cannot start (#9164).
  // Only in the Sessions region: the header's Refresh button is busy during a poll too.
  const more = within(screen.getByRole('region', { name: 'Sessions' }))
    .getAllByRole('button')
    .find((b) => b.getAttribute('aria-busy') === 'true')
  expect(more).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  await waitFor(() => expect(limits.filter((l) => l === String(SESSIONS_PAGE * 2))).toHaveLength(2))
  release()
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not read the sessions: the session registry could not be read')
  expect(rows(await sessionList())).toHaveLength(SESSIONS_PAGE)

  fail = false
  // Refresh stays disabled until the held refresh's other reads land too.
  const refresh = screen.getByRole('button', { name: 'Reload list' })
  await waitFor(() => expect(refresh).toBeEnabled())
  await user.click(refresh)
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  expect(limits.at(-1)).toBe(String(SESSIONS_PAGE))
})

it('renders the fleet’s text as text, never as HTML', async () => {
  const hostile = '<img src=x onerror="alert(1)">'
  setFleetSessions([{ ...one, handle: '<b>h</b>', hosts: [{ ...one.hosts[0]!, git_branch: hostile, cwd: '<script>x()</script>', name: '<i>n</i>' }] }])
  setFleetRotations([{ ...FLEET_ROTATIONS[0]!, reason: '<u>why</u>', sessions: [] }])
  const { container, user } = renderPage(<FleetPage />)
  const list = await sessionList()
  expect(within(list).getByText(hostile)).toBeInTheDocument()
  expect(within(list).getByText('<b>h</b>')).toBeInTheDocument()
  expect(within(list).getByText('<i>n</i>')).toBeInTheDocument()
  await user.click(within(list).getByRole('button', { name: /^Details of session / }))
  expect(within(list).getByText('<script>x()</script>')).toBeInTheDocument()
  expect(container.querySelector('img, script, b, i')).toBeNull()
  await user.click(screen.getByRole('tab', { name: 'Rotations' }))
  expect(await screen.findByText('<u>why</u>')).toBeInTheDocument()
  expect(container.querySelector('img, script, b, i, u')).toBeNull()
})

it('reads again on Refresh', async () => {
  const { user } = renderPage(<FleetPage />)
  expect(rows(await sessionList())).toHaveLength(4)
  setFleetSessions(FLEET_SESSIONS.slice(0, 1))
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  await waitFor(async () => expect(rows(await sessionList())).toHaveLength(1))
})

/** The bodies of every `POST /api/v1/fleet/continue` the page sends during the test. */
function continueBodies(): unknown[] {
  const bodies: unknown[] = []
  const seen = ({ request }: { request: Request }) => {
    if (request.method === 'POST' && new URL(request.url).pathname === '/api/v1/fleet/continue') void request.clone().json().then((body: unknown) => bodies.push(body))
  }
  server.events.on('request:start', seen)
  onTestFinished(() => server.events.removeListener('request:start', seen))
  return bodies
}

it('asks before it continues, and sends nothing on Cancel', async () => {
  const bodies = continueBodies()
  const { user } = renderPage(<FleetPage />)
  await sessionList()
  await user.click(screen.getByRole('button', { name: 'Continue all live sessions' }))
  const dialog = await screen.findByRole('alertdialog', { name: 'Continue all live sessions?' })
  expect(within(dialog).getByLabelText('Message')).toHaveValue('The Claude login may have changed. Continue the task you were doing.')
  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  expect(bodies).toEqual([])
})

it('continues every live session, one machine’s or one session, and says how many were told', async () => {
  const bodies = continueBodies()
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()

  const send = async (button: HTMLElement) => {
    await user.click(button)
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Send' }))
    const said = (await within(dialog).findByRole('status', { name: 'Continue result' })).textContent
    await user.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    return said
  }

  // Three sessions have a live host: the stale one is not told.
  expect(await send(screen.getByRole('button', { name: 'Continue all live sessions' }))).toBe('Sent to 3 sessions.')
  expect(await send(screen.getByRole('button', { name: `Continue the sessions on ${BUILDER.hostname}` }))).toBe('Sent to 1 session.')
  expect(await send(within(list).getByRole('button', { name: 'Continue session c8b24e1d' }))).toBe('Sent to 1 session.')

  // Every session and a machine's are sent with the default "seen since", an hour back; one session with none.
  const since = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/)
  expect(bodies).toEqual([{ all: true, seen_since: since }, { machine_id: BUILDER.id, seen_since: since }, { session_id: 'c8b24e1d-2d5f-4b20-a63e-32f21dc29980' }])
  const hourBack = Date.parse((bodies[0] as { seen_since: string }).seen_since)
  expect(Date.now() - hourBack).toBeGreaterThanOrEqual(60 * 60_000)
  expect(Date.now() - hourBack).toBeLessThan(62 * 60_000)
})

it('tells only the sessions seen since the time picked, and offers quick choices', async () => {
  const bodies = continueBodies()
  const { user } = renderPage(<FleetPage />)
  await sessionList()
  await user.click(screen.getByRole('button', { name: 'Continue all live sessions' }))
  const dialog = await screen.findByRole('alertdialog')
  const field = within(dialog).getByLabelText('Seen since')

  // A quick choice sets the field to that span back from now.
  await user.click(within(dialog).getByRole('button', { name: 'Seen in the last 15 min' }))
  const quarter = new Date((field as HTMLInputElement).value).getTime()
  expect(Date.now() - quarter).toBeGreaterThanOrEqual(15 * 60_000)
  expect(Date.now() - quarter).toBeLessThan(17 * 60_000)

  // No time is no send.
  fireEvent.change(field, { target: { value: '' } })
  expect(within(dialog).getByRole('button', { name: 'Send' })).toBeDisabled()
  expect(dialog).toHaveTextContent('Pick a date and time.')

  // Four minutes back leaves out the live session last seen five minutes ago.
  const back = new Date(Date.now() - 4 * 60_000)
  const pad = (n: number) => String(n).padStart(2, '0')
  fireEvent.change(field, { target: { value: `${back.getFullYear()}-${pad(back.getMonth() + 1)}-${pad(back.getDate())}T${pad(back.getHours())}:${pad(back.getMinutes())}` } })
  await user.click(within(dialog).getByRole('button', { name: 'Send' }))
  expect((await within(dialog).findByRole('status', { name: 'Continue result' })).textContent).toBe('Sent to 2 sessions.')
  expect(field).toBeDisabled()
  expect(bodies).toHaveLength(1)
})

it('sends the person’s own message, and none when the default is kept', async () => {
  const bodies = continueBodies()
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  await user.click(within(list).getByRole('button', { name: 'Continue session c8b24e1d' }))
  const dialog = await screen.findByRole('alertdialog')
  const field = within(dialog).getByLabelText('Message')

  await user.clear(field)
  expect(within(dialog).getByRole('button', { name: 'Send' })).toBeDisabled()
  expect(dialog).toHaveTextContent('Write a message.')

  await user.type(field, '  Pull main, then go on.  ')
  await user.click(within(dialog).getByRole('button', { name: 'Use the default' }))
  expect(field).toHaveValue('The Claude login may have changed. Continue the task you were doing.')
  await user.clear(field)
  await user.type(field, '  Pull main, then go on.  ')
  await user.click(within(dialog).getByRole('button', { name: 'Send' }))
  await within(dialog).findByRole('status', { name: 'Continue result' })
  expect(field).toBeDisabled()
  expect(bodies).toEqual([{ session_id: 'c8b24e1d-2d5f-4b20-a63e-32f21dc29980', text: 'Pull main, then go on.' }])
})

it('asks no "seen since" for one session', async () => {
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  await user.click(within(list).getByRole('button', { name: 'Continue session c8b24e1d' }))
  const dialog = await screen.findByRole('alertdialog')
  expect(within(dialog).queryByLabelText('Seen since')).not.toBeInTheDocument()
})

it('offers no continue on a session that is not live', async () => {
  renderPage(<FleetPage />)
  const list = await sessionList()
  const stale = rows(list).find((row) => within(row).queryByText('Not seen lately'))!
  expect(within(stale).queryByRole('button', { name: /continue/i })).not.toBeInTheDocument()
  expect(within(list).getByRole('button', { name: 'Continue session c8b24e1d' })).toBeInTheDocument()
})

it('offers no continue on a machine with no live session, and none for all when no session is live', async () => {
  const stale = FLEET_SESSIONS.find((session) => session.hosts.every((host) => host.stale))!
  const live = FLEET_SESSIONS.find((session) => session.hosts.every((host) => host.machine.id === LAPTOP.id && !host.stale))!
  setFleetSessions([live, stale])
  const { unmount } = renderPage(<FleetPage />)
  await sessionList()
  expect(screen.getByRole('button', { name: `Continue the sessions on ${LAPTOP.hostname}` })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: `Continue the sessions on ${BUILDER.hostname}` })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Continue all live sessions' })).toBeInTheDocument()
  unmount()

  setFleetSessions([stale])
  renderPage(<FleetPage />)
  await sessionList()
  expect(screen.queryByRole('button', { name: /continue/i })).not.toBeInTheDocument()
})

it('says when a target continued less than a minute ago can be sent again', async () => {
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  const button = within(list).getByRole('button', { name: 'Continue session c8b24e1d' })
  for (const expected of ['Sent to 1 session.', /^This session was sent the message less than a minute ago, or that send is still going out\. You can send it again at \d/]) {
    await user.click(button)
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Send' }))
    if (typeof expected === 'string') {
      expect(await within(dialog).findByRole('status', { name: 'Continue result' })).toHaveTextContent(expected)
    } else {
      expect((await within(dialog).findByRole('alert')).textContent).toMatch(expected)
    }
    await user.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  }
})

it('offers Try again after a failed send, and sends again on it', async () => {
  failNextContinue()
  const bodies = continueBodies()
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  await user.click(within(list).getByRole('button', { name: 'Continue session c8b24e1d' }))
  const dialog = await screen.findByRole('alertdialog')
  await user.click(within(dialog).getByRole('button', { name: 'Send' }))
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('Could not send the message: the continue could not be sent')
  await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
  expect(await within(dialog).findByRole('status', { name: 'Continue result' })).toHaveTextContent('Sent to 1 session.')
  expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
  expect(bodies).toHaveLength(2)
})

/** Makes the next continue time out at once. */
function timeOutNextContinue() {
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => AbortSignal.abort(new DOMException('timed out', 'TimeoutError')))
  onTestFinished(() => timeout.mockRestore())
}

/**
 * Opens a session's continue, whose first try times out at once while core refuses every
 * try as too soon (as it does while the first try's send runs), and sends the first try.
 */
async function timedOutContinue() {
  timeOutNextContinue()
  server.use(
    http.post('/api/v1/fleet/continue', () =>
      HttpResponse.json({ status: 429, detail: 'too soon', retry_at: '2030-01-02T03:04:05.000Z' }, { status: 429, headers: { 'Content-Type': 'application/problem+json' } }),
    ),
  )
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  await user.click(within(list).getByRole('button', { name: 'Continue session c8b24e1d' }))
  const dialog = await screen.findByRole('alertdialog')
  await user.click(within(dialog).getByRole('button', { name: 'Send' }))
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('The fleet did not answer in time. The message may still go out.')
  return { user, dialog }
}

it('says a send is already going out when a try after a timeout is refused as too soon', async () => {
  const { user, dialog } = await timedOutContinue()
  await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
  // The 429 may be another tab's or person's send, so the text does not claim the person's own.
  expect((await within(dialog).findByRole('status', { name: 'Continue result' })).textContent).toMatch(
    /^A send to this target is already going out, so this try was not sent\. It may be a try that timed out, or a send from another tab or person\. You can send another at \d/,
  )
  expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: 'Close' })).toBeInTheDocument()
})

const OTHER_MESSAGE = 'A try that timed out had a different message, so the send that goes out may not have this one.'

it('says the send may not have this message when the person edits it after a timeout', async () => {
  const { user, dialog } = await timedOutContinue()
  const message = within(dialog).getByRole('textbox', { name: 'Message' })
  await user.clear(message)
  await user.type(message, 'Check the build first.')
  await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
  const result = await within(dialog).findByRole('status', { name: 'Continue result' })
  expect(result).toHaveTextContent(OTHER_MESSAGE)
})

it('compares the message with every try that timed out, not only the last', async () => {
  const { user, dialog } = await timedOutContinue()
  const message = within(dialog).getByRole('textbox', { name: 'Message' })
  await user.clear(message)
  await user.type(message, 'Check the build first.')
  timeOutNextContinue()
  await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('The fleet did not answer in time. The message may still go out.'))
  await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
  // The last timed-out try had this message, but the first had the default, and either may go out.
  const result = await within(dialog).findByRole('status', { name: 'Continue result' })
  expect(result).toHaveTextContent(OTHER_MESSAGE)
})

it('says nothing about the message when every timed-out try had this one', async () => {
  const { user, dialog } = await timedOutContinue()
  timeOutNextContinue()
  await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('The fleet did not answer in time. The message may still go out.'))
  await user.click(within(dialog).getByRole('button', { name: 'Try again' }))
  const result = await within(dialog).findByRole('status', { name: 'Continue result' })
  expect(result).not.toHaveTextContent(OTHER_MESSAGE)
})

it('says when the fleet no longer knows the target', async () => {
  server.use(http.post('/api/v1/fleet/continue', () => HttpResponse.json({ status: 404, detail: 'no fleet machine has that id', reason: 'unknown-machine' }, { status: 404, headers: { 'Content-Type': 'application/problem+json' } })))
  const { user } = renderPage(<FleetPage />)
  await sessionList()
  await user.click(screen.getByRole('button', { name: `Continue the sessions on ${LAPTOP.hostname}` }))
  const dialog = await screen.findByRole('alertdialog')
  await user.click(within(dialog).getByRole('button', { name: 'Send' }))
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('The fleet no longer knows this machine. Refresh to see the fleet as it is now.')
})

it('says when this server does not send continues', async () => {
  server.use(http.post('/api/v1/fleet/continue', () => HttpResponse.json({ detail: 'Not Found' }, { status: 404 })))
  const { user } = renderPage(<FleetPage />)
  await sessionList()
  await user.click(screen.getByRole('button', { name: `Continue the sessions on ${LAPTOP.hostname}` }))
  const dialog = await screen.findByRole('alertdialog')
  await user.click(within(dialog).getByRole('button', { name: 'Send' }))
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('This server does not send continues yet (core serves no fleet area), so nothing was sent.')
})

it('offers no continue where the fleet is absent', async () => {
  setFleetAbsent()
  renderPage(<FleetPage />)
  await screen.findByRole('heading', { name: 'The fleet is reachable on the LAN host only' })
  expect(screen.queryByRole('button', { name: /continue/i })).not.toBeInTheDocument()
})

it('does not ask again by itself after the fleet went absent and came back', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  const { user } = renderPage(<FleetPage />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
  await sessionList()
  await user.click(screen.getByRole('button', { name: `Continue the sessions on ${LAPTOP.hostname}` }))
  await screen.findByRole('alertdialog')

  setFleetAbsent()
  await vi.advanceTimersByTimeAsync(FLEET_POLL_MS)
  await screen.findByRole('heading', { name: 'The fleet is reachable on the LAN host only' })
  resetFleet()
  await vi.advanceTimersByTimeAsync(FLEET_POLL_MS)
  await sessionList()
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
})

/** The bodies of every summary `PUT` the page sends during the test. */
function summaryBodies(): { path: string; body: unknown }[] {
  const bodies: { path: string; body: unknown }[] = []
  const seen = ({ request }: { request: Request }) => {
    const path = new URL(request.url).pathname
    if (request.method === 'PUT' && path.endsWith('/summary')) void request.clone().json().then((body: unknown) => bodies.push({ path, body }))
  }
  server.events.on('request:start', seen)
  onTestFinished(() => server.events.removeListener('request:start', seen))
  return bodies
}

it('shows each session’s summary as text, line breaks kept', async () => {
  renderPage(<FleetPage />)
  const first = rowOf(await sessionList(), '3c9bebac')
  const summary = within(first).getByLabelText('Summary')
  expect(summary.textContent).toBe('Writing the Cilium BGP plan for the primary cluster.\nNext: the UDM peer config.')
  expect(summary).toHaveClass('whitespace-pre-line')
  expect(within(first).getByText(/^Updated .* ago$/)).toBeInTheDocument()
  expect(within(rowOf(await sessionList(), 'c8b24e1d')).queryByLabelText('Summary')).not.toBeInTheDocument()
})

it('renders a hostile summary as text', async () => {
  setFleetSessions([{ ...one, summary: '<em>do this</em><img src=x onerror="alert(1)">' }])
  const { container } = renderPage(<FleetPage />)
  const list = await sessionList()
  expect(within(list).getByText('<em>do this</em><img src=x onerror="alert(1)">')).toBeInTheDocument()
  expect(container.querySelector('em, img')).toBeNull()
})

it('lets the person edit, add and clear a summary', async () => {
  const bodies = summaryBodies()
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()

  await user.click(within(rowOf(list, '3c9bebac')).getByRole('button', { name: 'Edit the summary of session 3c9bebac' }))
  const box = within(rowOf(list, '3c9bebac')).getByRole('textbox', { name: 'Summary of session 3c9bebac' })
  expect(box).toHaveValue('Writing the Cilium BGP plan for the primary cluster.\nNext: the UDM peer config.')
  await user.clear(box)
  await user.type(box, '  Peering the UDM.  ')
  await user.click(within(rowOf(list, '3c9bebac')).getByRole('button', { name: 'Save summary' }))
  await waitFor(() => expect(within(rowOf(list, '3c9bebac')).getByLabelText('Summary')).toHaveTextContent('Peering the UDM.'))
  await waitFor(() => expect(bodies).toEqual([{ path: '/api/v1/fleet/sessions/3c9bebac-e652-4625-a8da-5b721515d93c/summary', body: { text: 'Peering the UDM.' } }]))

  // A session with none gets one.
  await user.click(within(rowOf(list, 'c8b24e1d')).getByRole('button', { name: 'Details of session c8b24e1d' }))
  await user.click(within(rowOf(list, 'c8b24e1d')).getByRole('button', { name: 'Add a summary to session c8b24e1d' }))
  await user.type(within(rowOf(list, 'c8b24e1d')).getByRole('textbox'), 'Reviewing #8613.')
  await user.click(within(rowOf(list, 'c8b24e1d')).getByRole('button', { name: 'Save summary' }))
  await waitFor(() => expect(within(rowOf(list, 'c8b24e1d')).getByLabelText('Summary')).toHaveTextContent('Reviewing #8613.'))

  // Clear empties it.
  await user.click(within(rowOf(list, '3c9bebac')).getByRole('button', { name: 'Edit the summary of session 3c9bebac' }))
  await user.click(within(rowOf(list, '3c9bebac')).getByRole('button', { name: 'Clear summary' }))
  await waitFor(() => expect(within(rowOf(list, '3c9bebac')).queryByLabelText('Summary')).not.toBeInTheDocument())
  await waitFor(() => expect(bodies.at(-1)?.body).toEqual({ text: '' }))

  // Cancel sends nothing.
  await user.click(within(rowOf(list, 'c8b24e1d')).getByRole('button', { name: 'Edit the summary of session c8b24e1d' }))
  await user.click(within(rowOf(list, 'c8b24e1d')).getByRole('button', { name: 'Cancel' }))
  expect(within(rowOf(list, 'c8b24e1d')).queryByRole('textbox')).not.toBeInTheDocument()
  expect(bodies).toHaveLength(3)
})

it('holds back a summary over the limit and says why another person’s is refused', async () => {
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  const row = () => rowOf(list, 'c8b24e1d')
  await user.click(within(row()).getByRole('button', { name: 'Details of session c8b24e1d' }))
  await user.click(within(row()).getByRole('button', { name: 'Add a summary to session c8b24e1d' }))
  await user.click(within(row()).getByRole('textbox'))
  await user.paste('a'.repeat(501))
  expect(within(row()).getByText('501 of 500 characters')).toBeInTheDocument()
  expect(within(row()).getByRole('button', { name: 'Save summary' })).toBeDisabled()

  // 5d1e9a04 is another person's: core answers 404.
  const theirs = () => rowOf(list, '5d1e9a04')
  await user.click(within(theirs()).getByRole('button', { name: 'Edit the summary of session 5d1e9a04' }))
  await user.type(within(theirs()).getByRole('textbox'), ' more')
  await user.click(within(theirs()).getByRole('button', { name: 'Save summary' }))
  expect(await within(theirs()).findByRole('alert')).toHaveTextContent('Only the session’s owner can change its summary, or the session no longer exists.')
  expect(within(theirs()).getByRole('textbox')).toBeInTheDocument()
})

it('counts and sends a summary trimmed as core trims it: U+0085 goes, U+FEFF stays', async () => {
  const bodies = summaryBodies()
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  const row = () => rowOf(list, 'c8b24e1d')
  const a500 = 'a'.repeat(500)
  await user.click(within(row()).getByRole('button', { name: 'Details of session c8b24e1d' }))
  await user.click(within(row()).getByRole('button', { name: 'Add a summary to session c8b24e1d' }))
  const box = within(row()).getByRole('textbox')

  // U+FEFF is no space to Go: core keeps it, so it counts.
  await user.click(box)
  await user.paste(`\ufeff${a500}\ufeff`)
  expect(within(row()).getByText('502 of 500 characters')).toBeInTheDocument()
  expect(within(row()).getByRole('button', { name: 'Save summary' })).toBeDisabled()

  // U+0085 is space to Go: core trims it, so it neither counts nor goes to core.
  await user.clear(box)
  await user.paste(`\u0085${a500}\u0085`)
  expect(within(row()).getByText('500 of 500 characters')).toBeInTheDocument()
  await user.click(within(row()).getByRole('button', { name: 'Save summary' }))
  await waitFor(() => expect(within(row()).getByLabelText('Summary').textContent).toBe(a500))
  await waitFor(() => expect(bodies.at(-1)?.body).toEqual({ text: a500 }))

  await user.click(within(row()).getByRole('button', { name: 'Edit the summary of session c8b24e1d' }))
  await user.clear(within(row()).getByRole('textbox'))
  await user.paste(`\ufeff${'a'.repeat(499)}\u0085`)
  expect(within(row()).getByText('500 of 500 characters')).toBeInTheDocument()
  await user.click(within(row()).getByRole('button', { name: 'Save summary' }))
  await waitFor(() => expect(within(row()).getByLabelText('Summary').textContent).toBe(`\ufeff${'a'.repeat(499)}`))
})

it('keeps a "Show more sessions" read that a summary save overtook (#9432)', async () => {
  const all = manySessions(SESSIONS_PAGE + 10)
  setFleetSessions(all)
  let hold = false
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  server.use(
    http.get('/fleet/api/sessions', async ({ request }) => {
      const limit = Number(new URL(request.url).searchParams.get('limit'))
      if (!hold || limit !== SESSIONS_PAGE * 2) return undefined
      // The fleet's answer as it stood when the read began, before the save.
      const page = { sessions: all.slice(0, limit), more: all.length > limit }
      await held
      return HttpResponse.json(page)
    }),
  )
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  expect(rows(list)).toHaveLength(SESSIONS_PAGE)
  const first = () => rows(list).find((row) => heading(row) === 's000')!

  hold = true
  await user.click(screen.getByRole('button', { name: 'Show more sessions' }))
  await user.click(within(first()).getByRole('button', { name: 'Edit the summary of session s000' }))
  await user.clear(within(first()).getByRole('textbox'))
  await user.type(within(first()).getByRole('textbox'), 'Saved while the read was out.')
  await user.click(within(first()).getByRole('button', { name: 'Save summary' }))
  await waitFor(() => expect(within(first()).getByLabelText('Summary')).toHaveTextContent('Saved while the read was out.'))

  release()
  await waitFor(() => expect(rows(list)).toHaveLength(SESSIONS_PAGE + 10))
  expect(within(first()).getByLabelText('Summary')).toHaveTextContent('Saved while the read was out.')
  expect(screen.queryByRole('button', { name: 'Show more sessions' })).not.toBeInTheDocument()
})

it('shows the later of two summary saves over a sessions read that both overtook (#9442)', async () => {
  const all = manySessions(SESSIONS_PAGE + 10)
  setFleetSessions(all)
  let hold = false
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  server.use(
    http.get('/fleet/api/sessions', async ({ request }) => {
      const limit = Number(new URL(request.url).searchParams.get('limit'))
      if (!hold || limit !== SESSIONS_PAGE * 2) return undefined
      // The fleet's answer as it stood when the read began, before either save.
      const page = { sessions: all.slice(0, limit), more: all.length > limit }
      await held
      return HttpResponse.json(page)
    }),
  )
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  const first = () => rows(list).find((row) => heading(row) === 's000')!
  const save = async (text: string) => {
    await user.click(within(first()).getByRole('button', { name: 'Edit the summary of session s000' }))
    await user.clear(within(first()).getByRole('textbox'))
    await user.type(within(first()).getByRole('textbox'), text)
    await user.click(within(first()).getByRole('button', { name: 'Save summary' }))
    await waitFor(() => expect(within(first()).getByLabelText('Summary')).toHaveTextContent(text))
  }

  hold = true
  await user.click(screen.getByRole('button', { name: 'Show more sessions' }))
  await save('first')
  await save('second')

  release()
  await waitFor(() => expect(rows(list)).toHaveLength(SESSIONS_PAGE + 10))
  expect(within(first()).getByLabelText('Summary')).toHaveTextContent('second')
})

it('asks a machine to check its logins again and says when fleetd ran it (#9297)', async () => {
  const { user } = renderPage(<FleetPage />)
  await sessionList()
  const check = screen.getByRole('button', { name: `Check the logins on ${LAPTOP.hostname}` })
  await user.click(check)
  expect(await screen.findByText(/^Asked /)).toBeInTheDocument()
  expect(screen.getByText(/waiting for fleetd$/)).toBeInTheDocument()
  // A pending request is not asked again.
  expect(check).toBeDisabled()

  ranFleetRescan(LAPTOP.id)
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await screen.findByText(/^Logins checked /)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: `Check the logins on ${LAPTOP.hostname}` })).toBeEnabled()
  // The other machine was never asked.
  expect(screen.getByRole('button', { name: `Check the logins on ${BUILDER.hostname}` })).toBeEnabled()
})

it('reads no rescans until the person asks a machine for one', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  let reads = 0
  const seen = ({ request }: { request: Request }) => {
    if (new URL(request.url).pathname === '/api/v1/fleet/rescans') reads++
  }
  server.events.on('request:start', seen)
  onTestFinished(() => server.events.removeListener('request:start', seen))
  const { user } = renderPage(<FleetPage />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
  await sessionList()
  await vi.advanceTimersByTimeAsync(FLEET_POLL_MS)
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(reads).toBe(0)

  await user.click(screen.getByRole('button', { name: `Check the logins on ${LAPTOP.hostname}` }))
  await screen.findByText(/waiting for fleetd$/)
  ranFleetRescan(LAPTOP.id)
  await vi.advanceTimersByTimeAsync(FLEET_POLL_MS)
  expect(await screen.findByText(/^Logins checked /)).toBeInTheDocument()
  const after = reads
  expect(after).toBeGreaterThan(0)
  // Once it ran, the polls stop reading it.
  await vi.advanceTimersByTimeAsync(FLEET_POLL_MS)
  expect(reads).toBe(after)
})

it('keeps a pending rescan on screen when a read of the rescans fails, and reads again at the next poll (#9563)', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  let reads = 0
  const seen = ({ request }: { request: Request }) => {
    if (new URL(request.url).pathname === '/api/v1/fleet/rescans') reads++
  }
  server.events.on('request:start', seen)
  onTestFinished(() => server.events.removeListener('request:start', seen))
  const { user } = renderPage(<FleetPage />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
  await sessionList()
  await user.click(screen.getByRole('button', { name: `Check the logins on ${LAPTOP.hostname}` }))
  await screen.findByText(/waiting for fleetd$/)

  server.use(http.get('/api/v1/fleet/rescans', () => HttpResponse.json({ detail: 'down' }, { status: 503 }), { once: true }))
  const before = reads
  await vi.advanceTimersByTimeAsync(FLEET_POLL_MS)
  await waitFor(() => expect(reads).toBe(before + 1))
  expect(screen.getByText(/waiting for fleetd$/)).toBeInTheDocument()

  ranFleetRescan(LAPTOP.id)
  await vi.advanceTimersByTimeAsync(FLEET_POLL_MS)
  expect(await screen.findByText(/^Logins checked /)).toBeInTheDocument()
  expect(reads).toBe(before + 2)
})

it('says why core refused a check of the logins (#9297)', async () => {
  refuseFleetRescans()
  const { user } = renderPage(<FleetPage />)
  await sessionList()
  await user.click(screen.getByRole('button', { name: `Check the logins on ${BUILDER.hostname}` }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/fleet_rescan_any_machine/)
})

const machineRow = async (hostname: string) =>
  within(await screen.findByRole('list', { name: 'Machines' }))
    .getAllByRole('listitem')
    .find((row) => within(row).queryByRole('heading', { name: hostname }))!

it('chooses a machine\'s login, and says when fleetd moved it (#11537)', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  const { user } = renderPage(<FleetPage />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
  const row = await machineRow(LAPTOP.hostname)
  expect(await within(row).findByText('Work …9f2c')).toBeInTheDocument()
  expect(within(row).getByText('(ada@example.com · Max)')).toBeInTheDocument()

  await user.click(within(row).getByRole('button', { name: `Login on ${LAPTOP.hostname}` }))
  const dialog = await screen.findByRole('dialog')
  expect(isUserOnly(dialog)).toBe(true)
  const dropdown = within(dialog).getByRole('combobox', { name: 'Login' })
  const option = (name: RegExp) => screen.getByRole('option', { name })
  // One account's Max and Team logins are told apart by their type (#11585).
  expect(dropdown).toHaveTextContent('ada@example.com · Max')
  expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
  await user.click(dropdown)
  expect(option(/^ada@example.com · MaxWork …9f2cIn use here/)).toBeInTheDocument()
  // One the machine cannot use says why, and cannot be picked.
  expect(option(/^Old …deadDisabled in Settings/)).toHaveAttribute('aria-disabled', 'true')
  // One that only another machine can use is left out, and counted.
  expect(screen.queryByRole('option', { name: /^CI/ })).not.toBeInTheDocument()
  // One another machine uses is shared.
  await user.click(option(/^ada@example.com · TeamSpare …07abAlso used by builder-01/))
  expect(within(dialog).getByText(/^builder-01 keeps this login too/)).toBeInTheDocument()
  expect(within(dialog).getByText('One more login was captured on other machines, and only those machines can use it.')).toBeInTheDocument()
  await user.click(dropdown)
  await user.click(option(/^Weekend …51de/))
  expect(dropdown).toHaveTextContent('Weekend …51de')
  await user.click(within(dialog).getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(machineLoginChanges()).toEqual([{ machineId: LAPTOP.id, body: { credential_id: 'c3' } }])
  expect(within(row).getByRole('status')).toHaveTextContent(/^Moving to Weekend …51de: asked .*, waiting for fleetd$/)

  ranLoginChoice(LAPTOP.id)
  await vi.advanceTimersByTimeAsync(LOGINS_POLL_MS)
  expect(await within(row).findByText('Weekend …51de')).toBeInTheDocument()
  expect(within(row).queryByRole('status')).not.toBeInTheDocument()
})

it('leads a login that has a plan and no email with its name and the plan (#11585)', async () => {
  planLogin('c3', 'max')
  const { user } = renderPage(<FleetPage />)
  const row = await machineRow(LAPTOP.hostname)
  await user.click(await within(row).findByRole('button', { name: `Login on ${LAPTOP.hostname}` }))
  const dropdown = within(await screen.findByRole('dialog')).getByRole('combobox', { name: 'Login' })
  await user.click(dropdown)
  // The whole option: its name stands once, with no second line under the heading.
  const option = screen.getByRole('option', { name: /^Weekend/ })
  expect(option).toHaveTextContent(/^Weekend …51de · Max$/)
  await user.click(option)
  expect(dropdown).toHaveTextContent(/^Weekend …51de · Max$/)
})

it('moves a machine to a login at its usage limit, and says what follows (#11623)', async () => {
  const { user } = renderPage(<FleetPage />)
  const row = await machineRow(LAPTOP.hostname)
  await within(row).findByText('Work …9f2c')
  await user.click(within(row).getByRole('button', { name: `Login on ${LAPTOP.hostname}` }))
  const dialog = await screen.findByRole('dialog')
  await user.click(within(dialog).getByRole('combobox', { name: 'Login' }))
  await user.click(screen.getByRole('option', { name: /^Team …b0b0At its usage limit until / }))
  const note = within(dialog).getByRole('note')
  expect(note).toHaveTextContent(/^This login is at its usage limit until .* moves to the next login that is free/)
  await user.click(within(dialog).getByRole('switch', { name: 'Lock this machine to its login' }))
  expect(note).toHaveTextContent(/the sessions here wait/)
  await user.click(within(dialog).getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(machineLoginChanges()).toEqual([{ machineId: LAPTOP.id, body: { credential_id: 'c4', locked: true } }])
  expect(within(row).getByRole('status')).toHaveTextContent(/^Moving to Team …b0b0/)
})

it('locks a machine, says that its sessions wait at a limit, and unlocks it (#11538)', async () => {
  const { user } = renderPage(<FleetPage />)
  const row = await machineRow(LAPTOP.hostname)
  await within(row).findByText('Work …9f2c')
  const toggle = async () => {
    await user.click(within(row).getByRole('button', { name: `Login on ${LAPTOP.hostname}` }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('switch', { name: 'Lock this machine to its login' }))
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  }
  await toggle()
  // The lock alone: no login is chosen.
  expect(machineLoginChanges()).toEqual([{ machineId: LAPTOP.id, body: { locked: true } }])
  expect(within(row).getByText('Locked')).toBeInTheDocument()

  limitLogin('c1')
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await within(row).findByText(/^At its usage limit until .* This machine is locked, so its sessions wait\. Unlock it or choose another login/)).toBeInTheDocument()

  await toggle()
  expect(within(row).queryByText('Locked')).not.toBeInTheDocument()
  expect(within(row).getByText(/^At its usage limit until [^.]*\.$/)).toBeInTheDocument()
})

it('locks a machine to a set of logins, and changes the set (#11548)', async () => {
  const { user } = renderPage(<FleetPage />)
  const row = await machineRow(LAPTOP.hostname)
  await within(row).findByText('Work …9f2c')
  const open = async () => {
    await user.click(within(row).getByRole('button', { name: `Login on ${LAPTOP.hostname}` }))
    return screen.findByRole('dialog')
  }
  const save = async (dialog: HTMLElement) => {
    await user.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  }
  let dialog = await open()
  expect(within(dialog).queryByRole('group', { name: 'It may still rotate to' })).not.toBeInTheDocument()
  await user.click(within(dialog).getByRole('switch', { name: 'Lock this machine to its login' }))
  const set = within(dialog).getByRole('group', { name: 'It may still rotate to' })
  // Not the one it is on, nor one captured on another machine. One at its limit may be ticked for later.
  expect(within(set).getAllByRole('checkbox').map((box) => box.closest('div')!.textContent)).toEqual([
    'ada@example.com · TeamSpare …07ab', 'Weekend …51de', expect.stringMatching(/^Team …b0b0At its usage limit/), 'Old …deadDisabled in Settings',
  ])
  await user.click(within(set).getByRole('checkbox', { name: 'Weekend …51de' }))
  await user.click(within(set).getByRole('checkbox', { name: /^Team/ }))
  await save(dialog)
  expect(machineLoginChanges()).toEqual([{ machineId: LAPTOP.id, body: { locked: true, lock_to: ['c1', 'c3', 'c4'] } }])
  expect(within(row).getByText('Locked to Work …9f2c, Weekend …51de, Team …b0b0')).toBeInTheDocument()

  dialog = await open()
  expect(within(dialog).getByRole('checkbox', { name: 'Weekend …51de' })).toBeChecked()
  expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
  // A move keeps the set, with the login it moves to in it.
  await user.click(within(dialog).getByRole('combobox', { name: 'Login' }))
  await user.click(screen.getByRole('option', { name: /Spare/ }))
  await user.click(within(dialog).getByRole('checkbox', { name: /^Team/ }))
  await save(dialog)
  expect(machineLoginChanges()[1]!.body).toEqual({ credential_id: 'c2', lock_to: ['c2', 'c1', 'c3'] })

  // No other login ticked: it does not rotate.
  dialog = await open()
  for (const name of [/Work …9f2c/, /Weekend …51de/]) await user.click(within(dialog).getByRole('checkbox', { name }))
  await save(dialog)
  expect(machineLoginChanges()[2]!.body).toEqual({ lock_to: [] })
  expect(within(row).getByText('Locked')).toBeInTheDocument()
})

it('says why a machine did not move to the chosen login (#11537)', async () => {
  const { user } = renderPage(<FleetPage />)
  const row = await machineRow(BUILDER.hostname)
  await user.click(await within(row).findByRole('button', { name: `Login on ${BUILDER.hostname}` }))
  const dialog = await screen.findByRole('dialog')
  await user.click(within(dialog).getByRole('combobox', { name: 'Login' }))
  await user.click(screen.getByRole('option', { name: /^CI …c1c1/ }))
  await user.click(within(dialog).getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  ranLoginChoice(BUILDER.id, 'not-in-pool')
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await within(row).findByText(/^Did not move to CI …c1c1: the login on the machine is not in the pool/)).toBeInTheDocument()
})

it('changes no login of another person\'s machine (#11537)', async () => {
  refuseMachineLogins()
  const { user } = renderPage(<FleetPage />)
  const row = await machineRow(LAPTOP.hostname)
  await user.click(await within(row).findByRole('button', { name: `Login on ${LAPTOP.hostname}` }))
  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByRole('note')).toHaveTextContent(/Let anyone choose any fleet machine's login/)
  expect(within(dialog).getByRole('combobox', { name: 'Login' })).toBeDisabled()
  expect(within(dialog).getByRole('switch')).toBeDisabled()
})

it('says that a machine has no login it can use, and where the pool\'s are (#11580)', async () => {
  captureLoginsOnBuilder()
  const { user } = renderPage(<FleetPage />)
  const row = await machineRow(LAPTOP.hostname)
  await user.click(await within(row).findByRole('button', { name: `Login on ${LAPTOP.hostname}` }))
  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByText(/^The fleet has no login that this machine can use yet\. Add one in Settings/)).toBeInTheDocument()
  expect(within(dialog).getByText('Its 6 logins were captured on other machines, and only those machines can use them.')).toBeInTheDocument()
  expect(within(dialog).queryByRole('combobox', { name: 'Login' })).not.toBeInTheDocument()
})

it('shows no login control where core serves none (#11537)', async () => {
  setMachineLoginsAbsent()
  renderPage(<FleetPage />)
  const row = await machineRow(LAPTOP.hostname)
  expect(within(row).queryByRole('button', { name: `Login on ${LAPTOP.hostname}` })).not.toBeInTheDocument()
  expect(within(row).queryByText(/^Uses /)).not.toBeInTheDocument()
})

it('links each session to its page (#9414)', async () => {
  renderPage(<FleetPage />)
  const list = await sessionList()
  expect(within(rowOf(list, 'c8b24e1d')).getByRole('link', { name: 'c8b24e1d' })).toHaveAttribute('href', '/fleet/sessions/c8b24e1d-2d5f-4b20-a63e-32f21dc29980')
})

it('shows no tmux control while the tmux settings are off (#9413)', async () => {
  const { user } = renderPage(<FleetPage />, { route: '/fleet?view=rotations' })
  await screen.findByRole('list', { name: 'Remote Control' })
  await user.click(screen.getByRole('tab', { name: 'Sessions' }))
  await sessionList()
  expect(screen.queryByRole('button', { name: /^New session on / })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /^Type into session / })).not.toBeInTheDocument()
})

it('starts a session in a known folder and says when fleetd started it (#9413)', async () => {
  setFleetTmux({ spawn: true })
  const { user } = renderPage(<FleetPage />)
  await sessionList()
  await user.click(await screen.findByRole('button', { name: `New session on ${LAPTOP.hostname}` }))
  const dialog = await screen.findByRole('dialog')
  // Only the machine's known folders, as a tree; no free path. The only text box is the prompt.
  expect(within(dialog).getAllByRole('textbox').map((box) => box.id)).toEqual([within(dialog).getByRole('textbox', { name: 'Prompt' }).id])
  const tree = within(dialog).getByRole('tree', { name: 'Folder' })
  expect(within(tree).getByRole('treeitem', { name: '/home/elan/repos/eh-homelab' })).toHaveAttribute('aria-expanded', 'true')
  await user.click(within(tree).getByRole('treeitem', { name: 'clusters' }))
  expect(within(tree).getByRole('treeitem', { name: 'clusters' })).toHaveAttribute('aria-selected', 'true')
  await user.click(within(dialog).getByRole('button', { name: 'Start session' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  const [command] = tmuxCommands()
  expect(command).toMatchObject({ kind: 'spawn', machine_id: LAPTOP.id, dir: '/home/elan/repos/eh-homelab/clusters', text_length: null })
  expect(await screen.findByText(`Session ${command!.tmux_session}: waiting for fleetd`)).toBeInTheDocument()

  ranTmuxCommand(command!.id, 'done')
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await screen.findByText(`Session ${command!.tmux_session} started`)).toBeInTheDocument()
})

it('starts a session from the fleet on the machine picked, and links to it once listed (#9454)', async () => {
  setFleetTmux({ spawn: true })
  const { user } = renderPage(<FleetPage />)
  await sessionList()
  await user.click(await screen.findByRole('button', { name: 'New session' }))
  const dialog = await screen.findByRole('dialog', { name: 'New session' })
  const picker = within(dialog).getByRole('combobox', { name: 'Machine' })
  expect(picker).toHaveTextContent(LAPTOP.hostname)
  await user.click(picker)
  expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([LAPTOP.hostname, BUILDER.hostname])
  await user.click(screen.getByRole('option', { name: BUILDER.hostname }))
  const folder = within(dialog).getByRole('treeitem', { selected: true })
  expect(folder).toBeInTheDocument()
  await user.click(within(dialog).getByRole('button', { name: 'Start session' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  const command = tmuxCommands()[0]!
  expect(command).toMatchObject({ kind: 'spawn', machine_id: BUILDER.id })

  ranTmuxCommand(command.id, 'done')
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await screen.findByText(`Session ${command.tmux_session} started`)).toBeInTheDocument()
  // The link shows only once the machine reported the session.
  expect(screen.queryByRole('link', { name: 'Open session' })).not.toBeInTheDocument()
  setFleetSessions([...FLEET_SESSIONS, { ...one, session_id: command.copy_session_id!, handle: '5bab0000' }])
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await screen.findByRole('link', { name: 'Open session' })).toHaveAttribute('href', `/fleet/sessions/${command.copy_session_id}`)
})

it('offers no machine that has not reported lately to a fleet start (#9454)', async () => {
  setFleetTmux({ spawn: true })
  server.use(
    http.get('/api/v1/fleet/tmux', () =>
      HttpResponse.json({
        spawn: true,
        send: false,
        terminal: false,
        commandable: [LAPTOP.id, BUILDER.id],
        machines: [LAPTOP, BUILDER].map((machine) => ({
          machine_id: machine.id,
          hostname: machine.hostname,
          last_seen: new Date(Date.now() - (machine === BUILDER ? 11 : 1) * 60_000).toISOString(),
          dirs: ['/home/elan/repos/x'],
        })),
        panes: [],
        commands: [],
        remote_control: [],
      }),
    ),
  )
  renderPage(<FleetPage />)
  // One machine is left, and its row has the button.
  expect(await screen.findByRole('button', { name: `New session on ${LAPTOP.hostname}` })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'New session' })).not.toBeInTheDocument()
})

it('starts a session with a prompt, and holds one with a control character (#10866)', async () => {
  setFleetTmux({ spawn: true })
  const { user } = renderPage(<FleetPage />)
  await user.click(await screen.findByRole('button', { name: `New session on ${LAPTOP.hostname}` }))
  const dialog = await screen.findByRole('dialog')
  const prompt = within(dialog).getByRole('textbox', { name: 'Prompt' })
  await user.click(prompt)
  await user.paste('ls\u001b[2J')
  expect(within(dialog).getByText(/control character/)).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: 'Start session' })).toBeDisabled()
  await user.clear(prompt)
  await user.type(prompt, 'run the tests')
  await user.click(within(dialog).getByRole('button', { name: 'Start session' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(tmuxCommands()[0]).toMatchObject({ kind: 'spawn', text_length: 13 })
})

it('the mock refuses a prompt and a text that core refuses (#10884)', async () => {
  setFleetTmux({ spawn: true, send: true })
  const dir = '/home/elan/repos/eh-homelab/clusters'
  for (const prompt of ['ls\u001b[2J', 'x'.repeat(8001), '  ']) {
    await expect(spawnFleetSession(LAPTOP.id, dir, prompt)).rejects.toThrow()
    await expect(sendFleetText(FLEET_SESSIONS[0]!.session_id, LAPTOP.id, prompt)).rejects.toThrow()
  }
  expect(tmuxCommands()).toEqual([])
  await expect(spawnFleetSession(LAPTOP.id, dir, 'a\ttab and\na new line')).resolves.toMatchObject({ text_length: 20 })
})

it('hides worktree folders until "Show worktrees" is on (#10866)', async () => {
  const worktree = '/home/elan/repos/eh-homelab/ScadBuddy/.claude/worktrees/agent-a1b2c3d4'
  addKnownDir(LAPTOP.id, worktree)
  setFleetTmux({ spawn: true })
  const { user } = renderPage(<FleetPage />)
  await user.click(await screen.findByRole('button', { name: `New session on ${LAPTOP.hostname}` }))
  const dialog = await screen.findByRole('dialog')
  const tree = within(dialog).getByRole('tree', { name: 'Folder' })
  // The worktree is the newest folder, but the first folder picked is not a worktree.
  expect(within(tree).queryByRole('treeitem', { name: /agent-a1b2c3d4/ })).not.toBeInTheDocument()
  expect(within(tree).getByRole('treeitem', { selected: true })).toHaveAccessibleName('clusters')

  await user.click(within(dialog).getByRole('switch', { name: 'Show worktrees (1)' }))
  const row = within(tree).getByRole('treeitem', { name: '.claude/worktrees/agent-a1b2c3d4' })
  await user.click(row)
  await user.click(within(dialog).getByRole('button', { name: 'Start session' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(tmuxCommands()[0]).toMatchObject({ kind: 'spawn', dir: worktree })
})

it('types into a session in a tmux pane, and shows only its length (#9413)', async () => {
  setFleetTmux({ send: true })
  const { user } = renderPage(<FleetPage />)
  await sessionList()
  // Only the session that fleetd saw in a tmux pane offers it.
  const type = await screen.findByRole('button', { name: `Type into session 3c9bebac on ${LAPTOP.hostname}` })
  expect(screen.getAllByRole('button', { name: /^Type into session / })).toHaveLength(1)
  await user.click(type)
  const dialog = await screen.findByRole('dialog')
  const send = within(dialog).getByRole('button', { name: 'Send' })
  expect(send).toBeDisabled()
  await user.type(within(dialog).getByRole('textbox', { name: 'Text' }), '/remote-control')
  await user.click(send)
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(tmuxCommands()[0]).toMatchObject({ kind: 'send', session_id: '3c9bebac-e652-4625-a8da-5b721515d93c', text_length: 15 })
  expect(await screen.findByText('15 characters: waiting for fleetd')).toBeInTheDocument()

  ranTmuxCommand(tmuxCommands()[0]!.id, 'failed', 'pane-gone')
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await screen.findByText('15 characters: not done, the tmux pane is gone')).toBeInTheDocument()
})

it('offers no "Type" on a session in a pane of a machine that the person may not command (#11569)', async () => {
  setFleetTmux({ send: true })
  refuseTmux()
  renderPage(<FleetPage />)
  const list = await sessionList()
  // The row has read the tmux state: it says why the terminal does not open.
  expect(await within(rowOf(list, '3c9bebac')).findByRole('link', { name: 'Not your machine: why session 3c9bebac shows no terminal' })).toBeInTheDocument()
  expect(within(list).queryByRole('button', { name: /^Type into session/ })).not.toBeInTheDocument()
})

it('holds a text with a control character and says why (#9413)', async () => {
  setFleetTmux({ send: true })
  const { user } = renderPage(<FleetPage />)
  await user.click(await screen.findByRole('button', { name: /^Type into session 3c9bebac/ }))
  const dialog = await screen.findByRole('dialog')
  await user.click(within(dialog).getByRole('textbox', { name: 'Text' }))
  await user.paste('ls\u001b[2J')
  expect(within(dialog).getByText(/control character/)).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: 'Send' })).toBeDisabled()
})

it('says why core refused a session (#9413)', async () => {
  setFleetTmux({ spawn: true })
  refuseTmux()
  const { user } = renderPage(<FleetPage />)
  await user.click(await screen.findByRole('button', { name: `New session on ${BUILDER.hostname}` }))
  const dialog = await screen.findByRole('dialog')
  await user.click(within(dialog).getByRole('button', { name: 'Start session' }))
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(/fleet_tmux_any_person/)
})

it('shows what fleetd did with /remote-control after a rotation (#9413)', async () => {
  renderPage(<FleetPage />, { route: '/fleet?view=rotations' })
  const chips = await screen.findByRole('list', { name: 'Remote Control' })
  expect(within(chips).getByText(/Remote Control typed/)).toHaveTextContent('3c9bebac Remote Control typed')
  expect(within(chips).getByText(/Not in tmux/)).toHaveTextContent('c8b24e1d Not in tmux')
})

/** The sessions list with only the ended ones shown, or the archived ones. */
const endedRegion = async (user: UserEvent, filter: 'Ended' | 'Archived' = 'Ended') => {
  await user.click(await screen.findByRole('button', { name: new RegExp(`^${filter} \\d+$`) }))
  return screen.getByRole('region', { name: 'Sessions' })
}

it('archives an ended session and unarchives it from the archived list (#11414)', async () => {
  const { user } = renderPage(<FleetPage />)
  const region = await endedRegion(user)
  const open = await sessionList()
  expect(endedRows(open).map(heading)).toEqual(['label-print', 'b0b5ca1e'])
  // Core archives a session itself a day after it ended (#11820).
  expect(within(region).getByText(/^A session is archived by itself a day after it ends/)).toBeInTheDocument()
  const first = endedRows(open)[0]!
  expect(within(first).getByText('Printed the large labels; the last plate still waits.')).toBeInTheDocument()
  expect(within(first).getByRole('link', { name: 'label-print' })).toHaveAttribute('href', '/fleet/sessions/e1a7c0de-1111-4000-8000-000000000001')

  await user.click(within(first).getByRole('button', { name: `Archive session e1a7c0de on ${LAPTOP.hostname}` }))
  expect(await within(region).findByText('Session e1a7c0de is archived.')).toBeInTheDocument()
  expect(endedRows(open).map(heading)).toEqual(['b0b5ca1e'])

  await endedRegion(user, 'Archived')
  await within(region).findByRole('link', { name: 'dns-cleanup' })
  const archived = await sessionList()
  expect(endedRows(archived).map(heading)).toEqual(['label-print', 'dns-cleanup'])
  await user.click(within(archived).getByRole('button', { name: `Unarchive session e1a7c0de on ${LAPTOP.hostname}` }))
  expect(await within(region).findByText('Session e1a7c0de is no longer archived.')).toBeInTheDocument()
  expect(endedRows(archived).map(heading)).toEqual(['dns-cleanup'])
})

it('says where the files of an archived session are, and counts the ones that are late (#11410)', async () => {
  const session = 'e1a7c0de-1111-4000-8000-000000000001'
  const { user } = renderPage(<FleetPage />)
  const region = await endedRegion(user)
  const refresh = screen.getByRole('button', { name: 'Reload list' })
  await user.click(await within(region).findByRole('button', { name: `Archive session e1a7c0de on ${LAPTOP.hostname}` }))
  await within(region).findByText('Session e1a7c0de is archived.')
  expect(within(region).queryByText(/may be only on its machine/)).not.toBeInTheDocument()

  // No answer in time: the other view says so, and leads to the archived ones.
  latePush(session)
  await user.click(refresh)
  expect(await within(region).findByText(/^1 archived session has files that may be only on its machine/)).toBeInTheDocument()
  await user.click(within(region).getByRole('button', { name: 'Show archived' }))
  await within(region).findByRole('link', { name: 'dns-cleanup' })
  const archived = await sessionList()
  expect(within(archived).getByText(`${LAPTOP.hostname} has not confirmed that its files were sent, so they may be only there`)).toBeInTheDocument()

  answerPush(session, 5, 2)
  await user.click(refresh)
  expect(await within(archived).findByText(`2 of 5 files are not confirmed in ScadBuddy yet, so they may be only on ${LAPTOP.hostname}`)).toBeInTheDocument()
  answerPush(session, 5, 0)
  await user.click(refresh)
  expect(await within(archived).findByText('All 5 files are in ScadBuddy')).toBeInTheDocument()
  await waitFor(() => expect(within(region).queryByText(/may be only on its machine/)).not.toBeInTheDocument())
})

it('lists the ended sessions of the machine picked, and says when none is left (#11414)', async () => {
  const { user } = renderPage(<FleetPage />)
  const region = await endedRegion(user)
  await within(region).findByText('e1a7c0de')
  await user.click(screen.getByRole('button', { name: new RegExp(`^${BUILDER.hostname}`) }))
  await waitFor(() => expect(within(region).queryByText('e1a7c0de')).not.toBeInTheDocument())
  await user.click(await within(region).findByRole('button', { name: `Archive session b0b5ca1e on ${BUILDER.hostname}` }))
  expect(await within(region).findByText('No session here is under “Ended” now.')).toBeInTheDocument()
})

it('finds an ended session by its whole id or its handle, archived or not, in the one list (#11597, #11662)', async () => {
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  await within(list).findByText('e1a7c0de')
  const search = screen.getByRole('searchbox', { name: 'Search the sessions' })
  await user.click(search)
  await user.paste('0ddba115-3333-4000-8000-000000000003')
  expect(await screen.findByRole('link', { name: 'dns-cleanup' })).toHaveAttribute('href', '/fleet/sessions/0ddba115-3333-4000-8000-000000000003')
  expect(allRows(await sessionList())).toHaveLength(1)
  expect(screen.getByRole('button', { name: 'All 1' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Archived 1' })).toBeInTheDocument()
  await user.clear(search)
  // Until core answered for these words, the page does not say that nothing matches.
  await user.type(search, 'nowhere')
  expect(screen.getByText('Searching the ended sessions')).toBeInTheDocument()
  expect(await screen.findByText('No session matches “nowhere”.')).toBeInTheDocument()

  // Under a filter it is not in, the words lead to every session.
  await user.clear(search)
  await user.click(screen.getByRole('button', { name: /^Running / }))
  await user.type(search, 'E1A7C0DE')
  expect(await screen.findByText(/^No session under “Running” matches “E1A7C0DE”/)).toBeInTheDocument()
  await user.click(await screen.findByRole('button', { name: 'Search all sessions' }))
  expect(await screen.findByRole('link', { name: 'label-print' })).toBeInTheDocument()
})

it('lists the running sessions first and the ended ones after them, and says which are which (#11662)', async () => {
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  await within(list).findByText('e1a7c0de')
  const running = rows(list).length
  expect(endedRows(list).map(heading)).toEqual(['label-print', 'b0b5ca1e'])
  expect(allRows(list).slice(-2)).toEqual(endedRows(list))
  expect(within(endedRows(list)[0]!).getByText(/^Ended /)).toBeInTheDocument()
  // The archived one shows only when it is asked for.
  expect(screen.getByRole('button', { name: `All ${running + 2}` })).toHaveAttribute('aria-pressed', 'true')
  await user.click(screen.getByRole('button', { name: `Running ${running}` }))
  expect(endedRows(list)).toHaveLength(0)
  expect(rows(list)).toHaveLength(running)
  await user.click(screen.getByRole('button', { name: 'Archived 1' }))
  const archived = await screen.findByRole('link', { name: 'dns-cleanup' })
  expect(rows(archived.closest('ul')!)).toHaveLength(0)
  expect(within(archived.closest('li')!).getByText(/^Archived /)).toBeInTheDocument()
})

it('restarts an ended session with one press, and leads to its terminal (#11598)', async () => {
  setFleetTmux({ spawn: true, send: true })
  const { user } = renderPage(<FleetPage />)
  const region = await endedRegion(user)
  await user.click(await within(region).findByRole('button', { name: `Restart session e1a7c0de on ${LAPTOP.hostname}` }))
  expect(await within(region).findByText('Restart: waiting for fleetd')).toBeInTheDocument()
  expect(tmuxCommands()[0]).toMatchObject({ kind: 'restart', session_id: 'e1a7c0de-1111-4000-8000-000000000001', stop_work: false })
  expect(within(region).getByRole('button', { name: `Restart session e1a7c0de on ${LAPTOP.hostname}` })).toBeDisabled()
  ranTmuxCommand(tmuxCommands()[0]!.id, 'done')
  expect(await within(region).findByRole('link', { name: 'Open its terminal' }, { timeout: 5_000 })).toHaveAttribute(
    'href',
    '/fleet/sessions/e1a7c0de-1111-4000-8000-000000000001?tab=terminal',
  )
})

it('asks before it restarts an ended session that a program ran, and says why one did not open (#11598)', async () => {
  setFleetTmux({ spawn: true, send: true })
  endFleetSession(endedSession('5dc0de00-4444-4000-8000-000000000004', { name: 'by-remote-control', entrypoint: 'sdk-cli' }))
  const { user } = renderPage(<FleetPage />)
  const region = await endedRegion(user)
  await user.click(await within(region).findByRole('button', { name: `Restart session 5dc0de00 on ${LAPTOP.hostname}` }))
  const dialog = await screen.findByRole('dialog', { name: `Restart 5dc0de00 on ${LAPTOP.hostname}?` })
  expect(dialog).toHaveTextContent('Remote Control')
  expect(tmuxCommands()).toHaveLength(0)
  await user.click(within(dialog).getByRole('button', { name: 'Restart' }))
  await within(region).findByText('Restart: waiting for fleetd')
  ranTmuxCommand(tmuxCommands()[0]!.id, 'failed', 'dir-gone')
  expect(await within(region).findByText('Not restarted: its folder is gone', {}, { timeout: 5_000 })).toBeInTheDocument()
})

it('asks before it stops an ended session that fleetd found running again (#11598)', async () => {
  setFleetTmux({ spawn: true, send: true })
  const { user } = renderPage(<FleetPage />)
  const region = await endedRegion(user)
  const restart = await within(region).findByRole('button', { name: `Restart session e1a7c0de on ${LAPTOP.hostname}` })
  await user.click(restart)
  await within(region).findByText('Restart: waiting for fleetd')
  ranTmuxCommand(tmuxCommands()[0]!.id, 'failed', 'working')
  expect(await within(region).findByText(/^Not restarted: it was working/, {}, { timeout: 5_000 })).toBeInTheDocument()
  await user.click(restart)
  await user.click(within(await screen.findByRole('dialog', { name: 'Close e1a7c0de and restart it?' })).getByRole('button', { name: 'Close and restart' }))
  await waitFor(() => expect(tmuxCommands()[0]).toMatchObject({ kind: 'restart', stop_work: true, state: 'pending' }))
})

it('offers no restart where the person may not command the machine (#11598)', async () => {
  setFleetTmux({ spawn: true, send: true })
  refuseTmux()
  const { user } = renderPage(<FleetPage />)
  const region = await endedRegion(user)
  await within(region).findByText('e1a7c0de')
  expect(within(region).queryByRole('button', { name: /^Restart session/ })).not.toBeInTheDocument()
})

it('refreshes an ended session from its row, and says there when its files are in', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => void vi.useRealTimers())
  const { user } = renderPage(<FleetPage />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
  const region = await endedRegion(user)
  await user.click(await within(region).findByRole('button', { name: `Refresh session e1a7c0de from ${LAPTOP.hostname}` }))
  expect(await within(region).findByText(`Sending the files still on ${LAPTOP.hostname}`)).toBeInTheDocument()
  answerPush('e1a7c0de-1111-4000-8000-000000000001', 3, 0)
  await vi.advanceTimersByTimeAsync(PUSH_POLL_MS)
  expect(await within(region).findByText('All 3 files are in ScadBuddy')).toBeInTheDocument()
})

it('says why core refused to archive a session that runs again, and keeps its row (#11414)', async () => {
  const { user } = renderPage(<FleetPage />)
  const region = await endedRegion(user)
  const button = await within(region).findByRole('button', { name: `Archive session e1a7c0de on ${LAPTOP.hostname}` })
  runAgain('e1a7c0de-1111-4000-8000-000000000001')
  await user.click(button)
  expect(await within(region).findByRole('alert')).toHaveTextContent('the session still runs on that machine')
  expect(within(region).getByText('e1a7c0de')).toBeInTheDocument()
})

it('keeps the ended rows that fit a search or a filter while core answers for it (#11662)', async () => {
  const { user } = renderPage(<FleetPage />)
  const list = await sessionList()
  await within(list).findByText('e1a7c0de')
  const asked: string[] = []
  server.use(
    http.get('/api/v1/fleet/ended-sessions', async ({ request }) => {
      asked.push(new URL(request.url).search)
      await new Promise(() => {})
    }),
  )
  await user.type(screen.getByRole('searchbox', { name: 'Search the sessions' }), 'label-print')
  await waitFor(() => expect(asked.some((query) => query.includes('q=label-print'))).toBe(true))
  // Core has the search and has not answered.
  expect(screen.getByText('Searching the ended sessions')).toBeInTheDocument()
  expect(within(list).getAllByRole('listitem')).toHaveLength(1)
  expect(within(list).getByText('e1a7c0de')).toBeInTheDocument()
  // No read of the unfiltered list goes out while the words are typed.
  expect(asked.every((query) => query.includes('q='))).toBe(true)

  // None of the rows read is archived.
  await user.click(screen.getByRole('button', { name: /^Archived/ }))
  expect(screen.queryByText('e1a7c0de')).not.toBeInTheDocument()
})

it('shows more ended sessions on demand (#11414)', async () => {
  for (let i = 0; i < ENDED_PAGE; i++) endFleetSession(endedSession(`f${String(i).padStart(7, '0')}-0000-4000-8000-000000000000`))
  const { user } = renderPage(<FleetPage />)
  const region = await endedRegion(user)
  const list = await sessionList()
  expect(endedRows(list)).toHaveLength(ENDED_PAGE)
  await user.click(within(region).getByRole('button', { name: 'Show more ended sessions' }))
  await waitFor(() => expect(endedRows(list)).toHaveLength(ENDED_PAGE + 2))
  expect(within(region).queryByRole('button', { name: 'Show more ended sessions' })).not.toBeInTheDocument()
})

it('starts the list of another machine at one page, without the last archive’s status (#11416)', async () => {
  const onBuilder = { machine_id: BUILDER.id, hostname: BUILDER.hostname }
  for (let i = 0; i < ENDED_PAGE; i++) endFleetSession(endedSession(`f${String(i).padStart(7, '0')}-0000-4000-8000-000000000000`, onBuilder))
  const { user } = renderPage(<FleetPage />)
  const region = await endedRegion(user)
  const list = await sessionList()
  await user.click(within(region).getByRole('button', { name: 'Show more ended sessions' }))
  await waitFor(() => expect(endedRows(list)).toHaveLength(ENDED_PAGE + 2))
  await user.click(within(region).getByRole('button', { name: `Archive session e1a7c0de on ${LAPTOP.hostname}` }))
  expect(await within(region).findByText('Session e1a7c0de is archived.')).toBeInTheDocument()

  // The machine has one session more than a page.
  await user.click(screen.getByRole('button', { name: new RegExp(`^${BUILDER.hostname}`) }))
  expect(within(region).queryByText('Session e1a7c0de is archived.')).not.toBeInTheDocument()
  expect(await within(region).findByRole('button', { name: 'Show more ended sessions' })).toBeInTheDocument()
  expect(endedRows(await sessionList())).toHaveLength(ENDED_PAGE)
})

it('asks a caller that is no person to sign in for the ended sessions, and lists the running ones alone where core has no route (#11414)', async () => {
  refuseEndedSessions(403)
  const view = renderPage(<FleetPage />)
  expect(await screen.findByText(/^Sign in to ScadBuddy yourself/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /^Ended/ })).not.toBeInTheDocument()
  view.unmount()
  refuseEndedSessions(404)
  renderPage(<FleetPage />)
  const list = await sessionList()
  await waitFor(() => expect(screen.queryByRole('button', { name: /^(Ended|Running)/ })).not.toBeInTheDocument())
  expect(allRows(list)).toHaveLength(rows(list).length)
  expect(screen.queryByText(/^Sign in to ScadBuddy yourself/)).not.toBeInTheDocument()
})

it('lists the running sessions for an address that names the ended ones, where core has no route for those (#11662)', async () => {
  refuseEndedSessions(404)
  renderPage(<FleetPage />, { route: '/fleet?state=ended' })
  expect(await screen.findByRole('link', { name: 'clusters-ad' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /^All \d/ })).toHaveAttribute('aria-pressed', 'true')
})

// #11495 — a recorded shell on a machine.
it('opens a shell on a machine, and offers one on a machine with no session, once shells are on', async () => {
  const { user } = renderPage(
    <>
      <FleetPage />
      <Routes>
        <Route path="/fleet/shells/:id" element={<p>The shell's page</p>} />
        <Route path="*" element={null} />
      </Routes>
    </>,
  )
  const machines = await screen.findByRole('list', { name: 'Machines' })
  expect(within(machines).queryByRole('button', { name: /^Shell on/ })).not.toBeInTheDocument()

  setFleetTmux({ shell: true })
  addIdleMachine()
  await user.click(screen.getByRole('button', { name: 'Reload list' }))
  expect(await within(machines).findByRole('button', { name: 'Shell on quiet-01' })).toBeInTheDocument()
  await user.click(within(machines).getByRole('button', { name: 'Shell on newoldboy' }))
  const dialog = await screen.findByRole('dialog', { name: 'Shell on newoldboy' })
  expect(within(dialog).getByText('Off, the recording holds only what the shell shows.')).toBeInTheDocument()
  await user.click(within(dialog).getByRole('switch', { name: 'Record what I type' }))
  expect(within(dialog).getByText(/passwords typed at a hidden prompt too/)).toBeInTheDocument()
  await user.type(within(dialog).getByLabelText('Command'), 'make test')
  await user.click(within(dialog).getByRole('combobox', { name: 'Folder' }))
  await user.click(await screen.findByRole('option', { name: 'A folder a session used' }))
  await user.click(within(dialog).getByRole('button', { name: 'Run command' }))
  await waitFor(() => expect(shellAsks()).toHaveLength(1))
  expect(shellAsks()[0]).toEqual({ machineId: LAPTOP.id, body: { command: 'make test', dir: expect.stringMatching(/^\//), record_input: true } })
  expect(await screen.findByText("The shell's page")).toBeInTheDocument()
})

it('lists the recorded shells, and the older ones on asking', async () => {
  for (let n = 12; n > 0; n--) addShell({ command: `job ${n}`, mine: n !== 1, record_input: n === 2 })
  const { user } = renderPage(<FleetPage />)
  const shells = await screen.findByRole('list', { name: 'Shells' })
  expect(within(shells).getAllByRole('listitem')).toHaveLength(10)
  // The command is beside the link, not in its name, which the assistant reads.
  expect(within(shells).getAllByRole('link', { name: 'Command on newoldboy' })[0]).toHaveAttribute('href', expect.stringMatching(/^\/fleet\/shells\//))
  expect(isUserOnly(within(shells).getByText('job 1'))).toBe(true)
  expect(within(shells).getAllByRole('listitem')[0]).toHaveTextContent('by user:https://idp.example#alice')
  expect(within(shells).getAllByRole('listitem')[1]).toHaveTextContent('Typing recorded')
  await user.click(screen.getByRole('button', { name: 'Show older shells' }))
  expect(await within(shells).findByText('job 12')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Show older shells' })).not.toBeInTheDocument()
})

it('archives a shell from the list, and lists the archived ones on asking (#11802)', async () => {
  addShell({ command: 'make old', archived_at: new Date().toISOString() })
  addShell({ command: 'make test' })
  addShell({ command: 'make watch', state: 'running', ended_at: null, end_reason: null, exit_code: null })
  const { user } = renderPage(<FleetPage />)
  const row = (command: string) => screen.findByText(command).then((code) => within(code.closest('li')!))
  expect((await row('make watch')).queryByRole('button', { name: /^Archive/ })).not.toBeInTheDocument()
  expect(screen.queryByText('make old')).not.toBeInTheDocument()
  await user.click((await row('make test')).getByRole('button', { name: /^Archive the command on newoldboy/ }))
  await waitFor(() => expect(screen.queryByText('make test')).not.toBeInTheDocument())

  await user.click(screen.getByRole('button', { name: 'Show archived (2)' }))
  expect((await row('make old')).getByRole('link', { name: 'Command on newoldboy' })).toBeInTheDocument()
  expect(screen.queryByText('make watch')).not.toBeInTheDocument()
  await user.click((await row('make test')).getByRole('button', { name: /^Unarchive/ }))
  await user.click(await screen.findByRole('button', { name: 'Show archived (1)' }))
  await row('make test')
  await row('make watch')
})
