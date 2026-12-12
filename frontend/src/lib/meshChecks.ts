import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import type { RenderCheck } from '../api/types'
import { needsYouTopic, useFollowedRead } from './followedRead'

/**
 * #10216 — the saved outputs whose background mesh check found something
 * (`GET /render-checks`). The shell reads them as one more "Needs you" source
 * (`needsYou.ts`); `components/print/MeshCheckDialog.tsx` shows one's findings.
 */

/** The output's own name, else its model's slug. */
export const meshCheckName = (check: Pick<RenderCheck, 'name' | 'slug'>) => check.name || check.slug

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

/** "1 error, 2 warnings": the open findings the check counted, the most severe first. */
export function meshCheckCounts(check: Pick<RenderCheck, 'errors' | 'warnings' | 'suggestions'>): string {
  const parts = [
    check.errors > 0 ? plural(check.errors, 'error') : '',
    check.warnings > 0 ? plural(check.warnings, 'warning') : '',
    check.suggestions > 0 ? plural(check.suggestions, 'suggestion') : '',
  ].filter(Boolean)
  return parts.join(', ')
}

/** What the list, the toast and the notice call one check. */
export const meshCheckTitle = (check: RenderCheck) => `The mesh check of ${meshCheckName(check)} found ${meshCheckCounts(check) || 'something'}`

const TOPICS = [needsYouTopic('mesh_checks')]

/**
 * The checks that wait: read at once and on each `needs_you.changed` of the list, which the
 * API publishes when a check ends with a notice and when one is dismissed (`useFollowedRead`).
 * A failed read keeps the last answer; null until one answered.
 */
export function useMeshChecks(): { checks: RenderCheck[] | null; refresh: () => void } {
  const [checks, setChecks] = useState<RenderCheck[] | null>(null)
  const inflight = useRef(false)
  const again = useRef(false)
  const live = useRef(true)

  const refresh = useCallback(function read() {
    if (inflight.current) {
      again.current = true
      return
    }
    inflight.current = true
    again.current = false
    api
      .listRenderChecks()
      .then(
        (next) => {
          if (live.current) setChecks(next)
        },
        () => {},
      )
      .finally(() => {
        inflight.current = false
        if (again.current && live.current) read()
      })
  }, [])

  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  useFollowedRead(refresh, TOPICS)

  return { checks, refresh }
}
