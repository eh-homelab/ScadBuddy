import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #9454: the assistant's start of a Claude Code session on a fleet machine. Go core serves the
// routes (`tools/go/core/internal/fleet/assistant_start.go`, area `fleet-logins`), so
// `pnpm gen:api`, which exports Python's OpenAPI only, has no types for them. These types are
// written by hand from the routes' JSON (tools/go/core/README.md, "The assistant's start").

export interface FleetMachine {
  machine_id: string
  hostname: string
  os: string
  last_seen: string
  live: boolean
  dirs: string[]
}

export interface FleetMachines {
  /** Whether the setting `fleet_tmux_spawn` is on. */
  spawn: boolean
  machines: FleetMachine[]
}

export interface FleetCommand {
  id: string
  machine_id: string
  hostname?: string
  dir: string | null
  tmux_session: string | null
  state: string
  reason: string | null
}

export interface FleetStart {
  start_id: string
  state: string
  expires_at: string | null
  command: FleetCommand | null
  session_id: string | null
}

export interface StartBody {
  machine_id: string
  dir: string
  prompt?: string
  asked_by: { kind: string; id: string; label: string }
}

interface Json<T> {
  headers: Record<string, unknown>
  content: { 'application/json': T }
}

interface FleetPaths {
  '/api/v1/internal/crud/agent/fleet/machines': {
    get: { responses: { 200: Json<FleetMachines>; default: Json<unknown> } }
  }
  '/api/v1/internal/crud/agent/fleet/session-starts': {
    post: { requestBody: { content: { 'application/json': StartBody } }; responses: { 200: Json<FleetStart>; default: Json<unknown> } }
  }
  '/api/v1/internal/crud/agent/fleet/session-starts/{id}': {
    get: {
      parameters: { path: { id: string }; query: { asked_by_kind: string; asked_by_id: string } }
      responses: { 200: Json<FleetStart>; default: Json<unknown> }
    }
  }
  '/api/v1/internal/crud/agent/fleet/session-starts/{id}/confirm': {
    post: {
      parameters: { path: { id: string } }
      requestBody: { content: { 'application/json': StartBody } }
      responses: { 200: Json<FleetStart>; default: Json<unknown> }
    }
  }
}

export const fleetClient = (backend: BackendClient): Client<FleetPaths> => backend as unknown as Client<FleetPaths>
