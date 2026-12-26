/**
 * #11899 — remote desktops: core's `/api/v1/fleet/desktops` (`tools/go/core/internal/fleet/desktops.go`,
 * `desktop_connections.go`). Python does not serve it, so it is not in `schema.d.ts`. Only a person
 * signed in themselves may call it, and each sees only their own. A password goes in an open's body
 * only: in no address, saved connection or browser storage (`pages/FleetDesktopsPage.test.tsx`, core's
 * `TestNoPasswordIsKept`).
 */
import { ApiError, request } from './client'

export type DesktopProtocol = 'rdp' | 'vnc'
export type DesktopQuality = 'sharp' | 'balanced' | 'light'

export const DEFAULT_PORTS: Record<DesktopProtocol, number> = { rdp: 3389, vnc: 5900 }
/** Core's `connectionNameMax`, in characters. */
export const CONNECTION_NAME_MAX = 80
/** The desktop service's `TextMax`: the most characters of one typed or pasted text. */
export const DESKTOP_TEXT_MAX = 20_000

/** Where a desktop is and who signs in there. */
export interface DesktopPlace {
  protocol: DesktopProtocol
  host: string
  port: number
  username: string
  domain: string
}

/** A saved connection. A fleet machine that the person changed nothing of has a `machine_id` and no `id`. */
export interface DesktopConnection extends DesktopPlace {
  id: string | null
  machine_id: string | null
  name: string
  certificate: string
  uses: number
  last_used_at: string | null
}

export interface OpenDesktop {
  id: string
  protocol: DesktopProtocol
  host: string
  port: number
  width: number
  height: number
  quality: DesktopQuality
  certificate: string
  opened_at: string
  viewers: number
}

export interface FleetDesktops {
  /** Whether the setting `fleet_desktops` is on. */
  enabled: boolean
  /** Whether core has a desktop service. */
  available: boolean
  /** Whether every pod of the service answered, so `desktops` has each open one. */
  complete: boolean
  /** The last used first, then by name. */
  connections: DesktopConnection[]
  desktops: OpenDesktop[]
}

/** Which connection an open keeps: a saved one, a fleet machine's, or a new one by its name. */
export type SaveAs = { id: string } | { machine_id: string } | { name: string }

export interface DesktopOpening extends DesktopPlace {
  password: string
  /** A certificate the person accepted, after a `certificate-changed`. */
  certificate?: string
  width: number
  height: number
  quality?: DesktopQuality
  save?: SaveAs
}

const ROOT = '/fleet/desktops'
const one = (id: string) => `${ROOT}/${encodeURIComponent(id)}`

export function readDesktops(signal?: AbortSignal): Promise<FleetDesktops> {
  return request(ROOT, { signal })
}

export function openDesktop(opening: DesktopOpening): Promise<{ desktop: OpenDesktop; connection: DesktopConnection | null }> {
  return request(ROOT, { method: 'POST', body: JSON.stringify(opening) })
}

export function closeDesktop(id: string): Promise<{ closed: string }> {
  return request(one(id), { method: 'DELETE' })
}

/** Saves what the person wrote: over a saved connection, over a machine's own, or as a new one. */
export function saveConnection(known: Pick<DesktopConnection, 'id' | 'machine_id'> | undefined, name: string, place: DesktopPlace): Promise<DesktopConnection> {
  if (known?.id) return request(`${ROOT}/connections/${encodeURIComponent(known.id)}`, { method: 'PUT', body: JSON.stringify({ name, ...place }) })
  return request(`${ROOT}/connections`, { method: 'POST', body: JSON.stringify({ name, ...place, ...(known?.machine_id ? { machine_id: known.machine_id } : {}) }) })
}

export function deleteConnection(id: string): Promise<{ deleted: string }> {
  return request(`${ROOT}/connections/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** The picture's address, for an `<img>`. `again` makes each one new, so no ended stream is used again. */
export const pictureURL = (id: string, again: number): string => `/api/v1${one(id)}/picture?again=${again}`

/** The input socket's address, on the page's own origin. */
export function inputURL(id: string): string {
  const url = new URL(`/api/v1${one(id)}/input`, window.location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.toString()
}

/** The page's messages to the desktop. `buttons` are VNC's: 1 left, 2 middle, 4 right. */
export type DesktopInput =
  | { type: 'pointer'; x: number; y: number; buttons: number }
  | { type: 'wheel'; x: number; y: number; dx: number; dy: number }
  | { type: 'key'; key: string; down: boolean }
  | { type: 'text'; text: string }
  | { type: 'release' }
  | { type: 'quality'; quality: DesktopQuality }

/** The desktop's messages to the page. */
export type DesktopFrame =
  | { type: 'state'; state: 'open'; width: number; height: number }
  | { type: 'state'; state: 'ended'; reason: string }
  | { type: 'text-refused'; missing: number }

/** The reason core gave for a refusal, or undefined for any other failure. */
export function reasonOf(cause: unknown): string | undefined {
  const reason = cause instanceof ApiError ? (cause.problem as unknown as Record<string, unknown>).reason : undefined
  return typeof reason === 'string' ? reason : undefined
}

/** The certificate the machine has now, from a refusal `certificate-changed`. */
export function changedCertificate(cause: unknown): string | undefined {
  if (reasonOf(cause) !== 'certificate-changed') return undefined
  const found = ((cause as ApiError).problem as unknown as Record<string, unknown>).certificate
  return typeof found === 'string' && found !== '' ? found : undefined
}
