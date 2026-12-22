import { useCallback, useEffect, useRef, useState } from 'react'
import { labelConditions, type LabelCondition } from '../api/labelPrinting'
import { needsYouTopic, useFollowedRead } from './followedRead'

/**
 * #9037 — the label queues and printers whose condition needs a person
 * (`GET /label-printing/conditions`, Go core's poll of CUPS). The shell reads them as one more
 * "Needs you" source (`needsYou.ts`); an item goes when its condition clears.
 */

/** Whole minutes since `since`, at `now`; never below 0. */
const minutesSince = (since: string, now: number) => Math.max(0, Math.floor((now - Date.parse(since)) / 60_000))

/** What the list, the toast and the notice call one condition. */
export function labelConditionTitle(condition: LabelCondition, now: number = Date.now()): string {
  const q = condition.queue
  switch (condition.kind) {
    case 'queue_stopped':
      return `Label queue ${q} is stopped`
    case 'queue_not_accepting':
      return `Label queue ${q} is not taking jobs`
    case 'paused':
      return `Label printer on ${q} is paused`
    case 'media_empty':
    case 'media_needed':
      return `Label printer on ${q} is out of labels`
    case 'cover_open':
    case 'door_open':
      return "The label printer's cover is open"
    case 'printer_error':
      return `Label printer on ${q} reports ${condition.detail || 'an error'}`
    case 'job_waiting':
      return `Job ${condition.detail} on ${q} has waited ${minutesSince(condition.since, now)} min`
  }
}

/** The line under the title: CUPS's message for a stopped queue, else the queue's name. */
export const labelConditionDetail = (condition: LabelCondition): string =>
  condition.kind === 'queue_stopped' && condition.detail ? condition.detail : `Queue ${condition.queue}`

/**
 * What the Activity row asks: what to do at the printer or in CUPS. The row has no button:
 * ScadBuddy sends no command to the printer or the queue, and the item goes when the next
 * poll sees the condition clear.
 */
export function labelConditionAsk(condition: LabelCondition): string {
  switch (condition.kind) {
    case 'queue_stopped':
      return `${condition.detail ? `CUPS says: ${condition.detail}. ` : ''}Labels wait until the queue is started again in CUPS.`
    case 'queue_not_accepting':
      return 'CUPS refuses new label jobs on this queue until it accepts jobs again.'
    case 'paused':
      return 'Labels wait until the printer is resumed.'
    case 'media_empty':
    case 'media_needed':
      return 'Load a roll of labels. The waiting labels then print.'
    case 'cover_open':
    case 'door_open':
      return 'Close the cover. The waiting labels then print.'
    case 'printer_error':
      return 'Check the printer. The waiting labels print once it is ready.'
    case 'job_waiting':
      return 'The job has not printed yet. Check the printer and the queue in CUPS.'
  }
}

const TOPICS = [needsYouTopic('label_printers')]

/**
 * The open conditions: read at once and on each `needs_you.changed` of the list, which a
 * trigger publishes when the poll's set changes (`useFollowedRead`). A failed read keeps the
 * last answer; null until one answered.
 */
export function useLabelConditions(): { conditions: LabelCondition[] | null; refresh: () => void } {
  const [conditions, setConditions] = useState<LabelCondition[] | null>(null)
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
    labelConditions()
      .then(
        (next) => {
          if (live.current) setConditions(next)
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

  return { conditions, refresh }
}
