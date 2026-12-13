import { useEffect, useState } from 'react'

/** Trailing-edge debounce. Parameter changes settle for `ms` before a render is submitted. */
export function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value)

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms)
    return () => clearTimeout(timer)
  }, [value, ms])

  return debounced
}

/**
 * #10312 — a trailing-edge debounce of a value that belongs to one `scope` (the print
 * dialog's source). The settled value is given only while its scope is the current one:
 * after a change of scope it is `null` until a value of the new scope has settled, so a
 * request that settled for one source is never sent for the next.
 */
export function useDebouncedFor<T>(scope: string | undefined, value: T | null, ms: number): T | null {
  const [settled, setSettled] = useState({ scope, value })

  useEffect(() => {
    const timer = setTimeout(() => setSettled({ scope, value }), ms)
    return () => clearTimeout(timer)
  }, [scope, value, ms])

  return settled.scope === scope ? settled.value : null
}
