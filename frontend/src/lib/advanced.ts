import { useCallback, useState } from 'react'

/** A switch remembered per viewer under `key`, off until set. Storage that throws
 * (private mode, a sandboxed iframe) still switches for this visit. */
export function useStoredFlag(key: string): [boolean, (next: boolean) => void] {
  const [flag, setFlag] = useState(() => {
    try {
      return window.localStorage.getItem(key) === '1'
    } catch {
      return false
    }
  })
  const set = useCallback(
    (next: boolean) => {
      setFlag(next)
      try {
        window.localStorage.setItem(key, next ? '1' : '0')
      } catch {
        // A browser that refuses storage still switches for this visit.
      }
    },
    [key],
  )
  return [flag, set]
}

/** #313 — remembered per viewer: whether a page shows its advanced detail. */
export function useAdvanced(key: string): [boolean, () => void] {
  const [advanced, set] = useStoredFlag(key)
  return [advanced, () => set(!advanced)]
}
