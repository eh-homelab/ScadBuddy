import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #8244: the device routes. Go core serves them (`tools/go/core/internal/devices`), so
// `pnpm gen:api`, which exports Python's OpenAPI only, has no types for them. These types are
// written by hand from the routes' JSON (tools/go/core/README.md, "devices"), as
// `unknownTrays.ts` does for its routes.

export interface Device {
  id: string
  name: string
  model: string
  app_version: string
  capabilities: string[]
  created_at: string
  last_seen_at: string | null
  /** A request in the last 75 s: the socket is up, the app in front or behind. */
  online: boolean
  /** The app's last heartbeat said it is in front. */
  in_front?: boolean
  /** #8772: whether a call would go through now (core's call rule); false is 409 `offline`. */
  callable: boolean
  expires_at: string | null
  hard_cap_at: string | null
  /** Fields #8624 adds; device_list passes every field through as core answers it. */
  front_at?: string | null
  tasks_enabled?: boolean
  places?: string[]
}

export interface DeviceCall {
  id: string
  device_id: string
  method: string
  args: Record<string, unknown>
  caller_kind: string
  outcome: string | null
  created_at: string
  deadline: string
  sent_at: string | null
  ended_at: string | null
  pending_action_id: string | null
}

export interface DeviceEvent {
  id: string
  kind: string
  at: string
  data: Record<string, unknown>
}

/** `GET /api/v1/devices/calls/{id}`, and a `?wait=true` call's 200. */
export interface DeviceCallView {
  call: DeviceCall
  events: DeviceEvent[]
  result: Record<string, unknown> | null
}

/** A call's 202: `pending_action_id` only for an assistant's or a flow's `nfc.write`. */
export interface DeviceCallStarted {
  call_id: string
  pending_action_id?: string
}

/** `GET /api/v1/devices/reads/{id}`: a read's pointer to its blob, never its bytes. */
export interface DeviceRead {
  id: string
  device_id: string
  call_id: string
  at: string
  kind: string
  uid: string | null
  tech: string | null
  blob_key: string
  media_type: string
  complete: boolean
  missing_blocks: number[] | null
}

/**
 * A device read's `tag_dump` blob (core `devices.checkDump`; the app's `DeviceProtocol.Dump`):
 * the UID, the tag's tech, its data blocks (no key trailer) and its NDEF records, in the shape
 * `POST /api/v1/filament/tags/reads` takes them.
 */
export interface DeviceTagDump {
  uid: string
  tech: string
  blocks: { index: number; data_hex: string }[]
  records: Record<string, unknown>[]
}

/** Core's problem body: `reason` names the refusal (httpx.WithReason). */
export type DeviceProblem = { reason?: string; detail?: string; title?: string; call_id?: string }

type Json<T> = { headers: Record<string, unknown>; content: { 'application/json': T } }
type Problem = { headers: Record<string, unknown>; content: { 'application/problem+json': DeviceProblem } }

export interface DevicePaths {
  '/api/v1/devices': {
    get: {
      parameters: { query: { on_behalf_of: string }; header?: never; path?: never; cookie?: never }
      requestBody?: never
      responses: { 200: Json<{ devices: Device[] }>; default: Problem }
    }
  }
  '/api/v1/devices/{id}/calls': {
    post: {
      parameters: { query?: { wait?: boolean }; header?: never; path: { id: string }; cookie?: never }
      requestBody: {
        content: {
          'application/json': { method: string; args?: Record<string, unknown>; timeout_s?: number; on_behalf_of: string }
        }
      }
      responses: { 200: Json<DeviceCallView>; 202: Json<DeviceCallStarted>; default: Problem }
    }
  }
  '/api/v1/devices/calls/{id}': {
    get: {
      parameters: { query: { on_behalf_of: string }; header?: never; path: { id: string }; cookie?: never }
      requestBody?: never
      responses: { 200: Json<DeviceCallView>; default: Problem }
    }
  }
  '/api/v1/devices/calls/{id}/confirm': {
    post: {
      parameters: { query?: never; header?: never; path: { id: string }; cookie?: never }
      requestBody: { content: { 'application/json': { on_behalf_of: string } } }
      responses: { 202: Json<{ call_id: string }>; default: Problem }
    }
  }
  '/api/v1/devices/reads/{id}/blob': {
    get: {
      parameters: { query: { on_behalf_of: string }; header?: never; path: { id: string }; cookie?: never }
      requestBody?: never
      responses: { 200: Json<DeviceTagDump>; default: Problem }
    }
  }
  '/api/v1/devices/reads/{id}': {
    get: {
      parameters: { query: { on_behalf_of: string }; header?: never; path: { id: string }; cookie?: never }
      requestBody?: never
      responses: { 200: Json<DeviceRead>; default: Problem }
    }
  }
}

/**
 * The backend client typed for these routes. It is the same client: same base URL, headers,
 * credential and fetch (`authored` wraps its methods, so a wrapped client keeps its headers).
 */
export const deviceClient = (backend: BackendClient): Client<DevicePaths> => backend as unknown as Client<DevicePaths>
