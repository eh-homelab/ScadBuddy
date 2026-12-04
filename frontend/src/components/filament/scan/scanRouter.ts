import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router'
import { scanRoute, type ScanHit } from '../../../lib/scanOutcome'

/**
 * #9825 — the Scan page's one way on from a scan. Every reader on the page (Web NFC, the camera
 * or a photo, a paired phone) hands its hit to `route`, which asks `lib/scanOutcome.ts`
 * `scanRoute` where it goes and navigates there. Only the newest hit navigates: an older
 * hit's check that answers late is dropped, whichever reader made it. The page navigates at
 * most once, and nothing once it is gone.
 */
export interface ScanRouter {
  route: (hit: ScanHit) => void
}

export const ScanRouterContext = createContext<ScanRouter | null>(null)

/** The page's router; null outside the Scan page, where a reader routes nothing. */
export function useScanRouter(): ScanRouter | null {
  return useContext(ScanRouterContext)
}

/** The router the Scan page provides, with "Open what I scan at once" as it stands. */
export function useScanRouterState(openAtOnce: boolean): ScanRouter {
  const navigate = useNavigate()
  const latest = useRef(0)
  const alive = useRef(true)
  const navigated = useRef(false)
  const openAtOnceRef = useRef(openAtOnce)
  const navigateRef = useRef(navigate)
  useEffect(() => {
    openAtOnceRef.current = openAtOnce
    navigateRef.current = navigate
  }, [openAtOnce, navigate])
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const route = useCallback((hit: ScanHit) => {
    const mine = (latest.current += 1)
    void scanRoute(hit, openAtOnceRef.current).then((to) => {
      if (!to || !alive.current || navigated.current || mine !== latest.current) return
      navigated.current = true
      void navigateRef.current(to)
    })
  }, [])
  return useMemo(() => ({ route }), [route])
}
