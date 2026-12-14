import { ArrowRightIcon } from 'lucide-react'
import { Link } from 'react-router'
import { recordingPlaylistUrl, type PrintRecording } from '../../api/printRecordings'
import { RecordedPlayer } from '../prints/RecordedPlayer'
import { recordingPath, recordingTitle, runText, startText } from './recordingText'

/** A print recording's video, with a link to the recording's page. */
export function RecordingVideo({ recording }: { recording: PrintRecording }) {
  return (
    <div className="space-y-1.5">
      <RecordedPlayer
        src={recordingPlaylistUrl(recording.id)}
        live={recording.ended_at === null}
        label={`Camera video of ${recordingTitle(recording)}`}
      />
      <p className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
        <span className="sb-num">{startText(recording)}</span>
        <span className="sb-num">{runText(recording)}</span>
        <Link
          to={recordingPath(recording.id)}
          className="ml-auto inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline"
        >
          The recording
          <ArrowRightIcon aria-hidden="true" className="size-3.5" />
        </Link>
      </p>
    </div>
  )
}
