import { useState, type ReactNode } from 'react'
import { DownloadBlockedError, downloadBlob } from '../lib/embed'
import { sentName } from '../lib/outputDownload'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { Spinner } from './ui/spinner'

/**
 * A download through lib/embed's `downloadBlob` (#612): a plain `<a download>` started
 * inside Bambuddy's sandboxed frame, which has no `allow-downloads`, is dropped by
 * Chromium without a word, `target=_blank` or not. A blocked or closed popup is said
 * beside it. Saved under the name the server's `Content-Disposition` gives, so a file
 * downloaded here is named as every other download of it is; `filename` when it gives
 * none.
 */
export function BlobDownload({
  url,
  filename,
  children,
  className,
}: {
  url: string
  filename: string
  children: ReactNode
  className?: string
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function download() {
    setBusy(true)
    setError(null)
    try {
      let name = filename
      await downloadBlob(
        async () => {
          const response = await fetch(url)
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          name = sentName(response.headers.get('content-disposition')) ?? filename
          return await response.blob()
        },
        () => name,
      )
    } catch (cause) {
      // DownloadWindowClosedError is a DownloadBlockedError, with its own message.
      setError(cause instanceof DownloadBlockedError ? cause.message : 'Download failed.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Button
        variant="link"
        className={cn('h-auto px-0 py-0 text-[length:inherit] underline', className)}
        onClick={() => void download()}
        disabled={busy}
        aria-busy={busy}
      >
        {busy && <Spinner />}
        {children}
      </Button>
      {error && (
        <span role="alert" className="text-[12px] text-destructive">
          {error}
        </span>
      )}
    </>
  )
}
