import { ChevronRightIcon } from 'lucide-react'
import { Link } from 'react-router'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import { GROUPS, pageHref, pagesOf, type PageRef, type SettingsLocation, type SettingsPage, type SettingsSection } from './registry'

const DOT = <Badge aria-label="unsaved" className="ml-auto size-1.5 min-w-0 shrink-0 rounded-full p-0" />

/** One row of the tree: a link that never wraps, its full title on hover. */
const ROW =
  'flex h-8 min-w-0 items-center gap-1.5 rounded-md px-2 text-sm outline-hidden transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring'

/**
 * #9493 — Settings' nav: every group on one line, and the open group (the one that holds the
 * page shown) with its pages under it. A group's row opens its first page `hidden` leaves.
 * `hidden` pages are left out, but never the page shown; a group with no page left is left
 * out too. A dot marks a page with a draft and its group.
 */
export function SettingsTree({
  location,
  sections,
  dirtyIds,
  hidden,
  onNavigate,
}: {
  location: SettingsLocation
  sections: readonly SettingsSection[]
  dirtyIds: readonly string[]
  hidden: (page: SettingsPage) => boolean
  onNavigate?: () => void
}) {
  const isShown = (page: SettingsPage) => page.group === location.group && page.id === location.page
  const dirty = (ref: { group: string; page?: string }) =>
    sections.some(
      (section) =>
        section.group === ref.group && (ref.page === undefined || section.page === ref.page) && dirtyIds.includes(section.id),
    )

  return (
    <nav aria-label="Settings pages" className="px-2 md:px-3">
      <ul className="flex flex-col gap-0.5">
        {GROUPS.map((group) => {
          const pages = pagesOf(group.id).filter((page) => isShown(page) || !hidden(page))
          if (pages.length === 0) return null
          const open = group.id === location.group
          const first: PageRef = { group: group.id, page: pages[0]!.id }
          return (
            <li key={group.id}>
              <Link
                to={pageHref(first)}
                title={group.title}
                onClick={onNavigate}
                className={cn(ROW, open ? 'font-medium text-foreground' : 'text-muted-foreground')}
              >
                <ChevronRightIcon
                  aria-hidden
                  className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none', open && 'rotate-90')}
                />
                <span className="truncate">{group.title}</span>
                {dirty({ group: group.id }) && DOT}
              </Link>
              {open && (
                <ul className="mt-0.5 mb-1.5 ml-[0.9rem] flex flex-col gap-0.5 border-l border-sidebar-border pl-2">
                  {pages.map((page) => {
                    const current = isShown(page)
                    return (
                      <li key={page.id}>
                        <Link
                          to={pageHref({ group: page.group, page: page.id })}
                          title={page.title}
                          aria-current={current ? 'page' : undefined}
                          onClick={onNavigate}
                          className={cn(
                            ROW,
                            current
                              ? 'bg-sidebar-accent font-medium text-sidebar-accent-foreground'
                              : 'text-muted-foreground',
                          )}
                        >
                          <span className="truncate">{page.title}</span>
                          {dirty({ group: page.group, page: page.id }) && DOT}
                        </Link>
                      </li>
                    )
                  })}
                </ul>
              )}
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
