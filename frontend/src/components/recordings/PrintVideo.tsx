import { useState } from 'react'
import { ArrowRightIcon, DownloadIcon } from 'lucide-react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import { recordingPlaylistUrl, videoDownload, type PrintRecording } from '../../api/printRecordings'
import { USER_ONLY } from '../../agent/dom'
import { downloadUrl } from '../../lib/embed'
import { RecordedPlayer } from '../prints/RecordedPlayer'
import { Spinner } from '../ui/spinner'
import { RecordingTimelapse } from './RecordingTimelapse'
import { recordingPath, recordingTitle, runText, startText } from './recordingText'
import { Button } from '@/components/ui/button'

/**
 * A print recording's video, with its download as one MP4 (#10490), its timelapse (#7331)
 * and a link to the recording's page.
 */
export function RecordingVideo({ recording }: { recording: PrintRecording }) {
  const [downloading, setDownloading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const printing = recording.ended_at === null

  // The window opens at the click, before the file exists (`lib/embed.ts` `downloadUrl`).
  const download = () => {
    setDownloading(true)
    setError(null)
    downloadUrl(async () => (await videoDownload(recording.id)).url)
      .catch((cause: unknown) =>
        setError(
          cause instanceof ApiError
            ? cause.detail || 'The video could not be downloaded.'
            : cause instanceof Error
              ? cause.message
              : 'The video could not be downloaded.',
        ),
      )
      .finally(() => setDownloading(false))
  }

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <RecordedPlayer
          src={recordingPlaylistUrl(recording.id)}
          live={printing}
          label={`Camera video of ${recordingTitle(recording)}`}
        />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="sb-num">{startText(recording)}</span>
          <span className="sb-num">{runText(recording)}</span>
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            onClick={download}
            disabled={downloading || printing}
            title={printing ? 'The video can be downloaded once the print has ended.' : undefined}
            {...USER_ONLY}
          >
            {downloading ? <Spinner /> : <DownloadIcon aria-hidden="true" />}
            {downloading ? 'Making the video file' : 'Download video'}
          </Button>
          <Link
            to={recordingPath(recording.id)}
            className="inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline"
          >
            The recording
            <ArrowRightIcon aria-hidden="true" className="size-3.5" />
          </Link>
        </div>
        {error && (
          <p role="alert" className="text-xs text-warn">
            {error}
          </p>
        )}
      </div>
      <RecordingTimelapse recording={recording} />
    </div>
  )
}
