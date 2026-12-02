import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDownIcon } from 'lucide-react'
import { Link, useLocation, useNavigate } from 'react-router'
import { useAiAvailability } from '../../agent/chat/availability'
import { McpAuthBanner } from '../../components/McpAuthBanner'
import { TipProvider } from '../../components/settings/form'
import { useLeaveGuard } from '../../lib/useLeaveGuard'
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
import { Card, CardContent } from '@/components/ui/card'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { AGENT_FIELD_HOME, SettingsAgentProvider } from './agentFields'
import { BambuddyResourcesProvider } from './bambuddyResources'
import { SettingsCacheProvider, useSettingsCache } from './cache'
import { SettingsCollapseProvider } from './collapse'
import { CollapseContext, useReveal } from './collapseState'
import { SettingsDirtyProvider, useDirtySections, useLeaveHolds } from './dirty'
import {
  foldIdsOf,
  groupOf,
  pageHref,
  pageOf,
  PAGES,
  resolveLocation,
  sectionId,
  SECTION_REGISTRY,
  type PageRef,
  type SettingsPage,
  type SettingsSection,
} from './registry'
import { highlightNext, SettingsSearch } from './search/SettingsSearch'
import { SettingsTree } from './SettingsTree'
import { useSectionNav } from './sectionNav'

/** Everything a Settings section reads, around the shell or a section rendered on its own. */
export function SettingsProviders({
  sections = SECTION_REGISTRY,
  children,
}: {
  sections?: readonly SettingsSection[]
  children: ReactNode
}) {
  const known = useMemo(() => foldIdsOf(sections), [sections])
  return (
    <SettingsCollapseProvider known={known}>
      <TipProvider>
        <SettingsDirtyProvider>
          <SettingsCacheProvider>
            <BambuddyResourcesProvider>
              <SettingsAgentProvider sections={sections}>{children}</SettingsAgentProvider>
            </BambuddyResourcesProvider>
          </SettingsCacheProvider>
        </SettingsDirtyProvider>
      </TipProvider>
    </SettingsCollapseProvider>
  )
}

/**
 * One section on its page. A `hideWhenEmpty` section whose body holds nothing (each of its
 * settings hid itself) is hidden.
 */
function SectionSlot({ section, children }: { section: SettingsSection; children: ReactNode }) {
  const context = useContext(CollapseContext)
  const setEmpty = context?.setEmpty
  const slot = useRef<HTMLDivElement>(null)
  const { id, hideWhenEmpty } = section
  useEffect(() => {
    const element = slot.current
    if (!hideWhenEmpty || !element || !setEmpty) return
    // Its body may come and go with the section's own loading, so the slot is watched.
    const read = () => {
      const body = document.getElementById(`${id}-body`)
      setEmpty(id, !body || !element.contains(body) || body.childElementCount === 0)
    }
    read()
    const observer = new MutationObserver(read)
    observer.observe(element, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [id, hideWhenEmpty, setEmpty])
  return (
    <div ref={slot} hidden={hideWhenEmpty && context?.empty.has(id)}>
      {children}
    </div>
  )
}

/** The sections that hold a field the agent's settings tools set: their pages are always mounted. */
const AGENT_SECTIONS: ReadonlySet<string> = new Set(Object.values(AGENT_FIELD_HOME).map((home) => home.section))

/** The page that says what the assistant service needs. */
const ASSISTANT_STATUS: PageRef = { group: 'assistant', page: 'status' }

/** One string per page, for the mounted set and comparisons. */
const pageKey = ({ group, page }: PageRef) => `${group}/${page}`

/**
 * #2171, #9493 — Settings by group and page: `/settings/<group>/<page>`, each page's sections
 * stacked. A page mounts when it is first opened and then stays mounted, hidden while another
 * shows, so a draft survives a switch. The pages that hold the agent's fields mount at once, so
 * `set_field` finds a live binding. The others wait: Tools & plugins and System are thousands
 * of rows, which made every Settings page slow to open. The leave guard asks only when
 * Settings itself is left.
 */
export function SettingsShell({ sections = SECTION_REGISTRY }: { sections?: readonly SettingsSection[] }) {
  const { pathname, hash } = useLocation()
  const navigate = useNavigate()
  const ai = useAiAvailability()
  // Not while its first read is out, nor when it answered unset up: Status & model says why.
  const down = ai.state === 'unavailable' || ai.state === 'unreachable'
  /** A page the tree leaves out: known before it mounts, so a hidden page is never mounted to find out. */
  const pageHidden = useCallback(
    (page: SettingsPage) => page.servedByAgent && ai.state === 'not_configured',
    [ai.state],
  )
  const target = resolveLocation(pathname, hash, sections, pageHidden)
  const targetKey = pageKey(target)
  const address = `${pageHref(target)}${target.hash}`
  /** The address is the one it resolves to: until then its hash may name an old anchor. */
  const resolved = `${pathname}${hash}` === address
  // Never an early return: the pages stay mounted through the redirect, so drafts survive.
  useEffect(() => {
    if (!resolved) void navigate(address, { replace: true })
  }, [resolved, address, navigate])

  const cache = useSettingsCache()
  const { settings } = cache
  const loaded = Boolean(settings)
  /** Loaded, at an address already redirected: what the hash names is a section here. */
  const ready = loaded && resolved
  const collapse = useContext(CollapseContext)
  const dirtyIds = useDirtySections()
  const anyDirty = dirtyIds.length > 0
  // #7192 — unsaved work that is no settings form (a hosted plugin's draft files) holds a
  // leave too, but is never a dirty section.
  const holds = useLeaveHolds()
  const leaveHeld = anyDirty || holds.length > 0
  const titleOf = (id: string) => sections.find((section) => section.id === id)?.title ?? id

  // Grown during render, so the page the address names mounts in the same pass it shows.
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set([targetKey]))
  if (!visited.has(targetKey)) setVisited(new Set([...visited, targetKey]))
  // Read from `sections` on each render, so a section list that gains an agent field mounts its page.
  const opened = useMemo(
    () => new Set([...visited, ...sections.filter((section) => AGENT_SECTIONS.has(section.id)).map(pageKey)]),
    [visited, sections],
  )

  // Search leaves out the sections of the pages `pageHidden` hides.
  const searchable = useMemo(
    () => sections.filter((section) => !pageHidden(pageOf(section)!)),
    [sections, pageHidden],
  )
  const targetPage = pageOf(target)!
  const breadcrumb = `${groupOf(target.group).title} › ${targetPage.title}`
  const [sheetOpen, setSheetOpen] = useState(false)
  /** Set when a search result closes the sheet and a control will take the focus, not the page button. */
  const [sheetSearched, setSheetSearched] = useState(false)
  const closeSheet = useCallback(() => setSheetOpen(false), [])
  const closeSheetForHit = useCallback((focusing: boolean) => {
    setSheetSearched(focusing)
    setSheetOpen(false)
  }, [])

  const pane = useRef<HTMLDivElement>(null)
  // #2173 — a section the address names is unfolded first, with any section around it;
  // useSectionNav then scrolls the pane to it.
  const reveal = useReveal()
  useEffect(() => {
    if (!ready || hash.length < 2) return
    reveal(sectionId(hash))
  }, [ready, hash, reveal])
  useSectionNav(pane, ready)

  // A result's highlight outlives the search field, so leaving Settings is what stops it.
  useEffect(() => () => highlightNext(), [])

  // Another page opens at its top, unless the address names a section in it.
  const shownPage = useRef(targetKey)
  useEffect(() => {
    if (shownPage.current === targetKey) return
    shownPage.current = targetKey
    const element = pane.current
    if (hash.length >= 2 || !element) return
    if (typeof element.scrollTo === 'function') element.scrollTo({ top: 0 })
    else element.scrollTop = 0
  }, [targetKey, hash])

  const guard = useLeaveGuard(leaveHeld, { within: '/settings' })

  // #1041 — a failed load is not "loading": say so, and offer the read again. Settings
  // is the page someone opens because something is wrong.
  if (cache.error && !settings) {
    return (
      <div role="alert" className="mx-auto max-w-lg px-4 py-16">
        <Card className="bg-warn/8 ring-warn/40">
          <CardContent>
            <p className="text-sm text-warn">Could not load settings: {cache.error.message}</p>
            <Button size="sm" variant="outline" className="mt-3" onClick={cache.reload}>
              Try again
            </Button>
          </CardContent>
        </Card>
      </div>
    )
  }

  // Only before the first answer: once the pages are mounted they hold drafts.
  if (!settings) {
    return (
      <div role="status" aria-busy="true" className="mx-auto max-w-page space-y-4 px-4 py-6">
        <span className="sr-only">Loading settings</span>
        <Skeleton className="h-6 w-32" />
        <Skeleton className="h-4 w-full max-w-prose" />
        {/* The pages' grid, so the page keeps its shape when the sections arrive. */}
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(36rem,100%),1fr))] items-start gap-4 [&>*]:max-w-3xl">
          {[0, 1, 2, 3].map((card) => (
            <Card key={card} className="gap-3">
              <CardContent className="space-y-3">
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-2/3" />
              </CardContent>
            </Card>
          ))}
        </div>
      </div>
    )
  }

  /** Search above the tree; its results take the tree's place while it holds text. */
  const column = (onPage?: () => void, onHit?: (focusing: boolean) => void) => (
    <SettingsSearch sections={searchable} onOpen={onHit}>
      <SettingsTree location={target} sections={sections} dirtyIds={dirtyIds} hidden={pageHidden} onNavigate={onPage} />
    </SettingsSearch>
  )

  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      {/* From md up the column; below it one button that opens the same column in a sheet. */}
      <div className="hidden shrink-0 md:block md:w-60 md:overflow-y-auto md:border-r md:py-6">{column()}</div>
      <div className="shrink-0 border-b px-4 py-2 md:hidden">
        <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
          <SheetTrigger asChild>
            <Button variant="outline" className="w-full min-w-0 justify-between font-normal">
              <span className="truncate">{breadcrumb}</span>
              <ChevronDownIcon aria-hidden className="text-muted-foreground" />
            </Button>
          </SheetTrigger>
          <SheetContent
            side="left"
            aria-describedby={undefined}
            className="gap-0 overflow-y-auto pb-4"
            onCloseAutoFocus={(event) => {
              // A page choice returns focus to the page button; a result's control keeps it.
              if (sheetSearched) event.preventDefault()
              setSheetSearched(false)
            }}
          >
            <SheetHeader className="pr-12">
              <SheetTitle>Settings</SheetTitle>
            </SheetHeader>
            {column(closeSheet, closeSheetForHit)}
          </SheetContent>
        </Sheet>
      </div>

      {/* `relative`: the sr-only boxes inside are placed in the pane, not the document,
          which they otherwise made taller than the window, so the window scrolled (#2345). */}
      <div ref={pane} className="sb-settings relative h-full min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-page px-4 py-6">
          <h1 className="font-heading text-xl font-semibold tracking-tight">
            <span className="text-muted-foreground">{groupOf(target.group).title}</span>
            {' › '}
            <span>{targetPage.title}</span>
          </h1>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground">
            Each setting says where its value comes from. A value saved here beats the deployment&rsquo;s{' '}
            <span className="sb-num">SCADBUDDY_*</span> variable until it is reset. The API keys are stored on
            the server and never sent back to the browser.
          </p>

          {/* #1921 — while /mcp takes calls without a token; re-read when the mode is saved. */}
          {ai.available && <McpAuthBanner className="mt-4" />}

          {cache.changedElsewhere && (
            <Card role="status" size="sm" className="mt-4 bg-primary/8 ring-primary/40">
              <CardContent className="flex flex-wrap items-center gap-3 text-xs">
                <span className="min-w-0 flex-1 basis-60">
                  Settings were changed elsewhere.
                  {/* The drafts may be in hidden pages, and Load the latest drops them all. */}
                  {dirtyIds.length > 0 &&
                    ` Your unsaved changes in ${dirtyIds.map(titleOf).join(', ')} are kept; Load the latest discards them.`}
                </span>
                <Button size="sm" onClick={cache.loadLatest}>
                  Load the latest
                </Button>
                <Button size="sm" variant="ghost" onClick={cache.keepMine}>
                  Keep mine
                </Button>
              </CardContent>
            </Card>
          )}

          <div className="mt-5">
            {PAGES.map((page) => {
              const key = pageKey({ group: page.group, page: page.id })
              if (!opened.has(key)) return null
              const pageSections = sections.filter((section) => pageKey(section) === key)
              const allEmpty =
                pageSections.length > 0 && pageSections.every((s) => s.hideWhenEmpty && collapse?.empty.has(s.id))
              return (
                // #9469: the sections fill the width in columns of at least 36rem, each at most
                // 48rem wide so a lone column keeps its line length.
                <div key={key} data-page={key} hidden={key !== targetKey} className="grid grid-cols-[repeat(auto-fill,minmax(min(36rem,100%),1fr))] items-start gap-4 [&>*]:max-w-3xl">
                  {/* The outline goes h1 (group › page), h2 (this page), h3 (each section). */}
                  <h2 className="sr-only">{page.title}</h2>
                  {page.servedByAgent && down && (
                    <p role="status" className="col-span-full text-sm text-muted-foreground">
                      The assistant service is not answering: the settings it serves are hidden until it does.
                    </p>
                  )}
                  {/* One line says why the page is empty. While the service is down, the line above says it. */}
                  {allEmpty && (!page.servedByAgent || ai.state === 'configured') && (
                    <p role="status" className="col-span-full text-sm text-muted-foreground">
                      {page.emptyNote ?? 'Nothing to set on this page yet.'}
                    </p>
                  )}
                  {allEmpty && page.servedByAgent && ai.state === 'checking' && (
                    <p role="status" className="col-span-full text-sm text-muted-foreground">
                      Waiting for the assistant service to answer…
                    </p>
                  )}
                  {allEmpty && page.servedByAgent && ai.state === 'not_configured' && (
                    <p role="status" className="col-span-full text-sm text-muted-foreground">
                      Nothing here until the assistant service is set up.{' '}
                      <Link to={pageHref(ASSISTANT_STATUS, 'assistant-credentials')} className="underline">
                        Status &amp; model
                      </Link>{' '}
                      says what it needs.
                    </p>
                  )}
                  {pageSections.map((section) => (
                    <SectionSlot key={section.id} section={section}>
                      <section.Component />
                    </SectionSlot>
                  ))}
                </div>
              )
            })}
          </div>
        </div>
      </div>

      <AlertDialog open={guard.pending !== null} onOpenChange={(open) => !open && guard.stay()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave without saving?</AlertDialogTitle>
            <AlertDialogDescription>
              {`Unsaved changes in ${[...dirtyIds.map(titleOf), ...holds].join(', ')} will be lost.`}{' '}
              {holds.length === 0 ? 'Save each section first to keep its changes.' : 'Save each section and file first to keep its changes.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Stay</AlertDialogCancel>
            {/* A plain button: an AlertDialogAction would also close the dialog, which is Stay. */}
            <Button variant="destructive" onClick={guard.leave}>
              Leave without saving
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
