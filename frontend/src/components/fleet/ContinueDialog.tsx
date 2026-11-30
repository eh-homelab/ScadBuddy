import { useEffect, useRef, useState } from 'react'
import {
  FleetAbsentError,
  FleetContinueTooSoonError,
  FleetUnknownTargetError,
  continueFleet,
  type ContinueTarget,
  type ContinueTold,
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

/** The text the fleet server sends (core's `rotator` continue, spec 2026-11-26 §6.7). */
export const CONTINUE_TEXT = 'The Claude login may have changed. Continue the task you were doing.'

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

type Phase = { at: 'ask' } | { at: 'sending' } | { at: 'told'; told: ContinueTold[] } | { at: 'failed'; message: string }

const clock = (at: Date) => at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

function failureText(ask: ContinueAsk, cause: unknown): string {
  if (cause instanceof FleetContinueTooSoonError) {
    const were = ask.kind === 'session' ? 'was' : 'were'
    return `${ask.subject} ${were} sent the message less than a minute ago. You can send it again at ${clock(cause.retryAt)}.`
  }
  if (cause instanceof FleetUnknownTargetError) return `The fleet no longer knows this ${ask.kind ?? 'target'}. Refresh to see the fleet as it is now.`
  if (cause instanceof FleetAbsentError) return 'The fleet is not served on this host, so nothing was sent.'
  return `Could not send the message: ${cause instanceof Error ? cause.message : String(cause)}`
}

/**
 * #7994 — the confirmation before a continue, its pending state and its answer. It messages
 * live Claude sessions, so it never sends without the "Send" click. Closing the dialog
 * while it sends drops the answer, not the send.
 */
export function ContinueDialog({ ask, onClose }: { ask: ContinueAsk | null; onClose: () => void }) {
  const [phase, setPhase] = useState<Phase>({ at: 'ask' })
  const sendSeq = useRef(0)

  useEffect(() => {
    sendSeq.current += 1
    setPhase({ at: 'ask' })
  }, [ask])

  const send = () => {
    if (!ask) return
    const mine = ++sendSeq.current
    setPhase({ at: 'sending' })
    continueFleet(ask.target)
      .then((told) => mine === sendSeq.current && setPhase({ at: 'told', told }))
      .catch((cause: unknown) => mine === sendSeq.current && setPhase({ at: 'failed', message: failureText(ask, cause) }))
  }

  const done = phase.at === 'told' || phase.at === 'failed'
  return (
    <AlertDialog open={ask !== null} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{ask ? `${ask.name}?` : ''}</AlertDialogTitle>
          <AlertDialogDescription>
            Each live session gets this message from the fleet: “{CONTINUE_TEXT}” A target takes one continue a minute.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {phase.at === 'sending' && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> Sending…
          </p>
        )}
        {phase.at === 'told' && (
          <p role="status" aria-label="Continue result" className="text-sm">
            {phase.told.length === 0 ? 'No session was live, so none was told.' : `Told ${phase.told.length} ${phase.told.length === 1 ? 'session' : 'sessions'}.`}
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
              <Button type="button" onClick={send} disabled={phase.at === 'sending'} aria-busy={phase.at === 'sending'}>
                Send
              </Button>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
