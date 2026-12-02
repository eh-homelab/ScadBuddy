import { useContext } from 'react'
import { ChevronRightIcon } from 'lucide-react'
import { Link } from 'react-router'
import type { Activity, ActivityDetail } from '../../../api/types'
import { safeHttpUrl } from '../../../lib/safeUrl'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { IdJson } from '../IdJson'
import { StatusBadge } from '../StatusBadge'
import { JsonClosed } from './jsonClosed'

const LINK = 'font-medium text-primary underline-offset-4 hover:underline'

interface Stage {
  name: string
  status: string
}

/** The stages a source recorded in `detail.stages`; anything not shaped like one is left out. */
function stagesOf(detail: Record<string, unknown>): Stage[] {
  const raw = detail.stages
  if (!Array.isArray(raw)) return []
  return raw.flatMap((s: unknown) => {
    if (typeof s !== 'object' || s === null) return []
    const { name, label, status } = s as Record<string, unknown>
    const text = typeof name === 'string' ? name : typeof label === 'string' ? label : null
    return text === null ? [] : [{ name: text, status: typeof status === 'string' ? status : '' }]
  })
}

/** The error in words: a string, or an object carrying a `detail`. */
function errorText(error: unknown): string | null {
  if (typeof error === 'string') return error
  if (typeof error === 'object' && error !== null) {
    const { detail, message } = error as Record<string, unknown>
    if (typeof detail === 'string') return detail
    if (typeof message === 'string') return message
  }
  return null
}

/**
 * A link the backend emitted: an app path goes through the router; an `/api/` path is a
 * plain same-origin anchor (the router has no such page); an absolute URL opens in a new
 * tab only when it is http(s). Anything else is not shown.
 */
function ActivityLinkItem({ link }: { link: ActivityDetail['links'][number] }) {
  if (link.href.startsWith('/api/')) {
    return <a href={link.href} className={LINK}>{link.label}</a>
  }
  if (link.href.startsWith('/') && !link.href.startsWith('//')) {
    return <Link to={link.href} className={LINK}>{link.label}</Link>
  }
  const href = safeHttpUrl(link.href)
  if (!href) return null
  return <a href={href} target="_blank" rel="noreferrer" className={LINK}>{link.label}</a>
}

/** A JSON value, highlighted, under a heading that folds it. */
export function Json({ label, value }: { label: string; value: unknown }) {
  const { isOpen, toggle } = useContext(JsonClosed)
  if (value === undefined) return null
  return (
    <Collapsible open={isOpen(label)} onOpenChange={(open) => toggle(label, open)} asChild>
      <section>
        <CollapsibleTrigger className="group/json mb-1 flex items-center gap-1 rounded-md text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">
          <ChevronRightIcon aria-hidden="true" className="size-3.5 transition-transform group-data-[state=open]/json:rotate-90" />
          {label}
        </CollapsibleTrigger>
        <CollapsibleContent>
          <IdJson label={label} value={value} />
        </CollapsibleContent>
      </section>
    </Collapsible>
  )
}

interface Props {
  row: Activity
  view: ActivityDetail
  advanced: boolean
  /** Opens a child row in the same drawer. */
  onOpenChild: (id: string) => void
}

/** What every row shows below its kind's hero: the error, stages, links, parts and raw JSON. */
export function Generic({ row, view, advanced, onOpenChild }: Props) {
  const detail = view.detail
  const stages = stagesOf(detail)
  // Simple mode's detail has no `error` (the API drops it); the source's `summary` says it in words.
  const error = errorText(detail.error) ?? (typeof detail.summary === 'string' ? detail.summary : null)
  return (
    <>
      {error && (
        <p
          className={`rounded-lg border px-3 py-2 text-[13px] ${
            row.status === 'failed' ? 'border-destructive/30 bg-destructive/10 text-destructive' : 'text-muted-foreground'
          }`}
        >
          {error}
        </p>
      )}
      {stages.length > 0 && (
        <ol aria-label="Stages" className="flex flex-col gap-1.5 text-[13px]">
          {stages.map((s, i) => (
            <li key={i} className="flex items-center gap-2">
              {s.status && <StatusBadge status={s.status} />}
              <span>{s.name}</span>
            </li>
          ))}
        </ol>
      )}
      {view.links.length > 0 && (
        <ul aria-label="Links" className="flex flex-col gap-1 text-[13px]">
          {view.links.map((l) => (
            <li key={l.href}>
              <ActivityLinkItem link={l} />
            </li>
          ))}
        </ul>
      )}
      {view.children.length > 0 && (
        <section>
          <h3 className="mb-1.5 text-xs text-muted-foreground">Parts</h3>
          <ul className="flex flex-col gap-1.5 text-[13px]">
            {view.children.map((c) => (
              <li key={c.id} className="flex items-center gap-2">
                <StatusBadge status={c.status} />
                <Button
                  variant="link"
                  className="h-auto p-0 text-left whitespace-normal text-foreground"
                  onClick={() => onOpenChild(c.id)}
                >
                  {c.title}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {advanced && (
        <>
          <Json label="Request" value={detail.request} />
          <Json label="Result" value={detail.result} />
          <Json label="Error" value={detail.error} />
        </>
      )}
    </>
  )
}
