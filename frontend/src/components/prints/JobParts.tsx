import { Link } from 'react-router'
import type { PrinterNow } from '../../api/types'
import { bambuddyLink } from '../../lib/bambuddyLinks'
import { formatDuration } from '../../lib/format'
import { NEW_TAB } from '../../lib/embed'
import { ExternalLinkIcon } from 'lucide-react'
import { printPath, scadbuddyJobPath } from './prints'

/** A working job's progress bar and its figures: printer, percent, layer and time left. */
export function JobProgress({ printer }: { printer: PrinterNow }) {
  const progress = printer.progress == null ? null : Math.max(0, Math.min(100, printer.progress))
  return (
    <>
      {progress !== null && (
        <div
          role="progressbar"
          aria-label={`${printer.name} progress`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress)}
          className="relative z-10 mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted"
        >
          <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${progress}%` }} />
        </div>
      )}
      <p className="sb-num mt-1 flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        <span>{printer.name}</span>
        {progress !== null && <span>{Math.round(progress)}%</span>}
        {printer.layer != null && printer.total_layers ? (
          <span>
            Layer {printer.layer}/{printer.total_layers}
          </span>
        ) : null}
        {printer.remaining_minutes != null && printer.remaining_minutes > 0 && (
          <span>{formatDuration(printer.remaining_minutes * 60)} left</span>
        )}
      </p>
    </>
  )
}

const JOB_LINK = 'font-medium text-primary underline-offset-4 hover:underline'

/**
 * #3743 — the job's name, as a link to where the job is: ScadBuddy's print of an
 * archive ScadBuddy linked; for ScadBuddy's own job (`scadbuddy`), its ScadBuddy page
 * ({@link scadbuddyJobPath}); for any other, its archive in Bambuddy (`/archives/{id}`
 * where Bambuddy has that page, else its archives page with the archive's number, on
 * the hostname framing ScadBuddy, in a new tab, which escapes the frame's sandbox).
 * A job with none of these is its name only.
 */
export function JobLink({ printer }: { printer: PrinterNow }) {
  if (!jobName(printer) && !jobLinked(printer)) return null
  return (
    <p className="mt-1 truncate">
      <JobAnchor printer={printer} className={JOB_LINK} />
    </p>
  )
}

/** The job has a page to link: ScadBuddy's, or Bambuddy's. */
function jobLinked(printer: PrinterNow): boolean {
  return (printer.linked && printer.archive_id != null) || printer.scadbuddy != null || printer.bambuddy_url != null
}

/** {@link JobLink}'s link alone, for a list row's heading (#3745). */
export function JobAnchor({ printer, className }: { printer: PrinterNow; className: string }) {
  const name = jobName(printer)
  const inside =
    printer.linked && printer.archive_id != null
      ? printPath(printer.archive_id)
      : printer.scadbuddy
        ? scadbuddyJobPath(printer.scadbuddy)
        : null
  if (inside) {
    return (
      <Link to={inside} className={className}>
        {name ?? 'This print'}
      </Link>
    )
  }
  if (printer.bambuddy_url) {
    // A Bambuddy before 1.3.0 has no page per archive: the server then links its
    // archives page, says so (`bambuddy_archive_page`, #5840), and the archive to look
    // for there is named in the link (#2930).
    const archivePage = printer.bambuddy_archive_page
    const label = name ?? 'This print'
    return (
      <a
        href={bambuddyLink(printer.bambuddy_url)}
        {...NEW_TAB}
        className={className}
        aria-label={
          archivePage ? `${label}, in Bambuddy` : `${label}, archive ${printer.archive_id} in Bambuddy's archives`
        }
      >
        {archivePage ? label : `${label} · archive ${printer.archive_id}`}
        <ExternalLinkIcon aria-hidden="true" className="ml-1 inline size-3 align-baseline" />
      </a>
    )
  }
  return <>{name ?? 'A print'}</>
}

/** What a working job is called: its name, else its archive; `null` with neither. */
export function jobName(printer: PrinterNow): string | null {
  return printer.job_name ?? (printer.archive_id != null ? `Archive ${printer.archive_id}` : null)
}
