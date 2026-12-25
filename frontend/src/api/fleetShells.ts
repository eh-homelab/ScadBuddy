/**
 * #11495 — the recorded shells of the fleet's machines: core's routes under `/api/v1/fleet/shells`
 * and `POST /api/v1/fleet/machines/{machine_id}/shells` (`tools/go/core/internal/fleet/shell.go`).
 * Python does not serve them, so they are not in `schema.d.ts`. Only a person signed in themselves
 * may call them, and they see the shells they opened and those on their own machines.
 */
import { API_BASE, request, requestRaw } from './client'

/** `opened`: its terminal has not started it. `expired`: it was not started in time. `unreachable`: it ran when it was last heard. */
export type ShellState = 'opened' | 'expired' | 'running' | 'unreachable' | 'ended'

export interface FleetShell {
  id: string
  machine_id: string
  hostname: string
  opened_by: string
  /** Whether the person who asks opened it. */
  mine: boolean
  state: ShellState | string
  /** Whether what is typed is recorded too. */
  record_input: boolean
  /** Null for the home directory. */
  dir: string | null
  /** Null for a login shell. */
  command: string | null
  opened_at: string
  started_at: string | null
  seen_at: string | null
  stop_asked_at: string | null
  ended_at: string | null
  end_reason: 'exited' | 'stopped' | 'closed' | 'lost' | string | null
  exit_code: number | null
  /** The recording's size as core holds it. */
  bytes: number
  /** The terminal bytes that the recording lacks, because core was away for too long. */
  missing_bytes: number
  /** ScadBuddy's archive mark (#11802); null, or left out by an older core, when not archived. */
  archived_at?: string | null
}

export interface ShellsPage {
  shells: FleetShell[]
  more: boolean
  /** How many are not archived, and how many are, past this page too; left out by an older core. */
  counts?: { open: number; archived: number }
}

/** Opens a shell, or `command`, on the machine. It starts when its page opens the terminal. */
export function openFleetShell(machineId: string, ask: { dir?: string; command?: string; record_input: boolean }): Promise<FleetShell> {
  return request(`/fleet/machines/${encodeURIComponent(machineId)}/shells`, { method: 'POST', body: JSON.stringify(ask) })
}

/** The newest shells the person may read, the archived ones or the others; `before`, the last one shown, reads on. */
export function readFleetShells(archived: boolean, limit: number, before?: string, signal?: AbortSignal): Promise<ShellsPage> {
  const query = new URLSearchParams({ archived: String(archived), limit: String(limit) })
  if (before) query.set('before', before)
  return request(`/fleet/shells?${query.toString()}`, { signal })
}

const shell = (id: string) => `/fleet/shells/${encodeURIComponent(id)}`

export function readFleetShell(id: string, signal?: AbortSignal): Promise<FleetShell> {
  return request(shell(id), { signal })
}

/** Asks the shell to end. It needs no setting. */
export function stopFleetShell(id: string): Promise<FleetShell> {
  return request(`${shell(id)}/stop`, { method: 'POST' })
}

/** Archives a shell that does not run, which keeps its recording, or takes it out of the archive (#11802). */
export function setShellArchived(id: string, archived: boolean): Promise<FleetShell> {
  return request(`${shell(id)}/archived`, { method: 'PUT', body: JSON.stringify({ archived }) })
}

/** Deletes a shell that does not run, with its recording. */
export function deleteFleetShell(id: string): Promise<{ deleted: string }> {
  return request(shell(id), { method: 'DELETE' })
}

/** The recording as an asciicast v3 text: what a running shell has so far. */
export async function readShellRecording(id: string, signal?: AbortSignal): Promise<string> {
  return (await requestRaw(`${shell(id)}/recording`, { signal })).text()
}

/** The recording's address as a `.cast` file to save. */
export const shellRecordingUrl = (id: string) => `${API_BASE}${shell(id)}/recording?download=1`
