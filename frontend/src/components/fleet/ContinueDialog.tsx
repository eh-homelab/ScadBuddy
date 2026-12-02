import { useEffect, useRef, useState } from 'react'
import {
  FleetAbsentError,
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

/**
 * `failed` with `retry` is an error the person may send again after; without it (a refusal
 * that sending again cannot change at once) the dialog offers only Close.
 */
type Phase = { at: 'ask' } | { at: 'sending' } | { at: 'sent'; sessions: number } | { at: 'failed'; message: string; retry: boolean }

const clock = (at: Date) => at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

function failure(ask: ContinueAsk, cause: unknown): { message: string; retry: boolean } {
  if (cause instanceof FleetContinueTooSoonError) {
    const were = ask.kind === 'session' ? 'was' : 'were'
    return { message: `${ask.subject} ${were} sent the message less than a minute ago. You can send it again at ${clock(cause.retryAt)}.`, retry: false }
  }
  if (cause instanceof FleetUnknownTargetError) return { message: `The fleet no longer knows this ${ask.kind ?? 'target'}. Refresh to see the fleet as it is now.`, retry: false }
  if (cause instanceof FleetAbsentError) return { message: 'The fleet is not served on this host, so nothing was sent.', retry: false }
  return { message: `Could not send the message: ${cause instanceof Error ? cause.message : String(cause)}`, retry: true }
}

const sentText = (sessions: number) =>
  sessions === 0 ? 'No session was live, so none was told.' : `Sent to ${sessions} ${sessions === 1 ? 'session' : 'sessions'}.`

/**
 * #7994 — the confirmation before a continue, its pending state and its answer. It messages
 * live Claude sessions, so it never sends without the "Send" click. The fleet answers once the
 * send has started (#9633), so the answer counts the sessions it tells. An error that sending
 * again may fix offers "Try again". Closing the dialog while it sends drops the answer, not the
 * send.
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
      .then((started) => mine === sendSeq.current && setPhase({ at: 'sent', sessions: started.sessions }))
      .catch((cause: unknown) => mine === sendSeq.current && setPhase({ at: 'failed', ...failure(ask, cause) }))
  }

  const done = phase.at === 'sent' || (phase.at === 'failed' && !phase.retry)
  const retry = phase.at === 'failed' && phase.retry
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
        {phase.at === 'sent' && (
          <p role="status" aria-label="Continue result" className="text-sm">
            {sentText(phase.sessions)}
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
                {retry ? 'Try again' : 'Send'}
              </Button>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
