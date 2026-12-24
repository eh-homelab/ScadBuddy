<<<<<<< HEAD
import { useCallback, useEffect, useRef, useState } from 'react'
=======
import { useCallback, useEffect, useState } from 'react'
>>>>>>> feat/dry-box-asks-old-spool
import { pushState, type ArchivePush } from '../../api/fleetArchive'
import { readSessionTouches } from '../../api/fleetSession'

/** How soon a refreshed session's files are asked about again while its machine still sends them. */
export const PUSH_POLL_MS = 5_000

/**
 * The refreshes the person asked for on a row of the fleet's list, by machine id. The fleet server's
 * list says nothing about them, so while one is under way the session's own read (`touches`) is read
<<<<<<< HEAD
 * again every `PUSH_POLL_MS`. That ends once the machine answered, or after `PUSH_SLOW_MS`. `bulk` is
 * what the page's bulk refresh asked for of this session, by machine id; a row that shows later leaves
 * out what it held by then, which may have been answered since.
 */
export function useAskedPushes(sessionId: string, bulk?: Readonly<Record<string, ArchivePush | null>>) {
  const [pushes, setPushes] = useState<Readonly<Record<string, ArchivePush | null>>>({})
  const taken = useRef(bulk)
  useEffect(() => {
    if (bulk === taken.current) return
    taken.current = bulk
    setPushes((asked) => ({ ...asked, ...bulk }))
  }, [bulk])
=======
 * again every `PUSH_POLL_MS`. That ends once the machine answered, or after `PUSH_SLOW_MS`.
 */
export function useAskedPushes(sessionId: string) {
  const [pushes, setPushes] = useState<Readonly<Record<string, ArchivePush | null>>>({})
>>>>>>> feat/dry-box-asks-old-spool
  // Each answer, a failed one too, sets the next timer.
  const [reads, setReads] = useState(0)
  const sending = Object.values(pushes).some((push) => push && pushState(push) === 'sending')

  useEffect(() => {
    if (!sending) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      readSessionTouches(sessionId, controller.signal)
        .then(
          ({ hosts }) => {
            if (controller.signal.aborted) return
            setPushes((asked) => Object.fromEntries(Object.entries(asked).map(([machine, push]) => [machine, hosts.find((host) => host.machine_id === machine)?.push ?? push])))
          },
          () => {
            // What is on screen stays, and the next read may answer.
          },
        )
        .finally(() => {
          if (!controller.signal.aborted) setReads((n) => n + 1)
        })
    }, PUSH_POLL_MS)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [sessionId, sending, pushes, reads])

  const asked = useCallback((machineId: string, push: ArchivePush | null) => setPushes((shown) => ({ ...shown, [machineId]: push })), [])
  return { pushes, asked }
}
