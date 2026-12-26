import { act, renderHook, screen, waitFor, within } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { isUserOnly } from '../agent/dom'
import { FOLDERS_POLL_MS, FOLDERS_POLL_READS, useRemoteFolders } from '../components/fleet/useRemoteFolders'
import { LAPTOP } from '../mocks/features/fleet'
import { listFolder, refuseRemoteFolders, remoteFolderChanges, reportFolder, setRemoteFoldersAbsent } from '../mocks/features/fleetRemoteFolders'
import { refuseTmux, setFleetTmux } from '../mocks/features/fleetTmux'
import { server } from '../mocks/server'
import { renderPage } from '../test/utils'
import { FleetPage } from './FleetPage'

// #11805: the folders in which a machine's fleetd keeps a Remote Control server.

const DIR = '/home/elan/repos/eh-homelab/clusters'
const NAME = `Remote Control on ${LAPTOP.hostname}`

const laptopRow = async () =>
  within(await screen.findByRole('list', { name: 'Machines' }))
    .getAllByRole('listitem')
    .find((row) => within(row).queryByRole('heading', { name: LAPTOP.hostname }))!

it('adds a folder, shows how its server stands, changes its mode and removes it', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  setFleetTmux({ spawn: true })
  const { user } = renderPage(<FleetPage />, { userEventOptions: { advanceTimers: vi.advanceTimersByTime } })
  await user.click(await screen.findByRole('button', { name: NAME }))
  const dialog = await screen.findByRole('dialog')
  expect(isUserOnly(dialog)).toBe(true)
  expect(within(dialog).getByText('No folder yet.')).toBeInTheDocument()
  expect(within(dialog).getByRole('button', { name: 'Add folder' })).toBeDisabled()

  await user.click(within(dialog).getByRole('treeitem', { name: /clusters/ }))
  await user.click(within(dialog).getByRole('button', { name: 'Add folder' }))
  const item = await within(dialog).findByRole('listitem')
  expect(remoteFolderChanges()).toEqual([{ method: 'PUT', machineId: LAPTOP.id, body: { dir: DIR, mode: 'same-dir' } }])
  expect(item).toHaveTextContent(`${DIR}Waiting for fleetd`)
  // One that is listed is not offered again.
  expect(within(dialog).queryByRole('treeitem', { name: /clusters/ })).not.toBeInTheDocument()

  reportFolder(DIR, 'waiting-for-person', 'folder-trust')
  await vi.advanceTimersByTimeAsync(FOLDERS_POLL_MS)
  await waitFor(() => expect(within(dialog).getByRole('listitem')).toHaveTextContent('Asks whether you trust this folder. On the machine, run: tmux attach -t fleet-rc-00000001'))

  await user.click(within(dialog).getByRole('combobox', { name: `New sessions in ${DIR}` }))
  await user.click(screen.getByRole('option', { name: 'In a new worktree' }))
  await waitFor(() => expect(remoteFolderChanges().at(-1)).toEqual({ method: 'PUT', machineId: LAPTOP.id, body: { dir: DIR, mode: 'worktree' } }))

  await user.click(await within(dialog).findByRole('button', { name: `Remove ${DIR}` }))
  expect(await within(dialog).findByText('No folder yet.')).toBeInTheDocument()
  expect(remoteFolderChanges().at(-1)?.method).toBe('DELETE')
})

/** Counts the page's reads of the folders until the test ends. */
function countReads(): () => number {
  let reads = 0
  const count = ({ request }: { request: Request }) => { if (request.url.endsWith('/api/v1/fleet/remote-folders')) reads++ }
  server.events.on('request:start', count)
  onTestFinished(() => { server.events.removeListener('request:start', count) })
  return () => reads
}

it('stops the quick reads of a folder that an old fleetd never reports', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  listFolder(LAPTOP.id, DIR)
  const reads = countReads()
  const { result } = renderHook(() => useRemoteFolders())
  await act(() => result.current.load())
  await act(() => vi.advanceTimersByTimeAsync(FOLDERS_POLL_MS * (FOLDERS_POLL_READS + 20)))
  expect(reads()).toBe(FOLDERS_POLL_READS + 1)
})

it('counts the quick reads anew when a folder that moves changes its state', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  listFolder(LAPTOP.id, DIR)
  const reads = countReads()
  const { result } = renderHook(() => useRemoteFolders())
  await act(() => result.current.load())
  await act(() => vi.advanceTimersByTimeAsync(FOLDERS_POLL_MS * (FOLDERS_POLL_READS - 5)))
  reportFolder(DIR, 'starting')
  // Its answer supersedes every read still under way, so the count starts again here.
  await act(() => result.current.load())
  expect(result.current.folders?.[0]?.state).toBe('starting')
  const before = reads()
  await act(() => vi.advanceTimersByTimeAsync(FOLDERS_POLL_MS * (FOLDERS_POLL_READS + 20)))
  expect(reads()).toBe(before + FOLDERS_POLL_READS)
})

it('says under the machine how many are connected and which need a person', async () => {
  setFleetTmux({ spawn: true })
  listFolder(LAPTOP.id, DIR, { state: 'connected' })
  listFolder(LAPTOP.id, '/home/elan/repos/forge', { state: 'other-server' })
  renderPage(<FleetPage />)
  const row = await laptopRow()
  expect(await within(row).findByText('Remote Control in 1 of 2 folders')).toBeInTheDocument()
  expect(within(row).getByText('Remote Control needs you: forge')).toBeInTheDocument()
})

it('only removes while starting sessions is off, and shows no control with nothing to remove', async () => {
  const first = renderPage(<FleetPage />)
  await laptopRow()
  await waitFor(() => expect(screen.queryByRole('button', { name: NAME })).not.toBeInTheDocument())
  first.unmount()

  listFolder(LAPTOP.id, DIR, { state: 'failed', reason: 'paused' })
  const { user } = renderPage(<FleetPage />)
  await user.click(await screen.findByRole('button', { name: NAME }))
  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByRole('note')).toHaveTextContent(/fleet_tmux_spawn/)
  expect(within(dialog).queryByRole('button', { name: 'Add folder' })).not.toBeInTheDocument()
  expect(within(dialog).getByRole('combobox', { name: `New sessions in ${DIR}` })).toBeDisabled()
  expect(within(dialog).getByRole('button', { name: `Remove ${DIR}` })).toBeEnabled()
})

it('changes nothing on another person\'s machine, and says why core refused', async () => {
  setFleetTmux({ spawn: true })
  listFolder(LAPTOP.id, DIR, { state: 'connected' })
  refuseRemoteFolders()
  const first = renderPage(<FleetPage />)
  await first.user.click(await screen.findByRole('button', { name: NAME }))
  await first.user.click(await screen.findByRole('button', { name: `Remove ${DIR}` }))
  expect(await screen.findByRole('alert')).toHaveTextContent('your token did not register that machine')
  first.unmount()

  refuseTmux()
  const { user } = renderPage(<FleetPage />)
  await user.click(await screen.findByRole('button', { name: NAME }))
  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByRole('note')).toHaveTextContent(/fleet_tmux_any_person/)
  expect(within(dialog).getByRole('button', { name: `Remove ${DIR}` })).toBeDisabled()
})

it('shows no control for a core that does not serve the folders', async () => {
  setFleetTmux({ spawn: true })
  setRemoteFoldersAbsent()
  renderPage(<FleetPage />)
  expect(await screen.findByRole('button', { name: `New session on ${LAPTOP.hostname}` })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: NAME })).not.toBeInTheDocument()
})
