import { HttpResponse, http, ws } from 'msw'
import type { FleetShell } from '../../api/fleetShells'
import { LAPTOP } from './fleet'
import { setFleetTmux, shellRefusal } from './fleetTmux'

/**
 * #11495 — core's recorded shells (`tools/go/core/internal/fleet/shell.go`). None at start, but in
 * the mocked build (`VITE_MOCK_API=1`), which holds one that ended for the e2e suite and `pnpm dev`,
 * and one that runs, with `shell` on, while `localStorage`'s `LIVE_SHELL_KEY` is `1` (#11806).
 * `addShell(over)` adds one that ended, with `SHELL_CAST` as its recording; a POST opens one, gated
 * as `fleetTmux`'s `shell` setting says. Its terminal's socket starts it, echoes keys (a
 * control key as a terminal does, Ctrl+C as `^C`), and answers no history; `endShell(id, exitCode)` ends it and closes its terminals with `shell-ended`, and
 * `closeShellTerminals(reason)` closes them alone. `shellAsks()` are the bodies of the opens, and
 * `shellTyped()` the keys the terminals got.
 */

/** A short shell with input recorded, a long pause, a resize, a gap and a nonzero exit. */
export const SHELL_CAST = [
  '{"version":3,"term":{"cols":60,"rows":10,"type":"tmux-256color"},"timestamp":1798071946}',
  '[0.1,"o","$ "]',
  '[0.5,"i","make\\r"]',
  '[0.1,"o","make\\r\\n"]',
  '[30,"o","built 12 files\\r\\n$ "]',
  '[0.2,"r","70x12"]',
  '[0.5,"m","4096 bytes are missing here: ScadBuddy could not be reached"]',
  '[0.2,"i","\\u0003"]',
  '[0.1,"o","^C\\r\\nlast line\\r\\n"]',
  '[0.0,"x","2"]',
  '',
].join('\n')

let shells: FleetShell[] = []
let casts = new Map<string, string>()
let asks: { machineId: string; body: unknown }[] = []
let typed: string[] = []
let seq = 0
type Client = { send(data: string | Uint8Array<ArrayBuffer>): void; close(code?: number, reason?: string): void }
const terminals = new Map<Client, string>()

export function reset() {
  shells = []
  casts = new Map()
  asks = []
  typed = []
  seq = 0
  terminals.clear()
}

export const shellAsks = () => asks
export const shellTyped = () => typed.join('')
export const shellsNow = (): readonly FleetShell[] => shells

/** Adds a shell, ended a minute ago with exit status 2 unless `over` says otherwise. The newest is first. */
export function addShell(over: Partial<FleetShell> = {}, cast = SHELL_CAST): FleetShell {
  seq += 1
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
  const added: FleetShell = {
    id: `5e110000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    machine_id: LAPTOP.id,
    hostname: LAPTOP.hostname,
    opened_by: 'user:https://idp.example#alice',
    mine: true,
    state: 'ended',
    record_input: false,
    dir: null,
    command: null,
    opened_at: at(5),
    started_at: at(5),
    seen_at: at(1),
    stop_asked_at: null,
    ended_at: at(1),
    end_reason: 'exited',
    exit_code: 2,
    bytes: new TextEncoder().encode(cast).length,
    missing_bytes: 0,
    archived_at: null,
    ...over,
  }
  shells = [added, ...shells]
  casts.set(added.id, cast)
  return added
}

/** `localStorage` key an e2e sets to `1` for a shell that runs, the second one added. */
const LIVE_SHELL_KEY = 'sb-mock-live-shell'

if (import.meta.env.VITE_MOCK_API === '1') {
  addShell({ command: 'make', record_input: true })
  if (localStorage.getItem(LIVE_SHELL_KEY) === '1') {
    setFleetTmux({ shell: true })
    addShell({ state: 'running', ended_at: null, end_reason: null, exit_code: null, bytes: 0 }, '')
  }
}

/** `keys` as a terminal echoes them (ECHOCTL): a control key in caret notation, but BEL, BS, tab, the line ends and ESC. */
// eslint-disable-next-line no-control-regex
const echoed = (keys: string) => keys.replace(/[\x00-\x06\x0b\x0c\x0e-\x1a\x1c-\x1f]/g, (key) => `^${String.fromCharCode(key.charCodeAt(0) + 0x40)}`)

const change = (id: string, over: Partial<FleetShell>) => {
  shells = shells.map((shell) => (shell.id === id ? { ...shell, ...over } : shell))
}

const closed = (reason: string) => JSON.stringify({ type: 'state', state: 'closed', reason })

/** Closes every open terminal of the shells as core does. */
export function closeShellTerminals(reason: string) {
  for (const client of terminals.keys()) {
    client.send(closed(reason))
    client.close(1000, reason)
  }
  terminals.clear()
}

/** The shell's process ends: its recording is whole, then its terminals close. */
export function endShell(id: string, exitCode = 0, over: Partial<FleetShell> = {}) {
  const cast = casts.get(id) ?? SHELL_CAST
  change(id, { state: 'ended', ended_at: new Date().toISOString(), end_reason: 'exited', exit_code: exitCode, bytes: new TextEncoder().encode(cast).length, ...over })
  closeShellTerminals('shell-ended')
}

const problem = (status: number, detail: string, reason: string) =>
  HttpResponse.json({ status, detail, reason }, { status, headers: { 'Content-Type': 'application/problem+json' } })
const unknown = () => problem(404, 'no shell you may read has that id', 'unknown-shell')
const of = (id: unknown) => shells.find((shell) => shell.id === String(id))

const link = ws.link('*/api/v1/fleet/shells/:shellId/terminal')
const socket = link.addEventListener('connection', ({ client, params }) => {
  const shell = of(params.shellId)
  const refusal = !shell ? 'unknown-shell' : shell.state === 'ended' || shell.state === 'expired' ? 'shell-ended' : shellRefusal(shell.machine_id)
  if (!shell || refusal) {
    client.send(closed(refusal ?? 'closed'))
    client.close(1000, refusal)
    return
  }
  terminals.set(client, shell.id)
  client.addEventListener('close', () => terminals.delete(client))
  client.send(JSON.stringify({ type: 'state', state: 'connecting' }))
  change(shell.id, { state: 'running', started_at: new Date().toISOString(), seen_at: new Date().toISOString() })
  client.send(JSON.stringify({ type: 'state', state: 'open' }))
  client.addEventListener('message', (event) => {
    if (typeof event.data === 'string') return
    const data = event.data as unknown
    const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data as ArrayBuffer)
    const keys = new TextDecoder().decode(bytes)
    typed.push(keys)
    client.send(Uint8Array.from(new TextEncoder().encode(echoed(keys))))
  })
})

export const handlers = [
  socket,
  http.post('/api/v1/fleet/machines/:machineId/shells', async ({ params, request }) => {
    const machineId = String(params.machineId)
    const body = (await request.json()) as { dir?: string; command?: string; record_input?: boolean }
    asks.push({ machineId, body })
    const refusal = shellRefusal(machineId)
    if (refusal === 'unknown-machine') return problem(404, 'no fleet machine has that id', refusal)
    if (refusal === 'tmux-off') return problem(409, 'the setting fleet_tmux_shell is off', refusal)
    if (refusal) return problem(403, 'your token did not register that machine', refusal)
    return HttpResponse.json(
      addShell({
        machine_id: machineId,
        state: 'opened',
        record_input: body.record_input ?? false,
        dir: body.dir ?? null,
        command: body.command ?? null,
        opened_at: new Date().toISOString(),
        started_at: null,
        seen_at: null,
        ended_at: null,
        end_reason: null,
        exit_code: null,
        bytes: 0,
      }),
    )
  }),
  http.get('/api/v1/fleet/shells', ({ request }) => {
    const query = new URL(request.url).searchParams
    const limit = Number(query.get('limit') ?? 50)
    const asked = query.get('archived')
    const listed = shells.filter((shell) => asked === null || !!shell.archived_at === (asked === 'true'))
    const from = query.get('before') ? listed.findIndex((shell) => shell.id === query.get('before')) + 1 : 0
    const archived = shells.filter((shell) => shell.archived_at).length
    return HttpResponse.json({ shells: listed.slice(from, from + limit), more: listed.length > from + limit, counts: { open: shells.length - archived, archived } })
  }),
  http.get('/api/v1/fleet/shells/:shellId', ({ params }) => {
    const shell = of(params.shellId)
    return shell ? HttpResponse.json(shell) : unknown()
  }),
  http.get('/api/v1/fleet/shells/:shellId/recording', ({ params }) => {
    const shell = of(params.shellId)
    return shell ? new HttpResponse(casts.get(shell.id), { headers: { 'Content-Type': 'application/x-asciicast' } }) : unknown()
  }),
  http.post('/api/v1/fleet/shells/:shellId/stop', ({ params }) => {
    const shell = of(params.shellId)
    if (!shell) return unknown()
    change(shell.id, { stop_asked_at: shell.stop_asked_at ?? new Date().toISOString() })
    return HttpResponse.json(of(shell.id))
  }),
  http.put('/api/v1/fleet/shells/:shellId/archived', async ({ params, request }) => {
    const shell = of(params.shellId)
    if (!shell) return unknown()
    const { archived } = (await request.json()) as { archived: boolean }
    if (archived && shell.state !== 'ended' && shell.state !== 'expired') return problem(409, 'that shell still runs: stop it first', 'shell-running')
    change(shell.id, { archived_at: archived ? (shell.archived_at ?? new Date().toISOString()) : null })
    return HttpResponse.json(of(shell.id))
  }),
  http.delete('/api/v1/fleet/shells/:shellId', ({ params }) => {
    const shell = of(params.shellId)
    if (!shell) return unknown()
    if (shell.state !== 'ended' && shell.state !== 'expired') return problem(409, 'that shell still runs: stop it first', 'shell-running')
    shells = shells.filter((each) => each.id !== shell.id)
    return HttpResponse.json({ deleted: shell.id })
  }),
]
