import { useSyncExternalStore } from 'react'

/** How many rows a log keeps. */
export const KEPT_MAX = 50

export interface KeptLog<T> {
  get: () => T[]
  set: (next: (now: T[]) => T[]) => void
  forget: () => void
  subscribe: (changed: () => void) => () => void
}

/**
 * #11551 — a page's log, newest first, kept for as long as the tab is open: its rows link away from
 * the page, so it must still be there when the person comes back. In memory only; a reload starts a
 * new one. The store is the log's only copy, so `forget` (a sign-out, `lib/signIn.ts`, which does not
 * load the page again) empties an open page's log too.
 */
export function keptLog<T>(): KeptLog<T> {
  const none: T[] = []
  const listeners = new Set<() => void>()
  let rows = none
  const change = (next: T[]) => {
    if (next === rows) return
    rows = next
    listeners.forEach((changed) => changed())
  }
  return {
    get: () => rows,
    set: (next) => change(next(rows).slice(0, KEPT_MAX)),
    forget: () => change(none),
    subscribe: (changed) => {
      listeners.add(changed)
      return () => listeners.delete(changed)
    },
  }
}

export const useKeptLog = <T>(log: KeptLog<T>) => useSyncExternalStore(log.subscribe, log.get)
