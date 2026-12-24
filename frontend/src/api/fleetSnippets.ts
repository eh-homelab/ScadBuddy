/**
 * #11495 — a person's saved commands for the shells of the fleet's machines: core's
 * `/api/v1/fleet/snippets` (`tools/go/core/internal/fleet/snippets.go`). Python does not serve it,
 * so it is not in `schema.d.ts`. Only a person signed in themselves may call it, and each sees only
 * their own.
 */
import { request } from './client'

/** Core's `snippetNameMax` and `snippetNoteMax`, in characters. */
export const SNIPPET_NAME_MAX = 80
export const SNIPPET_NOTE_MAX = 500

/** What a person writes. */
export interface SnippetText {
  name: string
  note: string
  command: string
  /** Whether a pick runs it at once; false only fills it in. */
  run_now: boolean
}

export interface FleetSnippet extends SnippetText {
  id: string
  uses: number
  last_used_at: string | null
  created_at: string
  updated_at: string
}

const one = (id: string) => `/fleet/snippets/${encodeURIComponent(id)}`

/** The person's snippets, the most used first. */
export async function readSnippets(signal?: AbortSignal): Promise<FleetSnippet[]> {
  return (await request<{ snippets: FleetSnippet[] }>('/fleet/snippets', { signal })).snippets
}

export function createSnippet(text: SnippetText): Promise<FleetSnippet> {
  return request('/fleet/snippets', { method: 'POST', body: JSON.stringify(text) })
}

export function updateSnippet(id: string, text: SnippetText): Promise<FleetSnippet> {
  return request(one(id), { method: 'PUT', body: JSON.stringify(text) })
}

export function deleteSnippet(id: string): Promise<{ deleted: string }> {
  return request(one(id), { method: 'DELETE' })
}

/** Counts a pick: whether it ran at once or was only filled in. */
export function usedSnippet(id: string, ran: boolean): Promise<FleetSnippet> {
  return request(`${one(id)}/used`, { method: 'POST', body: JSON.stringify({ ran }) })
}
