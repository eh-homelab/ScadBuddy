import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { addShell, shellAsks, shellTyped } from '../../../mocks/features/fleetShells'
import { addSnippet, snippetUses, snippetsNow } from '../../../mocks/features/fleetSnippets'
import { setFleetTmux } from '../../../mocks/features/fleetTmux'
import { FleetShellPage } from '../../../pages/FleetShellPage'
import { renderPage } from '../../../test/utils'
import { ShellControl } from './ShellControl'
import { SnippetLibrary } from './SnippetLibrary'

// #11495 — the person's saved commands.

const rows = () => within(screen.getByRole('list', { name: 'Snippets' })).getAllByRole('listitem')
const row = (name: string) => within(rows().find((each) => within(each).queryByText(name))!)

describe('in a shell', () => {
  const open = async () => {
    setFleetTmux({ shell: true })
    const shell = addShell({ state: 'running', ended_at: null, end_reason: null, exit_code: null })
    const { user } = renderPage(<FleetShellPage />, { route: `/fleet/shells/${shell.id}`, path: '/fleet/shells/:id' })
    await screen.findByText('Live: what you type goes to the shell', { selector: '[role=status]' })
    await user.click(screen.getByRole('button', { name: 'Snippets' }))
    await screen.findByRole('list', { name: 'Snippets' })
    return user
  }

  it('runs a pick right away', async () => {
    const pods = addSnippet({ name: 'Pods', command: 'kubectl get pods' })
    const user = await open()
    await user.click(row('Pods').getByRole('button', { name: 'Run' }))
    await waitFor(() => expect(shellTyped()).toBe('kubectl get pods\r'))
    await waitFor(() => expect(snippetUses()).toEqual([{ id: pods.id, ran: true }]))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('only fills in a snippet that says so, and never several lines that would run', async () => {
    const drain = addSnippet({ name: 'Drain', command: 'kubectl drain ', run_now: false })
    addSnippet({ name: 'Two lines', command: 'one\ntwo', run_now: false })
    const user = await open()
    await user.click(row('Two lines').getByRole('button', { name: 'Fill in' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('It has several lines')
    expect(shellTyped()).toBe('')
    await user.click(row('Drain').getByRole('button', { name: 'Fill in' }))
    await waitFor(() => expect(shellTyped()).toBe('kubectl drain '))
    await waitFor(() => expect(snippetUses()).toEqual([{ id: drain.id, ran: false }]))
  })
})

it('fills in the command of the Shell dialog, and opens nothing by itself', async () => {
  setFleetTmux({ shell: true })
  addSnippet({ name: 'Uptime', command: 'uptime' })
  const { user } = renderPage(<ShellControl hostname="newoldboy" machineId="m" dirs={[]} />)
  await user.click(screen.getByRole('button', { name: /^Shell/ }))
  await user.click(await screen.findByRole('button', { name: 'Snippets' }))
  await user.click(within(await screen.findByRole('list', { name: 'Snippets' })).getByRole('button', { name: 'Use' }))
  await waitFor(() => expect(screen.getByLabelText('Command')).toHaveValue('uptime'))
  expect(shellAsks()).toHaveLength(0)
  await waitFor(() => expect(snippetUses()).toHaveLength(1))
})

describe('the library', () => {
  const onPick = vi.fn(() => undefined)
  beforeEach(() => onPick.mockClear())
  const open = async () => {
    const user = userEvent.setup()
    render(<SnippetLibrary onPick={onPick} />)
    await user.click(screen.getByRole('button', { name: 'Snippets' }))
    return user
  }

  it('saves a new snippet, which runs right away unless told otherwise', async () => {
    const user = await open()
    expect(await screen.findByText('No snippet yet. Save a command you use often with New.')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'New' }))
    expect(screen.getByRole('switch', { name: 'Run right away' })).toBeChecked()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.type(screen.getByLabelText('Name'), 'Disk space')
    await user.type(screen.getByLabelText('Command'), 'df -h')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Disk space')).toBeInTheDocument()
    expect(snippetsNow()[0]).toMatchObject({ name: 'Disk space', command: 'df -h', note: '', run_now: true })
    expect(onPick).not.toHaveBeenCalled()
  })

  it('changes one, and says when the name is taken', async () => {
    addSnippet({ name: 'Logs', uses: 3 })
    addSnippet({ name: 'Pods' })
    const user = await open()
    await user.click(await screen.findByRole('button', { name: 'Change Pods' }))
    await user.clear(screen.getByLabelText('Name'))
    await user.type(screen.getByLabelText('Name'), 'logs')
    await user.click(screen.getByRole('switch', { name: 'Run right away' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('another snippet of yours has that name')
    await user.type(screen.getByLabelText('Name'), ' of the pods')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('logs of the pods')).toBeInTheDocument()
    // The most used stays first.
    expect(rows()[0]).toHaveTextContent('Logs')
    expect(row('logs of the pods').getByRole('button', { name: 'Fill in' })).toBeInTheDocument()
  })

  it('takes no command of several lines that is only filled in', async () => {
    const user = await open()
    await user.click(await screen.findByRole('button', { name: 'New' }))
    await user.type(screen.getByLabelText('Name'), 'Both')
    await user.type(screen.getByLabelText('Command'), 'one{Enter}two')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    await user.click(screen.getByRole('switch', { name: 'Run right away' }))
    expect(screen.getByText(/A command of several lines cannot only be filled in/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('finds and deletes', async () => {
    addSnippet({ name: 'Logs', command: 'journalctl -f' })
    addSnippet({ name: 'Pods', note: 'every namespace', command: 'kubectl get pods -A' })
    const user = await open()
    await screen.findByText('Logs')
    await user.type(screen.getByRole('searchbox', { name: 'Search the snippets' }), 'EVERY kubectl')
    expect(rows()).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: 'Delete Pods' }))
    expect(await screen.findByText('No snippet matches “EVERY kubectl”.')).toBeInTheDocument()
    expect(snippetsNow().map((each) => each.name)).toEqual(['Logs'])
  })
})
