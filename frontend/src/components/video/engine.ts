import { useSyncExternalStore } from 'react'

/** A value outside React that components follow. */
export interface Followed<S> {
  get: () => S
  set: (next: S) => void
  subscribe: (listener: () => void) => () => void
}

export function followed<S>(initial: S): Followed<S> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set: (next) => {
      if (Object.is(next, value)) return
      value = next
      for (const listener of listeners) listener()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export const useFollowed = <S>(source: Followed<S>): S => useSyncExternalStore(source.subscribe, source.get)

/**
 * #11644 — a video that plays outside React: the elements it shows in, its stream, and what a
 * view says about them. A page's player makes one and puts its `stage` in a frame. The mini
 * player takes the same stage into its own frame, so the stream and the place in the video go on
 * when the page, and its components, are gone.
 */
export interface VideoEngine {
  /** Holds the `<video>`, the `<img>`, or both. Whichever view shows it holds it. */
  readonly stage: HTMLElement
  readonly video: HTMLVideoElement | null
  /** Just before the stage moves: a browser pauses a `<video>` taken out of the page. */
  moving: () => void
  /** The stage is in its place: a video that played goes on. */
  moved: () => void
  /** Starts a stream over in its place. */
  retry?: () => void
  /** Ends the stream and lets go of everything. */
  destroy: () => void
}

/** The element that holds the media, the size of its place. */
export function makeStage(...media: HTMLElement[]): HTMLElement {
  const stage = document.createElement('div')
  stage.className = 'relative size-full'
  stage.append(...media)
  return stage
}

export function makeVideo(set: Partial<HTMLVideoElement> = {}): HTMLVideoElement {
  const video = document.createElement('video')
  video.className = 'size-full object-contain'
  video.playsInline = true
  video.setAttribute('playsinline', '')
  return Object.assign(video, set)
}

export function makeImage(alt: string): HTMLImageElement {
  const image = document.createElement('img')
  image.className = 'absolute inset-0 size-full object-contain'
  image.alt = alt
  image.draggable = false
  return image
}

/**
 * {@link VideoEngine} `moving` and `moved` for a `<video>`. `starting` is whether one that has not
 * played yet is about to by itself: it says `paused` until then, and a move ends its `autoplay`.
 */
export function carryOn(video: HTMLVideoElement, starting: () => boolean = () => false): Pick<VideoEngine, 'moving' | 'moved'> {
  let played = false
  return {
    moving: () => {
      played = (!video.paused && !video.ended) || starting()
    },
    moved: () => {
      if (played && video.paused) void video.play()?.catch(() => undefined)
      played = false
    },
  }
}

/** Without `load()` a `<video>` keeps the reads of the source it had. */
export function dropSource(video: HTMLVideoElement): void {
  if (!video.hasAttribute('src')) return
  video.removeAttribute('src')
  video.load()
}
