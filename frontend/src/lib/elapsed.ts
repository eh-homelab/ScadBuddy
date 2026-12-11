import { useEffect, useState } from 'react'

/** "0:07", "2:15": the time something has run so far. */
export function elapsedText(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

/**
 * Whole seconds a run has run; 0 while `running` is false. `ranAlready` is how long the
 * run had run when the server last said so (#10194): the count goes on from it, so a
 * dialog opened again, or a check that reads the same run again, does not go back to
 * zero. Each new value sets the count again. Only this browser's clock measures the
 * time after it, so the server's clock need not agree with it.
 */
export function useElapsedSeconds(running: boolean, ranAlready: number | null): number {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (!running) return
    const started = Date.now() - Math.max(0, ranAlready ?? 0) * 1000
    const tick = () => setSeconds(Math.floor((Date.now() - started) / 1000))
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => {
      window.clearInterval(timer)
      // A later run starts at zero in its first render, not at this run's last value.
      setSeconds(0)
    }
  }, [running, ranAlready])
  return running ? seconds : 0
}
