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

/**
 * Every flow's newest version with its inputs schema: `GET /workflows` lists the flows without
 * one, so each is read by id. A flow whose read fails is left out; a failed list is no flows.
 */
export async function readStartableFlows(): Promise<StartableFlow[]> {
  let flows
  try {
    flows = await api.listFlows()
  } catch (cause) {
    console.warn('scan: could not list the flows', cause)
    return []
  }
  const read = await Promise.all(
    flows.map((flow) =>
      api.getFlow(flow.id).then(
        (found): StartableFlow => ({ ...found, display_name: flow.display_name, description: flow.description }),
        (cause: unknown) => {
          console.warn(`scan: could not read the flow ${flow.name}`, cause)
          return null
        },
      ),
    ),
  )
  return read.filter((flow): flow is StartableFlow => flow !== null)
}
