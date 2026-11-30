import { ArrowDownToLineIcon, ArrowUpFromLineIcon, EraserIcon, ScanLineIcon } from 'lucide-react'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { api, ApiError } from '../../api/client'
import type { AmsView, SlotCommandSent } from '../../api/types'
import { stopped, usePrinterCommand } from '../settings/usePrinterCommand'
import { Spinner } from '../ui/spinner'
import type { SlotTarget } from './PrinterCard'
import { lockReason } from './slotLock'
import { Button } from '@/components/ui/button'

type Action = Exclude<SlotCommandSent['action'], 'configure'>
type Said = { text: string; warn: boolean }

/** What each action is called, what it does on the printer, and the verb of its failure. */
const ASKS: Record<Action, { title: string; does: string; verb: string }> = {
  load: { title: 'Load', does: 'feeds this slot’s filament to the hotend', verb: 'Load' },
  unload: { title: 'Unload', does: 'pulls the filament back out of the hotend', verb: 'Unload' },
  refresh: { title: 'Read the tag again', does: 'makes the AMS read the spool’s RFID tag again', verb: 'Read the tag' },
  reset: { title: 'Reset', does: 'clears the slot’s filament setting, and its saved preset once the printer confirms the reset', verb: 'Reset' },
}

const ICONS: Record<Action, ReactNode> = {
  load: <ArrowDownToLineIcon />,
  unload: <ArrowUpFromLineIcon />,
  refresh: <ScanLineIcon />,
  reset: <EraserIcon />,
}

/** A write the printer has not answered yet (its route's 202): it was sent, and runs. */
const WAITING: Said = { text: 'Sent to the printer. Waiting for it to answer.', warn: false }

/**
 * The route refuses a tag read while any extruder is loaded (`ams_slots.any_loaded`): a slot
 * shows `loaded`, or `tray_now` names a slot.
 */
function anyLoaded(view: AmsView): boolean {
  return (view.tray_now != null && view.tray_now !== 255) || view.units.some((unit) => unit.slots.some((slot) => slot.loaded))
}

/**
 * #8948 — a slot's printer commands in its dialog: Load (a filled slot that can load and is not
 * loaded), Unload (a loaded slot), Read the tag again (a slot that can read a tag) and Reset.
 * Each asks once in place, then goes once under one key (`usePrinterCommand`). A press that
 * repeats a command that may have run sends its key again. `onDone` gets what to tell the person.
 * The card reads its slots again after each answer.
 */
export function SlotActions({
  target,
  onDone,
  disabled = false,
  onBusy,
}: {
  target: SlotTarget
  onDone: (said: Said) => void
  /** Another write of the dialog runs. */
  disabled?: boolean
  onBusy?: (busy: boolean) => void
}) {
  const ids = useId()
  const { printerId, printerName, unit, slot, view, ams } = target
  const commands = usePrinterCommand(printerId)
  const [asking, setAsking] = useState<Action | null>(null)
  const [busy, setBusy] = useState(false)
  const opener = useRef<Partial<Record<Action, HTMLButtonElement | null>>>({})
  const confirm = useRef<HTMLButtonElement | null>(null)
  /** The action whose button takes the focus back after its question closes. */
  const [returnTo, setReturnTo] = useState<Action | null>(null)

  useEffect(() => {
    if (asking) confirm.current?.focus()
  }, [asking])
  useEffect(() => {
    if (returnTo === null) return
    opener.current[returnTo]?.focus()
    setReturnTo(null)
  }, [returnTo])

  const off = lockReason(view) !== null || busy || disabled
  const tagBlocked = anyLoaded(view)
  const shown: { action: Action; enabled: boolean }[] = [
    ...(slot.loadable && slot.filled && !slot.loaded ? [{ action: 'load' as const, enabled: !off }] : []),
    ...(slot.loaded ? [{ action: 'unload' as const, enabled: !off }] : []),
    ...(slot.refreshable ? [{ action: 'refresh' as const, enabled: !off && !tagBlocked }] : []),
    { action: 'reset' as const, enabled: !off },
  ]

  async function send(action: Action) {
    setBusy(true)
    onBusy?.(true)
    const where = `${unit.ams_id}/${slot.tray_id}`
    const { title, verb } = ASKS[action]
    try {
      const sent = await commands.send(where, action, null, (options) =>
        api.slotCommand(printerId, unit.ams_id, slot.tray_id, action, { ...options, onWaiting: () => onDone(WAITING) }),
      )
      const said: Said =
        sent.message !== 'sent'
          ? { text: `${title}: sent to ${slot.label}; the printer did not confirm it. Read the AMS before you send it again.`, warn: true }
          : { text: `${title}: sent to ${slot.label}.`, warn: false }
      // A reset clears the saved preset only when the printer confirmed it in the route's own
      // answer (P43): one it answered late, or a resend, keeps it, so read the slot to say which.
      if (action === 'reset' && slot.saved_preset) {
        const fresh = await api.printerAms(printerId).catch(() => null)
        const kept = fresh?.units.find((u) => u.ams_id === unit.ams_id)?.slots.find((s) => s.tray_id === slot.tray_id)?.saved_preset
        if (kept) said.text += ` Its saved preset ${kept.preset_name} was kept; use “Clear saved preset” to clear it.`
        onDone(said)
        if (fresh) {
          ams.wrote(fresh)
          return
        }
      } else {
        onDone(said)
      }
      ams.refresh()
    } catch (cause) {
      // The follow is over: nothing to tell the person.
      if (stopped(cause)) return
      onDone({ text: cause instanceof ApiError ? cause.detail : `Could not ${verb.toLowerCase()} ${slot.label}.`, warn: true })
    } finally {
      setBusy(false)
      onBusy?.(false)
    }
  }

  if (asking) {
    const { title, does } = ASKS[asking]
    const close = () => {
      setReturnTo(asking)
      setAsking(null)
    }
    return (
      <section
        aria-labelledby={`${ids}-ask`}
        aria-describedby={`${ids}-does`}
        className="flex flex-col gap-2 rounded-lg border border-warn/40 bg-warn/5 px-3 py-2.5"
      >
        <p id={`${ids}-ask`} className="text-sm font-medium">
          {title} {slot.label} on {printerName}?
        </p>
        <p id={`${ids}-does`} className="text-xs text-muted-foreground">
          This {does}. ScadBuddy sends it to the printer now, and the printer may move.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            ref={confirm}
            type="button"
            size="sm"
            disabled={off}
            onClick={() => {
              const action = asking
              close()
              void send(action)
            }}
          >
            Confirm
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={close}>
            Cancel
          </Button>
        </div>
      </section>
    )
  }

  return (
    <section aria-label={`Commands for ${slot.label}`} className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {shown.map(({ action, enabled }) => (
          <Button
            key={action}
            ref={(element) => {
              opener.current[action] = element
            }}
            type="button"
            size="sm"
            variant="outline"
            disabled={!enabled}
            onClick={() => setAsking(action)}
          >
            {ICONS[action]}
            {ASKS[action].title}
          </Button>
        ))}
        {busy && <Spinner />}
      </div>
      {slot.refreshable && tagBlocked && <p className="text-xs text-muted-foreground">Unload the hotend to read a tag again.</p>}
    </section>
  )
}
