import { useEffect, useState } from 'react'
import { listRecordings, type PrintRecording } from '../../api/printRecordings'

/**
 * #7329 — the print recording linked to a Bambuddy archive, or null while none is (or the
 * area is not served: core answers 404, which reads as none).
 */
export function useArchiveRecording(archiveId: number): PrintRecording | null {
  const [found, setFound] = useState<PrintRecording | null>(null)
  useEffect(() => {
    let live = true
    setFound(null)
    listRecordings({ link: { kind: 'archive', ref: String(archiveId) }, limit: 1 })
      .then((page) => {
        if (live) setFound(page.items[0] ?? null)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [archiveId])
  return found
}
