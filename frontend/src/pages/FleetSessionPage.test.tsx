import { screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { resetRealtime } from '../lib/realtime'
import { FLEET_SESSION_ID, appendFleetSessionEvents, setPendingChunks } from '../mocks/features/fleetSession'
import { renderPage } from '../test/utils'
import { FleetSessionPage } from './FleetSessionPage'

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
  const agent = call(await waitFor(() => list), 'Agent')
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
})

it('reads the touches again while core still counts the stored chunks', async () => {
  setPendingChunks(3)
  const { user } = open()
  await user.click(await screen.findByRole('tab', { name: 'Touched' }))
  expect(await screen.findByText(/Still counting/)).toBeInTheDocument()
  await waitFor(() => expect(within(screen.getByRole('list', { name: 'Touched files' })).getAllByRole('listitem')).toHaveLength(3), { timeout: 6000 })
  expect(screen.queryByText(/Still counting/)).not.toBeInTheDocument()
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

  const rotations = within(screen.getByRole('list', { name: 'Rotations on newoldboy' })).getAllByRole('listitem')
  expect(rotations).toHaveLength(2)
  expect(rotations[0]).toHaveTextContent('Work Team …42ab')
  expect(rotations[0]).toHaveTextContent('to')
  expect(rotations[0]).toHaveTextContent('Home Max …7d1e')
  expect(rotations[0]).toHaveTextContent('rate_limit')
  expect(rotations[0]).toHaveTextContent('This session: Passed')
  expect(rotations[1]).toHaveTextContent('No login')
  expect(rotations[1]).toHaveTextContent('Not verified')
  expect(rotations[1]).toHaveTextContent('This session was not told')
  expect(screen.getByText(/Remote Control \(\/rc\) results after a rotation: not yet recorded/)).toBeInTheDocument()
})

it('says the session is not found when it is not the reader’s', async () => {
  open('00000000-0000-4000-8000-000000000000')
  expect(await screen.findByRole('heading', { name: 'Session not found' })).toBeInTheDocument()
})
