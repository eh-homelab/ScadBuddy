import { ChevronRightIcon } from 'lucide-react'
import { Fragment, useEffect, useId, useState } from 'react'
import type { AmsView } from '../../api/types'
import { getPrinterRefill, type PrinterRefill, type RefillGroup, type RefillSlot } from '../../api/printerRefill'
import { SIDE } from './units'

/** A colour as CSS `#RRGGBB`, or `null`. */
function cssColour(colour: string | null | undefined): string | null {
  return colour && /^#[0-9a-f]{6}/i.test(colour) ? colour.slice(0, 7) : null
}

interface Chip {
  key: string
  name: string
  colour: string | null
}

/** The slot as the card names it ("AMS-A 1"), with the colour the card shows for it. */
function chipOf(slot: RefillSlot, view: AmsView): Chip {
  const unit = view.units.find((u) => u.ams_id === slot.ams_id)
  const shown = unit?.slots.find((s) => s.tray_id === slot.slot_id)
  const unitName = unit ? (unit.label ?? unit.unit) : `Unit ${slot.ams_id}`
  return {
    key: `${slot.ams_id}/${slot.slot_id}`,
    name: `${unitName} ${slot.slot_id + 1}`,
    colour: (shown?.filled ? cssColour(shown.colour) : null) ?? cssColour(slot.colour),
  }
}

/**
 * What of the units a printer's refill groups follow: each unit's id, and each slot's id, its
 * fill (`filled`, `material`, `colour`, `preset_id`, the tray's filament id) and whether it is
 * loaded. A unit's sensors and a slot's `remain` move on every poll and change no group, so they
 * are left out.
 */
function unitsKey(view: AmsView): string {
  return JSON.stringify(
    view.units.map((unit) => [
      unit.ams_id,
      unit.slots.map((slot) => [slot.tray_id, slot.filled, slot.material, slot.colour, slot.preset_id, slot.loaded]),
    ]),
  )
}

interface Shown {
  key: string
  chips: Chip[]
  extruders: number[]
}

/**
 * The groups of two or more slots (one slot backs nothing up), once each: a printer that lists
 * the same group for each extruder shows it once, with the extruders it was listed for.
 */
function shownGroups(groups: RefillGroup[], view: AmsView): Shown[] {
  const out: Shown[] = []
  for (const group of groups) {
    if (group.slots.length < 2) continue
    const chips = group.slots.map((slot) => chipOf(slot, view))
    const key = chips.map((chip) => chip.key).join(',')
    const same = out.find((shown) => shown.key === key)
    if (same) {
      if (group.extruder != null) same.extruders.push(group.extruder)
    } else {
      out.push({ key, chips, extruders: group.extruder != null ? [group.extruder] : [] })
    }
  }
  return out
}

/**
 * #9452 — a printer's AMS auto-refill groups under its slots: which slots take over from each
 * other when a spool runs out (in the order of use on `refill_info` firmware), and whether
 * auto-refill is on. Read from Go core's `GET /printers/{id}/refill` each time a field of the
 * card's AMS units that the groups follow changes (`unitsKey`), not on every new view a poll
 * hands the card. Nothing shows while it loads, when core does not serve the area, when the
 * first read for this printer fails, or when no group has two slots; a later failed read for
 * the same printer keeps the last answer shown. It sends no printer command.
 */
export function RefillGroups({ printerId, view }: { printerId: string; view: AmsView }) {
  const [refill, setRefill] = useState<{ id: string; answer: PrinterRefill } | null>(null)
  const headingId = useId()
  const units = unitsKey(view)
  useEffect(() => {
    const abort = new AbortController()
    getPrinterRefill(printerId, abort.signal)
      .then((answer) => {
        if (!abort.signal.aborted) setRefill(answer ? { id: printerId, answer } : null)
      })
      .catch(() => {
        if (!abort.signal.aborted) setRefill((last) => (last?.id === printerId ? last : null))
      })
    return () => abort.abort()
  }, [printerId, units])

  const answer = refill?.id === printerId ? refill.answer : null
  if (!answer) return null
  const groups = shownGroups(answer.groups, view)
  if (groups.length === 0) return null
  const ordered = answer.format === 'refill_info'
  const extruders = new Set(groups.flatMap((group) => group.extruders))
  return (
    <div role="group" aria-labelledby={headingId} className="mt-3 border-t pt-3">
      <div className="mb-1 flex min-h-6 flex-wrap items-baseline gap-x-2 px-1.5">
        <h3 id={headingId} className="text-xs font-medium text-muted-foreground">
          Auto-refill
        </h3>
        {answer.enabled !== null && (
          <span className={answer.enabled ? 'text-[11.5px] text-foreground' : 'text-[11.5px] text-warn'}>
            {answer.enabled ? 'On' : 'Off'}
          </span>
        )}
      </div>
      <p className="mb-1.5 px-1.5 text-[11.5px] text-muted-foreground">
        {answer.enabled === false
          ? 'These slots hold the same filament, but auto-refill is off, so the printer will not switch between them.'
          : ordered
            ? 'When a spool runs out, the printer switches to the next slot in its group, in this order.'
            : 'When a spool runs out, the printer switches to another slot in its group.'}
      </p>
      <ul className="grid gap-1 px-1.5">
        {groups.map((group) => {
          const names = group.chips.map((chip) => chip.name)
          const label = ordered ? names.join(', then ') : `${names.join(', ')} back each other up`
          const sides =
            extruders.size > 1 && group.extruders.length < extruders.size
              ? group.extruders.map((extruder) => SIDE[extruder] ?? `Nozzle ${extruder + 1}`).join(' and ')
              : null
          return (
            <li key={group.key} aria-label={sides ? `${label} (${sides} nozzle)` : label} className="flex flex-wrap items-center gap-1">
              {group.chips.map((chip, at) => (
                <Fragment key={chip.key}>
                  {ordered && at > 0 && <ChevronRightIcon aria-hidden="true" className="size-3 text-muted-foreground" />}
                  <span aria-hidden="true" className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[12px] ring-1 ring-foreground/10">
                    <span
                      className={chip.colour ? 'size-3 rounded-sm ring-1 ring-foreground/15 ring-inset' : 'size-3 rounded-sm bg-muted'}
                      style={chip.colour ? { backgroundColor: chip.colour } : undefined}
                    />
                    <span>{chip.name}</span>
                  </span>
                </Fragment>
              ))}
              {sides && (
                <span aria-hidden="true" className="text-[11.5px] text-muted-foreground">
                  {sides} nozzle
                </span>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
