import { useCallback, useEffect, useRef, useState } from 'react'
import { readSessionEvents, type SessionEvent } from '../../../api/fleetSession'

/** How many events one read asks for. */
export const EVENTS_PAGE = 200

/** A transcript's events as they are read: the pages so far, and where the next read starts. */
interface Transcript {
  events: SessionEvent[]
  next: string | undefined
  more: boolean
}

/**
 * #9414 — reads a transcript of the session from its start, page by page, and on `signal` (a
 * change on the session's topic) reads on from the last cursor. A read asked for while one is
 * out runs after it. A read that answers `restarted` (the transcript was rewritten) lays its
 * events over the ones held.
 */
export function useTranscript(sessionId: string, path: string | undefined, signal: number) {
  const [transcript, setTranscript] = useState<Transcript>({ events: [], next: undefined, more: true })
  const [error, setError] = useState<Error>()
  // Busy from the start: the first read runs in an effect, after the first render.
  const [busy, setBusy] = useState(true)
  const held = useRef(transcript)
  const reading = useRef(false)
  const again = useRef(false)

  const read = useCallback(async () => {
    if (reading.current) {
      again.current = true
      return
    }
    reading.current = true
    setBusy(true)
    try {
      do {
        again.current = false
        const page = await readSessionEvents(sessionId, { path, after: held.current.next, limit: EVENTS_PAGE })
        const events = page.restarted ? page.events : [...held.current.events, ...page.events]
        held.current = { events, next: page.next, more: page.more }
        setTranscript(held.current)
        setError(undefined)
      } while (again.current)
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error(String(caught)))
    } finally {
      reading.current = false
      setBusy(false)
    }
  }, [sessionId, path])

  useEffect(() => {
    void read()
  }, [read, signal])

  return { ...transcript, error, busy, readMore: read }
}
