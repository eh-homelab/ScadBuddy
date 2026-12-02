import { PrinterIcon } from 'lucide-react'
import { Link } from 'react-router'
import { api } from '../../../api/client'
import type { Activity } from '../../../api/types'
import { modelPath } from '../../../lib/deeplink'
import { printPath } from '../../prints/prints'
import { AssetThumb, Lineage, type LineageStep } from './Lineage'
import { Failed, Fact, HeroLayout, Loading } from './parts'
import { PrinterName } from './PrintFacts'
import { subjectStep } from './prints'
import type { RendererProps } from './types'
import { useRowAsset } from './useRowAsset'

const LINK = 'text-primary underline-offset-4 hover:underline'

/** The `state` facet (`backend/scadbuddy/print_watch/store.py` `AutoImport.state`). */
const STATES: Record<string, string> = { linked: 'Linked', inbox: 'Unsorted imports', dismissed: 'Dismissed' }
/** The `source` facet: where the 3MF came from; `none` when it was not found. */
const SOURCES: Record<string, string> = {
  archive: 'Bambuddy archive',
  archive_source: 'The archive’s source file',
  library: 'Library',
  printer: 'Printer',
  none: 'None',
}
/** The `matched_by` facet; `import` is Import print's link. */
const MATCHES: Record<string, string> = {
  earlier_import: 'An earlier import',
  job_name: 'The job’s name',
  import: 'Import print',
  none: 'Not matched',
}

function text(record: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = record?.[key]
  return typeof value === 'string' && value ? value : null
}

function suggestedOf(row: Activity): string[] {
  const value = row.detail['suggested']
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

/** The watcher's facts about one import: the file, where it went, and how it matched. */
function ImportFacts({ row }: { row: Activity }) {
  const filename = text(row.detail, 'filename')
  const reason = text(row.detail, 'reason')
  const suggested = suggestedOf(row)
  const state = text(row.facets, 'state')
  const source = text(row.facets, 'source')
  const matched = text(row.facets, 'matched_by')
  return (
    <>
      {filename && (
        <Fact label="File">
          <span className="font-mono">{filename}</span>
        </Fact>
      )}
      {state && <Fact label="Where">{STATES[state] ?? state}</Fact>}
      {source && <Fact label="File from">{SOURCES[source] ?? source}</Fact>}
      {matched && <Fact label="Matched by">{MATCHES[matched] ?? matched}</Fact>}
      {reason && <Fact label="Why">{reason}</Fact>}
      {suggested.length > 0 && (
        <Fact label="Suggested">
          <ul className="flex flex-wrap gap-x-2">
            {suggested.map((slug) => (
              <li key={slug}>
                <Link to={modelPath(slug)} className={LINK}>
                  {slug}
                </Link>
              </li>
            ))}
          </ul>
        </Fact>
      )}
    </>
  )
}

/** An archive the watcher took: its plate, the facts, and the model or file it went onto. */
function ArchiveImport({ row, archiveId }: { row: Activity; archiveId: number }) {
  const print = useRowAsset(String(archiveId), (id) => api.getPrint(Number(id)))
  const data = print.data ?? undefined
  const picture = data ? (data.media.plate_thumbnails[0]?.url ?? data.cover?.url ?? null) : null
  const target = row.subject ? subjectStep(row.subject) : null
  const steps: LineageStep[] = [
    { label: 'Print', caption: `#${archiveId}`, thumb: picture, to: printPath(archiveId), current: true, icon: PrinterIcon },
    ...(target ? [target] : []),
  ]
  return (
    <div className="flex flex-col gap-5">
      {print.error && <Failed thing="print" message={print.error.message} />}
      <HeroLayout
        image={
          print.error ? null : picture ? (
            <AssetThumb src={picture} alt="The print" to={printPath(archiveId)} size="lg" kind={row.kind} />
          ) : data ? null : (
            <Loading what="print" />
          )
        }
      >
        <ImportFacts row={row} />
      </HeroLayout>
      <Lineage steps={steps} />
    </div>
  )
}

/**
 * A print the watcher imported. A LAN-only printer's record (`detail.lan_import_id`) has
 * no archive, so it shows the file and the printer only.
 */
export function ImportedPrintHero({ row }: RendererProps) {
  const archiveId = row.detail['archive_id']
  if (row.detail['lan_import_id'] != null || typeof archiveId !== 'number') {
    const filename = text(row.detail, 'filename')
    const printer = text(row.detail, 'printer')
    return (
      <HeroLayout image={null}>
        {filename && (
          <Fact label="File">
            <span className="font-mono">{filename}</span>
          </Fact>
        )}
        {printer && (
          <Fact label="Printer">
            <PrinterName id={printer} />
          </Fact>
        )}
      </HeroLayout>
    )
  }
  return <ArchiveImport row={row} archiveId={archiveId} />
}
