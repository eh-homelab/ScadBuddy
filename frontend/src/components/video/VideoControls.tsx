import { useEffect, useRef, useState } from 'react'
import { PauseIcon, PlayIcon, Volume2Icon, VolumeXIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { clockText, seek, setSpeed, toggleMute, togglePlay, type Playback } from './usePlayback'

const speedText = (speed: number) => `${speed}×`

/**
 * #11644 — the controls under a recording or a timelapse: play or pause, a line to seek on, the
 * time, the sound of a file that has any, and the speed. They are ScadBuddy's own because the
 * browser's are part of the `<video>`: a zoom would scale them, and a drag on them would move
 * the picture.
 */
export function VideoControls({
  video,
  playback,
  speeds,
}: {
  video: HTMLVideoElement | null
  playback: Playback
  speeds: readonly number[]
}) {
  // Where the line was put: it stays there until the video has come to it, or the thumb would
  // jump back to the old time, and the next key would start from there.
  const [put, setPut] = useState<number | null>(null)
  const dragging = useRef<number | null>(null)
  useEffect(() => {
    if (!video) return
    const arrive = () => {
      if (dragging.current === null && !video.seeking) setPut(null)
    }
    video.addEventListener('seeked', arrive)
    return () => video.removeEventListener('seeked', arrive)
  }, [video])
  const { playing, end, speed, muted } = playback
  const at = put ?? Math.min(playback.at, end)
  const known = end > 0
  return (
    <div
      role="group"
      aria-label="Playback"
      data-testid="video-controls"
      className="@container shrink-0 border-t bg-card text-card-foreground"
    >
      <div className="flex items-center gap-2 px-1.5 py-1">
        <Button
          variant="ghost"
          size="icon"
          onClick={() => video && togglePlay(video)}
          disabled={!video}
          aria-label={playing ? 'Pause' : 'Play'}
          title={playing ? 'Pause' : 'Play'}
          className="pointer-coarse:size-11"
        >
          {playing ? <PauseIcon aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
        </Button>
        <Slider
          thumbLabel="Seek"
          thumbValueText={known ? `${clockText(at)} of ${clockText(end)}` : 'Not loaded'}
          min={0}
          max={known ? end : 1}
          step={end < 60 ? 0.1 : 1}
          value={[known ? at : 0]}
          disabled={!known}
          onValueChange={([to]) => {
            if (to === undefined || !video) return
            dragging.current = to
            setPut(to)
            // The next seek waits for the last one's picture.
            if (!video.seeking) seek(video, to)
          }}
          onValueCommit={([to]) => {
            dragging.current = null
            if (to !== undefined && video) seek(video, to)
          }}
          // The slider commits nothing when a drag ends where it began, or is cancelled.
          onLostPointerCapture={() => {
            const to = dragging.current
            dragging.current = null
            if (to !== null && video) seek(video, to)
          }}
          className="min-w-0 flex-1 pointer-coarse:h-11"
        />
        <span className="sb-num shrink-0 text-xs text-muted-foreground tabular-nums" data-testid="video-time">
          <span className="text-foreground">{clockText(at)}</span>
          <span className="hidden @[17rem]:inline"> / {clockText(end)}</span>
        </span>
        {muted !== null && (
          <Button
            variant="ghost"
            size="icon"
            onClick={() => video && toggleMute(video)}
            aria-label={muted ? 'Sound on' : 'Sound off'}
            title={muted ? 'Sound on' : 'Sound off'}
            className="pointer-coarse:size-11"
          >
            {muted ? <VolumeXIcon aria-hidden="true" /> : <Volume2Icon aria-hidden="true" />}
          </Button>
        )}
        <div className="hidden @[17rem]:block">
          <Select
            value={String(speed)}
            onValueChange={(next) => {
              if (video) setSpeed(video, Number(next))
            }}
          >
            <SelectTrigger size="sm" aria-label="Speed" className="tabular-nums pointer-coarse:h-11!">
              <SelectValue>{speedText(speed)}</SelectValue>
            </SelectTrigger>
            <SelectContent align="end">
              {speeds.map((one) => (
                <SelectItem key={one} value={String(one)}>
                  {speedText(one)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
    </div>
  )
}
