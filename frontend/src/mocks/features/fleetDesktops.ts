import { HttpResponse, http, ws } from 'msw'
import type { DesktopConnection, DesktopFrame, DesktopInput, DesktopOpening, OpenDesktop, SaveAs } from '../../api/fleetDesktops'
import { BUILDER, LAPTOP } from './fleet'
import { mockSettings } from '../handlers'

/**
 * #11898 — core's remote desktops (`tools/go/core/internal/fleet/desktops.go`), the setting
 * `fleet_desktops` off at first as core's is. Both fleet machines are connections with nothing saved.
 * An open works with any password but `wrong` (`login-failed`), and `newCertificate(host)` has the next
 * one refused `certificate-changed` until it carries `NEW_CERTIFICATE`. The picture is one still
 * image that says where it is. `desktopInputs()` are the messages an open desktop got, `desktopOpens()`
 * the opens; `endDesktop(id, reason)` ends one as the service does, and `dropDesktopSockets()` breaks the
 * sockets with no word. A text with an emoji is `text-refused`.
 */

export const NEW_CERTIFICATE = 'cd'.repeat(32)
const CERTIFICATE = 'ab'.repeat(32)

let saved: DesktopConnection[] = []
let desktops: OpenDesktop[] = []
let inputs: DesktopInput[] = []
let opens: DesktopOpening[] = []
let renewed = new Set<string>()
let available = true
let seq = 0
const sockets = new Map<{ send: (data: string) => void; close: (code?: number, reason?: string) => void }, string>()

export function reset() {
  saved = []
  desktops = []
  inputs = []
  opens = []
  renewed = new Set()
  available = true
  seq = 0
  sockets.clear()
}

export const desktopInputs = (): readonly DesktopInput[] => inputs
export const desktopOpens = (): readonly DesktopOpening[] => opens
export const desktopsNow = (): readonly OpenDesktop[] => desktops
export const newCertificate = (host: string) => void renewed.add(host)
export const noDesktopService = () => void (available = false)

const nextId = () => `5d000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`

export function addConnection(over: Partial<DesktopConnection> = {}): DesktopConnection {
  const id = nextId()
  const added: DesktopConnection = { id, machine_id: null, name: `Computer ${seq}`, protocol: 'rdp', host: '192.0.2.10', port: 3389, username: '', domain: '', certificate: '', uses: 0, last_used_at: null, ...over }
  saved = [...saved, added]
  return added
}

export function addDesktop(over: Partial<OpenDesktop> = {}): OpenDesktop {
  const added: OpenDesktop = { id: `0-desktop${++seq}`, protocol: 'rdp', host: '192.0.2.10', port: 3389, width: 1280, height: 720, quality: 'balanced', certificate: CERTIFICATE, opened_at: new Date().toISOString(), viewers: 0, ...over }
  desktops = [...desktops, added]
  return added
}

const say = (id: string, frame: DesktopFrame) => {
  for (const [client, of] of sockets) if (of === id) client.send(JSON.stringify(frame))
}

export function endDesktop(id: string, reason: string) {
  desktops = desktops.filter((each) => each.id !== id)
  say(id, { type: 'state', state: 'ended', reason })
  for (const [client, of] of sockets) {
    if (of !== id) continue
    client.close(1000, reason)
    sockets.delete(client)
  }
}

export function dropDesktopSockets() {
  for (const client of sockets.keys()) client.close(1011)
  sockets.clear()
}

const machines = [LAPTOP, BUILDER]
const connections = (): DesktopConnection[] =>
  [
    ...saved,
    ...machines
      .filter((machine) => !saved.some((each) => each.machine_id === machine.id))
      .map((machine): DesktopConnection => ({ id: null, machine_id: machine.id, name: machine.hostname, protocol: 'rdp', host: machine.hostname, port: 3389, username: '', domain: '', certificate: '', uses: 0, last_used_at: null })),
  ].sort((a, b) => (b.last_used_at ?? '').localeCompare(a.last_used_at ?? '') || a.name.localeCompare(b.name))

const problem = (status: number, reason: string, more: Record<string, unknown> = {}) =>
  HttpResponse.json({ status, detail: `the desktop did not open: ${reason}`, reason, ...more }, { status, headers: { 'Content-Type': 'application/problem+json' } })
const on = () => mockSettings().fleet_desktops === true
const taken = (name: string, but?: string | null) => saved.some((each) => !each.machine_id && each.id !== but && each.name.toLowerCase() === name.toLowerCase())

function keep(as: SaveAs, place: Partial<DesktopConnection>): DesktopConnection {
  const known = 'id' in as ? saved.find((each) => each.id === as.id) : 'machine_id' in as ? saved.find((each) => each.machine_id === as.machine_id) : undefined
  if (known) {
    const next = { ...known, ...place }
    saved = saved.map((each) => (each.id === known.id ? next : each))
    return next
  }
  const machine = 'machine_id' in as ? machines.find((each) => each.id === as.machine_id) : undefined
  return addConnection({ machine_id: machine?.id ?? null, name: 'name' in as ? as.name : machine?.hostname, ...place })
}

const picture = (id: string) => {
  const desktop = desktops.find((each) => each.id === id)
  if (!desktop) return problem(404, 'unknown-desktop')
  const { width, height, host } = desktop
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#1f4e79"/><rect y="${height - 40}" width="100%" height="40" fill="#0b2239"/><rect x="120" y="90" width="${width / 2}" height="${height / 2}" fill="#f4f4f4"/><text x="140" y="130" font-family="sans-serif" font-size="24">${host}</text></svg>`
  return new HttpResponse(svg, { headers: { 'Content-Type': 'image/svg+xml' } })
}

const link = ws.link('*/api/v1/fleet/desktops/:id/input')
const socket = link.addEventListener('connection', ({ client, params }) => {
  const id = String(params.id)
  const desktop = desktops.find((each) => each.id === id)
  const refusal = !on() ? 'desktops-off' : desktop ? undefined : 'unknown-desktop'
  if (!desktop || refusal) {
    client.send(JSON.stringify({ type: 'state', state: 'ended', reason: refusal }))
    client.close(1000, refusal)
    return
  }
  sockets.set(client, id)
  client.addEventListener('close', () => sockets.delete(client))
  client.send(JSON.stringify({ type: 'state', state: 'open', width: desktop.width, height: desktop.height }))
  client.addEventListener('message', (event) => {
    const input = JSON.parse(String(event.data)) as DesktopInput
    inputs.push(input)
    const missing = input.type === 'text' ? (input.text.match(/\p{Extended_Pictographic}/gu) ?? []).length : 0
    if (missing > 0) client.send(JSON.stringify({ type: 'text-refused', missing }))
  })
})

export const handlers = [
  socket,
  http.get('/api/v1/fleet/desktops', () => HttpResponse.json({ enabled: on(), available, complete: true, connections: connections(), desktops: on() ? desktops : [] })),
  http.post('/api/v1/fleet/desktops', async ({ request }) => {
    const ask = (await request.json()) as DesktopOpening
    if (!on()) return problem(409, 'desktops-off')
    if (ask.save && 'name' in ask.save && taken(ask.save.name)) return problem(409, 'connection-name')
    opens.push(ask)
    if (ask.password === 'wrong') return problem(502, 'login-failed')
    if (renewed.has(ask.host) && ask.certificate !== NEW_CERTIFICATE) return problem(502, 'certificate-changed', { certificate: NEW_CERTIFICATE })
    const { protocol, host, port, username, domain, width, height } = ask
    const desktop = addDesktop({ protocol, host, port, width, height, certificate: ask.certificate ?? CERTIFICATE })
    const connection = ask.save ? keep(ask.save, { protocol, host, port, username, domain, certificate: desktop.certificate, uses: 1, last_used_at: new Date().toISOString() }) : null
    return HttpResponse.json({ desktop, connection })
  }),
  http.post('/api/v1/fleet/desktops/connections', async ({ request }) => {
    const { machine_id, ...text } = (await request.json()) as DesktopConnection
    if (!machine_id && taken(text.name)) return problem(409, 'connection-name')
    return HttpResponse.json(keep(machine_id ? { machine_id } : { name: text.name }, text))
  }),
  http.put('/api/v1/fleet/desktops/connections/:id', async ({ params, request }) => {
    const id = String(params.id)
    const text = (await request.json()) as DesktopConnection
    const known = saved.find((each) => each.id === id)
    if (!known) return problem(404, 'unknown-connection')
    if (!known.machine_id && taken(text.name, id)) return problem(409, 'connection-name')
    return HttpResponse.json(keep({ id }, text))
  }),
  http.delete('/api/v1/fleet/desktops/connections/:id', ({ params }) => {
    const id = String(params.id)
    if (!saved.some((each) => each.id === id)) return problem(404, 'unknown-connection')
    saved = saved.filter((each) => each.id !== id)
    return HttpResponse.json({ deleted: id })
  }),
  http.delete('/api/v1/fleet/desktops/:id', ({ params }) => {
    const id = String(params.id)
    if (!desktops.some((each) => each.id === id)) return problem(404, 'unknown-desktop')
    endDesktop(id, 'closed')
    return HttpResponse.json({ closed: id })
  }),
  http.get('/api/v1/fleet/desktops/:id/picture', ({ params }) => picture(String(params.id))),
  http.get('/api/v1/fleet/desktops/:id/still', ({ params }) => picture(String(params.id))),
]
