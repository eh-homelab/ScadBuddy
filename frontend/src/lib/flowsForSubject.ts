import { api } from '../api/client'
import type { FlowDefinition } from '../api/types'
import { inputFields, type InputField } from './flowInputs'
import { FLOWS_TOPIC } from './flows'
import { getRealtime, type RealtimeClient } from './realtime'
import { misfit } from './scanMisfit'

/** A flow version as the offer reads it: its names and its inputs schema. */
export type StartableFlow = Pick<FlowDefinition, 'id' | 'name'> &
  Partial<Pick<FlowDefinition, 'display_name' | 'description' | 'inputs_schema' | 'archived_at' | 'deleted_at'>>

/** #9833 — a flow that takes the scanned thing, and the input the thing's code fills. */
export interface FlowOffer {
  flow: StartableFlow
  field: InputField
}

/** What a scan resolved to, in the `/codes/{code}` shape. */
export interface Subject {
  kind: string
  code: string
  archived?: boolean
}

/**
 * Whether `field` takes `subject`'s code: a `scan` field whose `expects` it fits (the server's
 * rule, `scanMisfit.ts` `misfit`; a field that expects nothing takes any code), or an `entity`
 * field of the subject's kind (spool or location).
 */
function takes(field: InputField, subject: Subject): boolean {
  if (field.type !== 'string' || field.enum) return false
  if (field.widget === 'scan') return misfit(subject, field.expects) === null
  if (field.widget === 'entity') return (field.kind === 'spool' || field.kind === 'location') && field.kind === subject.kind
  return false
}

/**
 * #9833 — the flows a scanned thing can start, in the order given: each flow whose inputs take
 * the thing, with the first input that does. An archived or deleted flow is never offered, and
 * an archived thing is offered to none.
 */
export function flowsForSubject(flows: readonly StartableFlow[], subject: Subject): FlowOffer[] {
  if (subject.archived) return []
  return flows.flatMap((flow) => {
    if (flow.archived_at || flow.deleted_at) return []
    const field = inputFields(flow.inputs_schema).find((one) => takes(one, subject))
    return field ? [{ flow, field }] : []
  })
}

/** #9846 — the longest one finished read of the flows serves the scans after it. */
export const FLOWS_FRESH_MS = 30_000
/** #9846 — how many flows `readStartableFlows` reads by id at once. */
export const FLOW_READS_AT_ONCE = 4

/** The read the scans share: when it started, and whether it may serve once it has finished. */
let shared: { at: number; flows: Promise<StartableFlow[]>; keep: boolean } | null = null
/** The realtime client whose `flows` topic drops `shared`. */
let followed: RealtimeClient | null = null

/**
 * #9850 — every signal on the `flows` topic drops the shared read: an event is a flow
 * registered, restored, renamed, archived or deleted, and a `'resync'` may follow lost events.
 * The next reader reads again; the readers of the dropped read still get it.
 *
 * #9854 — the one exception is the first subscribe's confirming `'resync'` (it carries a
 * `Confirmation`) when the socket was `live` at that subscribe and has not left `live` since: no
 * event can have been missed. And the shared read drops when the socket leaves `live`, and on a
 * move to `live` from a state that is not `live`, even one still in flight: a read started during
 * an outage may have missed a `flow.changed`, so the next reader reads again. On a move between
 * two states that are not `live`, only a finished read drops; one in flight is still shared.
 */
function follow(): void {
  const realtime = getRealtime()
  if (followed === realtime) return
  followed = realtime
  let quiet = realtime.status === 'live'
  let wasLive = realtime.status === 'live'
  let last = realtime.status
  realtime.onStatus(() => {
    const now = realtime.status
    if (now === last) return
    const before = last
    last = now
    if (now === 'live') {
      wasLive = true
      shared = null
      return
    }
    if (before === 'live' || shared?.keep) shared = null
    if (wasLive) quiet = false
  })
  realtime.subscribe(FLOWS_TOPIC, (signal, confirmation) => {
    if (signal === 'resync' && confirmation && quiet) {
      quiet = false
      return
    }
    quiet = false
    shared = null
  })
}

/**
 * Every flow's newest version with its inputs schema: `GET /workflows` lists the flows without
 * one, so each is read by id, `FLOW_READS_AT_ONCE` at a time. A flow whose read fails is left
 * out; a failed list is no flows. #9846: readers at the same time share one read. #9850: a
 * finished read serves later readers only while the realtime socket is live (the socket leaving
 * live, or a signal on the `flows` topic other than the confirmation of a first subscribe made while the socket was live, drops it,
 * `follow`), for at most `FLOWS_FRESH_MS`, and only when it read the
 * list and every flow; otherwise the next reader reads again.
 */
export function readStartableFlows(): Promise<StartableFlow[]> {
  follow()
  if (shared && (!shared.keep || getRealtime().status === 'live') && Date.now() - shared.at < FLOWS_FRESH_MS) return shared.flows
  const mine = {
    at: Date.now(),
    keep: false,
    flows: readEach().then((read) => {
      if (read.whole) mine.keep = true
      else if (shared === mine) shared = null
      return read.flows
    }),
  }
  shared = mine
  return mine.flows
}

/** Tests: the next read starts afresh, and follows the topic on the test's realtime client. */
export function resetStartableFlowsForTests(): void {
  shared = null
  followed = null
}

/** Each flow read by id, in the list's order; `whole` when the list and every flow were read. */
async function readEach(): Promise<{ flows: StartableFlow[]; whole: boolean }> {
  let flows
  try {
    flows = await api.listFlows()
  } catch (cause) {
    console.warn('scan: could not list the flows', cause)
    return { flows: [], whole: false }
  }
  const read: (StartableFlow | null)[] = new Array(flows.length).fill(null)
  let next = 0
  const worker = async () => {
    while (next < flows.length) {
      const at = next++
      const flow = flows[at]!
      try {
        read[at] = { ...(await api.getFlow(flow.id)), display_name: flow.display_name, description: flow.description }
      } catch (cause) {
        console.warn(`scan: could not read the flow ${flow.name}`, cause)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(FLOW_READS_AT_ONCE, flows.length) }, worker))
  const got = read.filter((flow): flow is StartableFlow => flow !== null)
  return { flows: got, whole: got.length === flows.length }
}
