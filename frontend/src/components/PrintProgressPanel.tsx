import { CircleAlertIcon } from 'lucide-react'
import type { CopyProgress, OutputPlate, PrintProgress } from '../api/types'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Spinner } from './ui/spinner'
import { bambuddyLink } from '../lib/bambuddyLinks'
import { plateLabel } from '../lib/plate'

/**
 * Where a print got to (#89): the slice, then the queue entries it produced.
 *
 * The panel is deliberately a reader: every judgement it could make has already been
 * made by the backend, and remaking any of them here would be wrong in a way that is
 * invisible until a real print fails.
 *
 * - **`settled` decides when the caller stops polling, not this panel.** A failed run
 *   still reports a copy in progress, so nothing here treats a stage or a counter as
 *   "finished".
 * - **`waiting_reason` is not an error.** It is Bambuddy's own sentence for why a queued
 *   entry is not printing yet ("No active H2C printers are idle"), and every normal
 *   queue wait has one. It reads muted, beside the copy it belongs to; `error_message`
 *   is the failure and is the only thing in `text-warn`.
 * - **`fix` is the action that applies**, picked by the backend from *where* the print
 *   failed rather than from what the message said. The panel shows it as it came and
 *   never string-matches `error_message` to offer advice of its own.
 */

interface Props {
  /** `null` when this output has never been printed — there is nothing to show. */
  progress: PrintProgress | null
  polling: boolean
  /** #986 — the printed source's plates, so a copy is named by what its plate holds. */
  plates?: readonly OutputPlate[]
}

/**
 * Bambuddy sends one queue page for the whole print, so a per-entry link is built from
 * it. `target=_blank` because ScadBuddy renders inside Bambuddy's sandboxed iframe and a
 * same-frame navigation would replace the app (spec §1).
 */
function queueEntryUrl(progress: PrintProgress, entryId: number): string {
  return bambuddyLink(`${progress.bambuddy_url}/${entryId}`)
}

/** How many entries have a queue entry id — the thing the poll is waiting for. */
function queuedCount(progress: PrintProgress): number {
  return (progress.copies_detail ?? []).filter(
    (copy) => copy.queue_entry_id !== null && copy.queue_entry_id !== undefined,
  ).length
}

/**
 * A print started over the LAN (#9857): it has no slice job and no queue entry, so it
 * is told from its prints' stages. A print still to start is `queued`, whether it waits
 * in the run's own sequence or in Bambuddy's queue after a virtual-printer hand-over;
 * one with no report since its start is `unknown`. An `unknown` copy with a `message`
 * has ended without saying how (not heard from, idle, or another print since: the
 * backend's `printers/progress.py` `NOT_HEARD`, `IDLE_SINCE`, `MOVED_ON`), so it is not
 * counted as starting (#9891). One failed print makes the run `failed` while later
 * prints may still be queued, and the headline then says it failed.
 */
function lanHeadline(progress: PrintProgress): string {
  const ended = progress.settled || progress.stage === 'failed' || progress.stage === 'cancelled'
  if (progress.copies <= 1) {
    if (ended) return `Print — ${progress.stage}`
    if (progress.stage === 'running') return 'Printing'
    if (progress.stage === 'queued') return 'Queued'
    return 'Starting on the printer…'
  }
  if (ended) return `${progress.copies} prints — ${progress.stage}`
  const copies = progress.copies_detail ?? []
  const counted = (test: (copy: CopyProgress) => boolean) => copies.filter(test).length
  const parts = [`${progress.copies_completed} of ${progress.copies} prints done`]
  for (const [test, said] of [
    [(copy: CopyProgress) => copy.stage === 'running', 'printing'],
    [(copy: CopyProgress) => copy.stage === 'unknown' && !copy.message, 'starting'],
    [(copy: CopyProgress) => copy.stage === 'queued', 'queued'],
    [(copy: CopyProgress) => copy.stage === 'unknown' && !!copy.message, 'outcome not known'],
  ] as const) {
    const count = counted(test)
    if (count > 0) parts.push(`${count} ${said}`)
  }
  return parts.join(', ')
}

function headline(progress: PrintProgress): string {
  // #1049 — the run failed before it queued anything: there is no slice or queue entry,
  // only its reason, in `error_message`.
  if (progress.route === 'run') return 'Print failed before it was queued'
  if (progress.route === 'lan') return lanHeadline(progress)
  // The slice-and-queue route has no run: the queue item is the whole print, and until
  // a plate has sliced it does not exist yet. An all-plates print is still slicing until
  // one of its plates has an entry (#295).
  if (progress.copies > 1) {
    // One queue item per plate, each followed on its own (#200). A plate can fail or be
    // cancelled before it is ever queued, so an ended print says how it ended rather
    // than counting entries that will never arrive.
    if (progress.settled || progress.stage === 'failed' || progress.stage === 'cancelled') {
      return `${progress.copies} plates — ${progress.stage}`
    }
    const queued = queuedCount(progress)
    if (queued === 0) return 'Slicing…'
    if (queued < progress.copies) return `${queued} of ${progress.copies} plates queued`
    return `${progress.copies} plates queued`
  }
  if (progress.queue_item_id === null || progress.queue_item_id === undefined) {
    // A slice that failed or was cancelled never becomes a queue item.
    if (progress.stage === 'failed' || progress.stage === 'cancelled') {
      return `Slice — ${progress.stage}`
    }
    // Settled with nothing ended: Bambuddy has dropped the slice job (#898).
    if (progress.settled) return 'Slice job no longer in Bambuddy'
    return 'Slicing…'
  }
  return `Queue entry #${progress.queue_item_id}`
}

function copyLabel(copy: CopyProgress, plates: readonly OutputPlate[]): string {
  if (copy.plate_id !== null && copy.plate_id !== undefined) return plateLabel(plates, copy.plate_id)
  // The queue route repeats through `quantity` and carries no `copy_index`, so there is
  // nothing to number: the entry itself is the identity.
  if (copy.copy_index === null || copy.copy_index === undefined) return 'Copy'
  return `Copy ${copy.copy_index + 1}`
}

export function PrintProgressPanel({ progress, polling, plates = [] }: Props) {
  if (!progress) return null

  const copies = progress.copies_detail ?? []

  return (
    <div className="space-y-2 text-[13px]" data-testid="print-progress">
      <p className="flex items-center gap-2 font-medium">
        {polling && <Spinner />}
        <span>{headline(progress)}</span>
      </p>

      {copies.length > 0 && (
        <ul className="space-y-1 text-xs text-muted-foreground">
          {copies.map((copy, index) => (
            <li key={index} data-testid={`print-progress-copy-${index}`}>
              <span>
                {/* #10295 — only Bambuddy's queue picks a printer; a LAN run's is the one it was sent to. */}
                {copyLabel(copy, plates)} on{' '}
                {copy.printer_name ?? (progress.route === 'lan' ? 'the printer' : 'a printer Bambuddy picks')}
              </span>
              {copy.queue_entry_id ? (
                <>
                  {' as queue '}
                  <a
                    className="sb-num font-medium text-primary underline-offset-4 hover:underline"
                    href={queueEntryUrl(progress, copy.queue_entry_id)}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    #{copy.queue_entry_id}
                  </a>
                </>
              ) : null}
              {' · '}
              {copy.stage}
              {copy.waiting_reason && (
                <span className="mt-0.5 block text-muted-foreground">{copy.waiting_reason}</span>
              )}
            </li>
          ))}
        </ul>
      )}

      {(progress.error_message || progress.fix) && (
        // Read as the panel updates, not announced: the dialog around it says what ended.
        <Alert role={undefined} className="border-warn/40 bg-warn/10">
          <CircleAlertIcon aria-hidden="true" className="text-warn" />
          {progress.error_message && (
            <AlertTitle className="text-xs text-warn" data-testid="print-progress-error">
              {progress.error_message}
            </AlertTitle>
          )}
          {progress.fix && (
            <AlertDescription className="text-xs" data-testid="print-progress-fix">
              {progress.fix}
            </AlertDescription>
          )}
        </Alert>
      )}
    </div>
  )
}
