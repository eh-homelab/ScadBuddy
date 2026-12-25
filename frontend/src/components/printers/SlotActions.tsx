import { ArrowDownToLineIcon, ArrowUpFromLineIcon, BookmarkXIcon, EraserIcon, ScanLineIcon } from 'lucide-react'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { api, ApiError } from '../../api/client'
import type { AmsView, SlotCommandSent, SlotView } from '../../api/types'
import { stopped, usePrinterCommand } from '../settings/usePrinterCommand'
import { Spinner } from '../ui/spinner'
import type { SlotTarget } from './PrinterCard'
import { dryingReason, lockReason } from './slotLock'
import { Button } from '@/components/ui/button'

type Command = Exclude<SlotCommandSent['action'], 'configure'>
/** A printer command, or `clear`: ScadBuddy forgets the slot's saved preset. */
type Action = Command | 'clear'
type Said = { text: string; warn: boolean }

/**
 * What each action is called, what its question says it does, the label of its Confirm, the
 * verb of its failure, and whether it is one to think twice about.
 */
const ASKS: Record<Action, { title: string; does: string; confirm: string; verb: string; destructive: boolean }> = {
  load: {
    title: 'Load',
    does: 'This feeds this slot’s filament to the hotend. ScadBuddy sends it to the printer now, and the printer may move.',
    confirm: 'Confirm load',
    verb: 'load',
    destructive: false,
  },
  unload: {
    title: 'Unload',
    does: 'This pulls the filament back out of the hotend. ScadBuddy sends it to the printer now, and the printer may move.',
    confirm: 'Confirm unload',
    verb: 'unload',
    destructive: false,
  },
  refresh: {
    title: 'Read the tag again',
    does: 'This makes the AMS read the spool’s RFID tag again. ScadBuddy sends it to the printer now, and the printer may move.',
    confirm: 'Confirm tag read',
    verb: 'read the tag of',
    destructive: false,
  },
  reset: {
    title: 'Reset',
    does: 'This clears the slot’s filament setting, and its saved preset once the printer confirms the reset. ScadBuddy sends it to the printer now, and the printer may move.',
    confirm: 'Confirm reset',
    verb: 'reset',
    destructive: true,
  },
  clear: {
    title: 'Clear saved preset',
    does: 'ScadBuddy forgets the preset it saved for this slot. The printer keeps its own setting.',
    confirm: 'Confirm clear',
    verb: 'clear the saved preset of',
    destructive: true,
  },
}

const ICONS: Record<Action, ReactNode> = {
  load: <ArrowDownToLineIcon />,
  unload: <ArrowUpFromLineIcon />,
  refresh: <ScanLineIcon />,
  reset: <EraserIcon />,
  clear: <BookmarkXIcon />,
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

/** The actions the slot shows, in order, and whether each takes a press now. */
function actionsOf(slot: SlotView, view: AmsView, off: boolean, drying: boolean): { action: Action; enabled: boolean }[] {
  return [
    ...(slot.loadable && slot.filled && slot.material && !slot.loaded ? [{ action: 'load' as const, enabled: !off }] : []),
    ...(slot.loaded ? [{ action: 'unload' as const, enabled: !off }] : []),
    ...(slot.refreshable ? [{ action: 'refresh' as const, enabled: !off && !anyLoaded(view) }] : []),
    // A drying unit refuses a reset (`dryingReason`); it still loads and unloads.
    { action: 'reset' as const, enabled: !off && !drying },
    // The saved preset is ScadBuddy's own: clearing it needs no word from the printer.
    ...(slot.saved_preset ? [{ action: 'clear' as const, enabled: !off }] : []),
  ]
}

/**
 * #8948 — a slot's commands in its dialog: Load (a slot whose filament is set, that can load and is not
 * loaded), Unload (a loaded slot), Read the tag again (a slot that can read a tag), Reset, and
 * Clear saved preset (a slot with a saved preset). Each asks once in place. A printer command
 * then goes once under one key (`usePrinterCommand`); a press that repeats a command that may
 * have run sends its key again. `onDone` gets what to tell the person, and the card reads its
 * slots again after each answer. `onAsking` gets a function that closes the open question, or
 * `null` when none is open, so the dialog's Escape closes the question first.
 */
export function SlotActions({
  target,
  onDone,
  disabled = false,
  onBusy,
  onAsking,
}: {
  target: SlotTarget
  onDone: (said: Said) => void
  /** Another write of the dialog runs. */
  disabled?: boolean
  onBusy?: (busy: boolean) => void
  onAsking?: (cancel: (() => void) | null) => void
}) {
  const ids = useId()
  const { printerId, printerName, unit, slot, view, ams } = target
  const commands = usePrinterCommand(printerId)
  const [asking, setAsking] = useState<Action | null>(null)
  const [busy, setBusy] = useState(false)
  const opener = useRef<Partial<Record<Action, HTMLButtonElement | null>>>({})
  const confirm = useRef<HTMLButtonElement | null>(null)
  /** The action whose button takes the focus back once its question has closed and no command runs. */
  const [returnTo, setReturnTo] = useState<Action | null>(null)
  /** The action whose button got the focus back last, so its removal can pass the focus on. */
  const focused = useRef<Action | null>(null)

  const off = lockReason(view) !== null || busy || disabled
  const shown = actionsOf(slot, view, off, dryingReason(unit) !== null)
  const shownKey = shown.map(({ action, enabled }) => `${action}:${enabled}`).join(' ')

  /** The first action button that takes a press now, by the order the slot shows them. */
  function firstEnabled(): Action | null {
    return shown.find(({ action }) => opener.current[action] && !opener.current[action]!.disabled)?.action ?? null
  }

  useEffect(() => {
    if (asking) confirm.current?.focus()
  }, [asking])
  useEffect(() => {
    if (returnTo === null || busy) return
    const own = opener.current[returnTo]
    // The opener can be gone (the slot changed) or off: the first action that takes a press has it.
    const next = own && !own.disabled ? returnTo : firstEnabled()
    if (next) opener.current[next]?.focus()
    focused.current = next
    setReturnTo(null)
    // firstEnabled reads this render's shown and the opener refs; the early return makes a re-run on each render harmless.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [returnTo, busy])
  useEffect(() => {
    // A read after the write can take away the button that has the focus (Clear saved preset
    // after a clear): the focus then goes to the first action that takes a press, not the body.
    const had = focused.current
    if (had === null || shown.some(({ action }) => action === had)) return
    focused.current = null
    const active = document.activeElement
    if (active !== null && active !== document.body) return
    const next = firstEnabled()
    if (next) opener.current[next]?.focus()
    focused.current = next
    // shown is derived from shownKey, which is the stable key for it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownKey])
  useEffect(() => {
    if (asking === null) {
      onAsking?.(null)
      return
    }
    onAsking?.(() => {
      setReturnTo(asking)
      setAsking(null)
    })
  }, [asking, onAsking])
  useEffect(() => () => onAsking?.(null), [onAsking])

  async function clearSaved() {
    try {
      await api.clearSlotPreset(printerId, unit.ams_id, slot.tray_id)
      onDone({ text: `Cleared the saved preset of ${slot.label}.`, warn: false })
      ams.refresh()
    } catch (cause) {
      onDone({ text: cause instanceof ApiError ? cause.detail : 'Could not clear the saved preset.', warn: true })
    }
  }

  async function command(action: Command) {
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
      onDone({ text: cause instanceof ApiError ? cause.detail : `Could not ${verb} ${slot.label}.`, warn: true })
    }
  }

  async function run(action: Action) {
    setBusy(true)
    onBusy?.(true)
    try {
      await (action === 'clear' ? clearSaved() : command(action))
    } finally {
      setBusy(false)
      onBusy?.(false)
    }
  }

  if (asking) {
    const { title, does, confirm: confirmLabel, destructive } = ASKS[asking]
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
          {does}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            ref={confirm}
            type="button"
            size="sm"
            variant={destructive ? 'destructive' : 'default'}
            disabled={off}
            onClick={() => {
              const action = asking
              close()
              // The slot can change while the question is open: an action it no longer offers is not sent.
              if (shown.some((one) => one.action === action && one.enabled)) void run(action)
            }}
          >
            {confirmLabel}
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
      {slot.refreshable && anyLoaded(view) && <p className="text-xs text-muted-foreground">Unload the hotend to read a tag again.</p>}
    </section>
  )
}
