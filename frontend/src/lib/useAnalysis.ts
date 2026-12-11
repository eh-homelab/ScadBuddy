import { useEffect, useState } from 'react'
import { api } from '../api/client'
import type { AnalysisReport, AnalysisRequest, AnalysisTarget } from '../api/types'
import { useAsync } from './useAsync'
import { useDebounced } from './useDebounced'

/** How long the dialog's choices settle before the print is judged again. */
export const ANALYSIS_DEBOUNCE_MS = 300

/**
 * #10191, #10194 — how long after a report whose `mesh` is `repair_pending`, or that says
 * `geometry_pending`, the next run is read.
 */
export const ANALYSIS_REPAIR_POLL_MS = 2_000

export interface Analysis {
  /** The newest report for this subject; the previous one stays while a re-run reads. */
  report: AnalysisReport | null
  error: Error | undefined
  /** A run for the current request has not answered yet. */
  checking: boolean
  reload: () => void
}

/**
 * #284 — the print analyzers' report for the print the dialog would send.
 *
 * `POST /analyzers/run` (#461) with the dialog's request as `request`; it reads only
 * (`post_run`, `backend/scadbuddy/api/analyzers.py`). `target` is the output, or the
 * library file (#1753), judged the same way. `detail: 'advanced'` because simple detail
 * drops each finding's location and explanation, and the suppressed ones (`_simple`,
 * `backend/scadbuddy/analyzers/runner.py`), which the dialog shows.
 *
 * Live on the `analyzers` topic, where the backend publishes every `analyzer.decision`
 * (`backend/scadbuddy/api/realtime.py:104`): a decision recorded anywhere is read again.
 * `request: null` (the dialog has no choices yet) runs nothing.
 *
 * A request with `repair_mesh` is judged on the repaired mesh (#10191,
 * `backend/scadbuddy/analyzers/repaired.py`). While that repair runs the report's `mesh`
 * is `repair_pending` and it holds no mesh finding: the run is read again
 * `ANALYSIS_REPAIR_POLL_MS` later, until the repair is there. A report of a large file
 * answers before the mesh is measured (#10194, `geometry_pending`, the mesh checks in
 * `skipped`); it is read again the same way, until the measurement is there.
 */
export function useAnalysis(
  target: AnalysisTarget | undefined,
  request: AnalysisRequest | null,
): Analysis {
  const key = useDebounced(request === null ? null : JSON.stringify(request), ANALYSIS_DEBOUNCE_MS)
  const subject = target === undefined ? undefined : JSON.stringify(target)
  const live = subject !== undefined && key !== null
  const state = useAsync<AnalysisReport | null>(
    () =>
      live
        ? api.runAnalyzers({
            target: JSON.parse(subject) as AnalysisTarget,
            request: JSON.parse(key) as AnalysisRequest,
            detail: 'advanced',
          })
        : Promise.resolve(null),
    [subject, key],
    live ? ['analyzers'] : [],
  )

  // #10191, #10194: the answer on screen says the repair or the mesh's measurement still
  // runs, so run the checks again.
  const answered = state.data
  const pending = !state.error && (answered?.mesh === 'repair_pending' || answered?.geometry_pending === true)
  const { reload } = state
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(reload, ANALYSIS_REPAIR_POLL_MS)
    return () => clearTimeout(timer)
  }, [pending, answered, reload])

  // Kept across re-runs of the same subject, so a change of nozzle does not blank the list
  // while the new answer is on its way.
  const [previous, setPrevious] = useState<{ subject?: string; report: AnalysisReport | null }>({
    report: null,
  })
  if (state.data !== undefined && previous.report !== state.data) {
    setPrevious({ subject, report: state.data })
  }
  const kept = previous.subject === subject ? previous.report : null

  return {
    report: state.error ? null : (state.data ?? kept),
    error: state.error,
    checking: state.loading || (request !== null && JSON.stringify(request) !== key),
    reload: state.reload,
  }
}
