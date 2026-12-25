/**
 * #9413 — fleet tmux sessions: core's `GET /api/v1/fleet/tmux`,
 * `POST /api/v1/fleet/machines/{machine_id}/tmux-sessions`,
 * `POST /api/v1/fleet/sessions/{session_id}/tmux-send` and, #9904,
 * `POST /api/v1/fleet/sessions/{session_id}/tmux-capture`, and
 * `POST /api/v1/fleet/sessions/{session_id}/tmux-adopt` and, #11598,
 * `POST /api/v1/fleet/sessions/{session_id}/tmux-restart` and, #11599,
 * `POST /api/v1/fleet/sessions/{session_id}/tmux-copy` (`tools/go/core/internal/fleet/tmux.go`).
 * Python does not serve them, so they are not in `schema.d.ts`. Only a person signed in
 * themselves may call them. Each write is a command that the machine's fleetd runs at its next
 * read; core never answers a send's text back.
 */
import { ApiError, request } from './client'

/** A command's state. `expired`: fleetd did not take it in time. `lost`: fleetd took it and sent no result. */
export type TmuxCommandState = 'pending' | 'claimed' | 'done' | 'failed' | 'expired' | 'lost'

export interface TmuxCommand {
  id: string
  machine_id: string
  kind: 'spawn' | 'send' | 'adopt' | 'restart' | 'copy'
  session_id: string | null
  dir: string | null
  tmux_session: string | null
  /** A send's or a spawn's prompt's length in characters; never its text. */
  text_length: number | null
  requested_at: string
  state: TmuxCommandState | string
  claimed_at: string | null
  done_at: string | null
  reason: string | null
  /** An adopt's or a restart's: the person confirmed that work running in the session may stop. Left out by an older core. */
  stop_work?: boolean
  /** A copy's or a spawn's: the id of the new session, null for the other kinds. Left out, or null for a spawn, by an older core. */
  copy_session_id?: string | null
}

/** What fleetd did with `/remote-control` for one session after a rotation. */
export interface RemoteControlResult {
  session_id: string
  result: 'sent' | 'not-in-tmux' | 'failed' | string
  at: string | null
}

export interface FleetTmux {
  /** Whether the settings `fleet_tmux_spawn` and `fleet_tmux_send` are on. */
  spawn: boolean
  send: boolean
  /** Whether the setting `fleet_tmux_terminal` is on. */
  terminal: boolean
  /** Whether the person may open shells (#11495): `fleet_tmux_shell` is on and they are signed in themselves. Left out by an older core. */
  shell?: boolean
  /** The machines the person may give commands: their token registered it, or `fleet_tmux_any_person` is on. */
  commandable: string[]
  /** The directories a spawn or a shell may use on each machine, newest first. An older core leaves out the name and time. */
  machines: { machine_id: string; hostname?: string; last_seen?: string; dirs: string[] }[]
  /** The live sessions in a tmux pane. */
  panes: { machine_id: string; session_id: string; pane: string }[]
  /** The newest commands, newest first. */
  commands: TmuxCommand[]
  /** The last week's rotations with a Remote Control result. */
  remote_control: { rotation_id: string; sessions: RemoteControlResult[] }[]
}

export function readFleetTmux(signal?: AbortSignal): Promise<FleetTmux> {
  return request('/fleet/tmux', { signal })
}

/**
 * Asks the machine's fleetd to start Claude Code in a new tmux session in `dir`, a known directory,
 * with `prompt`, when given, as its first prompt (#10866; a send's rules, `sendTextProblem`).
 */
export function spawnFleetSession(machineId: string, dir: string, prompt?: string): Promise<TmuxCommand> {
  return request(`/fleet/machines/${encodeURIComponent(machineId)}/tmux-sessions`, {
    method: 'POST',
    body: JSON.stringify(prompt === undefined ? { dir } : { dir, prompt }),
  })
}

/** Asks the machine's fleetd to type `text` into the session's tmux pane and press Enter. */
export function sendFleetText(sessionId: string, machineId: string, text: string): Promise<TmuxCommand> {
  return request(`/fleet/sessions/${encodeURIComponent(sessionId)}/tmux-send`, {
    method: 'POST',
    body: JSON.stringify({ machine_id: machineId, text }),
  })
}

/**
 * Asks the machine's fleetd to bring a live session fleet did not start into a new tmux session. A
 * background session is opened there and goes on; one in a terminal is closed and resumed there,
 * only while it is idle unless `stopWork` says its running work may stop (else it fails with
 * `working`). Needs `fleet_tmux_spawn` and `fleet_tmux_send` on.
 */
export function adoptFleetSession(sessionId: string, machineId: string, stopWork: boolean): Promise<TmuxCommand> {
  return request(`/fleet/sessions/${encodeURIComponent(sessionId)}/tmux-adopt`, {
    method: 'POST',
    body: JSON.stringify({ machine_id: machineId, stop_work: stopWork }),
  })
}

/**
 * Asks the machine's fleetd to open the session's conversation again in a new tmux session (#11598):
 * one that ended is resumed, and one that still runs in a terminal is closed first, only while it is
 * idle unless `stopWork` says its running work may stop. Needs an adopt's settings.
 */
export function restartFleetSession(sessionId: string, machineId: string, stopWork: boolean): Promise<TmuxCommand> {
  return request(`/fleet/sessions/${encodeURIComponent(sessionId)}/tmux-restart`, {
    method: 'POST',
    body: JSON.stringify({ machine_id: machineId, stop_work: stopWork }),
  })
}

/**
 * Asks the machine's fleetd to open a copy of the session's conversation so far in a new tmux session
 * (#11599), as the session `copy_session_id`. The session itself goes on. Needs an adopt's settings.
 */
export function copyFleetSession(sessionId: string, machineId: string): Promise<TmuxCommand> {
  return request(`/fleet/sessions/${encodeURIComponent(sessionId)}/tmux-copy`, {
    method: 'POST',
    body: JSON.stringify({ machine_id: machineId }),
  })
}

/**
 * #9904 — a capture read's answer (`POST /api/v1/fleet/sessions/{session_id}/tmux-capture`).
 * `waiting`: no capture answered since the last read. `done`: `pane` is the pane's text with its
 * colors as escape sequences. `failed`: `reason` is fleetd's code, such as `pane-gone`.
 */
export interface PaneView {
  state: 'waiting' | 'done' | 'failed'
  pane: string | null
  reason: string | null
  captured_at: string | null
}

/**
 * Takes the newest capture of the session's tmux pane that fleetd answered for this view (`viewId`,
 * a UUID the view keeps; core deletes the capture as it answers) and asks fleetd for the next one.
 * Gated as a send: `fleet_tmux_send`, and the machine's person unless `fleet_tmux_any_person` is on.
 */
export function captureFleetPane(sessionId: string, machineId: string, viewId: string, signal?: AbortSignal): Promise<PaneView> {
  return request(`/fleet/sessions/${encodeURIComponent(sessionId)}/tmux-capture`, {
    method: 'POST',
    body: JSON.stringify({ machine_id: machineId, view_id: viewId }),
    signal,
  })
}

/**
 * Whether core refused the read for a reason that the next read cannot change: the setting is off,
 * the person may not, or the session is gone or out of tmux. A full queue (409 `too-many-commands`)
 * and a limit (429) pass.
 */
export function refusedForGood(cause: unknown): boolean {
  if (!(cause instanceof ApiError) || cause.status < 400 || cause.status >= 500 || cause.status === 429) return false
  return (cause.problem as { reason?: string }).reason !== 'too-many-commands'
}
