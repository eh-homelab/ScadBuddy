import { HttpResponse, http, ws } from 'msw'
import type { FleetTmux, PaneView, TmuxCommand } from '../../api/fleetTmux'
import { BUILDER, FLEET_ROTATIONS, FLEET_SESSIONS, LAPTOP } from './fleet'
import { hasEnded, runAgain } from './fleetArchive'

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
 * `tmux-adopt` needs both settings, refuses as core does (`already-in-tmux`, `no-terminal`,
 * `adopt-waiting`) and answers a waiting command; `ranTmuxCommand` then ends it and, when done, puts the
 * session in a pane, unless `paneLater()` keeps that for `putInTmux`. `tmux-restart` (#11598) takes an
 * ended session too, and `ranTmuxCommand` makes it run again. `tmux-copy` (#11599) names the copy's session.
 * The live terminal's socket (#11247, `WS /api/v1/fleet/sessions/{id}/terminal`) is gated as core
 * gates it, on `fleet_tmux_terminal`: a refusal is `state closed` with core's reason. An open
 * terminal echoes each binary frame back and answers `history` with `terminalHistory`'s text
 * (`HISTORY_TEXT` by default). `terminalInput()` is the keys it got, decoded; `terminalOpens()` the
 * socket URLs; `terminalResizes()` the `resize` frames; `closeTerminal(reason)` closes every open
 * one as core does; `dropTerminal(code, reason)` closes them with no `state` frame;
 * `holdTerminals()` keeps each socket opened after it at `connecting` until `openTerminals()`;
 * `writeTerminal(text)` sends text to them as terminal bytes and `sendTerminalText(text)` as a text
 * frame.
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

let spawn = false
let send = false
let terminal = false
let shell = false
let idle = false
let refuse = false
let anonymous = false
let paneSessions = new Set([PANE_SESSION])
let commands: TmuxCommand[] = []
let holdPane = false
let seq = 0

/** The mock's pane: a prompt in color, as `tmux capture-pane -p -e` writes it. */
export const PANE_TEXT = '\x1b[1m\x1b[32m>\x1b[0m run the tests\n\x1b[33m⏺\x1b[0m Bash(go test ./...)\n  ⎿  ok\n'
let capture: Omit<PaneView, 'captured_at'> = { state: 'done', pane: PANE_TEXT, reason: null }
let captures = 0
let captureViews = new Set<string>()

/** The mock's scrollback, with colors as `capture-pane -e` writes them. */
export const HISTORY_TEXT = '$ make\n\x1b[31mFAIL\x1b[0m tmux_test.go\n$ make\n\x1b[32mok\x1b[0m\n'
let history = HISTORY_TEXT
let input: string[] = []
let resizes: { cols: number; rows: number }[] = []
let opens: string[] = []
const terminals = new Set<{ send(data: string | Uint8Array<ArrayBuffer>): void; close(code?: number, reason?: string): void }>()
let hold = false
const held = new Set<{ send(data: string): void }>()

export function reset() {
  spawn = false
  send = false
  terminal = false
  shell = false
  idle = false
  refuse = false
  anonymous = false
  paneSessions = new Set([PANE_SESSION])
  commands = []
  holdPane = false
  seq = 0
  capture = { state: 'done', pane: PANE_TEXT, reason: null }
  captures = 0
  captureViews = new Set()
  extraDirs = []
  history = HISTORY_TEXT
  input = []
  resizes = []
  opens = []
  terminals.clear()
  hold = false
  held.clear()
}

/** What the next `history` frames answer; "" as fleetd answers when it could not capture. */
export function terminalHistory(text: string) {
  history = text
}

/** Keeps each terminal socket opened from now on at `connecting`, as core does while fleetd attaches the pane. */
export function holdTerminals() {
  hold = true
}

/** Sends `state open` to each held terminal socket, and opens the next ones at once. */
export function openTerminals() {
  hold = false
  for (const client of held) client.send(stateFrame('open'))
  held.clear()
}

/** Each binary frame the terminals got, decoded as UTF-8. */
export function terminalInput(): string[] {
  return input
}

/** Each `resize` frame the terminals got. */
export function terminalResizes(): { cols: number; rows: number }[] {
  return resizes
}

/** The URL of each terminal socket the page opened. */
export function terminalOpens(): string[] {
  return opens
}

const stateFrame = (state: 'connecting' | 'open' | 'closed', reason?: string) => JSON.stringify(reason ? { type: 'state', state, reason } : { type: 'state', state })

/** Closes every open terminal as core does: `state closed` with `reason`, then 1000. */
export function closeTerminal(reason: string) {
  for (const client of terminals) {
    client.send(stateFrame('closed', reason))
    client.close(1000, reason)
  }
  terminals.clear()
}

/** Sends `text` to every open terminal as binary, as fleetd's pane output. */
export function writeTerminal(text: string) {
  for (const client of terminals) client.send(Uint8Array.from(new TextEncoder().encode(text)))
}

/** Sends `text` to every open terminal as one text frame, as it is. */
export function sendTerminalText(text: string) {
  for (const client of terminals) client.send(text)
}

/** Closes every open terminal with `code` and `reason` and no `state` frame. */
export function dropTerminal(code: number, reason = '') {
  for (const client of terminals) client.close(code, reason)
  terminals.clear()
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

export function setFleetTmux(on: { spawn?: boolean; send?: boolean; terminal?: boolean; shell?: boolean }) {
  spawn = on.spawn ?? spawn
  send = on.send ?? send
  terminal = on.terminal ?? terminal
  shell = on.shell ?? shell
}

/** A machine that reports no session. */
export const IDLE_MACHINE = { ...BUILDER, id: 'c'.repeat(64), hostname: 'quiet-01' }

/** Adds `IDLE_MACHINE` to the tmux read, as core lists each registered machine. */
export function addIdleMachine() {
  idle = true
}

/** Whether core opens a shell on the machine: why not, or undefined. */
export function shellRefusal(machineId: string): 'unknown-machine' | 'tmux-off' | 'tmux-not-allowed' | undefined {
  if (!machineIds.has(machineId) && !(idle && machineId === IDLE_MACHINE.id)) return 'unknown-machine'
  if (!shell) return 'tmux-off'
  return refuse ? 'tmux-not-allowed' : undefined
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

/** An adopt that is done shows its pane only once `putInTmux` says so, as before fleetd's next scan. */
export function paneLater() {
  holdPane = true
}

/** fleetd ran a command: `done`, or `failed` with fleetd's reason code. */
export function ranTmuxCommand(id: string, state: 'done' | 'failed', reason: string | null = null) {
  const reopened = commands.find((command) => command.id === id && state === 'done' && (command.kind === 'adopt' || command.kind === 'restart'))
  const adopted = reopened?.session_id
  if (adopted && reopened.kind === 'restart') runAgain(adopted)
  if (adopted && !holdPane) paneSessions.add(adopted)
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
/** Why core refuses the terminal, as `tools/go/core/internal/fleet/terminal.go` checks it; undefined when it opens. */
function terminalRefusal(sessionId: string, machineId: string | null): string | undefined {
  const session = FLEET_SESSIONS.find((known) => known.session_id === sessionId)
  if (!machineId || !session?.hosts.some((host) => host.machine.id === machineId)) return 'unknown-session'
  if (!terminal) return 'tmux-off'
  if (refuse) return 'tmux-not-allowed'
  if (!paneSessions.has(sessionId) || machineId !== LAPTOP.id) return 'not-in-tmux'
  return undefined
}

/** A binary frame's bytes, copied into this realm's own buffer, which msw's send checks for. */
async function bytesOf(data: unknown): Promise<Uint8Array<ArrayBuffer>> {
  const view =
    data instanceof Blob
      ? new Uint8Array(await data.arrayBuffer())
      : ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data as ArrayBuffer)
  return Uint8Array.from(view)
}

const terminalLink = ws.link('*/api/v1/fleet/sessions/:sessionId/terminal')

const terminalHandler = terminalLink.addEventListener('connection', ({ client, params }) => {
  opens.push(client.url.toString())
  const refusal = terminalRefusal(String(params.sessionId), client.url.searchParams.get('machine_id'))
  if (refusal) {
    client.send(stateFrame('closed', refusal))
    client.close(1000, refusal)
    return
  }
  terminals.add(client)
  client.send(stateFrame('connecting'))
  if (hold) held.add(client)
  else client.send(stateFrame('open'))
  client.addEventListener('close', () => (terminals.delete(client), held.delete(client)))
  client.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') {
      void bytesOf(event.data).then((bytes) => {
        input.push(new TextDecoder().decode(bytes))
        client.send(bytes)
      })
      return
    }
    const frame = JSON.parse(event.data) as { type?: string; cols?: number; rows?: number; lines?: number }
    if (frame.type === 'resize' && typeof frame.cols === 'number' && typeof frame.rows === 'number') resizes.push({ cols: frame.cols, rows: frame.rows })
    else if (frame.type === 'history' && typeof frame.lines === 'number') client.send(JSON.stringify({ type: 'history', text: history }))
    else {
      terminals.delete(client)
      client.close(1008, 'bad-frame')
    }
  })
})

export const handlers = [
  terminalHandler,
  http.get('/api/v1/fleet/tmux', () => {
    if (anonymous) return notPerson()
    const answer: FleetTmux = {
      spawn,
      send,
      terminal,
      shell,
      commandable: refuse ? [] : [...machineIds, ...(idle ? [IDLE_MACHINE.id] : [])],
      machines: [
        ...[LAPTOP, BUILDER].map((machine) => ({ machine_id: machine.id, hostname: machine.hostname, last_seen: machine.last_seen, dirs: dirsOf(machine.id) })),
        ...(idle ? [{ machine_id: IDLE_MACHINE.id, hostname: IDLE_MACHINE.hostname, last_seen: IDLE_MACHINE.last_seen, dirs: [] }] : []),
      ],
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
        copy_session_id: `5bab0000-0000-4000-8000-${String(seq + 1).padStart(12, '0')}`,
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

  http.post('/api/v1/fleet/sessions/:sessionId/tmux-adopt', async ({ params, request }) => {
    if (anonymous) return notPerson()
    const sessionId = String(params.sessionId)
    const { machine_id: machineId, stop_work: stopWork } = (await request.json()) as { machine_id?: unknown; stop_work?: unknown }
    if (typeof machineId !== 'string' || typeof stopWork !== 'boolean') return problem(422, 'the body needs machine_id and stop_work', 'invalid')
    const no = refused(machineId, 'fleet_tmux_spawn', spawn) ?? refused(machineId, 'fleet_tmux_send', send)
    if (no) return no
    const host = FLEET_SESSIONS.find((known) => known.session_id === sessionId)?.hosts.find((known) => known.machine.id === machineId)
    if (!host) return problem(404, 'that session has no row on that machine', 'unknown-session')
    if (paneSessions.has(sessionId) && machineId === LAPTOP.id) return problem(409, 'that session already runs in a tmux pane', 'already-in-tmux')
    if (host.entrypoint !== null && host.entrypoint !== 'cli')
      return problem(422, 'another program runs that session with no terminal, so there is none to bring into tmux', 'no-terminal')
    if (commands.some((known) => ['adopt', 'restart', 'copy'].includes(known.kind) && known.session_id === sessionId && known.machine_id === machineId && (known.state === 'pending' || known.state === 'claimed')))
      return problem(409, "that session's adopt, restart or copy still waits for fleetd", 'adopt-waiting')
    return HttpResponse.json(
      queued({ machine_id: machineId, kind: 'adopt', session_id: sessionId, tmux_session: `fleet-${(seq + 1).toString(16).padStart(8, '0')}`, stop_work: stopWork }),
    )
  }),

  http.post('/api/v1/fleet/sessions/:sessionId/tmux-restart', async ({ params, request }) => {
    if (anonymous) return notPerson()
    const sessionId = String(params.sessionId)
    const { machine_id: machineId, stop_work: stopWork } = (await request.json()) as { machine_id?: unknown; stop_work?: unknown }
    if (typeof machineId !== 'string' || typeof stopWork !== 'boolean') return problem(422, 'the body needs machine_id and stop_work', 'invalid')
    const no = refused(machineId, 'fleet_tmux_spawn', spawn) ?? refused(machineId, 'fleet_tmux_send', send)
    if (no) return no
    const host = FLEET_SESSIONS.find((known) => known.session_id === sessionId)?.hosts.find((known) => known.machine.id === machineId)
    if (!host && !hasEnded(sessionId, machineId)) return problem(404, 'that session has no row on that machine', 'unknown-session')
    if (host && host.entrypoint !== null && host.entrypoint !== 'cli')
      return problem(422, 'another program runs that session, and would write the conversation beside a second process', 'no-terminal')
    if (host?.kind === 'bg') return problem(422, 'that session runs in the background: adopt it to open it in tmux', 'background-session')
    if (commands.some((known) => ['adopt', 'restart', 'copy'].includes(known.kind) && known.session_id === sessionId && known.machine_id === machineId && (known.state === 'pending' || known.state === 'claimed')))
      return problem(409, "that session's adopt, restart or copy still waits for fleetd", 'restart-waiting')
    return HttpResponse.json(
      queued({ machine_id: machineId, kind: 'restart', session_id: sessionId, tmux_session: `fleet-${(seq + 1).toString(16).padStart(8, '0')}`, stop_work: stopWork }),
    )
  }),

  http.post('/api/v1/fleet/sessions/:sessionId/tmux-copy', async ({ params, request }) => {
    if (anonymous) return notPerson()
    const sessionId = String(params.sessionId)
    const { machine_id: machineId } = (await request.json()) as { machine_id?: unknown }
    if (typeof machineId !== 'string') return problem(422, 'the body needs machine_id', 'invalid')
    const no = refused(machineId, 'fleet_tmux_spawn', spawn) ?? refused(machineId, 'fleet_tmux_send', send)
    if (no) return no
    const known = FLEET_SESSIONS.some((session) => session.session_id === sessionId && session.hosts.some((host) => host.machine.id === machineId))
    if (!known && !hasEnded(sessionId, machineId)) return problem(404, 'that session has no row on that machine', 'unknown-session')
    if (commands.some((asked) => ['adopt', 'restart', 'copy'].includes(asked.kind) && asked.session_id === sessionId && asked.machine_id === machineId && (asked.state === 'pending' || asked.state === 'claimed')))
      return problem(409, "that session's last command still waits for fleetd", 'copy-waiting')
    return HttpResponse.json(
      queued({
        machine_id: machineId,
        kind: 'copy',
        session_id: sessionId,
        tmux_session: `fleet-${(seq + 1).toString(16).padStart(8, '0')}`,
        copy_session_id: `c0b1ed00-0000-4000-8000-${String(seq + 1).padStart(12, '0')}`,
      }),
    )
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
