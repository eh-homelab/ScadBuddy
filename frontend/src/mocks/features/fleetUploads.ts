import { HttpResponse, http } from 'msw'
import type { SessionUploads } from '../../api/fleetUploads'

/**
 * #11588 — core's counts of the files that are only on a session's machine
 * (`tools/go/core/internal/fleet/unsent.go`). It starts with none, as for another person's machine:
 * `setUploads(session, machine, counts)` gives a session its counts, told just now unless they say
 * otherwise. The live list, the ended rows and the session's page all answer them.
 */
let counts: Record<string, SessionUploads> = {}

export function reset() {
  counts = {}
}

export function setUploads(session: string, machine: string, over: Partial<SessionUploads> = {}) {
  counts = { ...counts, [`${session} ${machine}`]: { counted_at: new Date().toISOString(), files: null, unsent: 0, held: 0, ...over } }
}

export const uploadsOf = (session: string, machine: string) => counts[`${session} ${machine}`] ?? null

export const handlers = [
  http.get('/api/v1/fleet/uploads', () =>
    HttpResponse.json({
      uploads: Object.entries(counts).map(([key, uploads]) => {
        const [session_id, machine_id] = key.split(' ')
        return { session_id, machine_id, uploads }
      }),
    }),
  ),
]
