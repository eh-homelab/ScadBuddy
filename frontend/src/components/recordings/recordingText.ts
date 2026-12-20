import type { PrintRecording } from '../../api/printRecordings'
import { formatDuration } from '../../lib/format'

/** The page of one print recording. */
export function recordingPath(id: string): string {
  return `/recordings/${encodeURIComponent(id)}`
}

/** The recordings page (#10975), showing one printer's when `printerId` is given. */
export function recordingsPath(printerId?: string): string {
  return printerId ? `/recordings?printer=${encodeURIComponent(printerId)}` : '/recordings'
}

const END_STATE: Record<string, string> = {
  FINISH: 'Finished',
  FAILED: 'Failed',
  IDLE: 'Stopped',
  REPLACED: 'Ended by the next print',
  MERGED: 'Merged into another print',
  BACKFILLED: 'Ended',
  UNKNOWN: 'End not recorded',
}

/** How the print ended, as the report or the backfill said. */
export function endText(rec: PrintRecording): string {
  if (rec.ended_at === null) return 'Printing'
  return (rec.end_state && END_STATE[rec.end_state]) || 'Ended'
}

/** How long the print ran, or has run so far. */
export function runText(rec: PrintRecording, now = Date.now()): string {
  const end = rec.ended_at === null ? now : Date.parse(rec.ended_at)
  return formatDuration(Math.max(0, (end - Date.parse(rec.started_at)) / 1000))
}

export function recordingTitle(rec: PrintRecording): string {
  return rec.subtask_name.trim() || 'Untitled print'
}

export function startText(rec: PrintRecording): string {
  return new Date(rec.started_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}
