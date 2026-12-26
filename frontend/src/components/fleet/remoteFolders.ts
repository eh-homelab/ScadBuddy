import type { RemoteFolder } from '../../api/fleetRemoteFolders'

/** The tmux session of the folder's server: fleetd's `tmuxName` (`tools/go/fleetd/internal/remotecontrol`). */
export const serverName = (folder: RemoteFolder) => `fleet-rc-${folder.id.slice(0, 8)}`

/** Whether fleetd is about to report another state, so the page reads again soon. */
export const isMoving = (folder: RemoteFolder) =>
  folder.state === null || folder.state === 'starting' || (folder.state === 'waiting-for-idle' && folder.reason === 'restarting')

/** Whether a person has to do something on the machine for the folder's server to run. A paused folder is only off. */
export const needsPerson = (folder: RemoteFolder) =>
  folder.state === 'waiting-for-person' || folder.state === 'other-server' || (folder.state === 'failed' && folder.reason !== 'paused')

/** Why a server does not run, by fleetd's reason code. */
const FAILED: Record<string, string> = {
  paused: 'Off: the setting for new sessions is off, or the person who added this folder may no longer use this machine',
  'outside-home': 'The folder is gone, or is outside the home folder',
  'no-claude': 'Claude Code is not installed on this machine',
  'no-tmux': 'tmux is not installed on this machine',
  'tmux-off': 'tmux is turned off on this machine (fleetd --no-tmux)',
  'tmux-failed': 'tmux refused to start it. fleetd tries again',
  'name-taken': 'Another tmux session on this machine has the name that fleetd gives this server',
  'not-logged-in': 'Claude Code is not signed in on this machine. fleetd tries again',
  'state-not-written': 'fleetd could not save its state on this machine',
}

/** How the folder's server stands, in a sentence. */
export function folderText(folder: RemoteFolder): { text: string; tone: 'quiet' | 'ok' | 'warn' } {
  const attach = `On the machine, run: tmux attach -t ${serverName(folder)}`
  switch (folder.state) {
    case null:
      return { text: 'Waiting for fleetd', tone: 'quiet' }
    case 'starting':
      return { text: 'Starting', tone: 'quiet' }
    case 'connected':
      return folder.reason === 'sessions-not-reopened'
        ? { text: 'Connected. After the login change, a session did not open again. Restart it from the ended sessions', tone: 'warn' }
        : { text: 'Connected', tone: 'ok' }
    case 'waiting-for-idle':
      return { text: folder.reason === 'restarting' ? 'Restarting' : 'Restarts once its sessions are idle', tone: 'quiet' }
    case 'waiting-for-person':
      if (folder.reason === 'folder-trust') return { text: `Asks whether you trust this folder. ${attach}`, tone: 'warn' }
      if (folder.reason === 'first-use') return { text: `Asks whether to turn on Remote Control. ${attach}`, tone: 'warn' }
      return { text: `Not connected, and may ask something. ${attach}`, tone: 'warn' }
    case 'other-server':
      return { text: 'Someone already runs a Remote Control server here. fleetd starts its own once that one stops', tone: 'warn' }
    case 'failed':
      return { text: (folder.reason && FAILED[folder.reason]) ?? `Stopped. fleetd starts it again. ${attach}`, tone: needsPerson(folder) ? 'warn' : 'quiet' }
    default:
      return { text: `fleetd reports "${String(folder.state)}", which this page does not know`, tone: 'quiet' }
  }
}

const folderCount = (count: number) => `${count} ${count === 1 ? 'folder' : 'folders'}`

/** A machine's servers in a line, or null when no folder is listed: how many are connected, and which need a person. */
export function foldersSummary(folders: readonly RemoteFolder[]): { text: string; problem: string | null } | null {
  if (folders.length === 0) return null
  const connected = folders.filter((folder) => folder.state === 'connected').length
  const stuck = folders.filter(needsPerson)
  const names = stuck.map((folder) => folder.dir.split('/').at(-1)).join(', ')
  return {
    text: connected === folders.length ? `Remote Control in ${folderCount(folders.length)}` : `Remote Control in ${connected} of ${folderCount(folders.length)}`,
    problem: stuck.length === 0 ? null : `Remote Control needs you: ${names}`,
  }
}
