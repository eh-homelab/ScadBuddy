import { HttpResponse, http } from 'msw'
import type { SessionUploads } from '../../api/fleetUploads'

/**
 * #11588 — core's counts of the files that are only on a session's machine
 * (`tools/go/core/internal/fleet/unsent.go`). It starts with none, as for another person's machine:
 * `setUploads(session, machine, counts)` gives a session its counts, told just now unless they say
 * otherwise. The live list, the ended rows and the session's page all answer them.
 */
const L = '1bbde9660ba29b1e72fd1dbc7041637930b6eadc9b5a76317ddce4ab929a29c9'
const B = '7f3a0c2d9e8b1a6f5c4d3e2b1a0f9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f'
const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
const seed = (): Record<string, SessionUploads> => ({
  [`3c9bebac-e652-4625-a8da-5b721515d93c ${L}`]: { counted_at: at(0), files: 12, unsent: 3, held: 0 },
  [`c8b24e1d-2d5f-4b20-a63e-32f21dc29980 ${L}`]: { counted_at: at(0), files: null, unsent: 0, held: 0 },
  [`c8b24e1d-2d5f-4b20-a63e-32f21dc29980 ${B}`]: { counted_at: at(25), files: null, unsent: 0, held: 0 },
  [`5d1e9a04-0b7c-4c55-9e1f-2a3b4c5d6e7f ${B}`]: { counted_at: at(25), files: 9, unsent: 4, held: 0 },
  [`9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d ${L}`]: { counted_at: at(0), files: 9, unsent: 1, held: 1 },
  [`e1a7c0de-1111-4000-8000-000000000001 ${L}`]: { counted_at: at(0), files: 41, unsent: 38, held: 0 },
  [`b0b5ca1e-2222-4000-8000-000000000002 ${B}`]: { counted_at: at(25), files: null, unsent: 0, held: 0 },
})
let counts: Record<string, SessionUploads> = seed()

export function reset() {
  counts = seed()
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
