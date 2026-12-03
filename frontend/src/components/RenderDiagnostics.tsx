import { useState, type ReactNode } from 'react'
import { ChevronRightIcon } from 'lucide-react'
import { api } from '../api/client'
import type { Diagnostic, Job } from '../api/types'
import { useAsync } from '../lib/useAsync'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'

const SETTLED: ReadonlySet<Job['status']> = new Set(['done', 'failed', 'cancelled'])

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** Where a message points: `Line 9` in the model's own file, `BOSL2/std.scad:12` in another. */
function place({ file, line }: Diagnostic): string {
  if (line == null) return file ?? ''
  return file && file !== 'model.scad' ? `${file}:${line}` : `Line ${line}`
}

const MARK: Record<Diagnostic['severity'], string> = {
  error: 'border-destructive text-destructive',
  warning: 'border-primary text-primary',
  trace: 'border-transparent pl-6 text-muted-foreground',
}

/**
 * #8186 — OpenSCAD's warnings and errors from the page's own render that did not finish
 * done (`GET /models/{slug}/diagnostics`), as one folded line under the preview. It reads
 * once each time `job` settles and keeps the last answer while the next render runs. It
 * shows only an answer for that settled job: the route answers the model's newest finished
 * render by `finished_at`, and a render reused from cache keeps its first `finished_at`, so
 * the answer can be another render's. It shows nothing for a done render, whose warnings
 * the preview lists itself, when the render reported no warning or error, and when the read
 * fails.
 */
export function RenderDiagnostics({
  slug,
  job,
  sourceLink,
  className = '',
}: {
  slug: string
  /** The page's render: each one that settles is read for. */
  job: Pick<Job, 'id' | 'status'> | undefined
  /** Where to fix them: the source editor. */
  sourceLink?: ReactNode
  className?: string
}) {
  const [settled, setSettled] = useState<{ slug: string; id: string }>()
  if (job && SETTLED.has(job.status) && (settled?.id !== job.id || settled.slug !== slug)) {
    setSettled({ slug, id: job.id })
  }
  const readFor = settled?.slug === slug ? settled.id : undefined
  const read = useAsync(
    () => (readFor === undefined ? Promise.resolve(undefined) : api.getModelDiagnostics(slug)),
    [slug, readFor],
  )
  const [open, setOpen] = useState(false)

  const report = read.error ? undefined : read.data
  if (!report || report.job_id !== readFor || report.status === 'done') return null
  const diagnostics = report.diagnostics ?? []
  const errors = diagnostics.filter((d) => d.severity === 'error').length
  const warnings = diagnostics.filter((d) => d.severity === 'warning').length
  if (errors + warnings === 0) return null
  const counts = [errors > 0 && plural(errors, 'error'), warnings > 0 && plural(warnings, 'warning')].filter(
    (part): part is string => Boolean(part),
  )
  const dropped = report.diagnostics_dropped ?? 0

  return (
    <Collapsible open={open} onOpenChange={setOpen} data-testid="render-diagnostics" className={className}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <CollapsibleTrigger
          aria-label={`OpenSCAD: ${counts.join(', ')}`}
          className="inline-flex items-center gap-1.5 rounded-md font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <ChevronRightIcon
            aria-hidden="true"
            className={`size-3.5 text-muted-foreground transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
          />
          <span className="text-foreground">OpenSCAD</span>
          {errors > 0 && (
            <span className="rounded-full bg-destructive/10 px-1.5 py-px text-destructive">{plural(errors, 'error')}</span>
          )}
          {warnings > 0 && (
            <span className="rounded-full bg-primary/10 px-1.5 py-px text-primary">{plural(warnings, 'warning')}</span>
          )}
        </CollapsibleTrigger>
        {sourceLink && <span className="text-primary underline-offset-4 hover:underline">{sourceLink}</span>}
      </div>
      <CollapsibleContent>
        <ol
          aria-label="OpenSCAD messages"
          className="mt-2 max-h-48 overflow-auto rounded-md border bg-muted/40 py-1 font-mono text-[11px] leading-snug"
        >
          {/* An index key: a display-only list, and its text need not be unique. */}
          {diagnostics.map((diagnostic, index) => (
            <li
              key={index}
              className={`grid grid-cols-[minmax(4.5rem,auto)_minmax(0,1fr)] gap-x-3 border-l-2 px-2 py-0.5 ${MARK[diagnostic.severity]}`}
            >
              <span className="sb-num text-muted-foreground">{place(diagnostic)}</span>
              <span className="break-words">{diagnostic.message}</span>
            </li>
          ))}
        </ol>
        {dropped > 0 && (
          <p className="mt-1 text-muted-foreground">OpenSCAD printed {plural(dropped, 'more message')}, not kept.</p>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}
