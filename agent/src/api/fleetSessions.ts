import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #9454, #11773: the assistant's actions on the fleet. Go core serves the routes
// (`tools/go/core/internal/fleet/assistant_actions.go`, area `fleet-logins`), so
// `pnpm gen:api`, which exports Python's OpenAPI only, has no types for them. These types are
// written by hand from the routes' JSON (tools/go/core/README.md, "The assistant's actions").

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

export interface FleetSessionRow {
  session_id: string
  name: string | null
  machine_id: string
  hostname: string
  cwd: string | null
  git_branch: string | null
  status: string | null
  in_tmux: boolean
  last_seen: string
  uploads: unknown
}

export interface FleetAction {
  action_id: string
  tool: string
  /** The approval's state, then running, done or unknown. */
  state: string
  expires_at: string | null
  /** What the action answered, as it stands now (core `assistantAction.follow`). */
  result: Record<string, unknown> | null
}

/** What an action takes beside its tool and its asker (core `actionInput`). */
export interface ActionInput {
  machine_id?: string
  session_id?: string
  shell_id?: string
  dir?: string
  text?: string
  stop_work?: boolean
  archived?: boolean
  all?: boolean
  desktop_id?: string
  keys?: string
  x?: number
  y?: number
  button?: string
  clicks?: number
}

/** A remote desktop as an approved look shows it (core `desktop_actions.go` `seenDesktop`). */
export interface FleetDesktop {
  id: string
  protocol: string
  /** The host and the port it is at. */
  at: string
  width: number
  height: number
}

export type ActionBody = ActionInput & { tool: string; asked_by: { kind: string; id: string; label: string } }

interface Json<T> {
  headers: Record<string, unknown>
  content: { 'application/json': T }
}

interface FleetPaths {
  '/api/v1/internal/crud/agent/fleet/machines': {
    get: { responses: { 200: Json<FleetMachines>; default: Json<unknown> } }
  }
  '/api/v1/internal/crud/agent/fleet/sessions': {
    get: {
      parameters: { query: { machine_id?: string; limit?: number } }
      responses: { 200: Json<{ sessions: FleetSessionRow[]; more: boolean }>; default: Json<unknown> }
    }
  }
  '/api/v1/internal/crud/agent/fleet/shells': {
    get: {
      parameters: { query: { asked_by_kind: string; asked_by_id: string; machine_id?: string; limit?: number } }
      responses: { 200: Json<{ shells: Record<string, unknown>[] }>; default: Json<unknown> }
    }
  }
  '/api/v1/internal/crud/agent/fleet/actions': {
    post: { requestBody: { content: { 'application/json': ActionBody } }; responses: { 200: Json<FleetAction>; default: Json<unknown> } }
  }
  '/api/v1/internal/crud/agent/fleet/actions/{id}': {
    get: {
      parameters: { path: { id: string }; query: { asked_by_kind: string; asked_by_id: string; unredacted?: true; no_output?: true } }
      responses: { 200: Json<FleetAction>; default: Json<unknown> }
    }
  }
  '/api/v1/internal/crud/agent/fleet/actions/{id}/picture': {
    get: {
      parameters: { path: { id: string }; query: { asked_by_kind: string; asked_by_id: string; desktop_id?: string } }
      /** `jpeg` is base64. */
      responses: { 200: Json<{ desktop: FleetDesktop; until: string; jpeg: string }>; default: Json<unknown> }
    }
  }
  '/api/v1/internal/crud/agent/fleet/actions/{id}/confirm': {
    post: {
      parameters: { path: { id: string } }
      requestBody: { content: { 'application/json': ActionBody } }
      responses: { 200: Json<FleetAction>; default: Json<unknown> }
    }
  }
}

export const fleetClient = (backend: BackendClient): Client<FleetPaths> => backend as unknown as Client<FleetPaths>
