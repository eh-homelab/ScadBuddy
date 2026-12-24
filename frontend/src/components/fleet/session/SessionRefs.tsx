import { useId, useMemo, useState } from 'react'
import { ChevronDownIcon } from 'lucide-react'
import type { SessionRef } from '../../../api/fleetSession'
import { formatFullTime, timeAgo } from '../../../lib/format'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

/** The most links shown before the full list: the ones the session named most. */
export const REFS_SHOWN = 5

const keyOf = (ref: SessionRef) => `${ref.repo}#${ref.number}`
const hrefOf = (ref: SessionRef) => `https://github.com/${ref.repo}/issues/${ref.number}`
const times = (count: number) => (count === 1 ? 'once' : `${count} times`)

/** The refs whose repository or number holds each word of `query`, by repository: the most named repository first, each one's latest first. */
export function groupRefs(refs: readonly SessionRef[], query = ''): { repo: string; refs: SessionRef[] }[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const groups = new Map<string, SessionRef[]>()
  for (const ref of refs) {
    if (!words.every((word) => keyOf(ref).toLowerCase().includes(word))) continue
    groups.set(ref.repo, [...(groups.get(ref.repo) ?? []), ref])
  }
  const named = (of: readonly SessionRef[]) => of.reduce((sum, ref) => sum + ref.count, 0)
  return [...groups]
    .map(([repo, of]) => ({ repo, refs: of.sort((a, b) => Date.parse(b.last_at) - Date.parse(a.last_at)) }))
    .sort((a, b) => named(b.refs) - named(a.refs) || a.repo.localeCompare(b.repo))
}

/**
 * The issues and pull requests the session named (core's touches index). A long session names
 * hundreds, most of them once, so this shows the few it named most, and the rest in a list by
 * repository with a filter, opened on request. The index holds no title and does not know an issue
 * from a pull request; GitHub's `/issues/` address opens either. Nothing shows when it named none.
 */
export function SessionRefs({ refs }: { refs: readonly SessionRef[] }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const id = useId()
  const most = useMemo(() => [...refs].sort((a, b) => b.count - a.count || Date.parse(b.last_at) - Date.parse(a.last_at)).slice(0, REFS_SHOWN), [refs])
  const groups = useMemo(() => (open ? groupRefs(refs, query) : []), [open, refs, query])
  if (refs.length === 0) return null
  const all = refs.length <= REFS_SHOWN
  return (
    <div className="flex flex-col gap-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs text-muted-foreground">{all ? 'Issues and pull requests' : 'Named most'}</span>
        <ul aria-label={all ? 'Issues and pull requests it named' : 'Issues and pull requests it named most'} className="flex flex-wrap gap-1.5">
          {most.map((ref) => (
            <li key={keyOf(ref)}>
              <a
                href={hrefOf(ref)}
                target="_blank"
                rel="noreferrer"
                aria-label={keyOf(ref)}
                title={`${keyOf(ref)}, named ${times(ref.count)}, last ${formatFullTime(Date.parse(ref.last_at))}`}
                className="rounded-sb border border-line px-1.5 py-0.5 font-mono text-xs hover:bg-surface-2"
              >
                {ref.repo.slice(ref.repo.indexOf('/') + 1)}#{ref.number}
              </a>
            </li>
          ))}
        </ul>
        {!all && (
          <Button type="button" variant="ghost" size="xs" aria-expanded={open} aria-controls={`${id}-all`} onClick={() => setOpen(!open)} className="text-muted-foreground hover:text-foreground">
            <ChevronDownIcon aria-hidden="true" className={cn('transition-transform', open && 'rotate-180')} />
            {open ? 'Hide the list' : `All ${refs.length}`}
          </Button>
        )}
      </div>
      {!all && open && (
        <div id={`${id}-all`} className="flex flex-col gap-2 rounded-sb border border-line p-3">
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label="Filter the issues and pull requests"
            placeholder="Filter by number or repository"
            className="h-8 max-w-xs text-sm"
          />
          {groups.length === 0 ? (
            <p role="status" className="text-muted-foreground">
              None matches.
            </p>
          ) : (
            <div className="flex max-h-72 flex-col gap-3 overflow-y-auto">
              {groups.map((group) => (
                <section key={group.repo} aria-label={group.repo}>
                  <h3 className="mb-1 text-xs font-medium text-muted-foreground">
                    {group.repo} ({group.refs.length})
                  </h3>
                  <ul className="grid grid-cols-1 gap-x-6 sm:grid-cols-2">
                    {group.refs.map((ref) => (
                      <li key={ref.number}>
                        <a
                          href={hrefOf(ref)}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={keyOf(ref)}
                          className="flex items-baseline justify-between gap-3 rounded-sb px-1.5 py-1 hover:bg-surface-2"
                        >
                          <span className="font-mono text-[0.8125rem]">#{ref.number}</span>
                          <span className="text-xs text-muted-foreground" title={formatFullTime(Date.parse(ref.last_at))}>
                            named {times(ref.count)}, {timeAgo(ref.last_at)}
                          </span>
                        </a>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
