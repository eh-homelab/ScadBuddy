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
 * #9414 — reads a transcript of the session from its start, page by page ("Show more" is
 * `readMore`), and on `signal` (a change on the session's topic) reads on from the last cursor.
 * A signal reads only at the tail: while older pages wait, it reads nothing, and "Show more"
 * reaches the new events (#9451). A read asked for while one is out runs after it, also when
 * that one fails. A read that answers `restarted` (the transcript was rewritten) lays its events
 * over the ones held.
 */
export function useTranscript(sessionId: string, path: string | undefined, signal: number) {
  const [transcript, setTranscript] = useState<Transcript>({ events: [], next: undefined, more: true })
  const [error, setError] = useState<Error>()
  // Busy from the start: the first read runs in an effect, after the first render.
  const [busy, setBusy] = useState(true)
  const held = useRef(transcript)
  const reading = useRef(false)
  // The reads asked for since the last one started: by "Show more", and by a signal.
  const wanted = useRef({ more: false, signal: false })

  const pump = useCallback(async () => {
    const atTail = () => held.current.next === undefined || !held.current.more
    const due = () => wanted.current.more || (wanted.current.signal && atTail())
    if (reading.current || !due()) return
    reading.current = true
    setBusy(true)
    // A read asked for while one was out runs after it, whether that one failed or not.
    while (due()) {
      wanted.current = { more: false, signal: false }
      try {
        const page = await readSessionEvents(sessionId, { path, after: held.current.next, limit: EVENTS_PAGE })
        const events = page.restarted ? page.events : [...held.current.events, ...page.events]
        held.current = { events, next: page.next, more: page.more }
        setTranscript(held.current)
        setError(undefined)
      } catch (caught) {
        setError(caught instanceof Error ? caught : new Error(String(caught)))
      }
    }
    reading.current = false
    setBusy(false)
  }, [sessionId, path])

  useEffect(() => {
    wanted.current.signal = true
    void pump()
  }, [pump, signal])

  const readMore = useCallback(() => {
    wanted.current.more = true
    void pump()
  }, [pump])

  return { ...transcript, error, busy, readMore }
}
