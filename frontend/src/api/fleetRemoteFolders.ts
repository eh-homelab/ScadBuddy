/**
 * #11805 — the folders of a fleet machine in which its fleetd keeps a `claude remote-control` server
 * running: core's `GET /api/v1/fleet/remote-folders`, `PUT` and `DELETE
 * /api/v1/fleet/machines/{machine_id}/remote-folders` (`tools/go/core/internal/fleet/remote_folders.go`).
 * Python does not serve them, so they are not in `schema.d.ts`. They take the class `person`. The
 * machine's fleetd reads the list at its next poll and reports how each server stands.
 */
import { request } from './client'

/** `same-dir`: each session works in the folder itself. `worktree`: each gets a git worktree of its own. */
export type RemoteFolderMode = 'same-dir' | 'worktree'

export interface RemoteFolder {
  id: string
  machine_id: string
  dir: string
  mode: RemoteFolderMode
  /** Null until fleetd reported one. */
  state: 'starting' | 'connected' | 'waiting-for-person' | 'waiting-for-idle' | 'other-server' | 'failed' | string | null
  reason: string | null
  reported_at: string | null
  created_at: string
}

export function readRemoteFolders(signal?: AbortSignal): Promise<{ folders: RemoteFolder[] }> {
  return request('/fleet/remote-folders', { signal })
}

/** Adds the folder to the machine's list, or changes the mode of one on it. */
export function setRemoteFolder(machineId: string, dir: string, mode: RemoteFolderMode): Promise<RemoteFolder> {
  return request(`/fleet/machines/${encodeURIComponent(machineId)}/remote-folders`, { method: 'PUT', body: JSON.stringify({ dir, mode }) })
}

export function removeRemoteFolder(machineId: string, folderId: string): Promise<{ deleted: string }> {
  return request(`/fleet/machines/${encodeURIComponent(machineId)}/remote-folders/${encodeURIComponent(folderId)}`, { method: 'DELETE' })
}
