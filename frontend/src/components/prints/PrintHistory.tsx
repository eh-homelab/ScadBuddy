import { Children, type ReactNode, type Ref, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { useLatest } from '../../lib/useLatest'
import { api, ApiError } from '../../api/client'
import { listPrintGroups, type PrintGroup, type PrintGroupCopy } from '../../api/printGroups'
import type { Output, PrintPage, PrintProgress, PrintStage, PrintSummary, WaitingPrint } from '../../api/types'
import {
  apiFilters,
  clearPrintFilters,
  isFiltered,
  parsePrintsQuery,
  readStoredPrintsGroup,
  readStoredPrintsView,
  storePrintsGroup,
  storePrintsView,
  toPrintsParams,
  type PrintFilters,
  type PrintsQuery,
  type PrintsView,
} from '../../lib/printsQuery'
import { timeAgo } from '../../lib/format'
import { libraryOptionsScope } from '../../lib/printSource'
import { useAsync } from '../../lib/useAsync'
import { usePrintProgress } from '../../lib/usePrintProgress'
import { useSeen } from '../../lib/useSeen'
import { MediaLightbox } from '../media/MediaLightbox'
import type { Slide } from '../media/slides'
import { CircleAlertIcon, XIcon } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { Hint } from '../Hint'
import { Spinner } from '../ui/spinner'
import { MorePrints } from './MorePrints'
import { PrintFilterBar } from './PrintFilterBar'
import type { MoveWaiting } from './useWaitingPrints'
import { WaitingPrintItems } from './WaitingPrintItem'
import { LiveJobItem } from './LiveJobItem'
import { historyParts, type LiveJob } from './liveJobs'
import { PrintItem } from './PrintItem'
import { PrintStack } from './PrintStack'
import { usePagedList } from './usePagedList'
import { useRefreshOnJobChange } from './useRefreshOnJobChange'
import { coverSlides, printSlides, shownIn } from './prints'

const PAGE_SIZE = 24

interface Pages {
  /** The filters (and reload) these pages answer; a different one is still loading. */
  key: string
  items: PrintSummary[]
  next: string | null
  error?: Error
  /** The next page's fetch: in flight, or how it failed. */
  more?: 'loading' | Error
}

/**
 * How many pages one load reads past while they come back empty. The API examines at
 * most 200 linked prints a request, so a page can be empty and still have a cursor
 * (#308); past this many, Load more carries on.
 */
const EMPTY_PAGES_READ = 10

/** The next page with prints in it, reading past empty ones that still have a cursor. */
async function nonEmptyPage(filters: PrintFilters, cursor: string | null, recordsOnly: boolean): Promise<PrintPage> {
  let page = await api.listPrints(filters, { cursor, limit: PAGE_SIZE }, { recordsOnly })
  for (let read = 1; page.items.length === 0 && page.next_cursor !== null && read < EMPTY_PAGES_READ; read++) {
    page = await api.listPrints(filters, { cursor: page.next_cursor, limit: PAGE_SIZE }, { recordsOnly })
  }
  return page
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause))
}

/**
 * The print list for `filters`, a page at a time (cursor paging, plan §2.4). The first
 * page loads whenever the filters change; `loadMore` appends the next.
 */
function usePrintPages(filters: PrintFilters, recordsOnly: boolean) {
  const [nonce, setNonce] = useState(0)
  const key = `${JSON.stringify(filters)}#${recordsOnly}#${nonce}`
  const [pages, setPages] = useState<Pages>({ key: '', items: [], next: null })

  useEffect(() => {
    let cancelled = false
    nonEmptyPage(filters, null, recordsOnly).then(
      (page) => {
        if (!cancelled) setPages({ key, items: page.items, next: page.next_cursor })
      },
      (cause: unknown) => {
        if (!cancelled) setPages({ key, items: [], next: null, error: asError(cause) })
      },
    )
    return () => {
      cancelled = true
    }
    // `key` covers the filters and `recordsOnly`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  const current = pages.key === key
  const latest = useLatest({ pages, key, filters, recordsOnly, current })
  const loadMore = useCallback(() => {
    const { pages, key, filters, recordsOnly, current } = latest.current
    if (!current || pages.next === null || pages.more === 'loading') return
    const cursor = pages.next
    setPages({ ...pages, more: 'loading' })
    const settle = (next: (was: Pages) => Pages) =>
      setPages((was) => (was.key === key && was.next === cursor ? next(was) : was))
    nonEmptyPage(filters, cursor, recordsOnly).then(
      (page) =>
        settle((was) => {
          const seen = shownIn(was.items)
          return {
            key,
            items: [...was.items, ...page.items.filter((item) => !seen(item))],
            next: page.next_cursor,
          }
        }),
      (cause: unknown) => settle((was) => ({ ...was, more: asError(cause) })),
    )
  }, [latest])

  /**
   * #3745 — the first page read again in place: its prints replace the ones shown by
   * row `id` (#10126), a new one goes on top, and the rest and the cursor stay. Nothing
   * is cleared while it reads, so no row leaves the list for a moment.
   */
  const refresh = useCallback(() => {
    const { key, filters, recordsOnly, current } = latest.current
    if (!current) return
    nonEmptyPage(filters, null, recordsOnly).then(
      (page) =>
        setPages((was) => {
          if (was.key !== key || was.error) return was
          const fresh = new Map(page.items.map((item) => [item.id, item]))
          const kept = was.items.map((item) => fresh.get(item.id) ?? item)
          const shown = shownIn(was.items)
          return { ...was, items: [...page.items.filter((item) => !shown(item)), ...kept] }
        }),
      // The list shown stays; the next change reads again.
      () => undefined,
    )
  }, [latest])

  return {
    loading: !current,
    items: current ? pages.items : [],
    next: current ? pages.next : null,
    error: current ? pages.error : undefined,
    more: current ? pages.more : undefined,
    reload: () => setNonce((n) => n + 1),
    loadMore,
    refresh,
  }
}

/**
 * When the oldest loaded print that has a time started (or finished). A print with
 * none, such as an archive deleted in Bambuddy, is passed over; with none at all, null.
 */
function oldestTime(prints: PrintSummary[]): number | null {
  for (const print of [...prints].reverse()) {
    const time = Date.parse(print.started_at ?? print.completed_at ?? '')
    if (!Number.isNaN(time)) return time
  }
  return null
}

/**
 * An output that went to Bambuddy's queue (#89; the pipeline route went with #312), or
 * whose newest run failed before it queued anything (#1831): that run records nothing
 * else on the output, and its row shows the failure.
 */
function wasSent(output: Output): boolean {
  return Boolean(output.queue_item_id || (output.plates ?? []).length > 0 || output.failed_before_queueing)
}

/**
 * #310 — the print history: the global page, or with `fixedSlug` a template's Prints
 * tab. Filters and the view live in the URL (plan §2.7).
 *
 * #3745, #9561 — `live` are the prints with no outcome yet (`liveJobs`): they join the
 * same list, each print once (`historyParts`), in its Happening part: working and queued
 * jobs, a working job's archived print in its own row with the job's live state. The
 * finished prints follow under Happened.
 *
 * #11777 — `waiting` are ScadBuddy's own prints still to start: they follow the jobs under
 * Happening, on the unfiltered list (with `fixedSlug`, that template's). `onMoveWaiting`
 * changes their order (#11779).
 *
 * #9561 — with a group (the URL's, else the one this browser last chose), Happened lists
 * stacks from core's grouped read, and Happening stays flat. A 404 from that read means
 * core serves no stacks: the list stays flat and "Group by" is not offered.
 *
 * #10142 — with `recordsOnly` the list asks for ScadBuddy's own records only
 * (`RECORDS_ONLY_HEADER`), which core serves. Python's route answers that read 404,
 * because it reads Bambuddy: the list then shows nothing and calls `onNotServed`.
 */
export function PrintHistory({
  fixedSlug,
  live,
  waiting,
  onMoveWaiting,
  recordsOnly = false,
  onNotServed,
}: {
  fixedSlug?: string
  live?: readonly LiveJob[]
  waiting?: readonly WaitingPrint[]
  onMoveWaiting?: MoveWaiting
  recordsOnly?: boolean
  onNotServed?: () => void
}) {
  const [params, setParams] = useSearchParams()
  const parsed = useMemo(() => parsePrintsQuery(params), [params])
  // The URL's view wins; without one, the one this browser last chose.
  const view = params.has('view') ? parsed.view : (readStoredPrintsView() ?? parsed.view)
  const [groupsServed, setGroupsServed] = useState(true)
  const chosenGroup = params.has('group') ? parsed.group : (readStoredPrintsGroup() ?? parsed.group)
  const group = groupsServed ? chosenGroup : 'none'
  const query: PrintsQuery = { ...parsed, slug: fixedSlug ? '' : parsed.slug, view, group }
  const filters = useMemo(
    () => apiFilters(query, fixedSlug),
    // Each field on its own: `query` is rebuilt every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fixedSlug, query.slug, query.status, query.printer, query.from, query.to, query.q, query.file],
  )
  const pages = usePrintPages(filters, recordsOnly)
  const notServed = recordsOnly && pages.error instanceof ApiError && pages.error.status === 404
  const notServedLatest = useLatest(onNotServed)
  useEffect(() => {
    if (notServed) notServedLatest.current?.()
  }, [notServed, notServedLatest])
  const readGroups = useCallback(
    (cursor: string | null) => listPrintGroups(filters, group === 'family' ? 'family' : 'file', { cursor }),
    [filters, group],
  )
  const groups = usePagedList<PrintGroup>(
    group === 'none' ? null : `${group}|${JSON.stringify(filters)}`,
    readGroups,
    (stack) => stack.key,
  )
  if (!groups.served && groupsServed) setGroupsServed(false)
  const grouped = group !== 'none'
  // A group of queued copies only has no print yet: its rows stay under Happening.
  const stacks = groups.items.filter((stack) => stack.counts.total > stack.counts.queued)
  const templates = useAsync(() => (fixedSlug ? Promise.resolve([]) : api.listModels()), [fixedSlug], ['models'])
  const [lightbox, setLightbox] = useState<{ archiveId: number; slides: Slide[] } | null>(null)

  function setQuery(next: PrintsQuery, options?: { replace?: boolean }) {
    if (next.view !== query.view) storePrintsView(next.view)
    if (next.group !== query.group) storePrintsGroup(next.group)
    const out = toPrintsParams(fixedSlug ? { ...next, slug: '' } : next)
    // Cards is the default and left out, unless a stored List would then win over it.
    if (next.view === 'cards' && readStoredPrintsView() === 'list') out.set('view', 'cards')
    // Flat is the default and left out, unless a stored grouping would then win over it (#10120).
    if (next.group === 'none' && (readStoredPrintsGroup() ?? 'none') !== 'none') out.set('group', 'none')
    setParams(out, options)
  }

  // #10126 — a row with no archive has no media to read: PrintItem offers it no lightbox.
  function openMedia(print: PrintSummary) {
    if (print.archive_id === null) return
    openArchive(print.archive_id, coverSlides(print))
  }

  // #10119 — a printing stack copy's picture: its cover until the print's media is read.
  function openCopy(copy: PrintGroupCopy, alt: string) {
    if (copy.archive_id === null) return
    openArchive(copy.archive_id, copy.cover ? [{ key: 'cover', kind: 'image', src: copy.cover.full_url, alt }] : [])
  }

  function openArchive(archiveId: number, cover: Slide[]) {
    setLightbox({ archiveId, slides: cover })
    api.getPrint(archiveId).then(
      (detail) =>
        setLightbox((open) => (open?.archiveId === archiveId ? { archiveId, slides: printSlides(detail) } : open)),
      // The cover stays: it is still this print's image.
      () => undefined,
    )
  }

  // Every printer seen on this page so far, by id, named by the first print that has
  // its name. Kept across filter changes, so choosing one printer does not take the
  // others off the list: there is no printers API to ask instead.
  const [printers, setPrinters] = useState<Map<number, string | null>>(() => new Map())
  useEffect(() => {
    setPrinters((known) => {
      let next: Map<number, string | null> | null = null
      for (const { printer_id: id, printer_name: name } of pages.items) {
        if (id === null || (known.has(id) && (known.get(id) || !name))) continue
        next ??= new Map(known)
        next.set(id, name)
      }
      return next ?? known
    })
  }, [pages.items])
  const templateNames = useMemo(
    () => new Map((templates.data ?? []).map((model) => [model.slug, model.name])),
    [templates.data],
  )
  const filtered = isFiltered(query)
  const parts = historyParts(live ?? [], pages.items, filtered, fixedSlug)
  const waits = filtered ? [] : (waiting ?? []).filter((print) => !fixedSlug || print.slug === fixedSlug)
  useRefreshOnJobChange(live, () => {
    pages.refresh()
    if (grouped) groups.refresh()
  })
  const fileName =
    pages.items.find((print) => query.file !== '' && String(print.library_file_id) === query.file)
      ?.library_file_name ?? null
  // #1751 — one file's prints, and nothing else narrowing them: its Waiting row, as a template's.
  const waitingFile =
    query.file !== '' && !fixedSlug && !isFiltered({ ...query, file: '' }) ? Number(query.file) : null
  if (notServed) return null

  return (
    <>
      <PrintFilterBar
        query={query}
        onChange={setQuery}
        printers={printers}
        fileName={fileName}
        canGroup={groupsServed}
        templates={
          fixedSlug ? undefined : (templates.data ?? []).map((model) => ({ slug: model.slug, name: model.name }))
        }
      />

      {fixedSlug && !filtered && !pages.loading && !pages.error && (
        <Waiting slug={fixedSlug} prints={pages.items} complete={pages.next === null} />
      )}
      {waitingFile !== null && !pages.loading && !pages.error && (
        <LibraryWaiting fileId={waitingFile} name={fileName} prints={pages.items} complete={pages.next === null} />
      )}

      {(parts.happening.length > 0 || waits.length > 0 || (grouped ? stacks.length > 0 : parts.happened.length > 0)) && (
        <PrintsParts view={query.view}>
          <PrintsPart title="Happening" view={query.view}>
            {parts.happening.map((row) =>
              row.print ? (
                <PrintItem
                  key={row.key}
                  print={row.print}
                  live={row.live}
                  view={query.view}
                  templateName={fixedSlug ? undefined : templateLabel(row.print, templateNames)}
                  onOpenMedia={openMedia}
                />
              ) : (
                <LiveJobItem key={row.key} job={row.live} view={query.view} />
              ),
            )}
            {waits.length > 0 && <WaitingPrintItems prints={waits} view={query.view} move={onMoveWaiting} />}
          </PrintsPart>
          <PrintsPart title="Happened" view={query.view}>
            {grouped
              ? stacks.map((stack) => <PrintStack key={stack.key} group={stack} view={query.view} filters={filters} live={live} onOpenCopy={openCopy} />)
              : parts.happened.map(({ print, live: job }) => (
                  <PrintItem
                    key={print.id}
                    print={print}
                    live={job}
                    view={query.view}
                    templateName={fixedSlug ? undefined : templateLabel(print, templateNames)}
                    onOpenMedia={openMedia}
                  />
                ))}
          </PrintsPart>
        </PrintsParts>
      )}

      {(pages.loading || groups.loading) && (
        <div
          role="status"
          aria-label="Loading prints"
          className={
            query.view === 'cards' ? 'grid grid-cols-[repeat(auto-fill,minmax(min(18rem,100%),1fr))] gap-3' : 'flex flex-col gap-2'
          }
        >
          <span className="sr-only">Loading prints</span>
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className={cn('rounded-xl', query.view === 'cards' ? 'h-64' : 'h-24')} />
          ))}
        </div>
      )}

      {(pages.error ?? groups.error) && (
        <Alert className="border-warn/40 bg-warn/10 text-warn">
          <CircleAlertIcon aria-hidden="true" />
          <AlertDescription className="text-warn">
            <p>Could not load the prints: {(pages.error ?? groups.error)?.message}</p>
            <Button size="sm" variant="outline" className="mt-3 text-foreground" onClick={pages.error ? pages.reload : groups.reload}>
              Try again
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {!pages.loading &&
        !pages.error &&
        !groups.loading &&
        !groups.error &&
        (grouped ? stacks.length === 0 && groups.next === null : pages.items.length === 0 && pages.next === null) &&
        parts.happening.length === 0 &&
        waits.length === 0 && (
        <Card className="border border-dashed px-6 py-10 text-center ring-0">
          {filtered ? (
            <>
              <h2 className="text-base font-medium">No prints match</h2>
              <p className="mx-auto max-w-md text-sm text-muted-foreground">No print fits these filters.</p>
              <Button variant="outline" className="mx-auto" onClick={() => setQuery(clearPrintFilters(query))}>
                <XIcon aria-hidden="true" />
                Clear filters
              </Button>
            </>
          ) : (
            <>
              <h2 className="text-base font-medium">No prints yet</h2>
              <p className="mx-auto max-w-md text-sm text-muted-foreground">
                Prints of ScadBuddy outputs show up here once Bambuddy has archived them.
              </p>
            </>
          )}
        </Card>
      )}

      {grouped
        ? groups.next !== null && <MorePrints more={groups.more} onLoadMore={groups.loadMore} loaded={groups.items.length} />
        : pages.next !== null && <MorePrints more={pages.more} onLoadMore={pages.loadMore} loaded={pages.items.length} />}

      <MediaLightbox
        slides={lightbox?.slides ?? []}
        index={lightbox ? 0 : null}
        onClose={() => setLightbox(null)}
      />
    </>
  )
}

/** #9561 — the list's parts, Happening then Happened, as one region named "Prints". */
export function PrintsParts({ view, children }: { view: PrintsView; children: ReactNode }) {
  return (
    <div role="region" aria-label="Prints" data-view={view} className="flex flex-col gap-6">
      {children}
    </div>
  )
}

const LIST_CLASS: Record<PrintsView, string> = {
  cards: 'grid grid-cols-[repeat(auto-fill,minmax(min(18rem,100%),1fr))] gap-3',
  list: 'flex flex-col gap-2',
}

/**
 * #9561 — one part of the list, under its heading: Happening (printing, then queued) or
 * Happened (newest first). A part with no rows renders nothing.
 */
export function PrintsPart({ title, view, children }: { title: string; view: PrintsView; children: ReactNode }) {
  const id = useId()
  if (Children.toArray(children).length === 0) return null
  return (
    <section aria-labelledby={id}>
      <h2 id={id} className="mb-2 text-sm font-semibold">
        {title}
      </h2>
      <ul aria-label={title} className={LIST_CLASS[view]}>
        {children}
      </ul>
    </section>
  )
}


/**
 * The template a print was made from, or the Bambuddy library file it was (#976): by
 * the file's name, while Bambuddy still has the file (#1755).
 */
function templateLabel(print: PrintSummary, names: Map<string, string>): string {
  if (print.slug === null) return print.library_file_name ?? 'Bambuddy library file'
  return names.get(print.slug) ?? print.slug
}

/**
 * #310 — an output sent to Bambuddy that no print is linked to yet (plan §2.4: it is not
 * a print, so the list does not carry it). While older pages are still unloaded, only
 * outputs newer than the oldest print shown are judged: an older one's print may be on
 * a page not loaded yet. With no time to judge by, every one is shown.
 */
function Waiting({ slug, prints, complete }: { slug: string; prints: PrintSummary[]; complete: boolean }) {
  const outputs = useAsync(() => api.listOutputs(slug), [slug], [`model:${slug}`])
  const linked = new Set(prints.map((print) => print.output_id))
  const since = complete ? null : oldestTime(prints)
  const waiting = (outputs.data ?? []).filter(
    (output) =>
      wasSent(output) && !linked.has(output.id) && (since === null || Date.parse(output.created_at) >= since),
  )
  if (waiting.length === 0) return null
  return (
    <ul aria-label="Waiting for Bambuddy" className="mb-3 flex flex-col gap-2">
      {waiting.map((output) => (
        <OutputWaitingRow key={output.id} output={output} />
      ))}
    </ul>
  )
}

/**
 * #1751 — a library file's newest print that no listed print came from yet, as an
 * output's is above: its queue items are what the prints it made are linked by.
 */
function LibraryWaiting({
  fileId,
  name,
  prints,
  complete,
}: {
  fileId: number
  name: string | null
  prints: PrintSummary[]
  /** Every page is loaded: the run's print may be on one that is not, until then. */
  complete: boolean
}) {
  const subject = libraryOptionsScope(fileId)
  const { progress } = usePrintProgress(subject, complete)
  if (!complete || !progress) return null
  const items = new Set(progress.copies_detail?.map((copy) => copy.queue_entry_id) ?? [])
  if (progress.queue_item_id !== null && progress.queue_item_id !== undefined) items.add(progress.queue_item_id)
  if (prints.some((print) => print.queue_item_id !== null && items.has(print.queue_item_id))) return null
  // Done once its queue item went, it was looked for by its sliced file's hash (#1755): a
  // print linked that way names no queue item, so it is taken as this run's.
  if (progress.settled && progress.stage === 'done' && prints.some((print) => print.queue_item_id === null)) {
    return null
  }
  return (
    <ul aria-label="Waiting for Bambuddy" className="mb-3 flex flex-col gap-2">
      {/* Read on mount, unlike OutputWaitingRow: one row, not a list to read lazily (#1014). */}
      <WaitingRow name={name ?? `Library file ${fileId}`} progress={progress} />
    </ul>
  )
}

/** What a settled print with no print linked to it says instead of waiting (#898). */
const SETTLED_LABEL: Partial<Record<PrintStage, string>> = {
  done: 'Completed in Bambuddy',
  failed: 'Failed in Bambuddy',
  cancelled: 'Cancelled in Bambuddy',
}

/**
 * #898 — a row asks the progress read whether anything is still coming. Bambuddy expires
 * slice jobs and drops queue items, and once the read has settled no print will be linked
 * to this output, so a spinner there would wait forever. #954 — it follows the print
 * live, as the progress panel does, so the row changes without a reload.
 */
function OutputWaitingRow({ output }: { output: Output }) {
  // #1014 — each read is a Bambuddy read: a template with many waiting outputs reads
  // only the rows that come into view, not every one each time the tab opens.
  const row = useRef<HTMLLIElement>(null)
  const seen = useSeen(row)
  const { progress } = usePrintProgress(output.id, seen)
  return (
    <WaitingRow ref={row} name={output.name ?? output.id.slice(0, 8)} progress={progress} generated={output.created_at} />
  )
}

function WaitingRow({
  ref,
  name,
  progress,
  generated,
}: {
  ref?: Ref<HTMLLIElement>
  name: string
  progress: PrintProgress | null
  /** When the output was made; a library file's print has no such time. */
  generated?: string
}) {
  const settled = progress?.settled ? progress : null
  return (
    <li ref={ref}>
      <Card
        size="sm"
        className="flex-row flex-wrap items-center gap-x-3 gap-y-1 border border-dashed px-3 text-[13px] ring-0"
      >
        <span className="font-medium">{name}</span>
        {settled ? (
          settled.route === 'run' ? (
            // #1831 — the run failed in ScadBuddy, before Bambuddy had anything to show.
            <span className="text-xs text-warn">
              Print failed{settled.error_message ? `: ${settled.error_message}` : ''}
            </span>
          ) : (
            <Hint content={settled.error_message}>
              <span className="text-xs text-muted-foreground">{SETTLED_LABEL[settled.stage] ?? 'No longer in Bambuddy'}</span>
            </Hint>
          )
        ) : (
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <Spinner /> Waiting for Bambuddy
          </span>
        )}
        {generated && <span className="ml-auto text-xs text-muted-foreground">Generated {timeAgo(generated)}</span>}
      </Card>
    </li>
  )
}
