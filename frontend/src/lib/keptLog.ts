import { useSyncExternalStore } from 'react'

/** How many rows a log keeps. */
export const KEPT_MAX = 50

export interface KeptLog<T> {
  get: () => T[]
  /** `from`: the `generation` read when the work began (the send of a request); a write from before a `forget` is dropped. */
  set: (next: (now: T[]) => T[], from?: number) => void
  forget: () => void
  /** Each `forget` starts a new one: whoever reads the log then is not the person who wrote it before. */
  generation: () => number
  subscribe: (changed: () => void) => () => void
}

/**
 * #11551 — a page's log, newest first, kept for as long as the tab is open: its rows link away from
 * the page, so it must still be there when the person comes back. In memory only; a reload starts a
 * new one. The store is the log's only copy, so `forget` (a sign-out, `lib/signIn.ts`, which does not
 * load the page again) empties an open page's log too. A request sent before the sign-out can answer after
 * it, so work that waits for an answer reads `generation` first and hands it to `set`.
 */
export function keptLog<T>(): KeptLog<T> {
  const none: T[] = []
  const listeners = new Set<() => void>()
  let rows = none
  let generation = 0
  const changed = () => listeners.forEach((listener) => listener())
  return {
    get: () => rows,
    set: (next, from = generation) => {
      if (from !== generation) return
      rows = next(rows).slice(0, KEPT_MAX)
      changed()
    },
    forget: () => {
      generation += 1
      rows = none
      changed()
    },
    generation: () => generation,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export const useKeptLog = <T>(log: KeptLog<T>) => useSyncExternalStore(log.subscribe, log.get)
/** The log's `generation`, read again at each sign-out, an empty log's too. */
export const useKeptGeneration = <T>(log: KeptLog<T>) => useSyncExternalStore(log.subscribe, log.generation)
