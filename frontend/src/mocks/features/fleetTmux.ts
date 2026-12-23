import { HttpResponse, http } from 'msw'
import type { FleetTmux, PaneView, TmuxCommand } from '../../api/fleetTmux'
import { BUILDER, FLEET_ROTATIONS, FLEET_SESSIONS, LAPTOP } from './fleet'

/**
 * #9413 — core's fleet tmux routes (`tools/go/core/internal/fleet/tmux.go`). The settings start
 * off, as core's do: `setFleetTmux({ spawn: true, send: true })` turns them on. Session
 * `3c9bebac` runs in a tmux pane on the laptop. The mock's fleetd never runs a command: a test
 * calls `ranTmuxCommand` for that. `refuseTmux()` answers 403 `tmux-not-allowed`, as core does for
 * another person's machine while `fleet_tmux_any_person` is off, and lists no machine in
 * `commandable`. `putInTmux(sessionId)` puts another session in a pane on the laptop.
 * `notAPerson()` answers every route 403 `not_a_person`, as core does for a caller that is not a
 * person signed in themselves (an anonymous caller, a token, a delegated session).
 * `tmux-capture` (#9904) is gated as the send and answers `setPaneCapture`'s answer, by default
 * `PANE_TEXT` captured now; `paneCaptures()` counts the reads, refused ones too.
 * `addKnownDir(machineId, dir)` adds a known folder to a machine, such as a worktree (#10866). A
 * spawn takes an optional `prompt` with the send's rules and answers its length in `text_length`.
 */

const PANE_SESSION = FLEET_SESSIONS[0]!.session_id
const machineIds = new Set([LAPTOP.id, BUILDER.id])

let extraDirs: { machineId: string; dir: string }[] = []

const dirsOf = (machineId: string) => {
  const dirs: string[] = []
  for (const extra of extraDirs) if (extra.machineId === machineId && !dirs.includes(extra.dir)) dirs.push(extra.dir)
  for (const session of FLEET_SESSIONS) {
    for (const host of session.hosts) {
      if (host.machine.id !== machineId) continue
      for (const dir of [host.cwd, host.worktree_root]) if (dir && !dirs.includes(dir)) dirs.push(dir)
    }
  }
  return dirs
}

let spawn = true
let send = true
let terminal = false
let refuse = false
let anonymous = false
let paneSessions = new Set(FLEET_SESSIONS.filter((s) => s.hosts[0]!.machine.id === LAPTOP.id && s.hosts[0]!.name !== 'scadbuddy-2b').map((s) => s.session_id))
let commands: TmuxCommand[] = []
let seq = 0

/** The mock's pane: a prompt in color, as `tmux capture-pane -p -e` writes it. */
export const PANE_TEXT = '\x1b[1m\x1b[32m>\x1b[0m run the tests\n\x1b[33m⏺\x1b[0m Bash(go test ./...)\n  ⎿  ok\n'
let capture: Omit<PaneView, 'captured_at'> = { state: 'done', pane: PANE_TEXT, reason: null }
let captures = 0
let captureViews = new Set<string>()

export function reset() {
  spawn = false
  send = false
  terminal = false
  refuse = false
  anonymous = false
  paneSessions = new Set([PANE_SESSION])
  commands = []
  seq = 0
  capture = { state: 'done', pane: PANE_TEXT, reason: null }
  captures = 0
  captureViews = new Set()
  extraDirs = []
}

/** Adds a known folder to the machine's list, ahead of the sessions' folders. */
export function addKnownDir(machineId: string, dir: string) {
  extraDirs = [{ machineId, dir }, ...extraDirs]
}

/** What the next capture reads answer. */
export function setPaneCapture(next: Omit<PaneView, 'captured_at'>) {
  capture = next
}

export function paneCaptures(): number {
  return captures
}

/** The view ids the capture reads sent. */
export function paneCaptureViews(): string[] {
  return [...captureViews]
}

export function setFleetTmux(on: { spawn?: boolean; send?: boolean; terminal?: boolean }) {
  spawn = on.spawn ?? spawn
  send = on.send ?? send
  terminal = on.terminal ?? terminal
}

export function refuseTmux() {
  refuse = true
}

export function putInTmux(sessionId: string) {
  paneSessions.add(sessionId)
}

export function notAPerson() {
  anonymous = true
}

/** fleetd ran a command: `done`, or `failed` with fleetd's reason code. */
export function ranTmuxCommand(id: string, state: 'done' | 'failed', reason: string | null = null) {
  commands = commands.map((command) => (command.id === id ? { ...command, state, reason, done_at: new Date().toISOString() } : command))
}

export function tmuxCommands(): readonly TmuxCommand[] {
  return commands
}

const problem = (status: number, detail: string, reason: string) =>
  HttpResponse.json({ status, detail, reason }, { status, headers: { 'Content-Type': 'application/problem+json' } })

/** What core checks before it queues a command: the machine, the setting, the person. */
function refused(machineId: string, setting: 'fleet_tmux_spawn' | 'fleet_tmux_send', on: boolean) {
  if (!machineIds.has(machineId)) return problem(404, 'no fleet machine has that id', 'unknown-machine')
  if (!on) return problem(409, `the setting ${setting} is off`, 'tmux-off')
  if (refuse)
    return problem(
      403,
      'your token did not register that machine: only its person gives it tmux commands, unless the setting fleet_tmux_any_person is on',
      'tmux-not-allowed',
    )
  return null
}

function queued(over: Partial<TmuxCommand> & Pick<TmuxCommand, 'machine_id' | 'kind'>): TmuxCommand {
  seq += 1
  const command: TmuxCommand = {
    id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    session_id: null,
    dir: null,
    tmux_session: null,
    text_length: null,
    requested_at: new Date().toISOString(),
    state: 'pending',
    claimed_at: null,
    done_at: null,
    reason: null,
    ...over,
  }
  commands = [command, ...commands]
  return command
}

const notPerson = () => problem(403, 'Only a person signed in themselves may do this.', 'not_a_person')


/**
 * Core's checks on a send's text and a spawn's prompt (`tools/go/core/internal/fleet/tmux.go`
 * `SendTextProblem` and `sendTextMax`), written here apart from the client's `sendTextProblem`,
 * so a test sees what core refuses.
 */
function textProblem(text: string): string | undefined {
  if (text.trim() === '') return 'the text is empty'
  if ([...text].length > 8000) return 'the text is longer than 8000 characters'
  for (const char of text) {
    if (char === '\n' || char === '\t') continue
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return 'the text holds a control character: only newlines and tabs are allowed'
  }
  return undefined
}
export const handlers = [
  http.get('/api/v1/fleet/tmux', () => {
    if (anonymous) return notPerson()
    const answer: FleetTmux = {
      spawn,
      send,
      terminal,
      commandable: refuse ? [] : [...machineIds],
      machines: [...machineIds].map((id) => ({ machine_id: id, dirs: dirsOf(id) })),
      panes: [...paneSessions].map((sessionId, index) => ({ machine_id: LAPTOP.id, session_id: sessionId, pane: `%${index + 4}` })),
      commands,
      remote_control: [
        {
          rotation_id: FLEET_ROTATIONS[0]!.id,
          sessions: [
            { session_id: PANE_SESSION, result: 'sent', at: FLEET_ROTATIONS[0]!.verified_at },
            { session_id: FLEET_SESSIONS[1]!.session_id, result: 'not-in-tmux', at: FLEET_ROTATIONS[0]!.verified_at },
          ],
        },
      ],
    }
    return HttpResponse.json(answer)
  }),

  http.post('/api/v1/fleet/machines/:machineId/tmux-sessions', async ({ params, request }) => {
    if (anonymous) return notPerson()
    const machineId = String(params.machineId)
    const no = refused(machineId, 'fleet_tmux_spawn', spawn)
    if (no) return no
    const { dir, prompt } = (await request.json()) as { dir?: unknown; prompt?: unknown }
    if (typeof dir !== 'string' || !dirsOf(machineId).includes(dir))
      return problem(422, "that directory is not one of the machine's known directories (GET /api/v1/fleet/tmux)", 'unknown-dir')
    if (prompt !== undefined) {
      const why = typeof prompt === 'string' ? textProblem(prompt) : 'the prompt is not a text'
      if (why) return problem(422, why, 'invalid')
    }
    return HttpResponse.json(
      queued({
        machine_id: machineId,
        kind: 'spawn',
        dir,
        tmux_session: `fleet-${(seq + 1).toString(16).padStart(8, '0')}`,
        text_length: typeof prompt === 'string' ? [...prompt].length : null,
      }),
    )
  }),

  http.post('/api/v1/fleet/sessions/:sessionId/tmux-send', async ({ params, request }) => {
    if (anonymous) return notPerson()
    const sessionId = String(params.sessionId)
    const { machine_id: machineId, text } = (await request.json()) as { machine_id?: unknown; text?: unknown }
    if (typeof machineId !== 'string' || typeof text !== 'string') return problem(422, 'the body needs machine_id and a text', 'invalid')
    const why = textProblem(text)
    if (why) return problem(422, why, 'invalid')
    const no = refused(machineId, 'fleet_tmux_send', send)
    if (no) return no
    const session = FLEET_SESSIONS.find((known) => known.session_id === sessionId)
    if (!session?.hosts.some((host) => host.machine.id === machineId)) return problem(404, 'that session has no row on that machine', 'unknown-session')
    if (!paneSessions.has(sessionId) || machineId !== LAPTOP.id)
      return problem(422, 'that session is not a live session in a tmux pane on that machine', 'not-in-tmux')
    return HttpResponse.json(queued({ machine_id: machineId, kind: 'send', session_id: sessionId, text_length: [...text].length }))
  }),

  http.post('/api/v1/fleet/sessions/:sessionId/tmux-capture', async ({ params, request }) => {
    captures += 1
    if (anonymous) return notPerson()
    const sessionId = String(params.sessionId)
    const { machine_id: machineId, view_id: viewId } = (await request.json()) as { machine_id?: unknown; view_id?: unknown }
    if (typeof machineId !== 'string') return problem(422, 'the body needs machine_id', 'invalid')
    if (viewId !== undefined && typeof viewId !== 'string') return problem(422, 'view_id must be a UUID', 'invalid')
    if (typeof viewId === 'string') captureViews.add(viewId)
    const no = refused(machineId, 'fleet_tmux_send', send)
    if (no) return no
    const session = FLEET_SESSIONS.find((known) => known.session_id === sessionId)
    if (!session?.hosts.some((host) => host.machine.id === machineId)) return problem(404, 'that session has no row on that machine', 'unknown-session')
    if (!paneSessions.has(sessionId) || machineId !== LAPTOP.id)
      return problem(422, 'that session is not a live session in a tmux pane on that machine', 'not-in-tmux')
    const answer: PaneView = { ...capture, captured_at: capture.state === 'waiting' ? null : new Date().toISOString() }
    return HttpResponse.json(answer)
  }),
]
