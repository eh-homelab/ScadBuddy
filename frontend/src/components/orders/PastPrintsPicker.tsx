import { useEffect, useId, useMemo, useState } from 'react'
import { Check, ChevronRightIcon } from 'lucide-react'
import { api } from '../../api/client'
import type { ArchiveOutcome, FarmArchivesQuery } from '../../api/types'
import { timeAgo } from '../../lib/format'
import { ANY_TIME, resolveOpenRange, type TimeRange } from '../../lib/timeRange'
import { useAsync } from '../../lib/useAsync'
import { fixed } from '../search/fields'
import { ListSearch } from '../search/ListSearch'
import type { QueryField } from '../search/QueryBox'
import { TimeRangePicker } from '../search/TimeRangePicker'
import { Button } from '@/components/ui/button'
import {
  ANY_STATUS,
  displayName,
  groupAttempts,
  HIDDEN_BY_DEFAULT,
  plateOf,
  readPastQuery,
  STATUSES,
  statusShown,
  type AttemptGroup,
} from './pastPrintGroups'

/** How many archives a page lists; "Load more" adds as many again, up to the route's 200. */
const PAGE = 50
const MOST = 200

function minutes(seconds: number | null | undefined): string {
  if (!seconds) return ''
  const total = Math.round(seconds / 60)
  return total >= 60 ? `${Math.floor(total / 60)} h ${total % 60} min` : `${total} min`
}

/** The route's day (`YYYY-MM-DD`, of `created_at` in UTC) that holds `d`. */
const utcDay = (d: Date) => d.toISOString().slice(0, 10)

/**
 * The Add item dialog's "Past prints" (#4777, order operations spec 2026-11-07 §3.2), also
 * Import print's and Open a mesh's: every Bambuddy archive, ScadBuddy's or not
 * (`GET /farm/archives`), newest first. One query box filters them (#10950): `printer:` and
 * `project:` go to the route, `status:` and the free text (the name) are applied here, and
 * the time range goes to the route by day (an end of `now` stays open) and here by the hour. Failed and cancelled prints
 * show only for a `status:` token. Attempts of one job are one row with its older attempts
 * under it. The filters are this component's state, not the page's URL. One archive is
 * picked; the backend makes it an item of the output or library file that printed it, or of
 * a copy of its file in the native library.
 */
export function PastPrintsPicker({
  open,
  picked,
  onPick,
  disabled,
  unlinkedOnly = false,
  scrolls = true,
}: {
  open: boolean
  picked: ArchiveOutcome | null
  onPick: (next: ArchiveOutcome | null) => void
  disabled?: boolean
  /** #4698 — lists only the archives no print link names (`scadbuddy_print` not true). */
  unlinkedOnly?: boolean
  /** False leaves the list at its full height, for a host whose body scrolls already. */
  scrolls?: boolean
}) {
  const [text, setText] = useState('')
  const [range, setRange] = useState<TimeRange>(ANY_TIME)
  const [limit, setLimit] = useState(PAGE)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())

  const printers = useAsync(() => (open ? api.listPrinters() : Promise.resolve([])), [open])
  const projects = useAsync(() => (open ? api.getProjects() : Promise.resolve(null)), [open])
  const printerChoices = useMemo(
    () => (printers.data ?? []).flatMap((p) => (typeof p.bambuddy_printer_id === 'number' ? [{ id: p.bambuddy_printer_id, name: p.name }] : [])),
    [printers.data],
  )
  const projectChoices = useMemo(() => (projects.data?.projects ?? []).map((p) => ({ id: p.id, name: p.name })), [projects.data])

  const fields = useMemo<QueryField[]>(
    () => [
      { key: 'status', label: 'Status', values: fixed(STATUSES) },
      { key: 'printer', label: 'Printer', values: fixed(printerChoices.map((p) => ({ value: String(p.id), label: p.name }))) },
      { key: 'project', label: 'Project', values: fixed(projectChoices.map((p) => ({ value: String(p.id), label: p.name }))) },
    ],
    [printerChoices, projectChoices],
  )
  const query = useMemo(() => readPastQuery(text, printerChoices, projectChoices), [text, printerChoices, projectChoices])
  // A relative range (`now-7d`) is resolved when it is picked, not on each render.
  const sides = useMemo(() => resolveOpenRange(range, new Date()), [range])

  const filters = useMemo<FarmArchivesQuery>(
    () => ({
      ...(sides.from ? { date_from: utcDay(sides.from) } : {}),
      ...(sides.to && range.to !== 'now' ? { date_to: utcDay(sides.to) } : {}),
      ...(query.printer !== undefined ? { printer_id: query.printer } : {}),
      ...(query.project !== undefined ? { project_id: query.project } : {}),
    }),
    [sides, range.to, query.printer, query.project],
  )
  useEffect(() => setLimit(PAGE), [filters])

  const listed = useAsync(() => (open ? api.listFarmArchives(filters, { limit }) : Promise.resolve([] as ArchiveOutcome[])), [open, filters, limit])
  // The last answer stays on screen while another loads, so the list never blinks.
  const [lastPage, setLastPage] = useState(listed.data)
  if (listed.data && listed.data !== lastPage) setLastPage(listed.data)
  const page = listed.data ?? (listed.loading ? lastPage : undefined)
  // #5992: with `unlinkedOnly`, a full page of ScadBuddy's own prints lists nothing to
  // pick, so the next page is read until one passes, or the route's most.
  const allLinked = unlinkedOnly && !!listed.data && listed.data.length === limit && listed.data.every((a) => a.scadbuddy_print === true)
  useEffect(() => {
    if (allLinked && limit < MOST) setLimit((n) => Math.min(n + PAGE, MOST))
  }, [allLinked, limit])

  const { groups, hidden } = useMemo(() => {
    const q = query.free.trim().toLocaleLowerCase()
    const from = sides.from?.getTime() ?? -Infinity
    // A range that ends now keeps ending now: an archive made after the pick still shows.
    const to = range.to === 'now' ? Infinity : (sides.to?.getTime() ?? Infinity)
    const kept = (page ?? []).filter((a) => {
      if (unlinkedOnly && a.scadbuddy_print === true) return false
      const at = Date.parse(a.created_at ?? '')
      if (!Number.isNaN(at) && (at < from || at > to)) return false
      return !q || (a.print_name ?? '').toLocaleLowerCase().includes(q) || displayName(a).toLocaleLowerCase().includes(q)
    })
    const shown = kept.filter((a) => statusShown(a.status, query.statuses))
    const hidden = query.statuses.length === 0 ? kept.filter((a) => HIDDEN_BY_DEFAULT.has(a.status ?? '')).length : 0
    return { groups: groupAttempts(shown), hidden }
  }, [page, query.free, query.statuses, range.to, sides, unlinkedOnly])

  const printerName = (id: number | null | undefined) => printerChoices.find((p) => p.id === id)?.name ?? (id ? `Printer ${id}` : 'No printer')
  const filtered = text.trim() !== '' || range.from !== '' || range.to !== ''

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ListSearch
        label="Past print filters"
        boxLabel="Search past prints"
        placeholder="Search names, or key:value"
        value={text}
        fields={fields}
        onChange={(next) => setText(next)}
        filtered={filtered}
        onClear={() => {
          setText('')
          setRange(ANY_TIME)
        }}
      >
        <TimeRangePicker anyTime value={range} onChange={setRange} />
      </ListSearch>
      {listed.error ? (
        <p className="text-xs text-warn">Could not list the past prints: {listed.error.message}</p>
      ) : !page ? (
        <p className="text-[13px] text-muted-foreground">Loading past prints…</p>
      ) : groups.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">No past print matches{page.length > 0 ? ' in the prints listed' : ''}.</p>
      ) : (
        <ul aria-label="Past prints" className={`flex flex-col rounded-md border ${scrolls ? 'max-h-72 overflow-y-auto' : ''}`}>
          {groups.map((group) => (
            <AttemptRow
              key={group.key}
              group={group}
              picked={picked}
              onPick={onPick}
              disabled={disabled}
              holdsPick={group.older.some((a) => a.id === picked?.id)}
              open={expanded.has(group.key) || group.older.some((a) => a.id === picked?.id)}
              onToggle={() =>
                setExpanded((s) => {
                  const next = new Set(s)
                  if (next.has(group.key)) next.delete(group.key)
                  else next.add(group.key)
                  return next
                })
              }
              printerName={printerName}
            />
          ))}
        </ul>
      )}
      {page && hidden > 0 && (
        <p className="text-xs text-muted-foreground">
          {hidden === 1 ? '1 failed or cancelled print is hidden.' : `${hidden} failed or cancelled prints are hidden.`}{' '}
          <button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={() => setText((t) => `${t.trim()} status:${ANY_STATUS}`.trim())}>
            Show them
          </button>
        </p>
      )}
      {page && page.length >= limit && limit < MOST && (
        <Button type="button" variant="ghost" size="sm" className="self-start" onClick={() => setLimit((n) => Math.min(n + PAGE, MOST))}>
          Load more
        </Button>
      )}
    </div>
  )
}

/** One job: its newest attempt, and its older attempts under it once opened. */
function AttemptRow({
  group,
  picked,
  onPick,
  disabled,
  holdsPick,
  open,
  onToggle,
  printerName,
}: {
  group: AttemptGroup
  picked: ArchiveOutcome | null
  onPick: (next: ArchiveOutcome | null) => void
  disabled?: boolean
  /** The picked print is one of the older attempts: they stay shown, so the toggle is off. */
  holdsPick: boolean
  open: boolean
  onToggle: () => void
  printerName: (id: number | null | undefined) => string
}) {
  const listId = useId()
  const name = displayName(group.head)
  const count = group.older.length + 1
  return (
    <li className="border-b last:border-b-0">
      <div className="flex items-start">
        <Attempt archive={group.head} picked={picked} onPick={onPick} disabled={disabled} printerName={printerName} named />
        {group.older.length > 0 && (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            aria-label={`${count} attempts of ${name}`}
            disabled={holdsPick}
            title={holdsPick ? 'The picked print is an older attempt, so they stay shown.' : undefined}
            className="mt-1.5 mr-2 inline-flex shrink-0 items-center gap-0.5 rounded-sm px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent disabled:hover:text-muted-foreground"
            onClick={onToggle}
          >
            <ChevronRightIcon aria-hidden="true" className={`size-3.5 transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`} />
            {count} attempts
          </button>
        )}
      </div>
      {open && group.older.length > 0 && (
        <ul id={listId} aria-label={`Older attempts of ${name}`} className="border-t border-dashed bg-muted/30 pl-6">
          {group.older.map((archive) => (
            <li key={archive.id}>
              <Attempt archive={archive} picked={picked} onPick={onPick} disabled={disabled} printerName={printerName} />
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}

/** A pickable archive: its name first (a head row only), then its plate and file name, then
 * how it went. */
function Attempt({
  archive,
  picked,
  onPick,
  disabled,
  printerName,
  named = false,
}: {
  archive: ArchiveOutcome
  picked: ArchiveOutcome | null
  onPick: (next: ArchiveOutcome | null) => void
  disabled?: boolean
  printerName: (id: number | null | undefined) => string
  named?: boolean
}) {
  const on = picked?.id === archive.id
  const name = displayName(archive)
  const plate = plateOf(archive)
  const file = archive.print_name && archive.print_name !== name ? archive.print_name : ''
  const when = archive.completed_at ?? archive.created_at
  const source = [plate ? `Plate ${plate}` : '', file].filter(Boolean).join(' · ')
  return (
    <button
      type="button"
      aria-pressed={on}
      disabled={disabled}
      data-testid={`past-${archive.id}`}
      className={`flex w-full min-w-0 flex-1 items-start gap-2 px-3 py-1.5 text-left text-sm focus-visible:outline-none ${on ? 'bg-primary/10 shadow-[inset_3px_0_0_var(--primary)]' : 'hover:bg-muted focus-visible:bg-muted'}`}
      onClick={() => onPick(on ? null : archive)}
    >
      <Check aria-hidden="true" data-testid={on ? 'past-picked-mark' : undefined} className={`mt-0.5 size-4 shrink-0 text-primary ${on ? '' : 'invisible'}`} />
      <span className="flex min-w-0 flex-1 flex-col">
        {named && (
          <span className="font-medium [overflow-wrap:anywhere]" title={name}>
            {name}
          </span>
        )}
        {/* A long Bambu name wraps anywhere, so its plate part stays on screen (#7429). */}
        {source && <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{source}</span>}
        <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {[
            archive.status ?? 'unknown status',
            printerName(archive.printer_id),
            minutes(archive.actual_time_seconds ?? archive.print_time_seconds),
            archive.filament_used_grams ? `${archive.filament_used_grams.toFixed(1)} g` : '',
            when ? timeAgo(when) : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </span>
    </button>
  )
}
