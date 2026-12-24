import { useCallback, useEffect, useRef, useState } from 'react'
import { readMachineLogins, type MachineLogin, type MachineLogins } from '../../api/fleetMachineLogins'
import { withMachine } from './machineLogin'

/** How often the page reads the machines' logins again while a choice waits for fleetd. */
export const LOGINS_POLL_MS = 3_000

/**
 * #11537 — core's machine logins for the Fleet page. A failed read keeps what is on screen, and a core
 * that does not serve them shows no control. Only the newest read lands, and a change the person just
 * made supersedes every read begun before it. While a choice waits for a machine's fleetd, the logins
 * are read again every `LOGINS_POLL_MS`.
 */
export function useMachineLogins() {
  const [logins, setLogins] = useState<MachineLogins>()
  const seq = useRef(0)

  const load = useCallback(async () => {
    const mine = ++seq.current
    try {
      const read = await readMachineLogins()
      if (mine === seq.current) setLogins(read)
    } catch {
      // Kept as it was.
    }
  }, [])

  const setMachine = useCallback((machine: MachineLogin) => {
    seq.current++
    setLogins((shown) => shown && withMachine(shown, machine))
  }, [])

  const waiting = logins?.machines.some((machine) => machine.choice?.pending) ?? false
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => {
      if (!document.hidden) void load()
    }, LOGINS_POLL_MS)
    return () => clearInterval(timer)
  }, [waiting, load])

  return { logins, load, setMachine }
}
