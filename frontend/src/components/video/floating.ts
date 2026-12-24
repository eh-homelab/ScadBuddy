import type { ReactNode } from 'react'
import { followed, type VideoEngine } from './engine'
import { leaveOnTop } from './useOnTop'

/** What the view that shows an engine gives its frame. */
export interface FrameOptions {
  className?: string
  /** Buttons on the picture, before full screen. */
  actions?: ReactNode
}

/** #11644 — the video in the mini player. */
export interface FloatingVideo {
  /** What it is a video of: a page's player with the same id shows that it floats. */
  id: string
  title: string
  /** The page it was opened from. */
  href: string
  engine: VideoEngine
  render: (options: FrameOptions) => ReactNode
}

/** The one floating video. A live camera costs a stream as long as it plays, so there is one. */
export const floating = followed<FloatingVideo | null>(null)
/** Whether the page has a mini player to float a video in: `AppShell`'s. */
export const floatable = followed(false)

/** The players on the page whose video floats, by its id: the first takes the video back. */
const waiting = new Map<string, Set<(engine: VideoEngine) => void>>()

/** Hands the floating video to the player that waits for it, for as long as it does. */
export function awaitFloating(id: string, take: (engine: VideoEngine) => void): () => void {
  const takers = waiting.get(id) ?? new Set()
  waiting.set(id, takers.add(take))
  return () => {
    takers.delete(take)
    if (takers.size === 0) waiting.delete(id)
  }
}

/** Floats a video, in place of the one that floats. */
export function floatVideo(video: FloatingVideo): void {
  closeFloating()
  video.engine.moving()
  floating.set(video)
}

/** Closes the mini player: the page that shows the video's own player gets it back, else it ends. */
export function closeFloating(): void {
  const video = floating.get()
  if (!video) return
  const [take] = waiting.get(video.id) ?? []
  leaveOnTop(video.engine.video)
  video.engine.moving()
  if (take) take(video.engine)
  else video.engine.destroy()
  floating.set(null)
}
