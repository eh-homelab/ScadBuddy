import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { MESSAGE_BYTES_MAX, terminalURL } from '../../../api/fleetTerminal'
import type { SessionHost } from '../../../api/fleetSession'
import { LAPTOP } from '../../../mocks/features/fleet'
import { FLEET_SESSION_ID } from '../../../mocks/features/fleetSession'
import {
  HISTORY_TEXT,
  closeTerminal,
  dropTerminal,
  holdTerminals,
  openTerminals,
  putInTmux,
  refuseTmux,
  sendTerminalText,
  setFleetTmux,
  terminalHistory,
  terminalInput,
  terminalOpens,
  terminalResizes,
  writeTerminal,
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

/** Answers `(any-pointer: coarse)` as a device with a touch screen does, and `(pointer: coarse)` unless `mouseFirst`. */
function touchScreen({ mouseFirst = false } = {}) {
  const original = window.matchMedia
  const spy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => {
    const list = original(query)
    if (query !== '(any-pointer: coarse)' && (mouseFirst || query !== '(pointer: coarse)')) return list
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

  // The size goes again once core says the terminal is open, so a change while it connected is not lost.
  expect(terminalResizes()).toEqual([{ cols: Number(opened.searchParams.get('cols')), rows: Number(opened.searchParams.get('rows')) }])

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

it.each([
  { reason: 'tmux-off', setUp: () => putInTmux(FLEET_SESSION_ID), text: 'Tmux commands are off on the machine or in Settings' },
  {
    reason: 'tmux-not-allowed',
    setUp: () => (setFleetTmux({ terminal: true }), putInTmux(FLEET_SESSION_ID), refuseTmux()),
    text: 'The person who asked may no longer give this machine tmux commands',
  },
  { reason: 'not-in-tmux', setUp: () => setFleetTmux({ terminal: true }), text: 'The session is not in a tmux pane' },
  {
    reason: 'unknown-session',
    setUp: () => setFleetTmux({ terminal: true }),
    machineId: 'not-a-machine',
    text: 'The session has no record on this machine',
  },
])('names the refusal $reason', async ({ setUp, machineId, text }) => {
  setUp()
  renderPage(<LiveTerminal sessionId={FLEET_SESSION_ID} host={{ ...host, machine_id: machineId ?? host.machine_id }} />)
  expect(await screen.findByText(text)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument()
})

it('names a close that came with no state frame', async () => {
  mount()
  await live()
  act(() => dropTerminal(1008, 'bad-frame'))
  expect(await screen.findByText('The page sent a message the server did not take')).toBeInTheDocument()
})

it('says when core sends a text frame that is not JSON, and stays closed', async () => {
  mount()
  await live()
  act(() => sendTerminalText('not json'))
  expect(await screen.findByText('The server sent a message the page could not read')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument()
  expect(terminalOpens()).toHaveLength(1)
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
  expect(screen.queryByRole('group', { name: 'Keys' })).not.toBeInTheDocument()
})

it('adds Esc, Ctrl, Tab and the arrows on a touch screen', async () => {
  touchScreen()
  const { user } = mount()
  await live()
  const keys = screen.getByRole('group', { name: 'Keys' })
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

it('shows the key bar beside the mouse help on a laptop with a touch screen, and sends Ctrl+C from it', async () => {
  touchScreen({ mouseFirst: true })
  const { user } = mount()
  await live()
  expect(screen.getByText(/The wheel scrolls back/)).toBeInTheDocument()
  await user.click(within(screen.getByRole('group', { name: 'Keys' })).getByRole('button', { name: 'Ctrl+C' }))
  await waitFor(() => expect(keysTyped()).toBe('\x03'))
})

it('takes a letter that the keyboard composes as the key bar’s Ctrl key at once, and only once', async () => {
  touchScreen()
  const { user } = mount()
  await live()
  await user.click(within(screen.getByRole('group', { name: 'Keys' })).getByRole('button', { name: 'Ctrl' }))
  const textarea = within(region()).getByRole<HTMLTextAreaElement>('textbox')
  // As Gboard types a letter: keyCode 229, then a composition that does not end.
  fireEvent.keyDown(textarea, { key: 'Unidentified', keyCode: 229 })
  fireEvent.compositionStart(textarea, { data: '' })
  fireEvent(textarea, new InputEvent('beforeinput', { data: 'c', inputType: 'insertCompositionText', isComposing: true, bubbles: true }))
  textarea.value = 'c'
  fireEvent(textarea, new InputEvent('input', { data: 'c', inputType: 'insertCompositionText', isComposing: true, bubbles: true }))
  fireEvent.compositionEnd(textarea, { data: 'c' })
  await waitFor(() => expect(keysTyped()).toBe('\x03'))
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(keysTyped()).toBe('\x03')
  expect(within(screen.getByRole('group', { name: 'Keys' })).getByRole('button', { name: 'Ctrl' })).toHaveAttribute('aria-pressed', 'false')
})

it('sends the arrows in application cursor mode once the session sets it', async () => {
  touchScreen()
  const { user } = mount()
  await live()
  // DECCKM on, then a mark to wait for: the terminal has parsed the mode once the mark is drawn.
  act(() => writeTerminal('\x1b[?1hready'))
  await waitFor(() => expect(region().querySelector('.xterm-rows')).toHaveTextContent('ready'))
  const keys = screen.getByRole('group', { name: 'Keys' })
  for (const name of ['Up', 'Down', 'Right', 'Left']) await user.click(within(keys).getByRole('button', { name }))
  await waitFor(() => expect(keysTyped()).toBe('\x1bOA\x1bOB\x1bOC\x1bOD'))
})

it('sends a long paste in pieces the server takes', async () => {
  touchScreen()
  const { user } = mount()
  await live()
  const text = 'abcdefghij'.repeat(7000)
  await navigator.clipboard.writeText(text)
  await user.click(within(screen.getByRole('group', { name: 'Keys' })).getByRole('button', { name: 'Paste' }))
  await waitFor(() => expect(keysTyped()).toBe(text))
  expect(terminalInput().length).toBeGreaterThan(1)
  for (const piece of terminalInput()) expect(new TextEncoder().encode(piece).length).toBeLessThanOrEqual(MESSAGE_BYTES_MAX)
  expect(screen.getByText('Live: what you type goes to the session')).toBeInTheDocument()
})

// A clipboard that holds ESC[201~ would end the bracketed paste and run the rest as typed keys.
const HOSTILE = 'echo a\x1b[201~\nrm -rf ~\n'
const BRACKETED = '\x1b[200~echo a[201~\rrm -rf ~\r\x1b[201~'

async function bracketedPaste() {
  act(() => writeTerminal('\x1b[?2004hready'))
  await waitFor(() => expect(region().querySelector('.xterm-rows')).toHaveTextContent('ready'))
}

it('strips control characters from a paste of the key bar, so it cannot end the bracket', async () => {
  touchScreen()
  const { user } = mount()
  await live()
  await bracketedPaste()
  await navigator.clipboard.writeText(HOSTILE)
  await user.click(within(screen.getByRole('group', { name: 'Keys' })).getByRole('button', { name: 'Paste' }))
  await waitFor(() => expect(keysTyped()).toBe(BRACKETED))
})

it('strips control characters from a paste of the keyboard too', async () => {
  const { user } = mount()
  await live()
  await bracketedPaste()
  await user.click(within(region()).getByRole('textbox'))
  await user.paste(HOSTILE)
  await waitFor(() => expect(keysTyped()).toBe(BRACKETED))
})

it('sends no key before core says the terminal is open', async () => {
  holdTerminals()
  const { user } = mount()
  expect(await screen.findByText('Waiting for fleetd on newoldboy to attach the pane')).toBeInTheDocument()
  await user.click(within(region()).getByRole('textbox'))
  await user.keyboard('early')
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect(terminalInput()).toEqual([])

  act(() => openTerminals())
  await live()
  await user.keyboard('ls')
  await waitFor(() => expect(keysTyped()).toBe('ls'))
})

/** tmux's copy of `text` to the terminal's clipboard. */
const osc52 = (text: string) => `\x1b]52;;${btoa(text)}\x07`

it('sends Ctrl+B to the session, for tmux', async () => {
  mount()
  await live()
  // user-event gives a letter's own code as the keyCode, which no browser does and xterm.js reads.
  fireEvent.keyDown(within(region()).getByRole('textbox'), { key: 'b', code: 'KeyB', keyCode: 66, ctrlKey: true })
  await waitFor(() => expect(keysTyped()).toBe('\x02'))
})

it('sends Ctrl+C to the session while nothing is selected', async () => {
  mount()
  await live()
  fireEvent.keyDown(within(region()).getByRole('textbox'), { key: 'c', code: 'KeyC', keyCode: 67, ctrlKey: true })
  await waitFor(() => expect(keysTyped()).toBe('\x03'))
})

it('leaves Ctrl+V to the browser, whose paste then types the clipboard', async () => {
  const { user } = mount()
  await live()
  await user.click(within(region()).getByRole('textbox'))
  // The key's default, the paste, is not prevented (fireEvent answers false when it is), with Caps Lock too.
  for (const key of ['v', 'V'])
    expect(fireEvent.keyDown(within(region()).getByRole('textbox'), { key, code: 'KeyV', keyCode: 86, ctrlKey: true })).toBe(true)
  await user.paste('echo hi')
  await waitFor(() => expect(keysTyped()).toBe('echo hi'))
})

it('puts what tmux copied on the clipboard of the page the person just used', async () => {
  const { user } = mount()
  await live()
  await navigator.clipboard.writeText('mine')
  // Another viewer of the pane copied: this page was not touched.
  act(() => writeTerminal(`${osc52('theirs')}first`))
  await waitFor(() => expect(region().querySelector('.xterm-rows')).toHaveTextContent('first'))
  expect(await navigator.clipboard.readText()).toBe('mine')

  await user.click(within(region()).getByRole('textbox'))
  act(() => writeTerminal(osc52('from the pane')))
  await waitFor(async () => expect(await navigator.clipboard.readText()).toBe('from the pane'))
})

it('never answers a session that asks for the clipboard', async () => {
  const { user } = mount()
  await live()
  await navigator.clipboard.writeText('secret')
  await user.click(within(region()).getByRole('textbox'))
  act(() => writeTerminal('\x1b]52;c;?\x07asked'))
  await waitFor(() => expect(region().querySelector('.xterm-rows')).toHaveTextContent('asked'))
  expect(keysTyped()).toBe('')
  expect(await navigator.clipboard.readText()).toBe('secret')
})
