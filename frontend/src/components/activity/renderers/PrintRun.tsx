import { useId } from 'react'
import { LayersIcon, LibraryIcon, PrinterIcon } from 'lucide-react'
import { api } from '../../../api/client'
import type { Activity, FilamentWarning, PrintRun } from '../../../api/types'
import { bambuddyLink } from '../../../lib/bambuddyLinks'
import { safeHttpUrl } from '../../../lib/safeUrl'
import { AssetThumb, Lineage, type LineageStep } from './Lineage'
import { Failed, Fact, HeroLayout, Loading } from './parts'
import { PrinterName } from './PrintFacts'
import { libraryFilePath, subjectStep, subjectThumbnail } from './prints'
import { SliceSettings } from './SliceSettings'
import type { RendererProps } from './types'
import { sourceIdOf, useRowAsset } from './useRowAsset'

const KIND = 'print_run'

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
      return <Loading what="plates" />
    }
    const shown = (plates.data ?? []).filter((p) => p.has_thumbnail)
    if (shown.length === 0) {
      // A failed read of the plates shows the sliced file's own thumbnail, and says why.
      return (
        <div className="flex flex-col gap-1">
          <AssetThumb src={api.libraryThumbnailUrl(sliced)} alt="The sliced file" to={libraryFilePath(sliced)} size="lg" kind={KIND} />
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
            kind={KIND}
          />
        ))}
      </div>
    )
  }
  if (result) {
    const file = result.library_file_id
    return <AssetThumb src={api.libraryThumbnailUrl(file)} alt="The library file" to={libraryFilePath(file)} size="lg" kind={KIND} />
  }
  const subject = subjectThumbnail(run.subject)
  return subject ? <AssetThumb src={subject} alt="What was printed" size="lg" kind={KIND} /> : null
}

function steps(run: PrintRun): LineageStep[] {
  const result = run.result ?? null
  const source = subjectStep(run.subject)
  const sliced = result?.sliced_library_file_id ?? null
  const url = safeHttpUrl(result?.bambuddy_url)
  const queue = url ? bambuddyLink(url) : undefined
  return [
    ...(source ? [source] : []),
    ...(result?.slice_job_id != null ? [{ label: 'Slice', caption: `#${result.slice_job_id}`, thumb: null, icon: LayersIcon }] : []),
    ...(sliced !== null
      ? [{ label: 'Sliced file', caption: `#${sliced}`, thumb: api.libraryThumbnailUrl(sliced), to: libraryFilePath(sliced), icon: LibraryIcon }]
      : []),
    { label: 'Print', thumb: null, to: queue, current: true, icon: PrinterIcon },
  ]
}

/** What the run was warned of (#10165): the plan's advisories and what a native slice recorded of each plate. */
function Warnings({ warnings }: { warnings: FilamentWarning[] }) {
  const heading = useId()
  if (warnings.length === 0) return null
  return (
    <section role="group" aria-labelledby={heading}>
      <h3 id={heading} className="mb-2 text-xs text-muted-foreground">
        Warnings
      </h3>
      <ul className="space-y-1 text-[12.5px]">
        {warnings.map((warning, index) => (
          <li key={`${warning.kind}:${warning.plate_id ?? ''}:${index}`} className="break-words">
            {warning.message}
          </li>
        ))}
      </ul>
    </section>
  )
}

/** A print run's sliced plates, its printer, warnings and slice settings, and what it was made from. */
export function PrintRunHero({ row }: RendererProps) {
  const runId = sourceIdOf(row)
  const run = useRowAsset(runId, api.getPrintRun)
  const data = run.data ?? undefined

  if (run.error) return <Failed thing="print" message={run.error.message} />
  if (!data) return runId ? <Loading what="print" /> : null

  const result = data.result ?? null
  const printer = data.printer ?? facetText(row, 'printer')
  const pictured = result !== null || subjectThumbnail(data.subject) !== null
  return (
    <div className="flex flex-col gap-5">
      <HeroLayout image={pictured ? <Pictures run={data} /> : null}>
        {printer && (
          <Fact label="Printer">
            <PrinterName id={printer} />
          </Fact>
        )}
        {result && <Fact label="Copies">{result.copies}</Fact>}
        {result?.slice_job_id != null && <Fact label="Slice job">#{result.slice_job_id}</Fact>}
      </HeroLayout>
      {result && <Warnings warnings={result.warnings ?? []} />}
      {result && <SliceSettings result={result} />}
      <Lineage steps={steps(data)} />
    </div>
  )
}
