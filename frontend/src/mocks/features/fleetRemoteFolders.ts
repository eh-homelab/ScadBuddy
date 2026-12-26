import { HttpResponse, http } from 'msw'
import type { RemoteFolder, RemoteFolderMode } from '../../api/fleetRemoteFolders'

/**
 * #11805 — core's Remote Control folders (`tools/go/core/internal/fleet/remote_folders.go`). None is
 * listed at the start. The mock's fleetd reports nothing: a test calls `reportFolder(dir, state, reason)`.
 * `refuseRemoteFolders()` answers a change 403 `tmux-not-allowed`; `setRemoteFoldersAbsent()` answers as a
 * core that does not serve them.
 */

let folders: RemoteFolder[] = []
let changes: { method: string; machineId: string; body: unknown }[] = []
let refuse = false
let absent = false
let seq = 0

export function reset() {
  folders = []
  changes = []
  refuse = false
  absent = false
  seq = 0
}

export const remoteFolderChanges = () => changes

export function refuseRemoteFolders() {
  refuse = true
}

export function setRemoteFoldersAbsent() {
  absent = true
}

/** Lists a folder with no request, as another page's change does. */
export function listFolder(machineId: string, dir: string, over: Partial<RemoteFolder> = {}): RemoteFolder {
  const folder: RemoteFolder = {
    id: `${String(++seq).padStart(8, '0')}-1111-4222-8333-444455556666`,
    machine_id: machineId,
    dir,
    mode: 'same-dir',
    state: null,
    reason: null,
    reported_at: null,
    created_at: new Date().toISOString(),
    ...over,
  }
  folders = [...folders, folder]
  return folder
}

/** fleetd reported how the folder's server stands. */
export function reportFolder(dir: string, state: NonNullable<RemoteFolder['state']>, reason: string | null = null) {
  folders = folders.map((known) => (known.dir === dir ? { ...known, state, reason, reported_at: new Date().toISOString() } : known))
}

const problem = (status: number, detail: string, reason: string) =>
  HttpResponse.json({ status, detail, reason }, { status, headers: { 'Content-Type': 'application/problem+json' } })
const refused = () => problem(403, 'your token did not register that machine', 'tmux-not-allowed')

export const handlers = [
  http.get('/api/v1/fleet/remote-folders', () => (absent ? HttpResponse.json({ detail: 'Not Found' }, { status: 404 }) : HttpResponse.json({ folders }))),

  http.put('/api/v1/fleet/machines/:machineId/remote-folders', async ({ params, request }) => {
    const machineId = String(params.machineId)
    const body = (await request.json()) as { dir: string; mode?: RemoteFolderMode }
    changes.push({ method: 'PUT', machineId, body })
    if (refuse) return refused()
    const known = folders.find((folder) => folder.machine_id === machineId && folder.dir === body.dir)
    if (!known) return HttpResponse.json(listFolder(machineId, body.dir, { mode: body.mode ?? 'same-dir' }))
    const next = { ...known, mode: body.mode ?? 'same-dir' }
    folders = folders.map((folder) => (folder.id === known.id ? next : folder))
    return HttpResponse.json(next)
  }),

  http.delete('/api/v1/fleet/machines/:machineId/remote-folders/:folderId', ({ params }) => {
    const id = String(params.folderId)
    changes.push({ method: 'DELETE', machineId: String(params.machineId), body: id })
    if (refuse) return refused()
    if (!folders.some((folder) => folder.id === id)) return problem(404, 'that machine has no Remote Control folder with that id', 'unknown-folder')
    folders = folders.filter((folder) => folder.id !== id)
    return HttpResponse.json({ deleted: id })
  }),
]
