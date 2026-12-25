import { useEffect, useState } from 'react'

export interface Playback {
  playing: boolean
  /** Playing, but waiting for the video's next part. */
  waiting: boolean
  /** Seconds from the start. */
  at: number
  /** Where the video ends, in seconds: 0 until it is known. A live playlist's moves on. */
  end: number
  speed: number
  /** Whether the file has sound, and it is off. Null for a file with none, or none heard yet. */
  muted: boolean | null
}

const NOTHING: Playback = { playing: false, waiting: false, at: 0, end: 0, speed: 1, muted: null }

/** Every event after which what {@link read} answers may be another. */
const EVENTS = [
  'play',
  'playing',
  'pause',
  'ended',
  'waiting',
  'seeking',
  'seeked',
  'timeupdate',
  'durationchange',
  'loadedmetadata',
  'progress',
  'ratechange',
  'volumechange',
  'emptied',
] as const

/** A playlist that still grows has no end of its own (`Infinity`): it plays to its last part. */
function endOf(video: HTMLVideoElement): number {
  if (Number.isFinite(video.duration)) return video.duration
  const { seekable } = video
  return seekable.length > 0 ? seekable.end(seekable.length - 1) : 0
}

/**
 * No browser has one standard answer: Firefox says it, Safari lists the tracks, and Chromium
 * counts what it has decoded, so there it is known once the video has played a moment.
 */
function hasSound(video: HTMLVideoElement): boolean {
  const known = video as HTMLVideoElement & {
    mozHasAudio?: boolean
    webkitAudioDecodedByteCount?: number
    audioTracks?: { length: number }
  }
  return known.mozHasAudio === true || (known.webkitAudioDecodedByteCount ?? 0) > 0 || (known.audioTracks?.length ?? 0) > 0
}

function read(video: HTMLVideoElement): Playback {
  return {
    playing: !video.paused && !video.ended,
    waiting: !video.paused && !video.ended && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA,
    at: video.currentTime,
    end: endOf(video),
    speed: video.playbackRate,
    muted: hasSound(video) ? video.muted : null,
  }
}

/** What a `<video>` does now, for controls outside it (#11644). */
export function usePlayback(video: HTMLVideoElement | null): Playback {
  const [now, setNow] = useState(NOTHING)
  useEffect(() => {
    if (!video) return
    const update = () => setNow(read(video))
    update()
    for (const event of EVENTS) video.addEventListener(event, update)
    return () => {
      for (const event of EVENTS) video.removeEventListener(event, update)
    }
  }, [video])
  return video ? now : NOTHING
}

/** Plays, from the start again at the end, or pauses. A play the browser refuses stays paused. */
export function togglePlay(video: HTMLVideoElement): void {
  if (video.paused || video.ended) void video.play()?.catch(() => undefined)
  else video.pause()
}

/** Goes to `to` seconds, inside the video. */
export function seek(video: HTMLVideoElement, to: number): void {
  // An end not known yet holds nothing back: the browser keeps the place for when it is.
  video.currentTime = Math.min(endOf(video) || Infinity, Math.max(0, to))
}

export function toggleMute(video: HTMLVideoElement): void {
  video.muted = !video.muted
}

export function setSpeed(video: HTMLVideoElement, speed: number): void {
  video.playbackRate = speed
}

/** 7:05, or 1:07:05 from an hour on. */
export function clockText(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds))
  const two = (n: number) => String(n).padStart(2, '0')
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor(whole / 60) % 60
  return hours > 0 ? `${hours}:${two(minutes)}:${two(whole % 60)}` : `${minutes}:${two(whole % 60)}`
}
