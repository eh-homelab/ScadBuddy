import { useCallback, useEffect, useRef, useState } from 'react'
import { ENDED_MAX, pushState, readEndedSessions, type ArchiveMark, type ArchivePush, type EndedPage } from '../../api/fleetArchive'
import { PUSH_POLL_MS } from './useAskedPushes'

/** How many ended sessions a read asks for, and how many more each "Show more" adds. */
export const ENDED_PAGE = 20

/** Which ended sessions a read asks for: the ones not archived, the archived ones, or both. */
export type EndedScope = 'open' | 'archived' | 'both'

/** What a refresh asked for of one ended session. */
export interface AskedPush {
  sessionId: string
  machineId: string
  push: ArchivePush | null
}

const same = (row: { session_id: string; machine_id: string }, sessionId: string, machineId: string) => row.session_id === sessionId && row.machine_id === machineId

/**
 * #11414 — the ended sessions as last read: the ones of `scope`, of one machine with `machineId`, and with
 * `text` only the ones that hold its words (#11597). It reads again when the page read the fleet (`readAt`) and after each change. Only
 * the newest read lands, and a failed one keeps what is on screen. `last` is the page read last, also when it was for another
 * scope, machine or search: what to show of it until this one's `page` is there.
 */
export function useEndedSessions(scope: EndedScope, machineId: string | null, readAt: number | undefined, text = '') {
  const key = `${scope} ${machineId ?? ''} ${text}`
  // How many "Show more" asked for of this list; another list starts again at one page.
  const [asked, setAsked] = useState({ key, limit: ENDED_PAGE })
  const limit = asked.key === key ? asked.limit : ENDED_PAGE
  const [read, setRead] = useState<{ key: string; page?: EndedPage; error?: Error }>({ key })
  const [busy, setBusy] = useState(false)
  const [changes, setChanges] = useState(0)
  const seq = useRef(0)

  useEffect(() => {
    const mine = ++seq.current
    setBusy(true)
    readEndedSessions({ archived: scope === 'both' ? undefined : scope === 'archived', limit, machineId, text })
      .then(
        (page) => {
          if (mine === seq.current) setRead({ key, page })
        },
        (cause: unknown) => {
          const error = cause instanceof Error ? cause : new Error(String(cause))
          if (mine === seq.current) setRead((shown) => ({ key, page: shown.key === key ? shown.page : undefined, error }))
        },
      )
      .finally(() => {
        if (mine === seq.current) setBusy(false)
      })
  }, [scope, machineId, limit, text, key, readAt, changes])

  const showMore = useCallback(() => setAsked({ key, limit: Math.min(limit + ENDED_PAGE, ENDED_MAX) }), [key, limit])

  /** Takes the changed rows off the list at once, and reads again for the rows that move up. */
  const reload = useCallback((marks: readonly ArchiveMark[]) => {
    setRead((shown) => ({
      ...shown,
      page: shown.page && { ...shown.page, sessions: shown.page.sessions.filter((row) => !marks.some((mark) => same(row, mark.session_id, mark.machine_id))) },
    }))
    setChanges((n) => n + 1)
  }, [])

  /** Shows on its row what each refresh asked for, and drops a read begun before it, which may not have it. */
  const refreshed = useCallback((asked: readonly AskedPush[]) => {
    setRead((shown) => ({
      ...shown,
      page: shown.page && {
        ...shown.page,
        sessions: shown.page.sessions.map((row) => {
          const answer = asked.find((one) => same(row, one.sessionId, one.machineId))
          return answer ? { ...row, push: answer.push } : row
        }),
      },
    }))
    setChanges((n) => n + 1)
  }, [])

  // While a machine sends a row's files, the list is read again soon after each answer.
  const sending = read.key === key && (read.page?.sessions.some((row) => row.push && pushState(row.push) === 'sending') ?? false)
  useEffect(() => {
    if (!sending) return
    const timer = setTimeout(() => setChanges((n) => n + 1), PUSH_POLL_MS)
    return () => clearTimeout(timer)
  }, [sending, read])

  // What another view, machine or search read is not this one's.
  const shown = read.key === key ? read : { key }
  return { scope, text, limit, showMore, page: 'page' in shown ? shown.page : undefined, last: read.page, error: 'error' in shown ? shown.error : undefined, busy, reload, refreshed }
}

export type Ended = ReturnType<typeof useEndedSessions>
