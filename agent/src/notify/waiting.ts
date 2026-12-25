import { type CrudTarget, crudOf } from '../api/crudStores.js'
import { type PairingStore, REQUEST_TTL_MS } from '../bridge/pairings.js'
import type { AttentionNotice } from './dispatcher.js'

// #6399: the requests that wait on a person outside the agent's pending input, for Web Push
// and the channels (dispatcher.ts `waiting`). The flow grants are the API's: read through its
// CRUD route (backend api/crud_agent_notify.py `push_waiting`, area `notify`), by id only, and
// the open tasks a flow opened with `notify` (#9889) with them, each with its task id, its run id,
// its confirm field and its camera still (#9925) with its signed URL (#10852). The list also names
// the spools that wait for an answer (#11632), an offer for a dry box with the label of the button
// that accepts it. The pairing requests are this service's own (bridge/pairings.ts). Each notice's id is the one the
// page's "Needs you" gives it (frontend `lib/needsYou.ts`), so a push and the page's own
// notification share a tag.

type WaitingRow = {
  id: string
  reason: string
  since: string
  task_id?: string
  run_id?: string
  confirm_field?: string
  confirm_label?: string
  still?: { printer_id?: string; name?: string; mediaType?: string; url?: string }
  offer_id?: string
  accept_label?: string
}

/** The flow grants, the open notify tasks and the spools waiting for a person, as the API lists them. */
export function crudGrantRequests(target: CrudTarget): () => Promise<AttentionNotice[]> {
  const call = crudOf(target)
  return async () => {
    const { requests } = await call<{ requests: WaitingRow[] }>('the flow grants and notify tasks waiting', '/push/waiting')
    return requests.map((r) => ({
      id: r.id,
      sessionId: null,
      reason: r.reason,
      since: Date.parse(r.since),
      // #11632: a spool offered for a dry box, which its button puts there.
      ...(r.offer_id && r.accept_label ? { offer: { id: r.offer_id, label: r.accept_label } } : {}),
      // #9889: an open flow task that notifies.
      ...(r.task_id && r.run_id
        ? {
            task: {
              id: r.task_id,
              runId: r.run_id,
              ...(r.confirm_field && r.confirm_label ? { confirm: { field: r.confirm_field, label: r.confirm_label } } : {}),
              // #9925: the camera still of the task's printer, a blob by name; #10852: its signed URL.
              ...(r.still?.printer_id && r.still.name && r.still.mediaType
                ? {
                    still: {
                      printerId: r.still.printer_id,
                      name: r.still.name,
                      mediaType: r.still.mediaType,
                      ...(r.still.url ? { url: r.still.url } : {}),
                    },
                  }
                : {}),
            },
          }
        : {}),
    }))
  }
}

/**
 * Takes a timed poll's lease through the API (backend `push_poll_lease`, area `notify`): one
 * row per name, so one replica a window polls.
 */
export function crudPollLease(target: CrudTarget): (name: string, seconds: number) => Promise<boolean> {
  const call = crudOf(target)
  return async (name, seconds) => {
    const { held } = await call<{ held: boolean }>('the poll lease', '/push/poll-lease', { method: 'POST', body: { name, seconds } })
    return held
  }
}

/** The pairing requests waiting for a person to type their code. */
export function pairingRequests(store: Pick<PairingStore, 'pending'>): () => Promise<AttentionNotice[]> {
  // A request started REQUEST_TTL_MS before it expires.
  return async () =>
    (await store.pending()).map((p) => ({ id: `pairing:${p.id}`, sessionId: null, reason: 'pairing', since: p.expiresAt.getTime() - REQUEST_TTL_MS }))
}

/** Every source's requests; a source that fails is left out, and the rest still go. */
export function waitingNotices(
  sources: readonly (() => Promise<AttentionNotice[]>)[],
  log: (message: string) => void = console.error,
): () => Promise<AttentionNotice[]> {
  return async () => {
    const read = await Promise.allSettled(sources.map((source) => source()))
    return read.flatMap((r) => {
      if (r.status === 'fulfilled') return r.value
      log(`notifications: a waiting-request read failed (${(r.reason as Error).message})`)
      return []
    })
  }
}
