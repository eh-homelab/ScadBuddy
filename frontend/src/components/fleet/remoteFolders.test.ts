import { expect, it } from 'vitest'
import type { RemoteFolder } from '../../api/fleetRemoteFolders'
import { folderText, foldersSummary } from './remoteFolders'

const folder = (over: Partial<RemoteFolder> = {}): RemoteFolder => ({
  id: '0a1b2c3d-1111-4222-8333-444455556666',
  machine_id: 'm',
  dir: '/home/elan/repos/forge',
  mode: 'same-dir',
  state: 'connected',
  reason: null,
  reported_at: null,
  created_at: '2026-12-25T00:00:00Z',
  ...over,
})

it('says how each state stands, and where a prompt waits', () => {
  const text = (state: RemoteFolder['state'], reason: string | null = null) => folderText(folder({ state, reason })).text
  expect(text(null)).toBe('Waiting for fleetd')
  expect(text('connected')).toBe('Connected')
  expect(text('waiting-for-idle', 'sessions-busy')).toBe('Restarts once its sessions are idle')
  expect(text('waiting-for-person', 'folder-trust')).toBe('Asks whether you trust this folder. On the machine, run: tmux attach -t fleet-rc-0a1b2c3d')
  expect(text('waiting-for-person', 'first-use')).toMatch(/turn on Remote Control/)
  expect(text('other-server')).toMatch(/already runs/)
  expect(text('failed', 'no-tmux')).toBe('tmux is not installed on this machine')
  // A reason or a state this page does not know yet.
  expect(text('failed', 'ended')).toMatch(/^Stopped/)
  expect(folderText(folder({ state: 'later' })).tone).toBe('warn')
})

it('sums up a machine', () => {
  expect(foldersSummary([])).toBeNull()
  expect(foldersSummary([folder()])).toEqual({ text: 'Remote Control in 1 folder', problem: null })
  expect(foldersSummary([folder(), folder({ dir: '/home/elan/gooey', state: 'waiting-for-person' })])).toEqual({
    text: 'Remote Control in 1 of 2 folders',
    problem: 'Remote Control needs you: gooey',
  })
})
