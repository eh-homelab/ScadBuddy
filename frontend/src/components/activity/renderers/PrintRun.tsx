import { api } from '../../../api/client'
import type { Activity, PrintRun } from '../../../api/types'
import { bambuddyLink } from '../../../lib/bambuddyLinks'
import { safeHttpUrl } from '../../../lib/safeUrl'
import { Skeleton } from '@/components/ui/skeleton'
import { AssetThumb, Lineage, type LineageStep } from './Lineage'
import { Fact, PrinterName } from './PrintFacts'
import { libraryFilePath, subjectStep, subjectThumbnail } from './prints'
import { SliceSettings } from './SliceSettings'
import type { RendererProps } from './types'
import { sourceIdOf, useRowAsset } from './useRowAsset'

function facetText(row: Activity, name: string): string | null {
  const value = row.facets?.[name]
  return typeof value === 'string' && value ? value : null
}

/** The run's pictures: the sliced file's plates, else the library file, else its subject. */
function Pictures({ run }: { run: PrintRun }) {
  const result = run.result ?? null
  const sliced = result?.sliced_library_file_id ?? null
  const plates = useRowAsset(sliced === null ? null : String(sliced), (id) => api.getLibraryPlates(Number(id)))
  if (sliced !== null) {
    if (plates.data === undefined && !plates.error) {
      return <Skeleton role="status" aria-label="Loading the plates" className="aspect-square w-full max-w-sm rounded-lg" />
    }
    const shown = (plates.data ?? []).filter((p) => p.has_thumbnail)
    if (shown.length === 0) {
      // A failed read of the plates shows the sliced file's own thumbnail, and says why.
      return (
        <div className="flex flex-col gap-1">
          <AssetThumb src={api.libraryThumbnailUrl(sliced)} alt="The sliced file" to={libraryFilePath(sliced)} size="lg" />
          {plates.error && <p className="text-xs text-muted-foreground">Could not load the plates: {plates.error.message}</p>}
        </div>
      )
    }
    return (
      <div className={shown.length > 1 ? 'grid grid-cols-2 gap-2' : ''}>
        {shown.map((p) => (
          <AssetThumb
            key={p.index}
            src={api.libraryPlateThumbnailUrl(sliced, p.index)}
            alt={`Plate ${p.index} of the sliced file`}
            to={libraryFilePath(sliced)}
            size="lg"
          />
        ))}
      </div>
    )
  }
  if (result) {
    const file = result.library_file_id
    return <AssetThumb src={api.libraryThumbnailUrl(file)} alt="The library file" to={libraryFilePath(file)} size="lg" />
  }
  const subject = subjectThumbnail(run.subject)
  return subject ? <AssetThumb src={subject} alt="What was printed" size="lg" /> : null
}

function steps(run: PrintRun): LineageStep[] {
  const result = run.result ?? null
  const source = subjectStep(run.subject)
  const sliced = result?.sliced_library_file_id ?? null
  const url = safeHttpUrl(result?.bambuddy_url)
  const queue = url ? bambuddyLink(url) : undefined
  return [
    ...(source ? [source] : []),
    ...(result?.slice_job_id != null ? [{ label: 'Slice', caption: `#${result.slice_job_id}`, thumb: null }] : []),
    ...(sliced !== null
      ? [{ label: 'Sliced file', caption: `#${sliced}`, thumb: api.libraryThumbnailUrl(sliced), to: libraryFilePath(sliced) }]
      : []),
    { label: 'Print', thumb: null, to: queue, current: true },
  ]
}

/** A print run's sliced plates, its printer and slice settings, and what it was made from. */
export function PrintRunHero({ row }: RendererProps) {
  const runId = sourceIdOf(row, 'print_run')
  const run = useRowAsset(runId, api.getPrintRun)
  const data = run.data ?? undefined

  if (run.error) {
    return (
      <p role="alert" className="text-[13px] text-warn">
        Could not load the print: {run.error.message}
      </p>
    )
  }
  if (!data) {
    return runId ? <Skeleton role="status" aria-label="Loading the print" className="aspect-square w-full max-w-sm rounded-lg" /> : null
  }

  const result = data.result ?? null
  const printer = data.printer ?? facetText(row, 'printer')
  return (
    <div className="flex flex-col gap-5">
      <div className="@container">
        <div className="grid items-start gap-4 @lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <Pictures run={data} />
          <dl className="flex flex-col gap-2">
            {printer && (
              <Fact label="Printer">
                <PrinterName id={printer} />
              </Fact>
            )}
            {result && <Fact label="Copies">{result.copies}</Fact>}
            {result?.slice_job_id != null && <Fact label="Slice job">#{result.slice_job_id}</Fact>}
          </dl>
        </div>
      </div>
      {result && <SliceSettings result={result} />}
      <Lineage steps={steps(data)} />
    </div>
  )
}
