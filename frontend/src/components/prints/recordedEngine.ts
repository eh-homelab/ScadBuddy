import type Hls from 'hls.js'
import { carryOn, dropSource, followed, makeStage, makeVideo, type Followed, type VideoEngine } from '../video/engine'
import { hlsLoader } from './hlsLoader'

export interface RecordedNow {
  state: 'loading' | 'playing' | 'failed'
  /** Why the playlist would not load, once the player has given up. */
  problem: string | null
  /** The wall-clock time of the frame on screen. */
  at: Date | null
}

export interface RecordedEngine extends VideoEngine {
  video: HTMLVideoElement
  now: Followed<RecordedNow>
  retry: () => void
}

/** Safari's own HLS gives the playlist's first `EXT-X-PROGRAM-DATE-TIME` here. */
type SafariVideo = HTMLVideoElement & { getStartDate?: () => Date }

/**
 * How long a player that read its playlist again plays before it may do so once more: a
 * playlist whose video never loads must end as `failed`.
 */
export const REREAD_AFTER_MS = 60_000

/**
 * Why a playlist would not load: Go's problem `detail` (`footage_not_configured`,
 * `footage_unsigned`, a range over the cap), read once the player has given up.
 */
async function refusal(src: string): Promise<string | null> {
  try {
    const answer = await fetch(src, { headers: { Accept: 'application/problem+json, application/json' } })
    if (answer.ok) return null
    const body = (await answer.json()) as { detail?: unknown }
    return typeof body.detail === 'string' ? body.detail : null
  } catch {
    return null
  }
}

/**
 * #7329 — recorded camera footage: an HLS playlist of the recorder's segments
 * (`tools/go/core/internal/printrecordings` `Playlist`), whose segment URLs are signed bucket
 * URLs. hls.js plays it, or the browser's own HLS where hls.js cannot run. The time of the frame
 * on screen comes from the playlist's `EXT-X-PROGRAM-DATE-TIME`.
 * `live` is a playlist that still grows (a print still running, or footage up to now): it
 * starts at the start, not at the live edge, as a rewind asks.
 *
 * The signed URLs last some hours. A player left paused past that fails on its next segment, so
 * one that has played reads the playlist again and goes on from its place (#11644).
 */
export function createRecordedEngine(src: string, live: boolean): RecordedEngine {
  const video = makeVideo({ muted: true, autoplay: true })
  const now = followed<RecordedNow>({ state: 'loading', problem: null, at: null })
  const tell = (part: Partial<RecordedNow>) => now.set({ ...now.get(), ...part })
  let over = false
  let hls: Hls | null = null
  /** Bumped by each start: an hls.js load for an older one starts nothing. */
  let attempt = 0
  let read = 0

  const end = () => {
    hls?.destroy()
    hls = null
    dropSource(video)
  }
  const fail = () => {
    if (over) return
    end()
    tell({ state: 'failed' })
    void refusal(src).then((problem) => {
      if (!over && now.get().state === 'failed') tell({ problem })
    })
  }
  const broken = () => {
    if (over || now.get().state === 'failed') return
    if (now.get().state === 'playing' && Date.now() - read > REREAD_AFTER_MS) void start(video.currentTime, video.paused)
    else fail()
  }
  const start = async (from = 0, paused = false) => {
    const mine = ++attempt
    read = Date.now()
    // Letting go of a source sets the speed back to this, as loading one does.
    video.defaultPlaybackRate = video.playbackRate
    end()
    let Player: typeof Hls
    try {
      Player = (await hlsLoader.load()).default
    } catch {
      if (mine === attempt) fail()
      return
    }
    if (over || mine !== attempt) return
    video.autoplay = !paused
    if (Player.isSupported()) {
      const player = new Player({ startPosition: from, liveDurationInfinity: live })
      hls = player
      player.on(Player.Events.ERROR, (_event, data) => {
        if (data.fatal && hls === player) broken()
      })
      player.loadSource(src)
      player.attachMedia(video)
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src
      if (from > 0) video.currentTime = from
    } else {
      fail()
    }
  }

  // `loadeddata` too: a browser that refuses to start it by itself shows its first frame.
  const onPicture = () => tell({ state: 'playing' })
  const onTime = () => {
    const date = hls?.playingDate ?? (video as SafariVideo).getStartDate?.()
    if (!date || Number.isNaN(date.getTime())) return
    // The browser's own HLS gives the start date only; add the time played.
    tell({ at: hls ? date : new Date(date.getTime() + video.currentTime * 1000) })
  }
  const onError = () => {
    // The browser's own HLS, not the source that `end` took away.
    if (video.hasAttribute('src') || hls) broken()
  }
  video.addEventListener('playing', onPicture)
  video.addEventListener('loadeddata', onPicture)
  video.addEventListener('timeupdate', onTime)
  video.addEventListener('error', onError)
  void start()

  return {
    stage: makeStage(video),
    video,
    now,
    ...carryOn(video, () => video.autoplay && now.get().state === 'loading'),
    retry: () => {
      now.set({ state: 'loading', problem: null, at: null })
      void start()
    },
    destroy: () => {
      over = true
      attempt++
      end()
      video.removeEventListener('playing', onPicture)
      video.removeEventListener('loadeddata', onPicture)
      video.removeEventListener('timeupdate', onTime)
      video.removeEventListener('error', onError)
    },
  }
}
