import { useCallback, useEffect, useRef, useState } from 'react'
import { readSessionEvents, type SessionEvent } from '../../../api/fleetSession'

/** How many events one read asks for. */
export const EVENTS_PAGE = 200

/** What is read of a transcript: a run of its events up to the newest, and where the reads back and on start. */
interface Transcript {
  events: SessionEvent[]
  prev: string | undefined
  earlier: boolean
  next: string | undefined
}

const NOTHING: Transcript = { events: [], prev: undefined, earlier: false, next: undefined }

/**
 * #9414, #11673 — reads a transcript of the session from its end: the newest page first, an older one on "Show older messages"
 * (`readOlder`), and on `signal` (a change on the session's topic) every event since the last read. A read asked for while one
 * is out runs after it, also when that one fails (#9451). A change of `unredacted` reads the events that are shown again (#11815). A transcript that was rewritten (`restarted`) is read from its new end.
 */
export function useTranscript(sessionId: string, path: string | undefined, signal: number, unredacted = false) {
  const [transcript, setTranscript] = useState(NOTHING)
  const [error, setError] = useState<Error>()
  // Busy from the start: the first read runs in an effect, after the first render.
  const [busy, setBusy] = useState(true)
  const held = useRef(transcript)
  const reading = useRef(false)
  // The reads asked for since the last one started: by "Show older messages", and by a signal.
  const wanted = useRef({ older: false, signal: false, again: false })
  const raw = useRef(unredacted)

  const pump = useCallback(async () => {
    if (reading.current) return
    reading.current = true
    setBusy(true)
    const read = (from: { before: string } | { after: string }) => readSessionEvents(sessionId, { path, ...from, limit: EVENTS_PAGE, unredacted: raw.current })
    const show = (next: Transcript) => {
      held.current = next
      setTranscript(next)
    }
    const readEnd = async () => {
      const page = await read({ before: 'end' })
      show({ events: page.events, prev: page.prev, earlier: page.earlier ?? false, next: page.next })
    }
    const readOlder = async () => {
      const now = held.current
      if (!now.earlier || !now.prev) return
      const page = await read({ before: now.prev })
      if (page.restarted) return readEnd()
      show({ ...now, events: [...page.events, ...now.events], prev: page.prev, earlier: page.earlier ?? false })
    }
    const readOn = async () => {
      for (let more = true; more; ) {
        const now = held.current
        if (now.next === undefined) return readEnd()
        const page = await read({ after: now.next })
        if (page.restarted) return readEnd()
        show({ ...now, events: page.events.length > 0 ? [...now.events, ...page.events] : now.events, next: page.next })
        more = page.more
      }
    }
    // The shown events as `unredacted` now asks: from the oldest of them to the transcript's end.
    const readAgain = async () => {
      const now = held.current
      if (now.prev === undefined) return readEnd()
      const events: SessionEvent[] = []
      for (let next = now.prev, more = true; more; ) {
        const page = await read({ after: next })
        if (page.restarted) return readEnd()
        events.push(...page.events)
        next = page.next
        more = page.more
        if (!more) show({ ...now, events, next })
      }
    }
    // A read asked for while one was out runs after it, whether that one failed or not.
    while (wanted.current.older || wanted.current.signal || wanted.current.again) {
      const due = wanted.current
      wanted.current = { older: false, signal: false, again: false }
      try {
        if (due.again) await readAgain()
        if (due.signal) await readOn()
        if (due.older) await readOlder()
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

  useEffect(() => {
    if (raw.current === unredacted) return
    raw.current = unredacted
    wanted.current.again = true
    void pump()
  }, [pump, unredacted])

  const readOlder = useCallback(() => {
    wanted.current.older = true
    void pump()
  }, [pump])

  return { events: transcript.events, earlier: transcript.earlier, error, busy, readOlder }
}
