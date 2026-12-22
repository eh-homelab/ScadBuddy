import { DownloadIcon, ExternalLinkIcon, FileUpIcon } from 'lucide-react'
import { useRef, useState } from 'react'
import { ApiError } from '../../../api/client'
import { getInvoiceFileBlob, invoiceFileUrl, storeInvoiceFile, type FileRef, type InvoiceFileSend } from '../../../api/purchasing'
import { Button } from '@/components/ui/button'
import { AppLink } from '../../AppLink'
import { acceptableInvoiceFile } from './invoiceLines'
import { InvoicePhoto } from './InvoicePhoto'
import { downloadBlob, isEmbedded, NEW_TAB } from '../../../lib/embed'

/**
 * #6266 — an invoice's file beside its lines: a PDF in an `<iframe>` (#6889: the page CSP's
 * `object-src 'none'` blocks an `<object>`; `frame-src 'self'` allows a same-origin frame), a
 * photo in `InvoicePhoto` (zoom and pan), any other file (and a PDF inside Bambuddy's sandboxed frame, which has no PDF viewer) a line that points at Open and
 * Download, "Open" in a new tab and "Download" through `downloadBlob` (the app can run in a sandboxed
 * frame, which drops a plain download). The file can be added or replaced on a confirmed
 * invoice too, through `storeInvoiceFile`. A draft with no file says its file is still to
 * upload, and offers the upload in its place (#9283). A failed upload offers "Try again",
 * which sends the same upload again. `onChanged` runs after an upload.
 */
export function InvoiceFile({ invoiceId, file, draft = false, onChanged }: { invoiceId: string; file: FileRef | null | undefined; draft?: boolean; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const sending = useRef<{ file: File; send: InvoiceFileSend } | null>(null)
  const url = invoiceFileUrl(invoiceId)
  const kind = file?.media_type.toLowerCase() ?? ''
  const isImage = kind.startsWith('image/')
  const isPdf = kind === 'application/pdf'
  // Chromium runs no PDF viewer (a plugin) in Bambuddy's sandboxed frame: the iframe would be blank.
  const embedded = isEmbedded()

  async function upload(chosen: File | undefined) {
    if (!chosen) return
    setFailed(false)
    if (!acceptableInvoiceFile(chosen)) {
      setError('Choose a PDF or a photo.')
      return
    }
    sending.current = { file: chosen, send: {} }
    await send()
  }

  async function send() {
    const job = sending.current
    if (!job) return
    setBusy(true)
    setError(null)
    setFailed(false)
    try {
      await storeInvoiceFile(invoiceId, job.file, job.send)
      sending.current = null
      onChanged()
    } catch (cause) {
      setFailed(true)
      setError(cause instanceof ApiError ? cause.detail : 'The file could not be uploaded.')
    } finally {
      setBusy(false)
    }
  }

  async function download() {
    setError(null)
    try {
      await downloadBlob(() => getInvoiceFileBlob(invoiceId), file?.name ?? 'invoice')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The file could not be downloaded. Try again.')
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-h-72 items-stretch overflow-hidden rounded-md border bg-muted/30 lg:min-h-[32rem]">
        {file ? (
          isImage ? (
            <InvoicePhoto key={`${file.name}-${file.size}`} src={url} alt={`Photo of the invoice, ${file.name}`} />
          ) : isPdf && !embedded ? (
            <iframe key={`${file.name}-${file.size}`} src={url} title={`Invoice PDF, ${file.name}`} className="h-[75vh] min-h-72 w-full border-0 bg-background lg:min-h-[32rem]" />
          ) : (
            <p className="flex w-full items-center justify-center p-6 text-center text-[13px] text-muted-foreground">
              {isPdf ? 'A PDF cannot be shown inside Bambuddy. Use Open or Download.' : 'This file cannot be shown here. Use Open or Download.'}
            </p>
          )
        ) : (
          <div className="flex w-full flex-col items-center justify-center gap-3 p-6 text-center text-[13px] text-muted-foreground">
            <FileUpIcon aria-hidden className="size-6" />
            <p>{draft ? "This draft's file is still to upload. Upload the PDF or the photo of the invoice to read it beside the lines." : 'No file yet. Add the PDF or the photo of the invoice to read it beside the lines.'}</p>
            <Button type="button" variant={draft ? 'default' : 'outline'} size="sm" disabled={busy} onClick={() => picker.current?.click()}>
              {busy ? 'Uploading…' : draft ? 'Upload the file' : 'Add file'}
            </Button>
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {file && (
          <>
            <Button asChild variant="outline" size="sm">
              <AppLink href={url} {...NEW_TAB}>
                <ExternalLinkIcon aria-hidden />
                Open
              </AppLink>
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => void download()}>
              <DownloadIcon aria-hidden />
              Download
            </Button>
          </>
        )}
        {file && (
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => picker.current?.click()}>
            Replace file
          </Button>
        )}
        <input
          ref={picker}
          type="file"
          accept="application/pdf,image/*"
          aria-label="Choose an invoice file"
          className="sr-only"
          tabIndex={-1}
          onChange={(event) => {
            void upload(event.target.files?.[0])
            event.target.value = ''
          }}
        />
        {file && <span className="text-[12px] text-muted-foreground">{file.name}</span>}
      </div>
      {error && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p role="alert" className="text-[13px] text-warn">
            {error}
          </p>
          {failed && (
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void send()}>
              Try again
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
