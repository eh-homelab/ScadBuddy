import { act, screen, waitFor, within } from '@testing-library/react'
import { HttpResponse, http } from 'msw'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { ApiError } from '../api/client'
import { refusedForGood } from '../api/fleetTmux'
import { resetRealtime } from '../lib/realtime'
import { LAPTOP } from '../mocks/features/fleet'
import { answerPush, endFleetSession, endedSession } from '../mocks/features/fleetArchive'
import { FLEET_SESSION_ID, SEED_KEY, addFleetSessionEdit, addFleetSessionFile, appendFleetSessionEvents, growFleetSessionFile, hostSays, notInTmux, setPendingChunks } from '../mocks/features/fleetSession'
import { notAPerson, paneCaptureViews, paneCaptures, putInTmux, ranTmuxCommand, refuseTmux, setFleetTmux, setPaneCapture, terminalOpens, tmuxCommands } from '../mocks/features/fleetTmux'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { FleetSessionPage, PUSH_REREAD_MS, TOUCHES_RECOUNT_MS } from './FleetSessionPage'

afterEach(() => resetRealtime())

const open = (id = FLEET_SESSION_ID) => renderPage(<FleetSessionPage />, { route: `/fleet/sessions/${id}`, path: '/fleet/sessions/:id' })

const messages = async () => screen.findByRole('list', { name: 'Messages' })
/** The tool call rows' summaries, by tool name. */
const call = (list: HTMLElement, name: string) => within(list).getAllByText(name, { selector: 'button span' })[0]!.closest<HTMLElement>('[data-slot=collapsible]')!

it('shows the messages in order, each tool result folded under its call', async () => {
  const { user } = open()
  const list = await messages()
  await within(list).findByText('Reading the files.')
  expect(within(list).getByText('Build eh-homelab/ScadBuddy#9414. The key is [redacted].')).toBeInTheDocument()
  expect(within(list).getByRole('article', { name: 'Person, queued' })).toHaveTextContent('Also look at the README.')
  expect(within(list).getByText('The conversation was compacted.')).toBeInTheDocument()
  // Results do not stand alone: they fold under their calls.
  expect(within(list).getAllByRole('listitem')).toHaveLength(8)

  const bash = call(list, 'Bash')
  expect(bash).toHaveTextContent('Failed')
  await user.click(within(bash).getByText('cat /repo/b.txt'))
  expect(within(bash).getByText('exit 1')).toBeVisible()

  const edit = call(list, 'Edit')
  await user.click(within(edit).getByText('/repo/a.go', { selector: 'button span' }))
  const diff = within(edit).getByLabelText('Changes to /repo/a.go')
  expect([...diff.querySelectorAll('[data-op="+"]')].map((line) => line.textContent)).toEqual(['+Added: ', '+Added: const x = 1'])
})

it('opens a subagent’s messages under the call that started it', async () => {
  const { user } = open()
  const list = await messages()
  const agent = await waitFor(() => call(list, 'Agent'))
  await user.click(within(agent).getByText('Explore the code'))
  await user.click(within(agent).getByRole('button', { name: 'Show the subagent’s messages' }))
  const nested = await within(agent).findByRole('list', { name: 'Subagent messages' })
  expect(await within(nested).findByText('Look around.')).toBeInTheDocument()
  expect(within(nested).getByText('/repo/new.go', { selector: 'button span' })).toBeInTheDocument()
})

it('reads on when the session’s topic says new bytes came', async () => {
  open()
  const list = await messages()
  await within(list).findByText('The conversation was compacted.')
  appendFleetSessionEvents([{ kind: 'assistant', at: new Date().toISOString(), text: 'Done with the page.' }])
  expect(await within(list).findByText('Done with the page.')).toBeInTheDocument()
})

it('opens a long transcript at its newest messages and reads back from there (#11673)', async () => {
  const old = 'Build eh-homelab/ScadBuddy#9414. The key is [redacted].'
  appendFleetSessionEvents(Array.from({ length: 200 }, (_, n) => ({ kind: 'assistant' as const, at: new Date().toISOString(), text: `Step ${n + 1}.` })))
  const { user } = open()
  const list = await messages()
  await within(list).findByText('Step 200.')
  expect(within(list).getByText('Step 1.')).toBeInTheDocument()
  expect(within(list).queryByText(old)).not.toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Show older messages' }))
  expect(await within(list).findByText(old)).toBeInTheDocument()
  expect(within(list).getByText('Step 200.')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Show older messages' })).not.toBeInTheDocument()
})

it('lists what the session touched, the references it named and where it ran, and shows an edit’s changes', async () => {
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Touched' }))
  const touched = await screen.findByRole('list', { name: 'Touched files' })
  const rows = within(touched).getAllByRole('listitem')
  expect(rows.map((row) => row.querySelector('.font-mono')?.textContent)).toEqual(['/repo/new.go', '/repo/a.go', '/repo/b.txt'])
  expect(rows[1]).toHaveTextContent('Edit 1')
  expect(rows[1]).toHaveTextContent('Read 1')
  expect(within(rows[2]!).queryByRole('button')).not.toBeInTheDocument()

  await user.click(within(rows[1]!).getByRole('button', { name: 'Show the changes to /repo/a.go' }))
  const diff = await within(rows[1]!).findByLabelText('Changes to /repo/a.go')
  expect(diff).toHaveTextContent('const x = 1')

  await user.click(within(rows[0]!).getByRole('button', { name: 'Show the changes to /repo/new.go' }))
  expect(await within(rows[0]!).findByText(/Write, .*, by a subagent/)).toBeInTheDocument()

  const refs = screen.getByRole('list', { name: 'Issues and pull requests it named' })
  expect(within(refs).getByRole('link', { name: 'eh-homelab/ScadBuddy#9414' })).toHaveAttribute('href', 'https://github.com/eh-homelab/ScadBuddy/issues/9414')
  expect(screen.getByLabelText('On newoldboy')).toHaveTextContent('feat/9414-fleet-session-page')
  // #11881 — what its transcript says of it.
  expect(screen.getByRole('link', { name: 'Open on claude.ai' })).toHaveAttribute('href', 'https://claude.ai/code/session_01A1b2C3d4')
  expect(screen.getByText('$3.43')).toBeInTheDocument()
})

it.each([
  [1e-7, '$0.00'], // JavaScript writes it with an exponent (#11917).
  [0.000123, '$0.000123'],
])('shows a cost of %d', async (cost, shown) => {
  server.use(
    http.get('/api/v1/fleet/sessions/:sessionId/touches', () =>
      HttpResponse.json({ session_id: FLEET_SESSION_ID, touches: [], more: false, refs: [], hosts: [], pending_chunks: 0, claude_session: null, cost_usd: cost }),
    ),
  )
  open()
  expect(await screen.findByText(shown)).toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'Open on claude.ai' })).not.toBeInTheDocument()
})

/**
 * The page on a fake clock for its timeouts, so a test moves past `TOUCHES_RECOUNT_MS` itself
 * (`recountUntil`) and never waits it out. The clock also moves with real time
 * (`shouldAdvanceTime`), because Testing Library's waits and user-event's delays run on it too;
 * a recount that real time fires first leads to the same answer.
 */
function openOnFakeClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  return renderPage(<FleetSessionPage />, {
    route: `/fleet/sessions/${FLEET_SESSION_ID}`,
    path: '/fleet/sessions/:id',
    userEventOptions: {
      advanceTimers: (ms) => {
        vi.advanceTimersByTime(ms)
      },
    },
  })
}

/**
 * Moves the fake clock past `TOUCHES_RECOUNT_MS`, again and again, until `check` passes: each move
 * fires the recount the page set after its last answer. `vi.waitFor` waits on real timers, and its
 * tries stay under the realtime client's idle close (`IDLE_MS`), so no reconnect reads for the page.
 */
const recountUntil = (check: () => void) =>
  vi.waitFor(
    async () => {
      await act(() => vi.advanceTimersByTimeAsync(TOUCHES_RECOUNT_MS))
      check()
    },
    { timeout: 5_000, interval: 200 },
  )

const touchedRows = () => within(screen.getByRole('list', { name: 'Touched files' })).getAllByRole('listitem')

it('reads the touches again while core still counts the stored chunks', async () => {
  setPendingChunks(3)
  const { user } = openOnFakeClock()
  await user.click(await screen.findByRole('tab', { name: 'Touched' }))
  expect(await screen.findByText(/Still counting/)).toBeInTheDocument()
  await recountUntil(() => {
    expect(touchedRows()).toHaveLength(3)
    expect(screen.queryByText(/Still counting/)).not.toBeInTheDocument()
  })
})

it('lists the side files and shows a text file as text and a picture as a picture', async () => {
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Files' }))
  const files = await screen.findByRole('list', { name: 'Session files' })
  expect(within(files).getAllByRole('button').map((button) => button.querySelector('.font-mono')?.textContent)).toEqual([
    'scratchpad/plan.md',
    'tasks/b1.output',
    'uploads/0deb3e38-image.png',
  ])
  await user.click(within(files).getByRole('button', { name: /scratchpad\/plan\.md/ }))
  expect(await screen.findByLabelText('The text of scratchpad/plan.md')).toHaveTextContent('1. Read the issue.')
  await user.click(within(files).getByRole('button', { name: /uploads\/0deb3e38-image\.png/ }))
  expect(screen.getByRole('img', { name: 'uploads/0deb3e38-image.png' })).toHaveAttribute('src', expect.stringContaining('/files/content?path=uploads%2F0deb3e38-image.png'))
})

it('counts the installed packages an older fleetd uploaded, and does not list them', async () => {
  addFleetSessionFile('scratchpad/app/node_modules/left-pad/index.js')
  addFleetSessionFile('scratchpad/node_modules/left-pad/index.js')
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Files' }))
  expect(await screen.findByText('2 files of installed packages or build output are stored and not listed.')).toBeInTheDocument()
  const files = screen.getByRole('list', { name: 'Session files' })
  expect(within(files).getByRole('button', { name: /scratchpad\/plan\.md/ })).toBeInTheDocument()
  expect(within(files).queryByRole('button', { name: /node_modules/ })).not.toBeInTheDocument()
})

it('shows the session’s context: machine, directory, branch, login and the config dir’s rotations', async () => {
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Context' }))
  const facts = await screen.findByLabelText('Context on newoldboy')
  expect(facts).toHaveTextContent('/home/elan/repos/eh-homelab/ScadBuddy')
  expect(facts).toHaveTextContent('/home/elan/.claude')
  expect(facts).toHaveTextContent('Home Max …7d1e')
  expect(within(facts).getByRole('link', { name: 'feat/9414-fleet-session-page' })).toHaveAttribute(
    'href',
    'https://github.com/eh-homelab/ScadBuddy/tree/feat%2F9414-fleet-session-page',
  )
  expect(within(facts).getByRole('link', { name: '8ce854ae8' })).toHaveAttribute('href', 'https://github.com/eh-homelab/ScadBuddy/commit/8ce854ae8d2a3f1b0c9e7d6a5b4c3d2e1f0a9b8c')
  expect(screen.getByRole('link', { name: 'newoldboy' })).toHaveAttribute('href', '/fleet')

  // Each rotation is a direct item; its Remote Control chips are a list of their own.
  const rotations = [...screen.getByRole('list', { name: 'Rotations on newoldboy' }).children] as HTMLElement[]
  expect(rotations).toHaveLength(2)
  expect(rotations[0]).toHaveTextContent('Work Team …42ab')
  expect(rotations[0]).toHaveTextContent('to')
  expect(rotations[0]).toHaveTextContent('Home Max …7d1e')
  expect(rotations[0]).toHaveTextContent('rate_limit')
  expect(rotations[0]).toHaveTextContent('This session: Passed')
  expect(within(rotations[0]!).getByRole('list', { name: 'Remote Control' })).toHaveTextContent('This session Remote Control typed')
  expect(rotations[1]).toHaveTextContent('No login')
  expect(rotations[1]).toHaveTextContent('Not verified')
  expect(rotations[1]).toHaveTextContent('This session was not told')
  expect(rotations[1]).toHaveTextContent('No Remote Control result for this session')
  // The send setting starts off: no control, and the reason.
  expect(await screen.findByText(/Typing into sessions is off/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Type into session/ })).not.toBeInTheDocument()
})

const label = FLEET_SESSION_ID.slice(0, 8)

it('types into the session’s tmux pane and starts Remote Control there, through the send route', async () => {
  setFleetTmux({ send: true })
  putInTmux(FLEET_SESSION_ID)
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Context' }))
  await user.click(await screen.findByRole('button', { name: `Start Remote Control in session ${label} on newoldboy` }))
  await waitFor(() => expect(tmuxCommands()).toHaveLength(1))
  expect(tmuxCommands()[0]).toMatchObject({ kind: 'send', session_id: FLEET_SESSION_ID, text_length: '/remote-control'.length })

  await user.click(screen.getByRole('button', { name: `Type into session ${label} on newoldboy` }))
  const dialog = await screen.findByRole('dialog')
  await user.type(within(dialog).getByLabelText('Text'), 'keep going')
  await user.click(within(dialog).getByRole('button', { name: 'Send' }))
  expect(await screen.findByText('10 characters: waiting for fleetd')).toBeInTheDocument()
  expect(tmuxCommands()).toHaveLength(2)
})

it('shows no control that core would refuse, and says why', async () => {
  setFleetTmux({ send: true })
  putInTmux(FLEET_SESSION_ID)
  refuseTmux()
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Context' }))
  expect(await screen.findByText(/Only the person whose token registered this machine/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Start Remote Control/ })).not.toBeInTheDocument()
})

it('shows no control to a caller that is not a person signed in themselves', async () => {
  setFleetTmux({ send: true })
  putInTmux(FLEET_SESSION_ID)
  notAPerson()
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Context' }))
  expect(await screen.findByText(/needs you signed in yourself/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Type into session/ })).not.toBeInTheDocument()
  // The context itself still shows.
  expect(screen.getByLabelText('Context on newoldboy')).toHaveTextContent('/home/elan/.claude')
})

it('says the send settings could not be read when the tmux read fails', async () => {
  setFleetTmux({ send: true })
  putInTmux(FLEET_SESSION_ID)
  server.use(http.get('/api/v1/fleet/tmux', () => HttpResponse.json({ status: 500, detail: 'boom' }, { status: 500 })))
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Context' }))
  expect(await screen.findByText('Could not read the send settings.')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Type into session/ })).not.toBeInTheDocument()
})

it('says the send settings could not be read when the tmux read fails with a network error', async () => {
  setFleetTmux({ send: true })
  putInTmux(FLEET_SESSION_ID)
  server.use(http.get('/api/v1/fleet/tmux', () => HttpResponse.error()))
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Context' }))
  expect(await screen.findByText('Could not read the send settings.')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Type into session/ })).not.toBeInTheDocument()
})

it('says the session is not found when it is not the reader’s', async () => {
  open('00000000-0000-4000-8000-000000000000')
  expect(await screen.findByRole('heading', { name: 'Session not found' })).toBeInTheDocument()
})

it('reads a shown text file again when the session writes more of it (#9451)', async () => {
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Files' }))
  const files = await screen.findByRole('list', { name: 'Session files' })
  await user.click(within(files).getByRole('button', { name: /tasks\/b1\.output/ }))
  const text = await screen.findByLabelText('The text of tasks/b1.output')
  expect(text).toHaveTextContent('ok github.com/eh-homelab/ScadBuddy/tools/go/core')
  growFleetSessionFile('tasks/b1.output', 'PASS\n')
  await waitFor(() => expect(screen.getByLabelText('The text of tasks/b1.output')).toHaveTextContent('PASS'))
})

it('reads an open row’s changes again when the session edits the file again (#9451)', async () => {
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Touched' }))
  const touched = await screen.findByRole('list', { name: 'Touched files' })
  await user.click(within(touched).getByRole('button', { name: 'Show the changes to /repo/a.go' }))
  const row = within(touched).getByText('/repo/a.go').closest('li')!
  expect(await within(row).findAllByLabelText('Changes to /repo/a.go')).toHaveLength(1)
  addFleetSessionEdit({
    path: '/repo/a.go',
    tool: 'Edit',
    old: 'const x = 1\n',
    new: 'const x = 2\n',
    at: new Date(Date.UTC(2026, 10, 29, 23, 42, 0)).toISOString(),
    source: 'transcript.jsonl',
    cursor: '0:13',
    tool_use_id: 'toolu_edit_2',
  })
  await waitFor(() => expect(within(row).getAllByLabelText('Changes to /repo/a.go')).toHaveLength(2))
  expect(row).toHaveTextContent('Edit 2')
})

it('reads the touches again after a failed re-read while core still counts (#9451)', async () => {
  // The first read and the subscription's resync answer chunks still to count; the third read, the
  // recount's, fails; only a recount set by that failure reads the full list.
  setPendingChunks(2)
  let reads = 0
  server.use(
    http.get('/api/v1/fleet/sessions/:sessionId/touches', () => {
      reads += 1
      return reads === 3 ? HttpResponse.json({ status: 503, detail: 'busy' }, { status: 503, headers: { 'Content-Type': 'application/problem+json' } }) : undefined
    }),
  )
  const { user } = openOnFakeClock()
  await user.click(await screen.findByRole('tab', { name: 'Touched' }))
  expect(await screen.findByText(/Still counting/)).toBeInTheDocument()
  await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(2))
  await recountUntil(() => expect(touchedRows()).toHaveLength(3))
  expect(reads).toBeGreaterThanOrEqual(4)
})

it('keeps the Messages tab’s state while another tab is shown (#9451)', async () => {
  const { user } = open()
  const list = await messages()
  const agent = await waitFor(() => call(list, 'Agent'))
  await user.click(within(agent).getByText('Explore the code'))
  await user.click(within(agent).getByRole('button', { name: 'Show the subagent’s messages' }))
  await within(agent).findByRole('list', { name: 'Subagent messages' })

  await user.click(screen.getByRole('tab', { name: 'Touched' }))
  await screen.findByRole('list', { name: 'Touched files' })
  await user.click(screen.getByRole('tab', { name: 'Messages' }))
  expect(within(agent).getByRole('list', { name: 'Subagent messages' })).toBeVisible()
})

// #9904 — the Terminal tab: a read-only view of the session's tmux pane, gated as a send.
const pane = () => screen.findByLabelText(`The tmux pane of session ${label} on newoldboy`)

it('shows the session’s tmux pane with its colors, and reads it only while the tab is open', async () => {
  setFleetTmux({ send: true })
  putInTmux(FLEET_SESSION_ID)
  const { user } = open()
  await screen.findByRole('list', { name: 'Messages' })
  expect(paneCaptures()).toBe(0)
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  const view = await pane()
  expect(view).toHaveTextContent('> run the tests')
  expect(view).toHaveTextContent('Bash(go test ./...)')
  const prompt = within(view).getByText('>')
  expect(prompt).toHaveStyle({ color: '#00cd00' })
  expect(prompt.style.fontWeight).toBe('bold')
  expect(view.innerHTML).not.toContain('\x1b')
  // It is a view only: no control types from it.
  expect(within(screen.getByRole('region', { name: 'Terminal on newoldboy' })).queryByRole('textbox')).not.toBeInTheDocument()

  await waitFor(() => expect(paneCaptures()).toBeGreaterThanOrEqual(2), { timeout: 5_000 })
  await user.click(screen.getByRole('tab', { name: 'Messages' }))
  const reads = paneCaptures()
  await new Promise((resolve) => setTimeout(resolve, 2_500))
  expect(paneCaptures()).toBe(reads)
}, 15_000)

// #10356 — each view reads as itself, and stops reading once core refuses it for good.
it('reads as one view, and stops reading once the setting is turned off', async () => {
  setFleetTmux({ send: true })
  putInTmux(FLEET_SESSION_ID)
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  await pane()
  await waitFor(() => expect(paneCaptures()).toBeGreaterThanOrEqual(2), { timeout: 5_000 })
  const views = paneCaptureViews()
  expect(views).toHaveLength(1)
  expect(views[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

  setFleetTmux({ send: false })
  expect(await screen.findByText(/Could not read the terminal: the setting fleet_tmux_send is off/, undefined, { timeout: 5_000 })).toBeInTheDocument()
  const reads = paneCaptures()
  await new Promise((resolve) => setTimeout(resolve, 2_500))
  expect(paneCaptures()).toBe(reads)
}, 15_000)

it('keeps reading through a full queue or a limit, and stops on any other refusal', () => {
  const refusal = (status: number, reason?: string) => new ApiError({ title: 'refused', status, detail: 'refused', reason } as never)
  expect(refusedForGood(refusal(409, 'too-many-commands'))).toBe(false)
  expect(refusedForGood(refusal(429))).toBe(false)
  expect(refusedForGood(refusal(503))).toBe(false)
  expect(refusedForGood(new Error('network'))).toBe(false)
  for (const [status, reason] of [[409, 'tmux-off'], [403, 'tmux-not-allowed'], [404, 'unknown-session'], [422, 'not-in-tmux']] as const)
    expect(refusedForGood(refusal(status, reason))).toBe(true)
})

it('says “not in tmux” for a session that is not in a tmux pane, and reads nothing', async () => {
  setFleetTmux({ send: true })
  notInTmux()
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  expect(await screen.findByText(/^Not in tmux/)).toBeInTheDocument()
  expect(paneCaptures()).toBe(0)
})

it('opens the terminal of a session outside tmux from its Terminal tab, and shows its pane once fleetd has it', async () => {
  setFleetTmux({ spawn: true, send: true })
  notInTmux()
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  const host = await screen.findByRole('region', { name: 'Terminal on newoldboy' })
  expect(await within(host).findByText('It runs in a terminal that this page cannot show yet.')).toBeInTheDocument()
  await user.click(within(host).getByRole('button', { name: /^Open terminal of session .* on newoldboy$/ }))
  await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: /[Oo]pen terminal$/ }))
  expect(await within(host).findByText('Opening it in tmux: waiting for fleetd')).toBeInTheDocument()
  ranTmuxCommand(tmuxCommands()[0]!.id, 'done')
  expect(await screen.findByLabelText(/^The tmux pane of session/, {}, { timeout: 5_000 })).toHaveTextContent('> run the tests')
  expect(within(host).queryByRole('button', { name: /^Open terminal/ })).not.toBeInTheDocument()
})

it.each([
  ['not-ended', `Not opened: it had not closed after 15 seconds. If it closes later, run on the machine: claude --resume ${FLEET_SESSION_ID}`],
  ['end-refused', 'Not opened: the machine did not let fleetd close it, so it was left as it is'],
])('says on the Terminal tab why fleetd did not open the session here: %s (#11502)', async (reason, text) => {
  setFleetTmux({ spawn: true, send: true })
  notInTmux()
  hostSays({ kind: 'bg', entrypoint: 'cli', status: 'idle' })
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  const host = await screen.findByRole('region', { name: 'Terminal on newoldboy' })
  await user.click(await within(host).findByRole('button', { name: /^Open terminal of session / }))
  await within(host).findByText('Opening it in tmux: waiting for fleetd')
  ranTmuxCommand(tmuxCommands()[0]!.id, 'failed', reason)
  expect(await within(host).findByText(text, {}, { timeout: 5_000 })).toBeInTheDocument()
  // It can be tried again.
  expect(within(host).getByRole('button', { name: /^Open terminal of session / })).toBeEnabled()
})

it('restarts an ended session from its Terminal tab, and shows its pane once fleetd has it (#11598)', async () => {
  setFleetTmux({ spawn: true, send: true })
  notInTmux()
  hostSays({ kind: 'interactive', entrypoint: 'cli', status: null })
  endFleetSession(endedSession(FLEET_SESSION_ID))
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  const host = await screen.findByRole('region', { name: 'Terminal on newoldboy' })
  expect(await within(host).findByText(/^This session has ended\. Restart it/)).toBeInTheDocument()
  await user.click(within(host).getByRole('button', { name: /^Restart session .* on newoldboy$/ }))
  expect(await within(host).findByText('Restart: waiting for fleetd')).toBeInTheDocument()
  ranTmuxCommand(tmuxCommands()[0]!.id, 'done')
  expect(await screen.findByLabelText(/^The tmux pane of session/, {}, { timeout: 5_000 })).toHaveTextContent('> run the tests')
})

it('asks before it closes and restarts a session that still runs (#11598)', async () => {
  setFleetTmux({ spawn: true, send: true })
  putInTmux(FLEET_SESSION_ID)
  hostSays({ kind: 'interactive', entrypoint: 'cli', status: 'busy' })
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  await user.click(await screen.findByRole('button', { name: /^Restart session / }))
  const dialog = await screen.findByRole('dialog', { name: /^Close .* and restart it\?$/ })
  expect(dialog).toHaveTextContent('Claude is working in it, and that turn stops.')
  expect(tmuxCommands()).toHaveLength(0)
  await user.click(within(dialog).getByRole('button', { name: 'Close and restart' }))
  await waitFor(() => expect(tmuxCommands()[0]).toMatchObject({ kind: 'restart', stop_work: true }))
})

it('says what stops before it opens a working session on the Terminal tab, and offers a copy of one that a program runs', async () => {
  setFleetTmux({ spawn: true, send: true })
  notInTmux()
  hostSays({ kind: 'interactive', entrypoint: 'cli', status: 'busy' })
  const { user, unmount } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  await user.click(await screen.findByRole('button', { name: /^Open terminal of session / }))
  expect(await screen.findByRole('dialog')).toHaveTextContent('Claude is working in it, and that turn stops.')
  expect(tmuxCommands()).toHaveLength(0)
  unmount()

  hostSays({ kind: 'interactive', entrypoint: 'sdk-cli', status: 'idle' })
  const again = open()
  await again.user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  expect(await screen.findByText(/^A program such as Remote Control runs it/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /^Open a copy of session / })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /^Open terminal of session / })).not.toBeInTheDocument()
})

it('shows no terminal where the person may not send, and says why', async () => {
  putInTmux(FLEET_SESSION_ID)
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  expect(await screen.findByText(/Viewing a terminal is off/)).toBeInTheDocument()
  expect(paneCaptures()).toBe(0)
})

it('shows no terminal on another person’s machine', async () => {
  setFleetTmux({ send: true })
  putInTmux(FLEET_SESSION_ID)
  refuseTmux()
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  expect(await screen.findByText(/Only the person whose token registered this machine may view its terminal/)).toBeInTheDocument()
  expect(paneCaptures()).toBe(0)
})

it('says when the pane is gone', async () => {
  setFleetTmux({ send: true })
  putInTmux(FLEET_SESSION_ID)
  setPaneCapture({ state: 'failed', pane: null, reason: 'pane-gone' })
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  expect(await screen.findByText('Could not read the terminal: the tmux pane is gone')).toBeInTheDocument()
})

it('says when fleetd has not answered for a while', async () => {
  setFleetTmux({ send: true })
  putInTmux(FLEET_SESSION_ID)
  setPaneCapture({ state: 'waiting', pane: null, reason: null })
  const now = vi.spyOn(Date, 'now')
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  expect(await screen.findByText('Waiting for fleetd to read the pane')).toBeInTheDocument()
  now.mockReturnValue(Date.now() + 31_000)
  expect(await screen.findByText(/has not answered for 31 seconds: fleetd may be offline/, undefined, { timeout: 5_000 })).toBeInTheDocument()
  now.mockRestore()
}, 15_000)

// #11247 — with fleet_tmux_terminal on, the tab is a live terminal; off, the read-only capture.
const liveTerminal = () => screen.findByRole('region', { name: 'Live terminal on newoldboy' })

it('shows the live terminal when fleet_tmux_terminal is on, and no capture', async () => {
  setFleetTmux({ terminal: true })
  putInTmux(FLEET_SESSION_ID)
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  await liveTerminal()
  expect(await screen.findByText('Live: what you type goes to the session')).toBeInTheDocument()
  expect(screen.queryByLabelText(`The tmux pane of session ${label} on newoldboy`)).not.toBeInTheDocument()
  expect(paneCaptures()).toBe(0)
})

it('keeps the read-only capture when fleet_tmux_terminal is off, and says so', async () => {
  setFleetTmux({ send: true })
  putInTmux(FLEET_SESSION_ID)
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  expect(await pane()).toHaveTextContent('> run the tests')
  expect(screen.getByText(/The live terminal is off/)).toBeInTheDocument()
  expect(screen.queryByRole('region', { name: 'Live terminal on newoldboy' })).not.toBeInTheDocument()
  expect(terminalOpens()).toHaveLength(0)
})

it('opens no live terminal on another person’s machine', async () => {
  setFleetTmux({ terminal: true })
  putInTmux(FLEET_SESSION_ID)
  refuseTmux()
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Terminal' }))
  expect(await screen.findByText(/Only the person whose token registered this machine may view its terminal/)).toBeInTheDocument()
  expect(terminalOpens()).toHaveLength(0)
})

it('archives a session that ended, and unarchives it (#11414)', async () => {
  endFleetSession(endedSession(FLEET_SESSION_ID))
  const { user } = open()
  const name = `session ${FLEET_SESSION_ID.slice(0, 8)} on ${LAPTOP.hostname}`
  await user.click(await screen.findByRole('button', { name: `Archive ${name}` }))
  const back = await screen.findByRole('button', { name: `Unarchive ${name}` })
  expect(screen.getByText(/^, archived /)).toBeInTheDocument()
  expect(screen.getByText(`Sending the files still on ${LAPTOP.hostname}`)).toBeInTheDocument()
  await user.click(back)
  expect(await screen.findByRole('button', { name: `Archive ${name}` })).toBeInTheDocument()
  expect(screen.queryByText(/^, archived /)).not.toBeInTheDocument()
  expect(screen.queryByText(/^Sending the files/)).not.toBeInTheDocument()
})

it('shows that an archived session is sent once the machine says so (#11410)', async () => {
  endFleetSession(endedSession(FLEET_SESSION_ID))
  const { user } = open()
  await user.click(await screen.findByRole('button', { name: `Archive session ${FLEET_SESSION_ID.slice(0, 8)} on ${LAPTOP.hostname}` }))
  await screen.findByText(`Sending the files still on ${LAPTOP.hostname}`)
  answerPush(FLEET_SESSION_ID, 3, 0)
  expect(await screen.findByText('All 3 files are in ScadBuddy', undefined, { timeout: PUSH_REREAD_MS + 3_000 })).toBeInTheDocument()
}, 15_000)

it('refreshes a session’s files from its machine, while it runs and once it ended', async () => {
  const { user } = open()
  const name = `Refresh session ${FLEET_SESSION_ID.slice(0, 8)} from ${LAPTOP.hostname}`
  await user.click(await screen.findByRole('button', { name }))
  expect(await screen.findByText(`Sending the files still on ${LAPTOP.hostname}`)).toBeInTheDocument()
  answerPush(FLEET_SESSION_ID, 3, 0)
  expect(await screen.findByText('All 3 files are in ScadBuddy; new ones follow', undefined, { timeout: PUSH_REREAD_MS + 3_000 })).toBeInTheDocument()

  endFleetSession(endedSession(FLEET_SESSION_ID))
  await user.click(screen.getByRole('button', { name }))
  expect(await screen.findByText(`Sending the files still on ${LAPTOP.hostname}`)).toBeInTheDocument()
  expect(await screen.findByRole('button', { name: /^Archive session/ })).toBeInTheDocument()
  expect(screen.queryByText(/^, archived /)).not.toBeInTheDocument()
}, 15_000)

it('says why a refresh was refused', async () => {
  server.use(
    http.post('/api/v1/fleet/machines/:machineId/sessions/:sessionId/refresh', () =>
      HttpResponse.json(
        { status: 403, detail: 'only a person signed in themselves may do this', reason: 'not_a_person' },
        { status: 403, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    ),
  )
  const { user } = open()
  await user.click(await screen.findByRole('button', { name: /^Refresh session/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('only a person signed in themselves may do this')
})

it('archives a session that runs once it ends, on every tab, and takes that back (#11802)', async () => {
  const { user } = open()
  const name = `session ${FLEET_SESSION_ID.slice(0, 8)} on ${LAPTOP.hostname}`
  const ask = await screen.findByRole('button', { name: `Archive when it ends: ${name}` })
  expect(screen.queryByRole('button', { name: `Archive ${name}` })).not.toBeInTheDocument()
  for (const tab of screen.getAllByRole('tab')) {
    await user.click(tab)
    expect(ask).toBeVisible()
  }
  await user.click(ask)
  const back = await screen.findByRole('button', { name: `Don’t archive: ${name}` })
  expect(screen.getByText(', to be archived when it ends')).toBeInTheDocument()
  expect(screen.getByText(', live')).toBeInTheDocument()
  await user.click(back)
  await user.click(await screen.findByRole('button', { name: `Archive when it ends: ${name}` }))
  await screen.findByText(', to be archived when it ends')

  endFleetSession(endedSession(FLEET_SESSION_ID))
  appendFleetSessionEvents([])
  expect(await screen.findByText(/^, archived /)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: `Unarchive ${name}` })).toBeInTheDocument()
  expect(screen.queryByText(', to be archived when it ends')).not.toBeInTheDocument()
})

it('opens the tab the address names, and keeps the shown tab in the address', async () => {
  setFleetTmux({ send: true })
  putInTmux(FLEET_SESSION_ID)
  const { user } = renderPage(<FleetSessionPage />, { route: `/fleet/sessions/${FLEET_SESSION_ID}?tab=terminal`, path: '/fleet/sessions/:id' })
  expect(await screen.findByRole('tab', { name: 'Terminal' })).toHaveAttribute('aria-selected', 'true')
  await user.click(screen.getByRole('tab', { name: 'Files' }))
  expect(screen.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByRole('tab', { name: 'Terminal' })).toHaveAttribute('aria-selected', 'false')
})

it('shows Messages for a tab the address names that the page does not have', async () => {
  renderPage(<FleetSessionPage />, { route: `/fleet/sessions/${FLEET_SESSION_ID}?tab=nope`, path: '/fleet/sessions/:id' })
  expect(await screen.findByRole('tab', { name: 'Messages' })).toHaveAttribute('aria-selected', 'true')
})

it('shows passwords and keys in the messages and the changes when asked, and hides them again (#11815)', async () => {
  const { user } = open()
  const list = await messages()
  await within(list).findByText('Build eh-homelab/ScadBuddy#9414. The key is [redacted].')
  addFleetSessionEdit({ path: '/repo/a.go', tool: 'Edit', old: '', new: 'key = [redacted]', at: new Date().toISOString(), source: 'transcript.jsonl', cursor: '0:13', tool_use_id: 'toolu_key' })
  const show = screen.getByRole('switch', { name: 'Show passwords and keys' })
  expect(show).not.toBeChecked()
  await user.click(show)
  expect(await within(list).findByText(`Build eh-homelab/ScadBuddy#9414. The key is ${SEED_KEY}.`)).toBeInTheDocument()
  expect(within(list).getAllByRole('listitem')).toHaveLength(8)

  await user.click(screen.getByRole('tab', { name: 'Touched' }))
  await user.click(await screen.findByRole('button', { name: 'Show the changes to /repo/a.go' }))
  expect(await screen.findByText(`key = ${SEED_KEY}`)).toBeInTheDocument()
  await user.click(show)
  expect(await screen.findByText('key = [redacted]')).toBeInTheDocument()
  await user.click(screen.getByRole('tab', { name: 'Messages' }))
  expect(await within(await messages()).findByText('Build eh-homelab/ScadBuddy#9414. The key is [redacted].')).toBeInTheDocument()
})
