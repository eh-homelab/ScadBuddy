/**
 * #11247 — a live terminal on a session's tmux window: core's WebSocket
 * `GET /api/v1/fleet/sessions/{session_id}/terminal` (`tools/go/core/internal/fleet/terminal.go`).
 * Python does not serve it, so it is not in `schema.d.ts`. Binary messages are the terminal's
 * bytes, both ways; text messages are the JSON frames below. Core refuses, before the upgrade, a
 * caller that is not a person, a page on another origin and a malformed request; every other
 * refusal is a `state` `closed` frame with its reason.
 */

/** The most scrollback lines a `history` frame may ask for: core's `historyLinesMax`. */
export const HISTORY_LINES_MAX = 5000

/**
 * The most bytes the page puts in one binary message: half of core's `browserMessageMax`, past
 * which core closes the socket with 1009 (`message-too-big`).
 */
export const MESSAGE_BYTES_MAX = 32 << 10

/** The page's frames to core. */
export type TerminalRequest = { type: 'resize'; cols: number; rows: number } | { type: 'history'; lines: number }

/** Core's frames to the page. `history` `text` is "" when fleetd could not capture the pane. */
export type TerminalFrame =
  | { type: 'state'; state: 'connecting' | 'open' | 'closed'; reason?: string }
  | { type: 'history'; text: string }

/** The terminal socket's URL, on the page's own origin (ws: or wss: as the page is served). */
export function terminalURL(sessionId: string, machineId: string, cols: number, rows: number): string {
  return socketURL(`/api/v1/fleet/sessions/${encodeURIComponent(sessionId)}/terminal`, { machine_id: machineId, cols: String(cols), rows: String(rows) })
}

/** The socket of a recorded shell's terminal (#11495), which starts the shell when nothing has yet. */
export function shellTerminalURL(shellId: string, cols: number, rows: number): string {
  return socketURL(`/api/v1/fleet/shells/${encodeURIComponent(shellId)}/terminal`, { cols: String(cols), rows: String(rows) })
}

function socketURL(path: string, query: Record<string, string>): string {
  const url = new URL(path, window.location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.search = new URLSearchParams(query).toString()
  return url.toString()
}
