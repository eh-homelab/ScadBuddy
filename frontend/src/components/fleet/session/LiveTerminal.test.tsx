import { act, screen, waitFor, within } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { terminalURL } from '../../../api/fleetTerminal'
import type { SessionHost } from '../../../api/fleetSession'
import { LAPTOP } from '../../../mocks/features/fleet'
import { FLEET_SESSION_ID } from '../../../mocks/features/fleetSession'
import {
  HISTORY_TEXT,
  closeTerminal,
  dropTerminal,
  putInTmux,
  refuseTmux,
  setFleetTmux,
  terminalHistory,
  terminalInput,
  terminalOpens,
} from '../../../mocks/features/fleetTmux'
import { renderPage } from '../../../test/utils'
import { LiveTerminal } from './LiveTerminal'

// #11247 — the live terminal against the mock's socket, which echoes keys and answers `history`.
const host = { machine_id: LAPTOP.id, hostname: LAPTOP.hostname, tmux_pane: '%5', live: true } as SessionHost

function mount() {
  setFleetTmux({ terminal: true })
  putInTmux(FLEET_SESSION_ID)
  return renderPage(<LiveTerminal sessionId={FLEET_SESSION_ID} host={host} />)
}

const live = () => screen.findByText('Live: what you type goes to the session')
const region = () => screen.getByRole('region', { name: 'Live terminal on newoldboy' })
const keysTyped = () => terminalInput().join('')

/** Answers `(pointer: coarse)` as a touch screen does. */
function touchScreen() {
  const original = window.matchMedia
  const spy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => {
    const list = original(query)
    if (query !== '(pointer: coarse)') return list
    return { matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} } as unknown as MediaQueryList
  })
  onTestFinished(() => spy.mockRestore())
}

it('opens the socket on the page’s own origin, with the machine and the size', () => {
  const origin = window.location.host
  expect(terminalURL('a b', 'm1', 80, 24)).toBe(`ws://${origin}/api/v1/fleet/sessions/a%20b/terminal?machine_id=m1&cols=80&rows=24`)
})

it('says when it is live, and sends each typed key to the session as binary', async () => {
  const { user } = mount()
  await live()
  const opened = new URL(terminalOpens()[0]!)
  expect(opened.pathname).toBe(`/api/v1/fleet/sessions/${FLEET_SESSION_ID}/terminal`)
  expect(opened.searchParams.get('machine_id')).toBe(LAPTOP.id)
  expect(Number(opened.searchParams.get('cols'))).toBeGreaterThan(0)
  expect(Number(opened.searchParams.get('rows'))).toBeGreaterThan(0)

  await user.click(within(region()).getByRole('textbox'))
  await user.keyboard('ls')
  await waitFor(() => expect(keysTyped()).toBe('ls'))
  // The mock echoes each frame back, and the terminal draws what comes back.
  await waitFor(() => expect(region().querySelector('.xterm-rows')).toHaveTextContent('ls'))
})

it('says why the terminal closed, and connects again only on Reconnect', async () => {
  const { user } = mount()
  await live()
  act(() => closeTerminal('pane-gone'))
  expect(await screen.findByText('The tmux pane is gone')).toBeInTheDocument()
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(terminalOpens()).toHaveLength(1)

  await user.click(screen.getByRole('button', { name: 'Reconnect' }))
  await live()
  expect(terminalOpens()).toHaveLength(2)
})

it('names each refusal core sends', async () => {
  setFleetTmux({ terminal: true })
  putInTmux(FLEET_SESSION_ID)
  refuseTmux()
  renderPage(<LiveTerminal sessionId={FLEET_SESSION_ID} host={host} />)
  expect(await screen.findByText('The person who asked may no longer give this machine tmux commands')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument()
})

it('names a close that came with no state frame', async () => {
  mount()
  await live()
  act(() => dropTerminal(1008, 'bad-frame'))
  expect(await screen.findByText('The page sent a message the server did not take')).toBeInTheDocument()
})

it('shows the pane’s history read-only, with its colors', async () => {
  const { user } = mount()
  await live()
  await user.click(screen.getByRole('button', { name: 'History' }))
  const view = await screen.findByLabelText('History of the tmux pane on newoldboy')
  expect(view.tagName).toBe('PRE')
  expect(view).toHaveTextContent('FAIL tmux_test.go')
  expect(within(view).getByText('FAIL')).toHaveStyle({ color: '#cd0000' })
  expect(view.innerHTML).not.toContain('\x1b')
  expect(HISTORY_TEXT).toContain('\x1b[31m')
  expect(within(screen.getByRole('dialog')).queryByRole('textbox')).not.toBeInTheDocument()
})

it('says when fleetd could not read the history', async () => {
  terminalHistory('')
  const { user } = mount()
  await live()
  await user.click(screen.getByRole('button', { name: 'History' }))
  expect(await screen.findByText('fleetd could not read the pane’s history.')).toBeInTheDocument()
})

it('shows no key bar where the pointer is fine', async () => {
  mount()
  await live()
  expect(screen.queryByRole('toolbar', { name: 'Keys' })).not.toBeInTheDocument()
})

it('adds Esc, Ctrl, Tab and the arrows on a touch screen', async () => {
  touchScreen()
  const { user } = mount()
  await live()
  const keys = screen.getByRole('toolbar', { name: 'Keys' })
  await user.click(within(keys).getByRole('button', { name: 'Esc' }))
  await waitFor(() => expect(keysTyped()).toBe('\x1b'))

  await user.click(within(keys).getByRole('button', { name: 'Ctrl' }))
  expect(within(keys).getByRole('button', { name: 'Ctrl' })).toHaveAttribute('aria-pressed', 'true')
  await user.click(within(region()).getByRole('textbox'))
  await user.keyboard('c')
  await waitFor(() => expect(keysTyped()).toBe('\x1b\x03'))
  expect(within(keys).getByRole('button', { name: 'Ctrl' })).toHaveAttribute('aria-pressed', 'false')

  await user.click(within(keys).getByRole('button', { name: 'Tab' }))
  for (const name of ['Up', 'Down', 'Right', 'Left']) await user.click(within(keys).getByRole('button', { name }))
  await waitFor(() => expect(keysTyped()).toBe('\x1b\x03\t\x1b[A\x1b[B\x1b[C\x1b[D'))

  await navigator.clipboard.writeText('echo hi')
  await user.click(within(keys).getByRole('button', { name: 'Paste' }))
  await waitFor(() => expect(keysTyped()).toBe('\x1b\x03\t\x1b[A\x1b[B\x1b[C\x1b[Decho hi'))
})
