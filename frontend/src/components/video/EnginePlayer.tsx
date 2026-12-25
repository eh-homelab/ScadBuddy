import { useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react'
import { PictureInPicture2Icon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useFollowed, type VideoEngine } from './engine'
import { awaitFloating, closeFloating, floatVideo, floatable, floating, type FrameOptions } from './floating'
import { ON_PICTURE } from './onPicture'

export type EngineView<E extends VideoEngine> = ComponentType<FrameOptions & { engine: E; label: string }>

/** The engine's picture, inside a frame. */
export function EngineStage({ engine }: { engine: VideoEngine }) {
  const place = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    // Moved only when it is elsewhere: a move pauses a video. In place of the last engine's.
    if (place.current && engine.stage.parentElement !== place.current) place.current.replaceChildren(engine.stage)
    engine.moved()
  }, [engine])
  return <div ref={place} className="size-full" />
}

/**
 * #11644 — a page's player: makes the engine, shows it in its view, and ends it when it leaves
 * the page. "Mini player" hands the engine to the mini player (`MiniPlayer.tsx`), which
 * outlives the page; meanwhile this shows where the video is, and brings it back.
 */
export function EnginePlayer<E extends VideoEngine>({
  id,
  label,
  create,
  View,
  onEngine,
  className,
}: {
  /** What this is a video of. Another id is another video. */
  id: string
  label: string
  create: () => E
  View: EngineView<E>
  /** The engine that plays the video, wherever it shows. Keep it the same from render to render. */
  onEngine?: (engine: E | null) => void
  className?: string
}) {
  const [held, setHeld] = useState<{ id: string; engine: E } | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const back = useRef<HTMLButtonElement>(null)
  const returned = useRef<E | null>(null)
  /** The focus follows the video when this player's own button moved it. */
  const follow = useRef(false)
  const make = useRef(create)
  useLayoutEffect(() => {
    make.current = create
  })

  const now = useFollowed(floating)
  const canFloat = useFollowed(floatable)
  const away = now?.id === id
  // Not the last id's: that one has ended, or floats.
  const own = held?.id === id ? held.engine : null
  // One id is one kind of video, so what floats under it is an E.
  const engine = away ? (now.engine as E) : own

  useLayoutEffect(() => {
    if (away) {
      if (follow.current) back.current?.focus({ preventScroll: true })
      follow.current = false
      // It may come back as another player's engine: two on a page can show one video.
      setHeld(null)
      return awaitFloating(id, (engine) => {
        returned.current = engine as E
      })
    }
    const mine = returned.current ?? make.current()
    returned.current = null
    setHeld({ id, engine: mine })
    return () => {
      if (floating.get()?.engine !== mine) mine.destroy()
    }
  }, [id, away])
  // Handed back in the same moment this left the page.
  useEffect(
    () => () => {
      returned.current?.destroy()
      returned.current = null
    },
    [],
  )
  useEffect(() => {
    if (away || !own || !follow.current) return
    follow.current = false
    root.current?.querySelector<HTMLElement>('[role="group"]')?.focus({ preventScroll: true })
  }, [away, own])

  useEffect(() => onEngine?.(engine), [engine, onEngine])

  const float = () => {
    if (!own) return
    follow.current = true
    const { pathname, search, hash } = window.location
    floatVideo({
      id,
      title: label,
      href: pathname + search + hash,
      engine: own,
      render: (options) => <View engine={own} label={label} {...options} />,
    })
  }

  return (
    <div ref={root} className="contents">
      {away ? (
        <div
          data-testid="floating-elsewhere"
          className={cn(
            'flex aspect-video w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed bg-muted p-2 text-center',
            className,
          )}
        >
          <p role="status" className="text-xs text-muted-foreground">
            Playing in the mini player
          </p>
          <Button
            ref={back}
            variant="outline"
            size="sm"
            className="pointer-coarse:h-11"
            onClick={() => {
              follow.current = true
              closeFloating()
            }}
          >
            Bring it back
          </Button>
        </div>
      ) : (
        own && (
          <View
            engine={own}
            label={label}
            className={className}
            actions={
              canFloat && (
                <Button
                  variant="outline"
                  size="icon-sm"
                  onClick={float}
                  aria-label="Mini player"
                  title="Mini player: keeps playing on other pages"
                  className={ON_PICTURE}
                >
                  <PictureInPicture2Icon aria-hidden="true" />
                </Button>
              )
            }
          />
        )
      )}
    </div>
  )
}
