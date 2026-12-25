import { screen, waitFor, within } from '@testing-library/react'
import { Terminal } from '@xterm/xterm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isUserOnly } from '../agent/dom'
import { takeSnapshot } from '../agent/snapshot'
import { SHELL_CAST, addShell, closeShellTerminals, endShell, shellTyped, shellsNow } from '../mocks/features/fleetShells'
import { setFleetTmux } from '../mocks/features/fleetTmux'
import { renderPage } from '../test/utils'
import { FleetShellPage, PLAY_BYTES_MAX } from './FleetShellPage'

// #11495 — one recorded shell: live while it runs, then its recording.

const open = (id: string) => renderPage(<FleetShellPage />, { route: `/fleet/shells/${id}`, path: '/fleet/shells/:id' })
const waiting = { state: 'opened', started_at: null, seen_at: null, ended_at: null, end_reason: null, exit_code: null, bytes: 0 } as const
const status = (text: string | RegExp) => screen.findByText(text, { selector: '[role=status]' })

/** What the page wrote to its terminal emulators, in order. */
let drawn = ''
beforeEach(() => {
  drawn = ''
  const write = Terminal.prototype.write
  vi.spyOn(Terminal.prototype, 'write').mockImplementation(function (this: Terminal, data, done) {
    if (typeof data === 'string') drawn += data
    write.call(this, data, done)
  })
})
afterEach(() => vi.restoreAllMocks())

it('starts the shell in a live terminal, and plays its recording once it ended', async () => {
  setFleetTmux({ shell: true })
  const shell = addShell({ ...waiting, record_input: true })
  const { user } = open(shell.id)
  expect(await screen.findByText('Everything typed here is recorded, passwords at a hidden prompt too.')).toBeInTheDocument()
  await status('Live: what you type goes to the shell')
  expect(shellsNow()[0]!.state).toBe('running')
  await user.click(within(screen.getByRole('region', { name: 'Live terminal on newoldboy' })).getByRole('textbox'))
  await user.keyboard('ls')
  await waitFor(() => expect(shellTyped()).toBe('ls'))

  endShell(shell.id, 2)
  await status('Ended with exit status 2')
  // It opens at the end, with what the shell showed last.
  expect(await screen.findByRole('region', { name: 'Recording on newoldboy' })).toBeInTheDocument()
  await waitFor(() => expect(drawn).toContain('last line'))
  expect(screen.getByTestId('typed')).toHaveTextContent('make⏎^C')
  expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
})

it('plays from the start, jumps to a mark, and keeps or cuts the pauses', async () => {
  const { user } = open(addShell({ record_input: true }).id)
  // 0.1 + 0.5 + 0.1 + 30 + … seconds, with the long pause cut to one.
  expect(await screen.findByText('0:02 of 0:02')).toBeInTheDocument()
  await user.click(screen.getByRole('switch', { name: 'Shorten pauses' }))
  expect(await screen.findByText('0:31 of 0:31')).toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Go to 0:31' }))
  expect(screen.getByText('4096 bytes are missing here: ScadBuddy could not be reached')).toBeInTheDocument()
  // Backwards draws again from a reset, up to the mark.
  const last = () => drawn.slice(drawn.lastIndexOf('\x1bc'))
  await waitFor(() => expect(last()).toContain('built 12 files'))
  expect(last()).not.toContain('last line')
  expect(screen.getByTestId('typed')).toHaveTextContent(/^make⏎$/)

  await user.click(screen.getByRole('switch', { name: 'Shorten pauses' }))
  await user.click(screen.getByRole('combobox', { name: 'Speed' }))
  await user.click(await screen.findByRole('option', { name: '8x' }))
  await user.click(screen.getByRole('button', { name: 'Play' }))
  expect(await screen.findByRole('button', { name: 'Pause' })).toBeInTheDocument()
  expect(await screen.findByRole('button', { name: 'Play' }, { timeout: 3000 })).toBeInTheDocument()
  expect(last()).toContain('last line')
})

it('stops a shell that runs, and shows why its terminal closed', async () => {
  setFleetTmux({ shell: true })
  const shell = addShell({ ...waiting, state: 'running', bytes: SHELL_CAST.length })
  const { user } = open(shell.id)
  await status('Live: what you type goes to the shell')
  expect(screen.queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Stop' }))
  await waitFor(() => expect(shellsNow()[0]!.stop_asked_at).not.toBeNull())
  expect(screen.getByRole('button', { name: 'Stop' })).toBeDisabled()
  closeShellTerminals('tmux-off')
  await status('Tmux commands are off on the machine or in Settings')

  // The recording so far is there without a terminal.
  await user.click(screen.getByRole('button', { name: 'Play the recording so far' }))
  expect(await screen.findByRole('region', { name: 'Recording on newoldboy' })).toBeInTheDocument()
  expect(screen.queryByTestId('typed')).toBeInTheDocument()
})

it('deletes a shell that ended, after asking', async () => {
  const shell = addShell({ command: 'make release', dir: '/home/elan/repo', missing_bytes: 2048 })
  const { user } = open(shell.id)
  expect(await screen.findByText('make release')).toBeInTheDocument()
  expect(screen.getByText('/home/elan/repo')).toBeInTheDocument()
  expect(screen.getByText(/of output missing/)).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('href', expect.stringContaining(`/fleet/shells/${shell.id}/recording?download=1`))
  await user.click(screen.getByRole('button', { name: 'Delete' }))
  await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(shellsNow()).toHaveLength(0))
})

it('archives a shell that ended, which keeps its recording, and unarchives it (#11802)', async () => {
  const { user } = open(addShell().id)
  await user.click(await screen.findByRole('button', { name: 'Archive' }))
  const back = await screen.findByRole('button', { name: 'Unarchive' })
  expect(screen.getByText(/^, archived /)).toBeInTheDocument()
  expect(screen.getByRole('region', { name: 'Recording on newoldboy' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
  await user.click(back)
  expect(await screen.findByRole('button', { name: 'Archive' })).toBeInTheDocument()
  expect(screen.queryByText(/^, archived /)).not.toBeInTheDocument()
})

it('says what it cannot play', async () => {
  const { unmount } = open(addShell({ bytes: PLAY_BYTES_MAX + 1 }).id)
  expect(await screen.findByText(/too long to play here/)).toBeInTheDocument()
  unmount()
  const none = open(addShell({ state: 'expired', bytes: 0, ended_at: null }).id)
  expect(await screen.findByText('Nothing was recorded.')).toBeInTheDocument()
  none.unmount()
  const bad = open(addShell({}, 'not a recording').id)
  expect(await screen.findByText(/could not be read as an asciinema file/)).toBeInTheDocument()
  bad.unmount()
  open('5e110000-0000-4000-8000-00000000ffff')
  expect(await screen.findByText('Shell not found')).toBeInTheDocument()
})

it('leaves the recording with Tab, and hides it and the command from the assistant', async () => {
  const { user } = open(addShell({ command: 'curl -H token=hunter2', record_input: true }).id)
  const recording = await screen.findByRole('region', { name: 'Recording on newoldboy' })
  await user.click(within(recording).getByRole('textbox'))
  await user.tab()
  expect(recording).not.toContainElement(document.activeElement as HTMLElement)
  expect(document.activeElement).not.toBe(document.body)
  for (const secret of [recording, screen.getByTestId('typed'), screen.getByText('curl -H token=hunter2')]) expect(isUserOnly(secret)).toBe(true)
  const read = JSON.stringify(takeSnapshot({ route: '', page: {}, tools: [] }))
  expect(read).not.toContain('hunter2')
  expect(read).not.toContain('bytes are missing here')
})
