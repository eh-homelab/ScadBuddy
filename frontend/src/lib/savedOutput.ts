import type { Job, Output } from '../api/types'
import { sameJson, splitInputs, type InputsExtra, type Json } from './inputs'
import type { ParamValues } from './params'

/** `extra` apart from its inputs version, and that version (`fallback` when it has none). */
function versioned(extra: InputsExtra, fallback: number): { v: Json; state: InputsExtra } {
  const { v, ...state } = extra
  return { v: v ?? fallback, state }
}

/**
 * The saved output of exactly what is on screen, if the model has one (#10192): the
 * finished render `job`, at the same template revision, of the same parameter values
 * (`defaults` under the output's own, as a reopened output's are read) and the same
 * template UI state. `inputsVersion` is the template's inputs version, which an `extra`
 * that carries no `v` is at. An arranged output is never one: it has no inputs of its own.
 *
 * The newest match wins. A pipeline job saves several outputs; the first of that job's is
 * the one Generate shows, so it is the one answered here.
 */
export function savedOutputOf(
  outputs: readonly Output[],
  job: Pick<Job, 'params' | 'model_version'>,
  defaults: ParamValues,
  extra: InputsExtra,
  inputsVersion = 0,
): Output | undefined {
  const shown = versioned(extra, inputsVersion)
  const matches = outputs.filter((output) => {
    if ((output.arranged_from ?? []).length > 0) return false
    if ((output.model_version ?? null) !== (job.model_version ?? null)) return false
    if (!sameJson(job.params, { ...defaults, ...output.params })) return false
    const saved = versioned(splitInputs(output.inputs, output.params).extra, 0)
    return saved.v === shown.v && sameJson(saved.state, shown.state)
  })
  if (matches.length === 0) return undefined
  const newest = matches.reduce((a, b) => (b.created_at > a.created_at ? b : a))
  return matches
    .filter((output) => output.job_id === newest.job_id)
    .reduce((a, b) => (b.created_at < a.created_at ? b : a))
}
