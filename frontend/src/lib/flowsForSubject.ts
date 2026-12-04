import { api } from '../api/client'
import type { FlowDefinition } from '../api/types'
import { inputFields, type InputField } from './flowInputs'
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

/** #9846 — how long one read of the flows serves every scan after it. */
export const FLOWS_FRESH_MS = 30_000
/** #9846 — how many flows `readStartableFlows` reads by id at once. */
export const FLOW_READS_AT_ONCE = 4

/** The read the scans share, and when it started. */
let shared: { at: number; flows: Promise<StartableFlow[]> } | null = null

/**
 * Every flow's newest version with its inputs schema: `GET /workflows` lists the flows without
 * one, so each is read by id, `FLOW_READS_AT_ONCE` at a time. A flow whose read fails is left
 * out; a failed list is no flows. #9846: every caller within `FLOWS_FRESH_MS` of a read gets
 * that read, so the cards of a scan session read the flows once; a failed list is not kept.
 */
export function readStartableFlows(): Promise<StartableFlow[]> {
  if (shared && Date.now() - shared.at < FLOWS_FRESH_MS) return shared.flows
  const mine = {
    at: Date.now(),
    flows: readEach().then((flows) => {
      if (flows) return flows
      if (shared === mine) shared = null
      return []
    }),
  }
  shared = mine
  return mine.flows
}

/** Tests: the next read starts afresh. */
export function resetStartableFlowsForTests(): void {
  shared = null
}

/** Each flow read by id, in the list's order; null when the list itself fails. */
async function readEach(): Promise<StartableFlow[] | null> {
  let flows
  try {
    flows = await api.listFlows()
  } catch (cause) {
    console.warn('scan: could not list the flows', cause)
    return null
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
  return read.filter((flow): flow is StartableFlow => flow !== null)
}
