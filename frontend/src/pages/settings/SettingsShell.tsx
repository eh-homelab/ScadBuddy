import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { SidebarMenuSub, SidebarMenuSubButton, SidebarMenuSubItem } from '@/components/ui/sidebar'
import { Skeleton } from '@/components/ui/skeleton'
import { AGENT_FIELD_HOME, SettingsAgentProvider } from './agentFields'
import { BambuddyResourcesProvider } from './bambuddyResources'
import { SettingsCacheProvider, useSettingsCache } from './cache'
import { SettingsCollapseProvider } from './collapse'
import { CollapseContext, useReveal } from './collapseState'
import { SettingsDirtyProvider, useDirtySections, useLeaveHolds } from './dirty'
import { AREAS, foldIdsOf, resolveLocation, SECTION_REGISTRY, type SettingsSection } from './registry'
import { sectionId, useSectionNav } from './sectionNav'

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
 * One section in its area. A `hideWhenEmpty` section whose body holds nothing (each of its
 * settings hid itself) is hidden, and so is its sub-nav link.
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

/** The sections that hold a field the agent's settings tools set: their areas are always mounted. */
const AGENT_SECTIONS: ReadonlySet<string> = new Set(Object.values(AGENT_FIELD_HOME).map((home) => home.section))

/**
 * #2171 — Settings by area: `/settings/<area>`, each area's sections under one sub-nav.
 * An area mounts when it is first opened and then stays mounted, hidden while another shows,
 * so a draft survives a switch. The areas that hold the agent's fields mount at once, so
 * `set_field` finds a live binding. The others wait: Tools & plugins and System are thousands
 * of rows, which made every Settings page slow to open. The leave guard asks only when
 * Settings itself is left.
 */
export function SettingsShell({ sections = SECTION_REGISTRY }: { sections?: readonly SettingsSection[] }) {
  const { pathname, hash } = useLocation()
  const navigate = useNavigate()
  const target = resolveLocation(pathname, hash, sections)
  const address = `/settings/${target.area}${target.hash}`
  /** The address is the one it resolves to: until then its hash may name an old anchor. */
  const resolved = `${pathname}${hash}` === address
  // Never an early return: the areas stay mounted through the redirect, so drafts survive.
  useEffect(() => {
    if (!resolved) void navigate(address, { replace: true })
  }, [resolved, address, navigate])

  const cache = useSettingsCache()
  const { settings } = cache
  const loaded = Boolean(settings)
  /** Loaded, at an address already redirected: what the hash names is a section here. */
  const ready = loaded && resolved
  const ai = useAiAvailability()
  // Not while its first read is out, nor when it answered unset up: Status & credentials says why.
  const down = ai.state === 'unavailable' || ai.state === 'unreachable'
  const collapse = useContext(CollapseContext)
  const dirtyIds = useDirtySections()
  const anyDirty = dirtyIds.length > 0
  // #7192 — unsaved work that is no settings form (a hosted plugin's draft files) holds a
  // leave too, but is never a dirty section.
  const holds = useLeaveHolds()
  const leaveHeld = anyDirty || holds.length > 0
  const titleOf = (id: string) => sections.find((section) => section.id === id)?.title ?? id

  // Grown during render, so the area the address names mounts in the same pass it shows.
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set([target.area]))
  if (!visited.has(target.area)) setVisited(new Set([...visited, target.area]))
  // Read from `sections` on each render, so a section list that gains an agent field mounts its area.
  const opened = useMemo(
    () =>
      new Set([...visited, ...sections.filter((section) => AGENT_SECTIONS.has(section.id)).map((section) => section.area)]),
    [visited, sections],
  )

  const shown = useMemo(
    () =>
      sections.filter(
        (section) => section.area === target.area && !(section.hideWhenEmpty && collapse?.empty.has(section.id)),
      ),
    [sections, target.area, collapse?.empty],
  )
  const shownIds = useMemo(() => shown.map((section) => section.id), [shown])

  const pane = useRef<HTMLDivElement>(null)
  const sectionNav = useRef<HTMLElement>(null)
  // #2173 — a section the address names is unfolded first, with any section around it;
  // useSectionNav then scrolls the pane to it.
  const reveal = useReveal()
  useEffect(() => {
    if (!ready || hash.length < 2) return
    reveal(sectionId(hash))
  }, [ready, hash, reveal])
  const { current: currentSection, go: goToSection } = useSectionNav(pane, sectionNav, shownIds, ready)

  // Another area opens at its top, unless the address names a section in it.
  const shownArea = useRef(target.area)
  useEffect(() => {
    if (shownArea.current === target.area) return
    shownArea.current = target.area
    const element = pane.current
    if (hash.length >= 2 || !element) return
    if (typeof element.scrollTo === 'function') element.scrollTo({ top: 0 })
    else element.scrollTop = 0
  }, [target.area, hash])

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

  // Only before the first answer: once the areas are mounted they hold drafts.
  if (!settings) {
    return (
      <div role="status" aria-busy="true" className="mx-auto max-w-page space-y-4 px-4 py-6">
        <span className="sr-only">Loading settings</span>
        <Skeleton className="h-6 w-32" />
        <Skeleton className="h-4 w-full max-w-prose" />
        {/* The areas' grid, so the page keeps its shape when the sections arrive. */}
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

  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      <nav aria-label="Settings areas" className="shrink-0 border-b py-2 md:w-52 md:border-r md:border-b-0 md:py-6">
        {/* A column from md up; below it one sideways-scrolling strip, with a fade on the
            right edge to say there is more. One list, so each link exists once. */}
        <SidebarMenuSub className="mx-0 flex-row overflow-x-auto border-l-0 px-4 [mask-image:linear-gradient(to_right,black_85%,transparent)] md:mx-3.5 md:flex-col md:overflow-visible md:border-l md:px-2.5 md:[mask-image:none]">
          {AREAS.map((area) => {
            const current = area.id === target.area
            const dirty = sections.some((section) => section.area === area.id && dirtyIds.includes(section.id))
            return (
              <SidebarMenuSubItem key={area.id} className="shrink-0">
                <SidebarMenuSubButton asChild isActive={current}>
                  <Link to={`/settings/${area.id}`} aria-current={current ? 'page' : undefined}>
                    {area.title}
                    {dirty && <Badge aria-label="unsaved" className="size-1.5 min-w-0 rounded-full p-0" />}
                  </Link>
                </SidebarMenuSubButton>
              </SidebarMenuSubItem>
            )
          })}
        </SidebarMenuSub>
      </nav>

      {/* `relative`: the sr-only boxes inside are placed in the pane, not the document,
          which they otherwise made taller than the window, so the window scrolled (#2345). */}
      <div ref={pane} className="sb-settings relative h-full min-h-0 min-w-0 flex-1 overflow-y-auto">
        <nav
          ref={sectionNav}
          aria-label="Settings sections"
          className="sticky top-0 z-10 border-b bg-background/95 backdrop-blur"
        >
          {/* #969: wraps from sm up so every section shows at a glance; on a phone it
              scrolls sideways, with a fade on the right edge to say there is more. */}
          <ul className="mx-auto flex max-w-page gap-1 overflow-x-auto px-4 py-2 [mask-image:linear-gradient(to_right,black_85%,transparent)] sm:flex-wrap sm:justify-center sm:overflow-visible sm:[mask-image:none]">
            {shown.map((section) => (
              <li key={section.id} className="shrink-0">
                <a
                  href={`#${section.id}`}
                  aria-current={currentSection === section.id ? 'location' : undefined}
                  onClick={(event) => {
                    event.preventDefault()
                    reveal(section.id)
                    goToSection(section.id, { inPlace: leaveHeld })
                  }}
                  // shadcn's tabs look (#3671): the section in view is the active tab. Links,
                  // not tabs: each moves to its section in this one page.
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-transparent px-2.5 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none aria-[current=location]:border-border aria-[current=location]:bg-background aria-[current=location]:text-foreground aria-[current=location]:shadow-sm dark:aria-[current=location]:bg-input/30"
                >
                  {section.title}
                  {dirtyIds.includes(section.id) && (
                    <Badge aria-label="unsaved" className="size-1.5 min-w-0 rounded-full p-0" />
                  )}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="mx-auto max-w-page px-4 py-6">
          <h1 className="font-heading text-xl font-semibold tracking-tight">Settings</h1>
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
                  {/* The drafts may be in hidden areas, and Load the latest drops them all. */}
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
            {AREAS.map((area) => {
              if (!opened.has(area.id)) return null
              const areaSections = sections.filter((section) => section.area === area.id)
              const nothingToShow =
                area.servedByAgent &&
                ai.state === 'not_configured' &&
                areaSections.length > 0 &&
                areaSections.every((s) => s.hideWhenEmpty && collapse?.empty.has(s.id))
              return (
                // #9469: the sections fill the width in columns of at least 36rem, each at most
                // 48rem wide so a lone column keeps its line length. They stay in order row by
                // row; the sections of a row share a top, which `sectionInView` reads as one row.
                <div
                  key={area.id}
                  data-area={area.id}
                  hidden={area.id !== target.area}
                  className="grid grid-cols-[repeat(auto-fill,minmax(min(36rem,100%),1fr))] items-start gap-4 [&>*]:max-w-3xl"
                >
                  {/* Announces the area on a switch; the page's h1 stays "Settings". */}
                  <h2 className="sr-only">{area.title}</h2>
                  {area.servedByAgent && down && (
                    <p role="status" className="col-span-full text-sm text-muted-foreground">
                      The assistant service is not answering: the settings it serves are hidden until it does.
                    </p>
                  )}
                  {nothingToShow && (
                    <p role="status" className="col-span-full text-sm text-muted-foreground">
                      Nothing here until the assistant service is set up.{' '}
                      <Link to="/settings/assistant#assistant-credentials" className="underline">
                        Status &amp; credentials
                      </Link>{' '}
                      says what it needs.
                    </p>
                  )}
                  {areaSections.map((section) => (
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
