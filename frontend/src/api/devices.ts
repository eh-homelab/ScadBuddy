import { ApiError, request, requestRaw } from './client'
import { postTagRead } from './filament'
import type { CodeScan } from './scan'

/**
 * #7905 — the devices routes (plan `docs/superpowers/plans/2026-11-27-devices.md` Tasks 2 to 6).
 * Go core serves them (`tools/go/core/internal/devices`). `pnpm gen:api` exports Python's
 * OpenAPI spec, and Python serves no `/devices` route, so `schema.d.ts` has no types for them:
 * the types below stay hand-written. They follow core's JSON on main: `list.go` `Listed`,
 * `pair.go` (`{code_url, expires_at}`), `calls.go` `Call`, `Event` and `View`, and `reads.go`
 * `doneResult`. The two decoders that take a device read do have generated types:
 * `POST /filament/tags/reads` is in the spec (`TagReadIn.read_id`, `TagReadResult`), and
 * `POST /scan/codes` uses `api/scan.ts`'s `CodeScan`.
 */

/** The four methods a device can announce (spec §Capabilities). */
export type DeviceMethod = 'nfc.read' | 'nfc.write' | 'code.scan' | 'camera.capture'

/** A paired device, as `GET /devices` lists it. */
export interface Device {
  id: string
  name: string
  model: string
  app_version: string
  capabilities: DeviceMethod[]
  created_at: string
  last_seen_at: string | null
  /** `last_seen_at` is under 75 s old and the device is not revoked. */
  online: boolean
  /**
   * #8574 — online, and its last foreground heartbeat is under 75 s old: a call goes only to a
   * device in front. Online but not in front, the app listens behind and gets no call (409).
   */
  in_front: boolean
  /**
   * #8772 — whether a call would go through now: core's call route decides it by the same rule
   * (`Store.callable`), so a call to a device whose `callable` is false is 409 `offline`. Call
   * only a device whose `callable` is true; `online` alone says only that the socket is up.
   */
  callable: boolean
  /** The token's idle expiry: each device request moves it to now + 1 hour. */
  expires_at: string | null
  /** The pairing ends here, whatever its use. */
  hard_cap_at: string | null
  /** #8574 — whether the phone may read and answer its owner's flow questions. */
  tasks_enabled: boolean
  /** #8574 — the task places it follows; empty is every place. */
  places: string[]
}

/** #8574 — `PATCH /devices/{id}`: a field left out stays. */
export interface DevicePatch {
  tasks_enabled?: boolean
  places?: string[]
}

export interface Pairing {
  /** `https://<request host>/api/v1/devices/pairings/<code>/claim`, the device's claim. */
  code_url: string
  expires_at: string
}

/**
 * How a call ended; `null` while it is open. A deadline ends it `timeout` (device online),
 * `offline` (device gone) or `denied` (never sent: its approval did not come); a revoke ends it
 * `offline`; its caller's cancel (`cancelCall`) ends it `cancelled`.
 */
export type CallOutcome = 'done' | 'error' | 'offline' | 'timeout' | 'denied' | 'cancelled'

export interface DeviceCallRow {
  id: string
  device_id: string
  method: DeviceMethod
  args: Record<string, unknown>
  caller_kind: 'person' | 'assistant' | 'flow'
  outcome: CallOutcome | null
  created_at: string
  deadline: string
  sent_at: string | null
  ended_at: string | null
  pending_action_id: string | null
}

/**
 * A call's `result`: for a read, the stored read's id, and for `nfc.read` the tag's UID and
 * whether every block was read; for a call core ended, `error` (`offline`, `approval_<why>`).
 */
export interface CallResult {
  read_id?: string
  uid?: string
  complete?: boolean
  error?: string
}

/** One event of a call, from the event stream: kind `device.<kind>`, its fields in `data`. */
export interface CallEvent {
  id: string
  kind: string
  at?: string
  data: Record<string, unknown>
}

export interface CallView {
  call: DeviceCallRow
  /** The call's events so far, in log order; the realtime socket carries the new ones. */
  events: CallEvent[]
  result: CallResult | null
}

/** The bus event kinds that end a call. */
export const ENDING_KINDS = new Set(['device.call_done', 'device.call_failed'])

/** The realtime topic of one call's events. */
export const callTopic = (callId: string) => `device:call:${callId}`

/**
 * The pairing URL on the host the person is on (`window.location`): the app then pairs with
 * the address this page has, the SSO host away from home or the LAN host at home. Core
 * builds it from the request's host, which a dev proxy can change.
 */
export function onThisHost(codeUrl: string): string {
  try {
    const url = new URL(codeUrl, window.location.origin)
    return new URL(`${url.pathname}${url.search}`, window.location.origin).toString()
  } catch {
    return codeUrl
  }
}

/** The `scadbuddy://pair` link the app opens. */
export const pairLink = (codeUrl: string) => `scadbuddy://pair?url=${encodeURIComponent(codeUrl)}`

const seg = encodeURIComponent

export const listDevices = () => request<{ devices: Device[] }>('/devices')

export const createPairing = () => request<Pairing>('/devices/pairings', { method: 'POST' })

export const revokeDevice = (id: string) => request<void>(`/devices/${seg(id)}`, { method: 'DELETE' })

export const patchDevice = (id: string, patch: DevicePatch) =>
  request<Device>(`/devices/${seg(id)}`, { method: 'PATCH', body: JSON.stringify(patch) })

/** The device is not online: no pod holds its socket (409). */
export class DeviceOfflineError extends Error {
  constructor() {
    super('The device is offline. Open the ScadBuddy app on it, then try again.')
    this.name = 'DeviceOfflineError'
  }
}

/** Starts a call. A 409 is the device offline. */
export async function startCall(deviceId: string, method: DeviceMethod, args: Record<string, unknown> = {}, timeoutS = 60) {
  try {
    return await request<{ call_id: string }>(`/devices/${seg(deviceId)}/calls`, {
      method: 'POST',
      body: JSON.stringify({ method, args, timeout_s: timeoutS }),
    })
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) throw new DeviceOfflineError()
    throw error
  }
}

export const getCall = (callId: string) => request<CallView>(`/devices/calls/${seg(callId)}`)

/**
 * #9097 — ends the caller's open call (`calls.go` `cancel`): the phone closes its call screen.
 * A call that has ended answers as it is.
 */
export const cancelCall = (callId: string) => request<CallView>(`/devices/calls/${seg(callId)}/cancel`, { method: 'POST' })

/** Task 6: the tag decoder takes a device read in place of inline records. */
export const tagReadFromDevice = (readId: string) => postTagRead({ read_id: readId })

/** The file extension of each photo type core keeps (`uploads?kind=scan_image`: JPEG, PNG or WebP). */
const PHOTO_EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }

/**
 * #8996 — a `camera.capture` read's photo as a file to upload like a picked one
 * (`GET /devices/reads/{id}/blob`), named from its media type and the time it was read. Its type is
 * the answer's, never guessed.
 */
export async function photoOfRead(readId: string, at = new Date()): Promise<File> {
  const response = await requestRaw(`/devices/reads/${seg(readId)}/blob`)
  const blob = await response.blob()
  const type = blob.type.split(';')[0]!.trim().toLowerCase()
  const stamp = at.toISOString().slice(0, 19).replace(/[:T]/g, '-')
  // A type outside PHOTO_EXTENSIONS keeps its own name and type, so the upload's check refuses it.
  const extension = PHOTO_EXTENSIONS[type] ?? (type.split('/')[1] || 'bin')
  return new File([blob], `phone-photo-${stamp}.${extension}`, { type })
}

/** Task 6: the code decoder (#8155) takes a device read in place of a blob key. */
export const codeScanFromDevice = (readId: string) =>
  request<CodeScan>('/scan/codes', {
    method: 'POST',
    body: JSON.stringify({ read_id: readId, source: 'app', location: null }),
  })
