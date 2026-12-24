import { HttpResponse, http } from 'msw'
import type { FleetSnippet, SnippetText } from '../../api/fleetSnippets'

/**
 * #11495 — core's snippets (`tools/go/core/internal/fleet/snippets.go`), the person's own, the most
 * used first. None at start; `addSnippet(over)` saves one. A name taken is 409 `snippet-name`.
 * `snippetUses()` are the picks the page counted.
 */

let snippets: FleetSnippet[] = []
let uses: { id: string; ran: boolean }[] = []
let seq = 0

export function reset() {
  snippets = []
  uses = []
  seq = 0
}

export const snippetUses = () => uses
export const snippetsNow = (): readonly FleetSnippet[] => snippets

export function addSnippet(over: Partial<FleetSnippet> = {}): FleetSnippet {
  seq += 1
  const now = new Date().toISOString()
  const added: FleetSnippet = {
    id: `5a1b0000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    name: `Snippet ${seq}`,
    note: '',
    command: 'uptime',
    run_now: true,
    uses: 0,
    last_used_at: null,
    created_at: now,
    updated_at: now,
    ...over,
  }
  snippets = [...snippets, added]
  return added
}

const problem = (status: number, detail: string, reason: string) =>
  HttpResponse.json({ status, detail, reason }, { status, headers: { 'Content-Type': 'application/problem+json' } })
const unknown = () => problem(404, 'no snippet of yours has that id', 'unknown-snippet')
const taken = (name: string, but?: string) => snippets.some((each) => each.id !== but && each.name.toLowerCase() === name.toLowerCase())
const change = (id: string, over: Partial<FleetSnippet>) => {
  snippets = snippets.map((each) => (each.id === id ? { ...each, ...over } : each))
  return snippets.find((each) => each.id === id)
}

export const handlers = [
  http.get('/api/v1/fleet/snippets', () => HttpResponse.json({ snippets: [...snippets].sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name)) })),
  http.post('/api/v1/fleet/snippets', async ({ request }) => {
    const text = (await request.json()) as SnippetText
    return taken(text.name) ? problem(409, 'another snippet of yours has that name', 'snippet-name') : HttpResponse.json(addSnippet(text))
  }),
  http.put('/api/v1/fleet/snippets/:id', async ({ params, request }) => {
    const text = (await request.json()) as SnippetText
    const id = String(params.id)
    if (taken(text.name, id)) return problem(409, 'another snippet of yours has that name', 'snippet-name')
    const changed = change(id, text)
    return changed ? HttpResponse.json(changed) : unknown()
  }),
  http.delete('/api/v1/fleet/snippets/:id', ({ params }) => {
    const id = String(params.id)
    if (!snippets.some((each) => each.id === id)) return unknown()
    snippets = snippets.filter((each) => each.id !== id)
    return HttpResponse.json({ deleted: id })
  }),
  http.post('/api/v1/fleet/snippets/:id/used', async ({ params, request }) => {
    const id = String(params.id)
    const { ran } = (await request.json()) as { ran: boolean }
    const known = snippets.find((each) => each.id === id)
    if (!known) return unknown()
    uses.push({ id, ran })
    return HttpResponse.json(change(id, { uses: known.uses + 1, last_used_at: new Date().toISOString() }))
  }),
]
