import { AsyncLocalStorage } from 'node:async_hooks'
import type { MiddlewareHandler } from 'hono'

// #8647 — the API's realtime cursor on the agent's answers. The API stamps every `/api/`
// answer with `X-ScadBuddy-Last-Event`: the id of the last bus event that process had heard
// when the request arrived, so that event and every one before it is in the answer (backend
// `api/realtime.py`, "The cursor"). The browser judges a read by it (frontend
// `lib/readCursor.ts`, `lib/realtime.ts` `readAgain`): a read with no cursor is read again
// at every subscription's confirmation.
//
// The agent answers from the API's CRUD routes, which carry the header too. A route opted in
// with `forwardLastEvent` collects the cursor of each backend call made while it serves one
// request, and answers with it only when it can vouch for the whole answer: at least one call,
// every call answered, each with a cursor, all of them one id. Ids are opaque, so two different
// cursors (two API replicas) are never combined; the answer then goes without, and the browser
// reads again. The routes opted in, and the rule they meet, are app.ts `CURSOR_ROUTES`.

export const CURSOR_HEADER = 'X-ScadBuddy-Last-Event'

/** One backend call: unset until it answers, then its cursor, or null for an answer with none. */
type Call = { cursor?: string | null }

const scopes = new AsyncLocalStorage<Call[]>()

/**
 * Called as a backend call starts: a function to call with its answer. Outside an opted-in
 * request's scope it records nothing. A call that never answers (a dropped connection) stays
 * unset, so the scope then vouches for nothing.
 */
export function backendCallStarted(): (response: Response) => void {
  const calls = scopes.getStore()
  if (calls === undefined) return () => {}
  const call: Call = {}
  calls.push(call)
  return (response) => {
    call.cursor = response.headers.get(CURSOR_HEADER)
  }
}

/** The one cursor every call answered with, or undefined (see the module comment). */
export function vouchedCursor(calls: readonly Call[]): string | undefined {
  const first = calls[0]?.cursor
  if (typeof first !== 'string') return undefined
  return calls.every((call) => call.cursor === first) ? first : undefined
}

/**
 * Runs the rest of the request in a scope of its own, then sets CURSOR_HEADER on a 2xx answer
 * when `vouchedCursor` gives one. Any header the handler set is removed otherwise.
 */
export function forwardLastEvent(): MiddlewareHandler {
  return async (c, next) => {
    const calls: Call[] = []
    await scopes.run(calls, next)
    const cursor = c.res.ok ? vouchedCursor(calls) : undefined
    try {
      if (cursor === undefined) c.res.headers.delete(CURSOR_HEADER)
      else c.res.headers.set(CURSOR_HEADER, cursor)
    } catch {
      // An immutable response: it goes without.
    }
  }
}
