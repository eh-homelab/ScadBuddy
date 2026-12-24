import type Hls from 'hls.js'
import { api } from '../../api/client'
import { carryOn, dropSource, followed, makeImage, makeStage, makeVideo, type Followed, type VideoEngine } from '../video/engine'
import { hlsLoader } from './hlsLoader'

/** Where the player is: trying WebRTC, playing over WebRTC, LL-HLS or MJPEG, or given up. */
export type LiveState = 'connecting' | 'webrtc' | 'hls' | 'mjpeg' | 'failed'

/** How long WebRTC has to connect before the player switches to LL-HLS (#7330). */
export const WEBRTC_WAIT_MS = 6_000
/**
 * How long WebRTC has, from its first connected ICE state, to show a first frame before the
 * player switches to LL-HLS (#9796). The browser decodes from a key frame, and the edge relays
 * the camera's own stream, so a first frame may wait up to one key-frame interval (about 5 s on
 * the H2C, see {@link HLS_WAIT_MS}); the wait allows two.
 */
export const WEBRTC_FRAME_WAIT_MS = 10_000
/**
 * How long LL-HLS has to show a first frame before the player switches to MJPEG (#9674, #10736). A cold edge
 * muxer (MediaMTX v1.21.4) answers its first playlist only after a whole segment, which starts
 * at a key frame: up to two key-frame intervals. The H2C camera's interval is 0.998 s (spec §2,
 * measured 2026-12-14; prod's 4991 ms segments are five intervals). A cold start took 5 to
 * 10.6 s to a first frame on a local MediaMTX with a 5 s interval, the worst case. The
 * edge's on-demand pull from the relay may add its 10 s (`sourceOnDemandStartTimeout`).
 */
export const HLS_WAIT_MS = 30_000
/** The pause before LL-HLS is asked again after hls.js gave up before a first frame. */
export const HLS_RETRY_MS = 1_000
/**
 * How long MJPEG has to show a first frame before the player gives up (#10736). The edge's
 * MJPEG server waits for its transcoder's first frame for 20 s and then answers 504
 * (`tools/go/camera-mjpeg/config.go` `Defaults.FirstFrame`).
 */
export const MJPEG_WAIT_MS = 25_000
/** The pause before the MJPEG stream is asked again after a refusal before a first frame. */
export const MJPEG_RETRY_MS = 1_000
/**
 * How often a playing MJPEG stream is asked for again (#10736). An `<img>` reports no stall and
 * no clean end of a multipart stream: it keeps its last frame. A new request bounds how long an
 * old frame shows. It is below the edge's stream lifetime (`Defaults.Lifetime`).
 */
export const MJPEG_RENEW_MS = 60_000
/** How long the browser gathers its ICE candidates before the offer goes without the rest. */
const GATHER_WAIT_MS = 1_000

/**
 * Tesla's in-car browser blocks `<video>` while the car is in Drive, but not `<img>` (#10736), so
 * there the player goes straight to MJPEG.
 */
function blocksVideo(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent.includes('Tesla/')
}

/** The id a printer's live camera floats under (`video/floating.ts`). */
export const liveId = (printerId: string): string => `live:${printerId}`

/** What the live view says about the stream. */
export interface LiveNow {
  state: LiveState
  /** Whether a frame shows. */
  showing: boolean
}

export interface LiveEngine extends VideoEngine {
  now: Followed<LiveNow>
  /** Starts over, from WebRTC. */
  retry: () => void
}

/**
 * #7330 — a printer's live camera, from the live edge through ScadBuddy's origin
 * (`api/camera.py`, and Go core's `internal/cameralive` for MJPEG). WebRTC (WHEP) first; when
 * ICE has not connected in {@link WEBRTC_WAIT_MS}, when no frame came
 * {@link WEBRTC_FRAME_WAIT_MS} after it connected, or the offer fails, it ends that session and
 * plays LL-HLS with hls.js (or the browser's own HLS where hls.js cannot run). LL-HLS with no
 * frame in {@link HLS_WAIT_MS}, or that cannot play, moves on to MJPEG in an `<img>` (#10736);
 * MJPEG with no frame in {@link MJPEG_WAIT_MS} is `failed`. A browser that blocks video starts
 * at MJPEG ({@link blocksVideo}). A video frame is a frame the browser shows
 * (`requestVideoFrameCallback`) or a play time that moves, never `loadeddata` alone. A frame
 * wait that ends while the tab is hidden waits again, as a hidden tab may show no frames.
 * `destroy` ends the WHEP session, stops hls.js and drops the MJPEG request, so the edge stops
 * pulling a camera nobody watches.
 */
export function createLiveEngine(printerId: string, onState?: (state: LiveState) => void): LiveEngine {
  const video = makeVideo({ muted: true, autoplay: true })
  // MJPEG plays in an image: a browser that blocks video in a moving car shows images.
  const image = makeImage('')
  image.hidden = true
  const now = followed<LiveNow>({ state: 'connecting', showing: false })
  const start = () =>
    play(printerId, video, image, {
      state: (state) => {
        image.hidden = state !== 'mjpeg'
        now.set({ ...now.get(), state })
        onState?.(state)
      },
      showing: (showing) => now.set({ ...now.get(), showing }),
    })
  let stop = start()
  // Closing the browser's picture-in-picture window pauses the video, before or after it says so
  // (#11644). A live camera has no Play to go on with.
  const goOn = () => void (video.paused && video.play()?.catch(() => undefined))
  let left: ReturnType<typeof setTimeout> | undefined
  const onLeave = () => {
    goOn()
    left = setTimeout(goOn, 250)
  }
  video.addEventListener('leavepictureinpicture', onLeave)
  return {
    stage: makeStage(video, image),
    video,
    now,
    // Nobody pauses a live camera.
    ...carryOn(video, () => true),
    retry: () => {
      stop()
      stop = start()
    },
    destroy: () => {
      clearTimeout(left)
      video.removeEventListener('leavepictureinpicture', onLeave)
      stop()
    },
  }
}

/** Plays the camera in the two elements. Answers what ends it. */
function play(
  printerId: string,
  element: HTMLVideoElement,
  picture: HTMLImageElement,
  tell: { state: (state: LiveState) => void; showing: (showing: boolean) => void },
): () => void {
  const base = api.cameraLiveUrl(printerId)
  let over = false
  let peer: RTCPeerConnection | null = null
  let session: string | null = null
  let hls: Hls | null = null
  let framed = false
  /** Bumped by each HLS start and by `fail`: an hls.js load for an older one starts nothing. */
  let hlsAttempt = 0
  /** Bumped by each frame watch: a frame callback of an older one counts nothing. */
  let frameWatch = 0
  /** The play time last seen; NaN after a seek, whose jump is no frame. */
  let lastTime = Number.NaN
  /** Whether the `<img>` plays MJPEG, and whether its current request showed a frame. */
  let mjpeg = false
  let mjpegFramed = false
  let mjpegRequest = 0
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const later = (ms: number, run: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      run()
    }, ms)
    timers.add(timer)
    return timer
  }
  const clearTimers = () => {
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }
  /** A wait for a first frame: one that ends while the tab is hidden waits again. */
  const frameWait = (ms: number, run: () => void) => {
    later(ms, () => {
      if (document.hidden) frameWait(ms, run)
      else run()
    })
  }
  const report = (next: LiveState) => {
    if (!over) tell.state(next)
  }
  report('connecting')
  tell.showing(false)

  const endSession = () => {
    if (session === null) return
    // keepalive: the DELETE still goes when the dialog closes with the page.
    void fetch(session, { method: 'DELETE', keepalive: true }).catch(() => undefined)
    session = null
  }
  const endWebRtc = () => {
    // An offer still in flight is not aborted: its late answer ends its own session.
    if (peer) {
      peer.oniceconnectionstatechange = null
      peer.ontrack = null
      peer.close()
      peer = null
    }
    endSession()
    element.srcObject = null
  }
  const endHls = () => {
    hls?.destroy()
    hls = null
    // The browser's own HLS.
    dropSource(element)
  }
  const endMjpeg = () => {
    mjpeg = false
    // Without `src` the browser ends the request (#3207) and fires no `error`.
    picture.removeAttribute('src')
  }
  const fail = () => {
    if (over) return
    hlsAttempt++
    clearTimers()
    endWebRtc()
    endHls()
    endMjpeg()
    tell.showing(false)
    report('failed')
  }
  const onFrame = () => {
    if (over || framed || mjpeg) return
    framed = true
    tell.showing(true)
    clearTimers()
  }
  /** Waits for the video's next first frame. */
  const watchFrames = () => {
    framed = false
    lastTime = element.currentTime
    const mine = ++frameWatch
    if (typeof element.requestVideoFrameCallback === 'function') {
      element.requestVideoFrameCallback(() => {
        if (mine === frameWatch) onFrame()
      })
    }
  }
  const onSeeking = () => {
    lastTime = Number.NaN
  }
  const onTimeUpdate = () => {
    const time = element.currentTime
    const moved = time > lastTime
    lastTime = time
    if (moved) onFrame()
  }
  const onMediaError = () => {
    if (hls === null && element.hasAttribute('src')) startMjpeg()
  }
  element.addEventListener('seeking', onSeeking)
  element.addEventListener('timeupdate', onTimeUpdate)
  element.addEventListener('error', onMediaError)

  /** A new MJPEG request; each URL differs, so the browser reuses no ended stream. */
  const requestMjpeg = () => {
    if (over || !mjpeg) return
    mjpegFramed = false
    picture.src = `${base}/mjpeg?request=${++mjpegRequest}`
  }
  const onImageLoad = () => {
    if (over || !mjpeg || mjpegFramed) return
    mjpegFramed = true
    tell.showing(true)
    clearTimers()
    later(MJPEG_RENEW_MS, () => { later(MJPEG_WAIT_MS, fail); requestMjpeg() })
  }
  const onImageError = () => {
    if (over || !mjpeg) return
    if (mjpegFramed) {
      // The stream ended after frames came: a new one, with a new wait.
      startMjpeg()
    } else {
      // Refused before a frame (the edge's transcoder still starting): again shortly.
      later(MJPEG_RETRY_MS, requestMjpeg)
    }
  }
  picture.addEventListener('load', onImageLoad)
  picture.addEventListener('error', onImageError)

  /** MJPEG in the `<img>`, with a new wait for a first frame. */
  const startMjpeg = () => {
    if (over) return
    hlsAttempt++
    clearTimers()
    later(MJPEG_WAIT_MS, fail)
    endWebRtc()
    endHls()
    frameWatch++
    tell.showing(false)
    mjpeg = true
    report('mjpeg')
    requestMjpeg()
  }

  /** LL-HLS, with a new wait for a first frame unless `retry` keeps the running one. */
  const startHls = async (retry = false) => {
    if (over) return
    const mine = ++hlsAttempt
    if (!retry) {
      clearTimers()
      frameWait(HLS_WAIT_MS, startMjpeg)
    }
    endWebRtc()
    endHls()
    watchFrames()
    tell.showing(false)
    report('hls')
    const source = `${base}/hls/index.m3u8`
    let Player: typeof Hls
    try {
      Player = (await hlsLoader.load()).default
    } catch {
      if (!over && mine === hlsAttempt) startMjpeg()
      return
    }
    if (over || mine !== hlsAttempt) return
    if (Player.isSupported()) {
      const player = new Player({ lowLatencyMode: true })
      hls = player
      player.on(Player.Events.ERROR, (_event, data) => {
        if (!data.fatal || hls !== player) return
        // A session the edge ended (`camera-live-session-ended`) or a stall after
        // frames came: a new session, with a new wait. Before any frame (the edge's
        // on-demand pull still starting): again shortly, within the same wait.
        if (framed) {
          void startHls()
        } else {
          endHls()
          later(HLS_RETRY_MS, () => void startHls(true))
        }
      })
      player.loadSource(source)
      player.attachMedia(element)
    } else if (element.canPlayType('application/vnd.apple.mpegurl')) {
      element.src = source
    } else {
      startMjpeg()
    }
  }

  const startWebRtc = async () => {
    const connection = new RTCPeerConnection()
    peer = connection
    watchFrames()
    later(WEBRTC_WAIT_MS, () => void startHls())
    connection.addTransceiver('video', { direction: 'recvonly' })
    connection.ontrack = (event) => {
      element.srcObject = event.streams[0] ?? new MediaStream([event.track])
    }
    const current = () => !over && peer === connection
    const connected = () => ['connected', 'completed'].includes(connection.iceConnectionState)
    /** When a first frame is due: set by the first connect, kept by a reconnect. */
    let frameBy: number | null = null
    connection.oniceconnectionstatechange = () => {
      const ice = connection.iceConnectionState
      if (connected()) {
        clearTimers()
        report('webrtc')
        if (!framed) {
          frameBy ??= performance.now() + WEBRTC_FRAME_WAIT_MS
          frameWait(Math.max(0, frameBy - performance.now()), () => void startHls())
        }
      } else if (ice === 'failed') {
        void startHls()
      } else if (ice === 'disconnected') {
        // It may come back; a frozen frame under "WebRTC" for longer it must not show.
        later(WEBRTC_WAIT_MS, () => {
          if (current() && !connected()) void startHls()
        })
      }
    }
    try {
      await connection.setLocalDescription(await connection.createOffer())
      await gathered(connection)
      if (!current()) return
      const response = await fetch(`${base}/whep`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: connection.localDescription?.sdp ?? '',
      })
      const location = response.headers.get('Location')
      if (response.ok && location) session = location
      if (!current()) {
        // The answer came after the fallback, the close or another printer.
        endSession()
        return
      }
      if (!response.ok || !location) throw new Error(`WHEP answered ${response.status}`)
      await connection.setRemoteDescription({ type: 'answer', sdp: await response.text() })
    } catch {
      if (current()) void startHls()
    }
  }

  if (blocksVideo()) {
    startMjpeg()
  } else if (typeof RTCPeerConnection === 'undefined') {
    void startHls()
  } else {
    void startWebRtc()
  }

  return () => {
    clearTimers()
    endWebRtc()
    endHls()
    endMjpeg()
    over = true
    element.removeEventListener('seeking', onSeeking)
    element.removeEventListener('timeupdate', onTimeUpdate)
    element.removeEventListener('error', onMediaError)
    picture.removeEventListener('load', onImageLoad)
    picture.removeEventListener('error', onImageError)
  }
}

/** Resolves once the browser has gathered its ICE candidates, or after {@link GATHER_WAIT_MS}. */
function gathered(connection: RTCPeerConnection): Promise<void> {
  if (connection.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      connection.removeEventListener('icegatheringstatechange', check)
      resolve()
    }
    const check = () => {
      if (connection.iceGatheringState === 'complete') done()
    }
    const timer = setTimeout(done, GATHER_WAIT_MS)
    connection.addEventListener('icegatheringstatechange', check)
  })
}
