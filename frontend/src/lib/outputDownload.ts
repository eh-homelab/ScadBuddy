import { useCallback, useRef, useState } from 'react'
import { ApiError, OFFLINE, UNANSWERED, api } from '../api/client'
import { DownloadBlockedError, downloadBlob } from './embed'
import { useLatest } from './useLatest'

/** The output a download is of: what names the routes and the fallback file name. */
export interface DownloadableOutput {
  id: string
  slug: string
}

/**
 * Each way an output's 3MF is downloaded (#10192). A place that offers one offers every
 * one, because `components/OutputDownloads.tsx` draws this whole list and nothing else
 * may name the routes (`outputDownload.test.ts` "only this module names the routes").
 */
export const OUTPUT_DOWNLOADS = [
  {
    kind: 'file',
    label: 'Download 3MF',
    hint: null,
    making: null,
    fallbackName: (output: DownloadableOutput) => `${output.slug}-${output.id}.3mf`,
    failure: 'Download failed.',
  },
  {
    // #10164 — the same output as a Bambu Studio project: laid out for the printer the route
    // picks, its spools chosen as the print dialog chooses them, the presets inside the file.
    kind: 'printer',
    label: 'Download for printer',
    hint: 'A Bambu Studio project for your default printer (else the printer the print dialog opens on), with its spools and presets in the file',
    // #10194: the server lays the file out first, which takes minutes for a large model.
    making: 'Making the file for the printer',
    fallbackName: (output: DownloadableOutput) => `${output.slug}-${output.id}-printer.3mf`,
    failure: 'Download for printer failed.',
  },
] as const

export type OutputDownload = (typeof OUTPUT_DOWNLOADS)[number]
export type OutputDownloadKind = OutputDownload['kind']

/** A download that did not happen, with the sentence to show. */
export class OutputDownloadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'OutputDownloadError'
  }
}

/**
 * The name a `Content-Disposition` gives the file: `filename*` (RFC 5987) before
 * `filename`. None when there is none.
 */
export function sentName(header: string | null): string | null {
  if (!header) return null
  const encoded = /filename\*\s*=\s*utf-8''([^;]+)/i.exec(header)?.[1]
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim())
    } catch {
      // A malformed escape: the plain `filename`, if there is one, still names it.
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(header)
  return (plain?.[1] ?? plain?.[2]?.trim()) || null
}

/** A refused download's own sentence (a problem document's `detail`), or null. */
async function refusalDetail(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json()
    const detail = (body as { detail?: unknown } | null)?.detail
    return typeof detail === 'string' && detail ? detail : null
  } catch {
    return null
  }
}

/**
 * Where one download's file is read from, and the name its maker gives it. The saved
 * 3MF is at its own route. The project for a printer is made first (#10194): the export
 * is started as an operation and followed to its end (`api.startPrinterExport`), and its
 * result names the finished file. `onMaking` is told once the server is making it.
 */
async function fileAddress(
  output: DownloadableOutput,
  download: OutputDownload,
  onMaking?: () => void,
): Promise<{ url: string; name: string | null }> {
  if (download.kind === 'file') return { url: api.downloadUrl(output.id), name: null }
  const made = await api.startPrinterExport(output.id, onMaking)
  return { url: made.url, name: made.name }
}

/**
 * The file of one download: its bytes and the name the server gives it. This is the one
 * place that asks a route for an output's 3MF. It runs inside `downloadBlob`'s `load`,
 * after the escape popup is open, so it may take as many requests as it needs. A
 * refusal throws `OutputDownloadError` with the server's reason when it gives one.
 */
async function loadOutputFile(
  output: DownloadableOutput,
  download: OutputDownload,
  onMaking?: () => void,
): Promise<{ blob: Blob; name: string }> {
  let address: { url: string; name: string | null }
  try {
    address = await fileAddress(output, download, onMaking)
  } catch (cause) {
    // The server's own sentence says what to change (a slot with no spool, a 3MF it
    // cannot read); the status alone says nothing a person can act on.
    // An answer that never came has no sentence of the server's.
    const answered = cause instanceof ApiError && cause.problem.type !== UNANSWERED && cause.problem.type !== OFFLINE
    const reason = answered ? cause.detail : null
    throw new OutputDownloadError(reason ? `${download.label} failed: ${reason}` : download.failure)
  }
  const response = await fetch(address.url)
  if (!response.ok) {
    const reason = await refusalDetail(response)
    throw new OutputDownloadError(reason ? `${download.label} failed: ${reason}` : download.failure)
  }
  return {
    blob: await response.blob(),
    name: sentName(response.headers.get('content-disposition')) ?? address.name ?? download.fallbackName(output),
  }
}

/**
 * Download `output` one way and answer the name it was saved under. Through lib/embed's
 * `downloadBlob`, so it works inside Bambuddy's sandboxed frame (a popup that escapes the
 * sandbox, opened before the first request, #612). Every failure is an
 * `OutputDownloadError` whose message is the sentence to show: a blocked or closed
 * popup's own, the server's reason, or the way's `failure`.
 */
export async function downloadOutput(
  output: DownloadableOutput,
  kind: OutputDownloadKind,
  /** Told once the server is making the file (a way with `making`), before it is read. */
  onMaking?: () => void,
): Promise<string> {
  const download = OUTPUT_DOWNLOADS.find((way) => way.kind === kind)!
  let name = download.fallbackName(output)
  try {
    await downloadBlob(
      async () => {
        const file = await loadOutputFile(output, download, onMaking)
        name = file.name
        return file.blob
      },
      () => name,
    )
  } catch (cause) {
    if (cause instanceof OutputDownloadError) throw cause
    // DownloadWindowClosedError is a DownloadBlockedError, with its own message.
    throw new OutputDownloadError(cause instanceof DownloadBlockedError ? cause.message : download.failure)
  }
  return name
}

/** What a place that offers the downloads shows: the one in flight, and the last failure. */
export interface OutputDownloadsState {
  /** The way whose download is in flight. One at a time: a press during it does nothing. */
  busy: OutputDownloadKind | null
  /** True while the server is making the file of the download in flight (#10194). */
  making: boolean
  /** Why the last download did not happen. Cleared when the next one starts. */
  error: string | null
  start: (kind: OutputDownloadKind) => void
}

/**
 * The downloads of `output`, for one place that offers them. A caller that draws the
 * buttons where they can unmount during a download (a popover) holds this itself and
 * hands it to `OutputDownloadButtons`, so the busy state and the failure outlive them.
 */
export function useOutputDownloads(
  output: DownloadableOutput | undefined,
  on: { started?: () => void; saved?: (name: string) => void; failed?: (message: string) => void } = {},
): OutputDownloadsState {
  const [busy, setBusy] = useState<OutputDownloadKind | null>(null)
  const [making, setMaking] = useState(false)
  const [failure, setFailure] = useState<{ of: string; message: string } | null>(null)
  // The press handler outlives the render that made it; the callbacks it calls are the newest.
  const callbacks = useLatest(on)
  const flying = useRef(false)

  const start = useCallback(
    (kind: OutputDownloadKind) => {
      if (!output || flying.current) return
      flying.current = true
      setBusy(kind)
      setFailure(null)
      callbacks.current.started?.()
      void downloadOutput(output, kind, () => setMaking(true))
        .then(
          (name) => callbacks.current.saved?.(name),
          (cause: unknown) => {
            const message = cause instanceof Error ? cause.message : 'Download failed.'
            setFailure({ of: output.id, message })
            callbacks.current.failed?.(message)
          },
        )
        .finally(() => {
          flying.current = false
          setBusy(null)
          setMaking(false)
        })
    },
    [output, callbacks],
  )

  // A failure is the failure of the output it was for, not of the one on show now.
  return { busy, making, error: failure && failure.of === output?.id ? failure.message : null, start }
}
