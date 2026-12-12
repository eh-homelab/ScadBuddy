import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { elapsedText, useElapsedSeconds } from '../lib/elapsed'
import { isEmbedded } from '../lib/embed'
import {
  OUTPUT_DOWNLOADS,
  useOutputDownloads,
  type DownloadableOutput,
  type OutputDownloadsState,
} from '../lib/outputDownload'
import { Spinner } from './ui/spinner'

/** Said with the wait inside Bambuddy's frame, where the download goes through a window opened at the press. */
export const MAKING_IN_FRAME_TEXT = 'Keep the new window open: the download starts there.'

interface Look {
  /** `button`: the action bar's outline buttons. `link`: text links, for a row. */
  variant: 'button' | 'link'
  /** Added to each control's classes. */
  className?: string
}

/**
 * Every download of an output, side by side: the saved 3MF and the project for the
 * printer (#10192). It draws the whole of `OUTPUT_DOWNLOADS`, so no place offers one
 * without the other. With `output` undefined (nothing saved yet) each is disabled.
 *
 * A download in flight is `aria-disabled`, not `disabled` (#967: a disabled button drops
 * the keyboard focus it was pressed with to <body>), and `aria-busy`, with a spinner on
 * the one pressed. A failure stays until the next press, which tries again.
 *
 * #10194: while the server makes the file of the download in flight, one line says so
 * with the time it has taken, so a long export does not look stalled.
 */
export function OutputDownloadButtons({
  output,
  downloads,
  variant,
  className,
  showError = true,
}: Look & {
  output: DownloadableOutput | undefined
  /** The caller's `useOutputDownloads(output)`. */
  downloads: OutputDownloadsState
  /** False when the caller shows `downloads.error` itself. */
  showError?: boolean
}) {
  const making = downloads.making ? OUTPUT_DOWNLOADS.find((way) => way.kind === downloads.busy)?.making : null
  const elapsed = useElapsedSeconds(Boolean(making), null)
  return (
    <>
      {OUTPUT_DOWNLOADS.map((way) => (
        <Button
          key={way.kind}
          type="button"
          variant={variant === 'button' ? 'outline' : 'link'}
          className={cn(
            variant === 'button' ? 'h-9' : 'h-auto px-0 py-0 text-[length:inherit] underline',
            className,
          )}
          onClick={() => downloads.start(way.kind)}
          disabled={!output}
          aria-disabled={downloads.busy !== null || undefined}
          aria-busy={downloads.busy === way.kind || undefined}
          title={way.hint ?? undefined}
          data-download={way.kind}
        >
          {downloads.busy === way.kind && <Spinner />}
          {way.label}
        </Button>
      ))}
      {making && (
        <span role="status" data-testid="download-making" className="text-[12px] text-muted-foreground">
          {making}: <span className="tabular-nums">{elapsedText(elapsed)}</span>
          {/* #612: the download's window opened at the press and stays blank until the file is there. */}
          {isEmbedded() && <> {MAKING_IN_FRAME_TEXT}</>}
        </span>
      )}
      {showError && downloads.error && (
        <span role="alert" className="text-[12px] text-destructive">
          {downloads.error}
        </span>
      )}
    </>
  )
}

/** `OutputDownloadButtons` that keeps its own state: for a place that stays mounted. */
export function OutputDownloads({ output, ...look }: Look & { output: DownloadableOutput }) {
  const downloads = useOutputDownloads(output)
  return <OutputDownloadButtons output={output} downloads={downloads} {...look} />
}
