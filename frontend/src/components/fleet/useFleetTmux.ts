import { useCallback, useEffect, useRef, useState } from 'react'
import { readFleetTmux, type FleetTmux, type TmuxCommand } from '../../api/fleetTmux'
import { isOpen, isSettling } from './TmuxControls'

/** How often a page reads core's tmux commands again while one waits for fleetd. */
export const TMUX_POLL_MS = 3_000

/**
 * #9413 — core's tmux state (`GET /api/v1/fleet/tmux`: the settings, the machines the person may
 * command, the panes, the commands and the Remote Control results), shared by the Fleet page and
 * the session page. A failed read keeps what is on screen; `refused` is the last read's error,
 * cleared by a read that answers. Only the newest read lands, and a command the person just gave
 * supersedes every read begun before it. While a command waits for fleetd, the state is read
 * again every `TMUX_POLL_MS`, and so it is after an adopt until the session's pane shows.
 */
export function useFleetTmux() {
  const [tmux, setTmux] = useState<FleetTmux>()
  const [refused, setRefused] = useState<Error>()
  const seq = useRef(0)

  const load = useCallback(async () => {
    const mine = ++seq.current
    try {
      const read = await readFleetTmux()
      if (mine !== seq.current) return
      setTmux(read)
      setRefused(undefined)
    } catch (cause) {
      if (mine === seq.current) setRefused(cause instanceof Error ? cause : new Error(String(cause)))
    }
  }, [])

  const addCommand = useCallback((command: TmuxCommand) => {
    seq.current++
    setTmux((shown) => shown && { ...shown, commands: [command, ...shown.commands.filter((known) => known.id !== command.id)] })
  }, [])

  const waiting =
    tmux?.commands.some(
      (command) => isOpen(command) || (isSettling(command) && !tmux.panes.some((pane) => pane.session_id === command.session_id && pane.machine_id === command.machine_id)),
    ) ?? false
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => {
      if (!document.hidden) void load()
    }, TMUX_POLL_MS)
    return () => clearInterval(timer)
  }, [waiting, load])

  return { tmux, refused, load, addCommand }
}
