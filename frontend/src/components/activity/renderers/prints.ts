import { api } from '../../../api/client'
import { useEffect } from 'react'
import type { Activity, ActivityFacets } from '../../../api/types'
import { editPath, modelPath } from '../../../lib/deeplink'
import { shortId } from '../../../lib/format'
import type { LineageStep } from './Lineage'
import { useRowAsset } from './useRowAsset'

/** What a print subject names (`backend/scadbuddy/bambuddy/subject.py` `PrintSubject`). */
type Subject = { kind: 'output' | 'library' | 'model'; id: string }

/**
 * The subject a key names: `output:<id>`, `library:<file id>` or `model:<slug>`. A bare
 * output id, the run subject's older spelling (`PrintSubject.run_subject`), names an output.
 */
export function subjectOf(key: string): Subject | null {
  const match = /^(output|library|model):(.+)$/.exec(key)
  if (match) {
    const kind = match[1] as Subject['kind']
    return kind === 'library' && !/^\d+$/.test(match[2]!) ? null : { kind, id: match[2]! }
  }
  return /^[0-9a-f]{32}$/.test(key) ? { kind: 'output', id: key } : null
}

/** The library file page's link to one file. */
export function libraryFilePath(fileId: number): string {
  return `/library?file=${fileId}`
}

/** A subject's stored thumbnail, read with no fetch of its record. */
export function subjectThumbnail(key: string): string | null {
  const subject = subjectOf(key)
  if (!subject) return null
  if (subject.kind === 'output') return api.outputThumbnailUrl(subject.id)
  if (subject.kind === 'library') return api.libraryThumbnailUrl(Number(subject.id))
  return api.modelThumbnailUrl({ slug: subject.id })
}

/** A print row's list picture: what it printed, read with no fetch of the run. */
export function printRunThumbnail(row: Activity): string | null {
  return row.subject ? subjectThumbnail(row.subject) : null
}

/** A subject as a lineage step: its picture and a link to its page. */
export function subjectStep(key: string): LineageStep | null {
  const subject = subjectOf(key)
  if (!subject) return null
  const thumb = subjectThumbnail(key)
  if (subject.kind === 'output') return { label: 'Output', caption: shortId(subject.id), thumb, to: editPath(subject.id) }
  if (subject.kind === 'library') {
    return { label: 'Library file', caption: `#${subject.id}`, thumb, to: libraryFilePath(Number(subject.id)) }
  }
  return { label: 'Model', caption: subject.id, thumb, to: modelPath(subject.id) }
}

/** The facets read the mounted printer names share; dropped once none is mounted, or when it fails. */
let sharedFacets: Promise<ActivityFacets> | null = null
let printerNames = 0

function readFacets(): Promise<ActivityFacets> {
  sharedFacets ??= api.activityFacets().catch((error: unknown) => {
    sharedFacets = null
    throw error
  })
  return sharedFacets
}

/**
 * A registry printer's name, from the facets' `printer` options (the server lists the
 * registry's printers there, `options="printers"`); null until it is read, or when no
 * option names the id. The facets are read only when there is an id to name, once for
 * every name mounted at the same time.
 */
export function usePrinterName(id: string | null): string | null {
  useEffect(() => {
    printerNames += 1
    return () => {
      printerNames -= 1
      if (printerNames === 0) sharedFacets = null
    }
  }, [])
  const facets = useRowAsset(id, readFacets)
  if (!id || !facets.data) return null
  for (const kind of facets.data.kinds) {
    for (const facet of kind.facets) {
      if (facet.name !== 'printer') continue
      const option = facet.options?.find((o) => o.value === id)
      if (option) return option.label
    }
  }
  return null
}
