import { useEffect, useId, useRef, useState } from 'react'
import {
  FleetAbsentError,
  FleetContinueUnservedError,
  FleetContinueTimeoutError,
  FleetContinueTooSoonError,
  FleetUnknownTargetError,
  continueFleet,
  type ContinueTarget,
} from '../../api/fleet'
import { Spinner } from '../ui/spinner'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'

/** The text the fleet server sends when the person gives none (core's `PersonContinueText`). */
export const CONTINUE_TEXT = 'The Claude login may have changed. Continue the task you were doing.'

/** The most characters a message may have (core's `ContinueTextMax`). */
export const CONTINUE_TEXT_MAX = 4000

/** What a continue button asks to send, and how the dialog names its target. */
export interface ContinueAsk {
  target: ContinueTarget
  /** The button's name, which the dialog asks as its question. */
  name: string
  /** The target as the subject of a sentence: "This session". */
  subject: string
  /** The kind the fleet may no longer know; null for every session. */
  kind: 'machine' | 'session' | null
}

/**
 * `failed` with `retry` is an error the person may send again after; without it (a refusal
 * that sending again cannot change at once) the dialog offers only Close. `going` is a try
 * after a timeout that the fleet refused as too soon: a send to the target is already going
 * out, which may be a timed-out try or a send from another tab or person. `edited` is true
 * when this try's message differs from the message of any try that timed out since the last
 * send that the fleet started.
 */
type Phase =
  | { at: 'ask' }
  | { at: 'sending' }
  | { at: 'sent'; sessions: number }
  | { at: 'going'; retryAt: Date; edited: boolean }
  | { at: 'failed'; message: string; retry: boolean }

/** The quick choices for "seen since", each a span back from now. */
const SEEN_SINCE_CHOICES = [
  { label: '15 min', ms: 15 * 60_000 },
  { label: '1 hour', ms: 60 * 60_000 },
  { label: '1 day', ms: 24 * 60 * 60_000 },
] as const

/** How far back "seen since" starts when the dialog opens. */
const SEEN_SINCE_DEFAULT_MS = 60 * 60_000

const pad = (n: number) => String(n).padStart(2, '0')

/** d as a `datetime-local` value, in local time to the minute. */
function toLocalInput(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** A `datetime-local` value as a Date, or null when it is empty or not a date. */
function fromLocalInput(value: string): Date | null {
  if (!value) return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

const clock = (at: Date) => at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

function failure(ask: ContinueAsk, cause: unknown): { message: string; retry: boolean } {
  if (cause instanceof FleetContinueTooSoonError) {
    const were = ask.kind === 'session' ? 'was' : 'were'
    return { message: `${ask.subject} ${were} sent the message less than a minute ago, or that send is still going out. You can send it again at ${clock(cause.retryAt)}.`, retry: false }
  }
  if (cause instanceof FleetUnknownTargetError) return { message: `The fleet no longer knows this ${ask.kind ?? 'target'}. Refresh to see the fleet as it is now.`, retry: false }
  if (cause instanceof FleetAbsentError) return { message: 'The fleet is not served on this host, so nothing was sent.', retry: false }
  if (cause instanceof FleetContinueUnservedError) return { message: 'This server does not send continues yet (core serves no fleet area), so nothing was sent.', retry: false }
  return { message: `Could not send the message: ${cause instanceof Error ? cause.message : String(cause)}`, retry: true }
}

const sentText = (sessions: number) =>
  sessions === 0 ? 'No session was live, so none was told.' : `Sent to ${sessions} ${sessions === 1 ? 'session' : 'sessions'}.`

/**
 * #7994 — the confirmation before a continue, its pending state and its answer. It messages
 * live Claude sessions, so it never sends without the "Send" click. The fleet answers once the
 * send has started (#9633), so the answer counts the sessions it tells. An error that sending
 * again may fix offers "Try again". A try after a timeout that the fleet refuses as too soon
 * says a send to the target is already going out, not that it failed, and does not claim it is
 * the person's own; when a try that timed out had a different message, it says the send that
 * goes out may not have this one. Closing the dialog while it sends drops the answer, not the
 * send. A continue of every session or of a machine's tells only the sessions last seen at or
 * after the "Seen since" time (`SEEN_SINCE_DEFAULT_MS` back when the dialog opens), so an old
 * session the fleet still counts as live is left alone. The message starts as `CONTINUE_TEXT`
 * and the person may change it; the request carries it only when it differs.
 */
export function ContinueDialog({ ask, onClose }: { ask: ContinueAsk | null; onClose: () => void }) {
  const [phase, setPhase] = useState<Phase>({ at: 'ask' })
  const [since, setSince] = useState(() => toLocalInput(new Date(Date.now() - SEEN_SINCE_DEFAULT_MS)))
  const [text, setText] = useState(CONTINUE_TEXT)
  const textId = useId()
  const sendSeq = useRef(0)
  /** The messages of the tries that ended in a timeout since the last started send; any of their sends may have started. */
  const timedOutTexts = useRef(new Set<string>())
  const sinceId = useId()
  const sinceHintId = useId()

  useEffect(() => {
    sendSeq.current += 1
    timedOutTexts.current = new Set()
    setPhase({ at: 'ask' })
    setSince(toLocalInput(new Date(Date.now() - SEEN_SINCE_DEFAULT_MS)))
    setText(CONTINUE_TEXT)
  }, [ask])

  // A single session is the person's own pick, so it takes no "seen since".
  const picksSince = ask !== null && ask.kind !== 'session'
  const seenSince = picksSince ? fromLocalInput(since) : null
  const sinceMissing = picksSince && seenSince === null
  const message = text.trim()
  const textMissing = message === ''

  const send = () => {
    if (!ask || sinceMissing || textMissing) return
    const mine = ++sendSeq.current
    setPhase({ at: 'sending' })
    continueFleet(ask.target, { seenSince: seenSince ?? undefined, text: message === CONTINUE_TEXT ? undefined : message })
      .then((started) => {
        if (mine !== sendSeq.current) return
        timedOutTexts.current = new Set()
        setPhase({ at: 'sent', sessions: started.sessions })
      })
      .catch((cause: unknown) => {
        if (mine !== sendSeq.current) return
        const earlier = [...timedOutTexts.current]
        const after = earlier.length > 0
        const edited = earlier.some((sent) => sent !== message)
        if (cause instanceof FleetContinueTimeoutError) timedOutTexts.current.add(message)
        setPhase(after && cause instanceof FleetContinueTooSoonError ? { at: 'going', retryAt: cause.retryAt, edited } : { at: 'failed', ...failure(ask, cause) })
      })
  }

  const done = phase.at === 'sent' || phase.at === 'going' || (phase.at === 'failed' && !phase.retry)
  const retry = phase.at === 'failed' && phase.retry
  const locked = phase.at === 'sending' || done
  return (
    <AlertDialog open={ask !== null} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{ask ? `${ask.name}?` : ''}</AlertDialogTitle>
          <AlertDialogDescription>Each live session gets this message from the fleet. A target takes one continue a minute.</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-2">
            <label htmlFor={textId} className="text-sm font-medium">
              Message
            </label>
            {text !== CONTINUE_TEXT && !locked && (
              <Button type="button" variant="ghost" size="xs" onClick={() => setText(CONTINUE_TEXT)} className="text-muted-foreground hover:text-foreground">
                Use the default
              </Button>
            )}
          </div>
          <Textarea
            id={textId}
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={locked}
            maxLength={CONTINUE_TEXT_MAX}
            rows={3}
            aria-invalid={textMissing || undefined}
            className="text-sm"
          />
          {textMissing && <p className="text-xs text-warn">Write a message.</p>}
        </div>
        {picksSince && (
          <div className="flex flex-col gap-2">
            <label htmlFor={sinceId} className="text-sm font-medium">
              Seen since
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id={sinceId}
                type="datetime-local"
                value={since}
                onChange={(e) => setSince(e.target.value)}
                disabled={locked}
                aria-describedby={sinceHintId}
                aria-invalid={sinceMissing || undefined}
                className="h-8 w-auto font-mono text-xs"
              />
              <div role="group" aria-label="Seen in the last" className="flex gap-1">
                {SEEN_SINCE_CHOICES.map((choice) => (
                  <Button
                    key={choice.label}
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={locked}
                    aria-label={`Seen in the last ${choice.label}`}
                    onClick={() => setSince(toLocalInput(new Date(Date.now() - choice.ms)))}
                  >
                    {choice.label}
                  </Button>
                ))}
              </div>
            </div>
            <p id={sinceHintId} className={sinceMissing ? 'text-xs text-warn' : 'text-xs text-muted-foreground'}>
              {sinceMissing ? 'Pick a date and time.' : 'Sessions last seen before this time are not told.'}
            </p>
          </div>
        )}
        {phase.at === 'sending' && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> Sending…
          </p>
        )}
        {phase.at === 'sent' && (
          <p role="status" aria-label="Continue result" className="text-sm">
            {sentText(phase.sessions)}
          </p>
        )}
        {phase.at === 'going' && (
          <p role="status" aria-label="Continue result" className="text-sm">
            A send to this target is already going out, so this try was not sent. It may be a try that timed out, or a send from another tab or person.
            {phase.edited && ' A try that timed out had a different message, so the send that goes out may not have this one.'} You can send another at{' '}
            {clock(phase.retryAt)}.
          </p>
        )}
        {phase.at === 'failed' && (
          <p role="alert" className="text-sm text-warn">
            {phase.message}
          </p>
        )}
        <AlertDialogFooter>
          {done ? (
            <AlertDialogCancel>Close</AlertDialogCancel>
          ) : (
            <>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <Button type="button" onClick={send} disabled={phase.at === 'sending' || sinceMissing || textMissing} aria-busy={phase.at === 'sending'}>
                {retry ? 'Try again' : 'Send'}
              </Button>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
