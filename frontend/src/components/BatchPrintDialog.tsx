import { useEffect, useRef, useState } from 'react'
import { USER_ONLY } from '../agent/dom'
import { api, ApiError, batchQueuePoll, printRunPoll } from '../api/client'
import type { BatchItem, PrintBatch, PrintRun } from '../api/types'
import { formatDuration } from '../lib/format'
import { PrintPicker } from './PrintPicker'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Spinner } from './ui/spinner'

interface Props {
  /** The batch to show, kept in Postgres so a reload resumes it (#2672). */
  batchId: string
  /** Closed: the batch is forgotten, and whatever it queued stays queued. */
  onClose: () => void
}

/** Items still in the batch: a removed one leaves the strip and the review. */
function kept(batch: PrintBatch): BatchItem[] {
  return batch.items.filter((item) => !item.removed)
}

/** The last file chosen before `position`, whose choices carry forward as defaults. */
function carriedFor(batch: PrintBatch, position: number): BatchItem | null {
  const before = batch.items.filter((item) => item.position < position && !item.skipped && !item.removed && item.request)
  return before[before.length - 1] ?? null
}

/**
 * What the strip says about a file: chosen, skipped, not yet chosen, flagged (its print
 * would be refused) or warned (it queues, with something to set right first, which is
 * all a sliced file's mismatches ever are, #2671).
 */
function stateOf(item: BatchItem): 'chosen' | 'skipped' | 'flagged' | 'warned' | 'open' {
  if (item.skipped) return 'skipped'
  if ((item.problems ?? []).length > 0) return 'flagged'
  if (!item.request) return 'open'
  return (item.summary?.warnings ?? []).length > 0 ? 'warned' : 'chosen'
}

const STATE_LABEL = {
  chosen: 'chosen',
  skipped: 'skipped',
  flagged: 'would be refused',
  warned: 'chosen, with a warning',
  open: 'not chosen yet',
} as const

const STATE_MARK = { chosen: '✓ ', skipped: '', flagged: '⚠ ', warned: '! ', open: '' } as const

/**
 * #2672 — a batch print: one stepped print dialog over several library files. Each step
 * is the print dialog for one file, with Back, Skip and Next; the strip above it jumps to
 * any file and flags one whose check found something the run would refuse. The last step
 * is the review, where Queue all starts each chosen file's own print and reports each.
 * The batch and the step in view are saved as they change, so a reload resumes here.
 * Queue all runs on the server (#9479): the dialog reads the batch again while it runs,
 * and closing the dialog does not stop it.
 */
export function BatchPrintDialog({ batchId, onClose }: Props) {
  const [batch, setBatch] = useState<PrintBatch | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /** Queue all's POST is in flight. */
  const [starting, setStarting] = useState(false)
  /** Each started run as it stands, by id: the per-file result after Queue all. */
  const [runs, setRuns] = useState<Record<string, PrintRun>>({})

  /** The Queue all POST in flight, dropped when the dialog goes (#2718 review). */
  const queueRun = useRef<AbortController | null>(null)
  useEffect(() => () => queueRun.current?.abort(), [])
  /** Whether a Queue all was seen running, so its end remembers the plates once. */
  const followedQueue = useRef(false)
  /**
   * #9520 — each file's remembered choices from its step's Next, by position, saved only
   * once Queue all starts its print (`rememberStarted`): a cancelled batch saves none.
   */
  const remembers = useRef(new Map<number, () => void>())

  useEffect(() => {
    let live = true
    api
      .getPrintBatch(batchId)
      .then((next) => live && setBatch(next))
      .catch((cause: unknown) => {
        if (live) setError(cause instanceof ApiError ? cause.detail : 'Could not read the batch print.')
      })
    return () => {
      live = false
    }
  }, [batchId])

  // #9479 — while Queue all's workflow runs, the batch is read again until it ends, and
  // its end remembers each printer's plate, as a print does.
  const serverQueueing = batch?.queueing ?? false
  useEffect(() => {
    if (!serverQueueing) return
    followedQueue.current = true
    let live = true
    const timer = window.setTimeout(() => {
      api
        .getPrintBatch(batchId)
        .then((next) => {
          if (!live) return
          setBatch(next)
          if (!next.queueing && followedQueue.current) {
            followedQueue.current = false
            rememberBedTypes(next)
            rememberStarted(next, remembers.current)
          }
        })
        // A failed read is read again: the effect runs anew once the batch changes.
        .catch(() => live && setBatch((now) => (now ? { ...now } : now)))
    }, batchQueuePoll.intervalMs)
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [batchId, serverQueueing, batch])

  // Each started run, followed until it is queued or refused.
  const started = (batch?.items ?? []).flatMap((item) =>
    item.outcome?.status === 'started' && item.outcome.run_id ? [item.outcome.run_id] : [],
  )
  const following = started.filter((id) => !runs[id] || runs[id].status === 'running').join(',')
  /** At once for a run never read, then at the print follow's pace. */
  const readOnce = following !== '' && following.split(',').every((id) => runs[id])
  useEffect(() => {
    if (following === '') return
    let live = true
    const timer = window.setTimeout(() => {
      void Promise.all(following.split(',').map((id) => api.getPrintRun(id).catch(() => null))).then((read) => {
        if (!live) return
        setRuns((now) => {
          const next = { ...now }
          for (const run of read) if (run) next[run.id] = run
          return next
        })
      })
    }, readOnce ? printRunPoll.intervalMs : 0)
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [following, readOnce, runs])

  // A run that failed reopens its file, to edit and queue again: read the batch again
  // for it (#2718 review). One that may have queued stays started, so this reads once.
  const failedRuns = started.filter((id) => runs[id]?.status === 'failed').join(',')
  useEffect(() => {
    if (failedRuns === '') return
    let live = true
    api
      .getPrintBatch(batchId)
      .then((next) => live && setBatch(next))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [batchId, failedRuns])

  async function save(change: () => Promise<PrintBatch>) {
    setBusy(true)
    setError(null)
    try {
      setBatch(await change())
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.detail : 'Could not save the batch print.')
    } finally {
      setBusy(false)
    }
  }

  function close() {
    // A file still being checked may yet print: the batch is kept, so Queue all can
    // follow that run rather than a new batch queueing the file twice (#2718 review).
    // A removed one is not followed, as the backend's own check leaves it out (#3932 review).
    // A batch whose Queue all still runs is kept too: the server goes on sending it (#9479).
    if (!batch?.queueing && !batch?.items.some((item) => !item.removed && item.outcome?.status === 'pending')) {
      void api.deletePrintBatch(batchId).catch(() => undefined)
    }
    onClose()
  }

  if (!batch) {
    return (
      <Dialog
        open
        onOpenChange={(next) => {
          if (!next) onClose()
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Print files</DialogTitle>
          </DialogHeader>
          {error ? (
            <p role="alert" className="text-[13px] text-warn">
              {error}
            </p>
          ) : (
            <p className="flex items-center gap-2 text-[13px] text-subtle">
              <Spinner /> Reading the batch print
            </p>
          )}
        </DialogContent>
      </Dialog>
    )
  }

  const items = kept(batch)
  const total = batch.items.length
  /** Queue all is starting, or runs on the server: the batch does not change meanwhile. */
  const queueing = starting || batch.queueing
  /** The review is the step after the last file. */
  const reviewing = batch.step >= total || batch.status === 'queued'
  const current = reviewing ? undefined : batch.items.find((item) => item.position === batch.step)
  const goTo = (step: number) => void save(() => api.putPrintBatchStep(batchId, step))
  /** The next kept file after `position`, or the review. */
  const after = (position: number) => items.find((item) => item.position > position)?.position ?? total
  const before = (position: number) => [...items].reverse().find((item) => item.position < position)?.position

  const strip = (go: (step: number) => void) => (
    <nav aria-label="Batch files" className="mb-3 flex flex-wrap gap-1.5" data-testid="batch-strip">
      {items.map((item, at) => {
        const state = stateOf(item)
        const here = item.position === batch.step && !reviewing
        return (
          <button
            key={item.position}
            type="button"
            aria-current={here ? 'step' : undefined}
            aria-label={`File ${at + 1}: ${item.filename}, ${STATE_LABEL[state]}`}
            data-testid={`batch-step-${item.position}`}
            data-state={state}
            disabled={busy || queueing || batch.status === 'queued'}
            onClick={() => go(item.position)}
            className={`max-w-48 truncate rounded border px-2 py-0.5 text-[12px] ${
              here ? 'border-primary text-ink' : 'border-line text-subtle'
            } ${state === 'flagged' ? 'text-warn' : ''} ${state === 'skipped' ? 'line-through' : ''}`}
          >
            {STATE_MARK[state]}
            {at + 1}. {item.filename}
          </button>
        )
      })}
      <button
        type="button"
        aria-current={reviewing ? 'step' : undefined}
        data-testid="batch-step-review"
        disabled={busy || queueing || batch.status === 'queued'}
        onClick={() => go(total)}
        className={`rounded border px-2 py-0.5 text-[12px] ${reviewing ? 'border-primary text-ink' : 'border-line text-subtle'}`}
      >
        Review
      </button>
    </nav>
  )

  if (current) {
    const at = items.findIndex((item) => item.position === current.position)
    const own = current.request ?? null
    const carried = own === null ? carriedFor(batch, current.position) : null
    const back = before(current.position)
    return (
      <PrintPicker
        // Each file's step starts afresh, on its own seed.
        key={current.position}
        open
        source={{ kind: 'library', file: { id: current.library_file_id, filename: current.filename } }}
        onClose={close}
        onRan={() => undefined}
        batch={{
          title: `File ${at + 1} of ${items.length} — ${current.filename}`,
          strip: (jump) => (
            <>
              {strip(jump)}
              {error && (
                <p role="alert" className="mb-2 text-[13px] text-warn">
                  {error}
                </p>
              )}
            </>
          ),
          seed: own ?? carried?.request ?? null,
          seedIsOwn: own !== null,
          seedSlots: carried?.summary?.slots ?? [],
          onBack: back === undefined ? null : () => goTo(back),
          // One write each, the choice and the step together (#2718 review): a choice
          // saved with its step left behind would look lost.
          onSkip: () =>
            void save(() =>
              api.putPrintBatchItem(batchId, current.position, {
                skipped: true,
                removed: false,
                step: after(current.position),
              }),
            ),
          onNext: (choice, remember) => {
            if (remember) remembers.current.set(current.position, remember)
            else remembers.current.delete(current.position)
            void save(() =>
              api.putPrintBatchItem(batchId, current.position, {
                ...choice,
                skipped: false,
                removed: false,
                step: after(current.position),
              }),
            )
          },
          // Left through the strip: the choices go with the step, as with Next (#2718 review),
          // unless the file's print has started or may have, whose choices no longer change.
          onJump: (step, choice) =>
            choice && current.outcome?.status !== 'started' && current.outcome?.status !== 'pending'
              ? void save(() =>
                  api.putPrintBatchItem(batchId, current.position, { ...choice, skipped: current.skipped, removed: false, step }),
                )
              : goTo(step),
          last: after(current.position) === total,
          busy,
        }}
      />
    )
  }

  const queued = batch.status === 'queued'
  const toQueue = items.filter(
    (item) => !item.skipped && item.request && item.outcome?.status !== 'started',
  )
  const sentBefore = items.some((item) => item.outcome)

  async function queueAll() {
    const run = new AbortController()
    queueRun.current = run
    setStarting(true)
    setError(null)
    try {
      const started = await api.queuePrintBatch(batchId, run.signal)
      if (run.signal.aborted) return
      setBatch(started)
      // Every kept file had started already: nothing runs, so nothing is followed.
      if (!started.queueing) {
        rememberBedTypes(started)
        rememberStarted(started, remembers.current)
      }
    } catch (cause) {
      if (run.signal.aborted) return
      setError(cause instanceof ApiError ? cause.detail : 'Could not queue the batch print.')
    } finally {
      if (!run.signal.aborted) setStarting(false)
    }
  }

  return (
    // Escape and ✕ are Cancel, not Back (#2718 review).
    <Dialog
      open
      onOpenChange={(next) => {
        // While Queue all starts, its answer says whether the batch is kept; once it runs,
        // closing keeps it (`close`).
        if (!next && !starting) close()
      }}
    >
      <DialogContent showCloseButton={false} className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 sm:max-w-3xl">
        <DialogHeader className="shrink-0 border-b px-5 py-4">
          <DialogTitle>{queued ? 'Batch print queued' : `Review ${items.length} files`}</DialogTitle>
          <DialogDescription>
            {queued
              ? 'Each file went to its own print. One that was refused did not stop the rest.'
              : batch.queueing
                ? 'Queue all is sending each file to its own print, in turn. It goes on if you close this.'
                : sentBefore
                ? 'Some files are not queued yet. Edit a refused one, then Queue all again: a file still being checked is followed, never queued twice.'
                : 'Check each file, then Queue all. A file that is refused does not stop the rest.'}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {strip(goTo)}
          {error && (
            <p role="alert" className="mb-2 text-[13px] text-warn">
              {error}
            </p>
          )}
          <ul className="divide-y divide-line" aria-label="Files to print">
            {items.map((item) => (
              <ReviewRow
                key={item.position}
                item={item}
                run={item.outcome?.run_id ? runs[item.outcome.run_id] : undefined}
                queued={queued}
                sending={batch.queueing}
                busy={busy || queueing}
                onEdit={() => goTo(item.position)}
                onRemove={() =>
                  void save(() =>
                    api.putPrintBatchItem(batchId, item.position, {
                      request: item.request ?? null,
                      skipped: item.skipped ?? false,
                      removed: true,
                      summary: item.summary ?? null,
                      problems: item.problems ?? [],
                    }),
                  )
                }
              />
            ))}
          </ul>
        </div>
        <DialogFooter className="m-0 shrink-0 flex-row flex-wrap items-center justify-end px-5 py-3">
          {queued ? (
            <Button type="button" onClick={close}>
              Done
            </Button>
          ) : (
            <>
              <Button type="button" variant="outline" onClick={close} disabled={starting}>
                {batch.queueing ? 'Close' : 'Cancel'}
              </Button>
              {before(total) !== undefined && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => goTo(before(total) as number)}
                  disabled={queueing || busy}
                >
                  Back
                </Button>
              )}
              <Button
                type="button"
                onClick={() => void queueAll()}
                disabled={queueing || busy || toQueue.length === 0}
                data-testid="batch-queue-all"
                {...USER_ONLY}
              >
                {queueing && <Spinner />}
                {batch.queueing ? 'Queueing…' : `Queue all (${toQueue.length})`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ReviewRow({
  item,
  run,
  queued,
  sending,
  busy,
  onEdit,
  onRemove,
}: {
  item: BatchItem
  run: PrintRun | undefined
  queued: boolean
  /** Queue all runs on the server (#9479). */
  sending: boolean
  busy: boolean
  onEdit: () => void
  onRemove: () => void
}) {
  const summary = item.summary
  const problems = item.problems ?? []
  const details = [
    summary?.printer,
    summary?.plate,
    summary?.print_seconds ? formatDuration(summary.print_seconds) : null,
    summary?.filament_g ? `${Math.round(summary.filament_g * 10) / 10} g` : null,
  ].filter(Boolean)
  const overrides = item.request ? overridesOf(item.request) : []
  return (
    <li className="flex flex-wrap items-start gap-x-3 gap-y-1 py-2" data-testid={`batch-row-${item.position}`}>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] text-ink">{item.filename}</p>
        {item.skipped ? (
          <p className="text-[12px] text-subtle">Skipped: it is not queued.</p>
        ) : !item.request ? (
          <p className="text-[12px] text-warn">No choices yet: Edit it, or it is not queued.</p>
        ) : (
          <>
            {details.length > 0 && <p className="text-[12px] text-subtle">{details.join(' · ')}</p>}
            {(summary?.spools ?? []).length > 0 && (
              <p className="text-[12px] text-subtle">{(summary?.spools ?? []).join(', ')}</p>
            )}
            {overrides.length > 0 && (
              <p className="text-[12px] text-subtle" data-testid={`batch-overrides-${item.position}`}>
                {overrides.join(' · ')}
              </p>
            )}
          </>
        )}
        {problems.map((problem) => (
          <p key={problem} className="text-[12px] text-warn">
            ⚠ {problem}
          </p>
        ))}
        {!item.skipped &&
          (summary?.warnings ?? []).map((warning) => (
            <p key={warning} className="text-[12px] text-subtle">
              ! {warning}
            </p>
          ))}
        <Outcome item={item} run={run} sending={sending} />
      </div>
      {!queued && !locked(item) && (
        <div className="flex gap-1.5">
          <Button size="sm" onClick={onEdit} disabled={busy} aria-label={`Edit ${item.filename}`}>
            Edit
          </Button>
          <Button size="sm" variant="ghost" onClick={onRemove} disabled={busy} aria-label={`Remove ${item.filename}`}>
            Remove
          </Button>
        </div>
      )}
    </li>
  )
}

/**
 * #3799 — what a step chose over the template and the process, so a choice that went
 * missing shows before Queue all: left out, each is the template's or the process's.
 */
function overridesOf(request: NonNullable<BatchItem['request']>): string[] {
  const shown: string[] = []
  const supports = request.supports
  if (supports && !supports.enabled) shown.push('No supports')
  else if (supports) {
    // The angle and build-plate-only are step choices over the template too (#3932 review).
    const parts = [supports.type ? `${supports.type === 'tree' ? 'Tree' : 'Normal'} supports` : 'Supports on']
    if (supports.threshold_angle != null) parts.push(`${supports.threshold_angle}° threshold`)
    if (supports.on_build_plate_only != null) {
      parts.push(supports.on_build_plate_only ? 'on the build plate only' : 'everywhere')
    }
    shown.push(parts.join(', '))
  }
  const tower = request.prime_tower
  if (tower) {
    shown.push(!tower.enabled ? 'No prime tower' : tower.no_sparse_layers ? 'Prime tower, no sparse layers' : 'Prime tower')
  }
  if (request.print_sequence) shown.push(request.print_sequence === 'by object' ? 'By object' : 'By layer')
  // #2998 — any slicer setting by key.
  const settings = Object.entries(request.process_overrides ?? {})
  if (settings.length > 0) {
    shown.push(`Slicer settings: ${settings.map(([key, value]) => `${key} ${Array.isArray(value) ? value.join(',') : String(value)}`).join(', ')}`)
  }
  const profiles = request.filament_profiles ?? []
  if (profiles.length > 0) shown.push(`Filament ${profiles.length === 1 ? 'profile' : 'profiles'}: ${profiles.join(', ')}`)
  return shown
}

/**
 * #9476 — the plate each printer has on it once Queue all started its files, as a print
 * remembers it (`useRunPrint` `rememberBedType`): the last started file's, per printer.
 * Called when the dialog sees Queue all end (#9479). Best effort.
 */
function rememberBedTypes(batch: PrintBatch) {
  const last = new Map<number | string, string>()
  for (const item of batch.items) {
    const request = item.request
    const printer = request?.printer ?? request?.printer_id ?? null
    const bedType = request?.choices?.bed_type
    if (item.outcome?.status !== 'started' || printer === null || !bedType) continue
    last.set(printer, bedType)
  }
  for (const [printer, bedType] of last) void api.putPrinterBedType(printer, bedType).catch(() => undefined)
}

/**
 * #9520 — each started file's remembered choices, saved once (`remembers`, from its step's
 * Next), as a print saves them once it has started. Called where `rememberBedTypes` is.
 */
function rememberStarted(batch: PrintBatch, remembers: Map<number, () => void>) {
  for (const item of batch.items) {
    const remember = remembers.get(item.position)
    if (item.outcome?.status !== 'started' || !remember) continue
    remembers.delete(item.position)
    remember()
  }
}

/** A file whose print has started, or may have: its choices no longer change. */
function locked(item: BatchItem): boolean {
  return item.outcome?.status === 'started' || item.outcome?.status === 'pending'
}

/** What Queue all did with one file, and how its run ended once it has. */
function Outcome({ item, run, sending }: { item: BatchItem; run: PrintRun | undefined; sending: boolean }) {
  const outcome = item.outcome
  if (!outcome) return null
  if (outcome.status === 'pending' && sending && !outcome.detail) {
    // #9479 — the file Queue all is sending now.
    return (
      <p role="status" className="text-[12px] text-subtle" data-testid={`batch-outcome-${item.position}`}>
        Starting its print…
      </p>
    )
  }
  if (outcome.status === 'pending') {
    return (
      <p role="status" className="text-[12px] text-subtle" data-testid={`batch-outcome-${item.position}`}>
        Still being checked{outcome.detail ? `: ${outcome.detail}` : '.'} Queue all again to follow it.
      </p>
    )
  }
  if (outcome.status === 'refused' && outcome.stale) {
    // #3798 — edited since: the refusal was of other choices than these.
    return (
      <p role="status" className="text-[12px] text-subtle" data-testid={`batch-outcome-${item.position}`}>
        Edited since it was refused{outcome.detail ? ` (${outcome.detail})` : ''}. Queue all sends the new
        choices.
      </p>
    )
  }
  if (outcome.status !== 'started') {
    return (
      <p role="status" className="text-[12px] text-warn" data-testid={`batch-outcome-${item.position}`}>
        Not queued: {outcome.detail ?? 'the print failed before it was queued.'}
      </p>
    )
  }
  const text =
    run?.status === 'succeeded'
      ? 'Queued in Bambuddy.'
      : run?.status === 'failed'
        ? `Not queued: ${run.error?.detail ?? 'the print failed before it was queued.'}`
        : 'Queueing…'
  return (
    <p
      role="status"
      className={`text-[12px] ${run?.status === 'failed' ? 'text-warn' : 'text-ink'}`}
      data-testid={`batch-outcome-${item.position}`}
    >
      {text}
    </p>
  )
}
