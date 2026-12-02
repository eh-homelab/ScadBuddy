import { api } from '../../../api/client'
import type { Job } from '../../../api/types'
import { editPath, modelPath } from '../../../lib/deeplink'
import { formatBbox, shortId } from '../../../lib/format'
import { useDisplayUnit } from '../../../lib/units'
import { Skeleton } from '@/components/ui/skeleton'
import { AssetThumb, Lineage, type LineageStep } from './Lineage'
import { jobIdOf } from './jobs'
import type { RendererProps } from './types'
import { useRowAsset } from './useRowAsset'

/** The most of a model's newest outputs read to find the ones this render made. */
const OUTPUTS_READ = 50

/** What a job that is not done is doing, after "the render". */
const NOT_DONE: Record<Exclude<Job['status'], 'done'>, string> = {
  pending: 'is queued',
  running: 'is still running',
  failed: 'failed',
  cancelled: 'was cancelled',
}

function plates(n: number): string {
  return n === 1 ? '1 plate' : `${n} plates`
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3 text-[13px]">
      <dt className="w-20 shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  )
}

/** A render's or an arrange's preview, its colours, plates and size, and what it came from and made. */
export function RenderHero({ row }: RendererProps) {
  const unit = useDisplayUnit()
  const jobId = jobIdOf(row)
  const job = useRowAsset(jobId, api.getJob)
  const data = job.data ?? undefined
  // A failed read of the outputs leaves them out of the lineage; the render still shows.
  const outputs = useRowAsset(data ? data.slug : null, (slug) => api.listOutputsPage(slug, { limit: OUTPUTS_READ }))
  const thing = row.kind === 'arrange' ? 'arrange' : 'render'

  if (job.error) {
    return (
      <p role="alert" className="text-[13px] text-warn">
        Could not load the {thing}: {job.error.message}
      </p>
    )
  }
  if (!data || !jobId) {
    return jobId ? <Skeleton role="status" aria-label="Loading the preview" className="aspect-square w-full max-w-sm rounded-lg" /> : null
  }

  const done = data.status === 'done'
  const view = done ? api.jobViewUrl(data.id) : null
  const made = (outputs.data?.items ?? []).filter((o) => o.job_id === data.id).reverse()
  const steps: LineageStep[] = [
    ...(row.kind === 'arrange'
      ? []
      : [
          {
            label: 'Model',
            caption: data.slug,
            thumb: api.modelThumbnailUrl({ slug: data.slug, version: data.model_version ?? undefined }),
            to: data.model_version ? `${modelPath(data.slug)}?version=${encodeURIComponent(data.model_version)}` : modelPath(data.slug),
          },
        ]),
    { label: row.kind === 'arrange' ? 'Arrange' : 'Render', caption: shortId(data.id), thumb: view, to: view ?? undefined, current: true },
    ...made.map((o) => ({
      label: 'Output',
      caption: o.name ?? shortId(o.id),
      thumb: o.has_thumbnail ? api.outputThumbnailUrl(o.id, o.thumbnail_version) : null,
      to: editPath(o.id),
    })),
  ]

  return (
    <div className="flex flex-col gap-5">
      <div className="@container">
        <div className="grid items-start gap-4 @lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          {view ? (
            <AssetThumb src={view} alt={`The ${thing} of ${data.slug}`} to={view} size="lg" />
          ) : (
            <p className="flex aspect-square w-full items-center justify-center rounded-lg border border-line bg-surface p-4 text-center text-[13px] text-muted-foreground">
              No preview: the {thing} {data.status === 'done' ? '' : NOT_DONE[data.status]}.
            </p>
          )}
          <dl className="flex flex-col gap-2">
            {(data.colors?.length ?? 0) > 0 && (
              <Fact label="Colours">
                <ul aria-label="Colours" className="flex flex-wrap gap-1.5">
                  {data.colors?.map((c, i) => (
                    <li key={`${i}:${c}`} title={c} className="size-4 rounded-sm border border-line" style={{ background: c }}>
                      <span className="sr-only">{c}</span>
                    </li>
                  ))}
                </ul>
              </Fact>
            )}
            {(data.plates?.length ?? 0) > 0 && <Fact label="Plates">{plates(data.plates?.length ?? 0)}</Fact>}
            {data.bbox_mm && <Fact label="Size">{formatBbox(data.bbox_mm, unit)}</Fact>}
          </dl>
        </div>
      </div>
      <Lineage steps={steps} />
    </div>
  )
}
