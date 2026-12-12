import { useCallback, useEffect, useState } from 'react'
import { useLatest } from '../../lib/useLatest'

/** A cursor-paged answer; `served` is false when the route is not served (a 404). */
export interface PagedRead<T> {
  items: T[]
  next_cursor: string | null
  served?: boolean
}

interface Pages<T> {
  key: string
  items: T[]
  next: string | null
  served: boolean
  error?: Error
  more?: 'loading' | Error
}

/** How many empty pages that still have a cursor one load reads past, as the flat list does. */
const EMPTY_PAGES_READ = 10

async function nonEmpty<T>(read: (cursor: string | null) => Promise<PagedRead<T>>, cursor: string | null) {
  let page = await read(cursor)
  for (let n = 1; page.items.length === 0 && page.next_cursor !== null && n < EMPTY_PAGES_READ; n++) {
    page = await read(page.next_cursor)
  }
  return page
}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause))
}

/**
 * #9561 — a cursor-paged list (the stacks, or one stack's copies): the first page loads
 * whenever `key` changes, `loadMore` appends the next, keeping each item once by `idOf`.
 * A null `key` reads nothing.
 */
export function usePagedList<T>(
  key: string | null,
  read: (cursor: string | null) => Promise<PagedRead<T>>,
  idOf: (item: T) => string,
) {
  const [nonce, setNonce] = useState(0)
  const full = key === null ? null : `${key}#${nonce}`
  const [pages, setPages] = useState<Pages<T>>({ key: '', items: [], next: null, served: true })
  const latest = useLatest({ pages, full, read, idOf })

  useEffect(() => {
    if (full === null) return
    let cancelled = false
    nonEmpty(latest.current.read, null).then(
      (page) => {
        if (!cancelled) setPages({ key: full, items: page.items, next: page.next_cursor, served: page.served ?? true })
      },
      (cause: unknown) => {
        if (!cancelled) setPages({ key: full, items: [], next: null, served: true, error: asError(cause) })
      },
    )
    return () => {
      cancelled = true
    }
  }, [full, latest])

  const loadMore = useCallback(() => {
    const { pages, full, read, idOf } = latest.current
    if (full === null || pages.key !== full || pages.next === null || pages.more === 'loading') return
    const cursor = pages.next
    setPages({ ...pages, more: 'loading' })
    const settle = (next: (was: Pages<T>) => Pages<T>) =>
      setPages((was) => (was.key === full && was.next === cursor ? next(was) : was))
    nonEmpty(read, cursor).then(
      (page) =>
        settle((was) => {
          const seen = new Set(was.items.map(idOf))
          return {
            ...was,
            items: [...was.items, ...page.items.filter((item) => !seen.has(idOf(item)))],
            next: page.next_cursor,
            more: undefined,
          }
        }),
      (cause: unknown) => settle((was) => ({ ...was, more: asError(cause) })),
    )
  }, [latest])

  /**
   * The first page read again in place, as `usePrintPages` `refresh` does (#3745): its
   * items replace the ones shown by `idOf`, a new one goes on top, and the rest and the
   * cursor stay. Nothing is cleared while it reads.
   */
  const refresh = useCallback(() => {
    const { pages, full, read, idOf } = latest.current
    if (full === null || pages.key !== full) return
    nonEmpty(read, null).then(
      (page) =>
        setPages((was) => {
          if (was.key !== full || was.error) return was
          const fresh = new Map(page.items.map((item) => [idOf(item), item]))
          const kept = was.items.map((item) => fresh.get(idOf(item)) ?? item)
          const shown = new Set(was.items.map(idOf))
          return { ...was, items: [...page.items.filter((item) => !shown.has(idOf(item))), ...kept] }
        }),
      // The list shown stays; the next change reads again.
      () => undefined,
    )
  }, [latest])

  const current = full !== null && pages.key === full
  return {
    loading: full !== null && !current,
    items: current ? pages.items : [],
    next: current ? pages.next : null,
    served: current ? pages.served : true,
    error: current ? pages.error : undefined,
    more: current ? pages.more : undefined,
    reload: () => setNonce((n) => n + 1),
    loadMore,
    refresh,
  }
}
