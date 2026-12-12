import { ChevronDownIcon, CircleAlertIcon } from 'lucide-react'
import { useCallback, useId, useState } from 'react'
import { Link } from 'react-router'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import {
  listPrintGroupCopies,
  type PrintGroup,
  type PrintGroupCopy,
  type PrintGroupCounts,
  type PrintGroupPrinter,
} from '../../api/printGroups'
import { formatDuration } from '../../lib/format'
import { JobMedia, MEDIA_COLUMN } from './JobMedia'
import type { LiveJob } from './liveJobs'
import type { PrintFilters, PrintsView } from '../../lib/printsQuery'
import { MorePrints } from './MorePrints'
import { PrintStatus } from './PrintStatus'
import { printerLabel, printPath } from './prints'
import { usePagedList } from './usePagedList'
import { useRefreshOnJobChange } from './useRefreshOnJobChange'

/** How many copies one read of an expanded stack asks for. */
const COPIES_PAGE = 24

const LEVEL_LABEL: Record<PrintGroup['level'], string> = { file: 'Same file', family: 'Family' }

const DASH = '—'

/**
 * #9561 — one stack of the grouped history (mockup option A): the newest copy's cover,
 * the group's name and level, the progress bar, the totals and a chip per printer. It
 * expands in place to its copies, read from core with the same filters.
 */
export function PrintStack({
  group,
  view,
  filters,
  live = [],
  onOpenCopy,
}: {
  group: PrintGroup
  view: PrintsView
  filters: PrintFilters
  /** The printers' working jobs (`liveJobs`): a printing copy shows its job's media. */
  live?: readonly LiveJob[]
  /** Opens a copy's photos and videos, from its picture (a copy with an archive only). */
  onOpenCopy?: (copy: PrintGroupCopy, label: string) => void
}) {
  const [open, setOpen] = useState(false)
  const copiesId = useId()
  const cards = view === 'cards'
  const piled = group.counts.total > 1
  return (
    <li data-group={group.key} className={cn('relative min-w-0', piled && 'pb-2', open && cards && 'col-span-full')}>
      {piled && (
        // The sheets under the card: a pile of copies, not one print.
        <>
          <div aria-hidden="true" className="absolute inset-x-4 bottom-0 h-6 rounded-b-xl border bg-card" />
          <div aria-hidden="true" className="absolute inset-x-2 bottom-1 h-6 rounded-b-xl border bg-card" />
        </>
      )}
      <Card className={cn('relative h-full gap-0 py-0', cards && !open ? 'flex-col' : 'flex-row flex-wrap items-start gap-3 p-2.5')}>
        <div className={cards && !open ? 'p-3 pb-0' : 'w-24 shrink-0 sm:w-28'}>
          <StackCover group={group} />
        </div>
        <div className={cn('min-w-0 flex-1', cards && !open && 'px-3 pt-2.5 pb-3')}>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h2 className="min-w-0 truncate text-sm font-medium">{group.name}</h2>
            <Badge variant="outline" className="font-normal text-muted-foreground">
              {LEVEL_LABEL[group.level]}
            </Badge>
          </div>
          <StackBar counts={group.counts} />
          <StackTotals counts={group.counts} />
          <PrinterChips printers={group.printers} />
          {!group.counted_all && (
            <p className="mt-1.5 flex items-center gap-1 text-xs text-warn">
              <CircleAlertIcon aria-hidden="true" className="size-3.5" />
              Counted the newest copies only.
            </p>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="mt-1.5 -ml-2 text-xs"
            aria-expanded={open}
            aria-controls={open ? copiesId : undefined}
            onClick={() => setOpen((was) => !was)}
          >
            <ChevronDownIcon aria-hidden="true" className={cn('transition-transform motion-reduce:transition-none', open && 'rotate-180')} />
            {open ? 'Hide copies' : 'Show copies'}
          </Button>
        </div>
        {open && (
          <div id={copiesId} className="w-full basis-full">
            <StackCopies group={group} filters={filters} live={live} onOpenCopy={onOpenCopy} />
          </div>
        )}
      </Card>
    </li>
  )
}

function StackCover({ group }: { group: PrintGroup }) {
  const frame = 'relative block aspect-[4/3] w-full overflow-hidden rounded-lg bg-muted'
  if (!group.cover) {
    return <div className={`${frame} flex items-center justify-center text-[11px] text-muted-foreground`}>No image</div>
  }
  return (
    <div className={frame}>
      <img src={group.cover.url} alt="" loading="lazy" className="size-full object-contain" />
    </div>
  )
}

/** The counts in words, in the bar's order; cancelled and unknown only when there are some. */
function countWords(counts: PrintGroupCounts): string[] {
  return [
    `${counts.done} done`,
    `${counts.failed} failed`,
    ...(counts.cancelled > 0 ? [`${counts.cancelled} cancelled`] : []),
    `${counts.printing} printing`,
    `${counts.queued} queued`,
    ...(counts.unknown > 0 ? [`${counts.unknown} unknown`] : []),
  ]
}

/**
 * The progress bar: done, failed and cancelled, printing, queued, each as wide as its
 * share of the total. Copies of unknown outcome leave the track bare.
 */
export function StackBar({ counts }: { counts: PrintGroupCounts }) {
  const total = Math.max(counts.total, 1)
  const segments = [
    { name: 'done', count: counts.done, className: 'bg-ok' },
    { name: 'failed', count: counts.failed + counts.cancelled, className: 'bg-warn' },
    { name: 'printing', count: counts.printing, className: 'bg-primary' },
    {
      name: 'queued',
      count: counts.queued,
      className: 'bg-[repeating-linear-gradient(135deg,var(--color-muted-foreground)_0_2px,transparent_2px_5px)] opacity-60',
    },
  ]
  return (
    <div role="img" aria-label={countWords(counts).join(', ')} className="mt-2 flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-muted">
      {segments.map((segment) => (
        <span
          key={segment.name}
          data-segment={segment.name}
          className={cn('h-full', segment.className)}
          style={{ width: `${(segment.count / total) * 100}%` }}
        />
      ))}
    </div>
  )
}

function StackTotals({ counts }: { counts: PrintGroupCounts }) {
  const facts = [
    ...countWords(counts).filter((words, i) => i < 2 || !words.startsWith('0 ')),
    `${counts.success_percent === null ? DASH : `${Math.round(counts.success_percent)}%`} success`,
    `avg ${counts.average_seconds === null ? DASH : formatDuration(counts.average_seconds)}`,
    `${counts.filament_grams === null ? DASH : Math.round(counts.filament_grams)} g`,
  ]
  return (
    <p data-testid="stack-totals" className="sb-num mt-1.5 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
      {facts.map((fact) => (
        <span key={fact}>{fact}</span>
      ))}
    </p>
  )
}

function printerName(printer: PrintGroupPrinter | PrintGroupCopy): string | null {
  return printer.printer_name ?? (printer.printer_id !== null ? printerLabel(printer.printer_id) : null)
}

function PrinterChips({ printers }: { printers: PrintGroupPrinter[] }) {
  if (printers.length === 0) return null
  return (
    <ul aria-label="Printers" className="mt-2 flex flex-wrap gap-1.5">
      {printers.map((printer) => {
        const name = printerName(printer) ?? 'Printer'
        const id = printer.printer ?? String(printer.printer_id)
        return (
          <li
            key={id}
            data-printer={id}
            aria-label={`${name}: ${printer.done} done, ${printer.failed} failed${printer.printing ? ', printing now' : ''}`}
            className="sb-num inline-flex items-center gap-1.5 rounded-md bg-muted px-1.5 py-0.5 text-[11px]"
          >
            {printer.printing && (
              <span data-printing="" aria-hidden="true" className="size-1.5 animate-pulse rounded-full bg-primary motion-reduce:animate-none" />
            )}
            <span aria-hidden="true">{name}</span>
            <span aria-hidden="true" className="text-ok">
              {printer.done}
            </span>
            {printer.failed > 0 && (
              <span aria-hidden="true" className="text-warn">
                {printer.failed}
              </span>
            )}
          </li>
        )
      })}
    </ul>
  )
}

const HAPPENING = new Set<PrintGroupCopy['status']>(['printing', 'queued'])

function copyId(copy: PrintGroupCopy): string {
  return copy.id
}

/** The stack's copies, the list's order: happening first, then happened, newest first. */
function StackCopies({
  group,
  filters,
  live,
  onOpenCopy,
}: {
  group: PrintGroup
  filters: PrintFilters
  live: readonly LiveJob[]
  onOpenCopy?: (copy: PrintGroupCopy, label: string) => void
}) {
  const read = useCallback(
    (cursor: string | null) => listPrintGroupCopies(group.key, filters, { cursor, limit: COPIES_PAGE }),
    [group.key, filters],
  )
  const copies = usePagedList(`${group.key}|${JSON.stringify(filters)}`, read, copyId)
  // A copy that ended shows its outcome while the stack stays open (#10120).
  useRefreshOnJobChange(live, copies.refresh)
  const jobs = jobsOf(live, copies.items)
  const ordered = [
    ...copies.items.filter((copy) => HAPPENING.has(copy.status)),
    ...copies.items.filter((copy) => !HAPPENING.has(copy.status)),
  ]
  return (
    <div className="border-t pt-2">
      {copies.loading && (
        <div role="status" aria-label="Loading copies" className="flex flex-col gap-1.5">
          <Skeleton className="h-8 rounded-md" />
          <Skeleton className="h-8 rounded-md" />
        </div>
      )}
      {copies.error && (
        <p role="alert" className="text-xs text-warn">
          Could not load the copies: {copies.error.message}{' '}
          <Button size="sm" variant="link" className="h-auto p-0 text-xs" onClick={copies.reload}>
            Try again
          </Button>
        </p>
      )}
      {ordered.length > 0 && (
        <ul aria-label={`Copies of ${group.name}`} className="flex flex-col divide-y">
          {ordered.map((copy) => (
            <CopyRow
              key={copyId(copy)}
              copy={copy}
              job={jobs.get(copyId(copy)) ?? null}
              label={copy.output_name ?? group.name}
              onOpenCopy={onOpenCopy}
            />
          ))}
        </ul>
      )}
      {!copies.loading && !copies.error && ordered.length === 0 && (
        <p className="text-xs text-muted-foreground">No copy matches.</p>
      )}
      {copies.next !== null && <MorePrints more={copies.more} onLoadMore={copies.loadMore} loaded={copies.items.length} />}
    </div>
  )
}

type WorkingJob = Extract<LiveJob, { kind: 'working' }>

/**
 * The working job each printing copy is (spec: a printing row in an expanded stack has
 * the Camera | Model switch), by copy id. A copy with an archive is its archive's job
 * (`archive:<id>`). A job that names no archive (`printer:<id>`) and that ScadBuddy's run
 * started (`scadbuddy.run_id`) goes to one copy at most, and a copy takes one job at most:
 * the newest-started printing copy of that run on the job's printer (#10122), else, for a
 * job with none, the newest one that names no printer and no other `printer:` job took
 * (#10130, #10136, #10140); in either case only when that copy has no archive, as an older one is stale
 * (#9643). A run prints one subject, so all its copies are in this stack, and the copies
 * come newest first, so its newest is in the first page holding any.
 */
function jobsOf(live: readonly LiveJob[], copies: readonly PrintGroupCopy[]): Map<string, WorkingJob> {
  const jobs = new Map<string, WorkingJob>()
  const printing = copies.filter((copy) => copy.status === 'printing')
  const newest = (job: WorkingJob, fits: (copy: PrintGroupCopy) => boolean): PrintGroupCopy | null => {
    let found: PrintGroupCopy | null = null
    for (const copy of printing) {
      if (copy.run_id !== job.card.printer.scadbuddy?.run_id || !fits(copy)) continue
      if (!found || startedMs(copy) > startedMs(found)) found = copy
    }
    return found
  }
  const unplaced: WorkingJob[] = []
  // Copies a `printer:` job took. The fallback passes over these only: a copy an `archive:` job
  // took is still the run's newest, so its archive stops the fallback there.
  const takenByPrinter = new Set<string>()
  for (const job of live) {
    if (job.kind !== 'working') continue
    if (!job.key.startsWith('printer:')) {
      const copy = printing.find((candidate) => candidate.archive_id !== null && job.key === `archive:${candidate.archive_id}`)
      if (copy) jobs.set(copyId(copy), job)
      continue
    }
    if (!job.card.printer.scadbuddy?.run_id) continue
    const own = newest(job, (copy) => copy.printer === job.card.printer.id)
    if (own === null) unplaced.push(job)
    else if (own.archive_id === null) {
      jobs.set(copyId(own), job)
      takenByPrinter.add(copyId(own))
    }
  }
  for (const job of unplaced) {
    const copy = newest(job, (candidate) => candidate.printer === null && !takenByPrinter.has(copyId(candidate)))
    if (copy && copy.archive_id === null) {
      jobs.set(copyId(copy), job)
      takenByPrinter.add(copyId(copy))
    }
  }
  return jobs
}

function startedMs(copy: PrintGroupCopy): number {
  const ms = copy.started_at === null ? NaN : Date.parse(copy.started_at)
  return Number.isNaN(ms) ? -Infinity : ms
}

/** One copy: its status and facts; a copy with an archive links to its print. */
function CopyRow({
  copy,
  job,
  label,
  onOpenCopy,
}: {
  copy: PrintGroupCopy
  job: WorkingJob | null
  label: string
  onOpenCopy?: (copy: PrintGroupCopy, label: string) => void
}) {
  const when = copy.started_at
    ? new Date(copy.started_at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
    : 'No start time'
  const facts = [
    printerName(copy),
    copy.seconds !== null ? formatDuration(copy.seconds) : null,
    copy.filament_grams !== null ? `${copy.filament_grams.toFixed(1)} g` : null,
  ].filter((fact): fact is string => fact !== null)
  return (
    <li data-status={copy.status} className="relative flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-xs">
      {job && (
        <div className={MEDIA_COLUMN}>
          <JobMedia
            card={job.card}
            picture={copy.cover?.url ?? job.card.printer.picture}
            label={label}
            outputId={copy.output_id}
            slug={copy.slug}
            onOpen={onOpenCopy && copy.archive_id !== null ? () => onOpenCopy(copy, label) : undefined}
          />
        </div>
      )}
      <PrintStatus status={copy.status} />
      {copy.archive_id !== null ? (
        <Link
          to={printPath(copy.archive_id)}
          className="font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {copy.started_at ? <time dateTime={copy.started_at}>{when}</time> : when}
        </Link>
      ) : (
        <span className="font-medium">{copy.started_at ? <time dateTime={copy.started_at}>{when}</time> : when}</span>
      )}
      <span className="sb-num flex flex-wrap gap-x-3 text-muted-foreground">
        {facts.map((fact) => (
          <span key={fact}>{fact}</span>
        ))}
      </span>
    </li>
  )
}
