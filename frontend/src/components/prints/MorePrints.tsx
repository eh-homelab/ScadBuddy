import { useEffect, useRef } from 'react'
import { useLatest } from '../../lib/useLatest'
import { Button } from '@/components/ui/button'
import { Spinner } from '../ui/spinner'

/**
 * The next page: loaded on its own as the end of the list scrolls into view, with the
 * button for when it does not (no IntersectionObserver, or a failed load).
 */
export function MorePrints({
  more,
  onLoadMore,
  loaded,
}: {
  more: 'loading' | Error | undefined
  onLoadMore: () => void
  /** How many prints are shown: observed afresh as it changes, so a page that left the
   * end still in view loads the next one too. */
  loaded: number
}) {
  const sentinel = useRef<HTMLDivElement>(null)
  const latest = useLatest(onLoadMore)
  const failed = more instanceof Error

  useEffect(() => {
    const element = sentinel.current
    if (!element || failed || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) latest.current()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [failed, latest, loaded])

  return (
    <div ref={sentinel} className="mt-4 flex flex-col items-center gap-2">
      {failed && (
        <p role="alert" className="text-xs text-warn">
          Could not load more prints: {more.message}
        </p>
      )}
      <Button variant="outline" onClick={onLoadMore} disabled={more === 'loading'} aria-busy={more === 'loading' || undefined}>
        {more === 'loading' && <Spinner />}
        Load more
      </Button>
    </div>
  )
}
