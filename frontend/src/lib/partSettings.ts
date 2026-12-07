import type { PartSettings, PartSettingsMap, SlotProcessValues } from '../api/types'

import type { PrintRunRequest } from '../api/types'
import { settingText } from './processOverrides'

/**
 * #5627, #2998 — the slicer settings a print sets on the parts of one filament slot
 * (print-flow spec §4 "Settings per part (#5571)", `backend/scadbuddy/bambuddy/part_settings.py`):
 * any Bambu Studio key, with no bound or list of values; the slicer judges each.
 */
export type PartSettingKey = string

/** The request's own type for the settings per slot (`PrintRunRequest.part_settings`). */
export type ApiPartSettingsMap = NonNullable<PrintRunRequest['part_settings']>

/**
 * `value` as a request sends it: `sentPartSettings`' answer holds no unset key, which is
 * what the API's type asks of a key it does not name.
 */
export function apiParts(value: PartSettingsMap | null): ApiPartSettingsMap | null {
  return value as ApiPartSettingsMap | null
}

/** One slot's settings with only the ones set: an unset one is the process's. */
function setOnly(settings: PartSettings | undefined): PartSettings {
  return Object.fromEntries(
    Object.entries(settings ?? {}).filter(([, value]) => value !== null && value !== undefined),
  ) as PartSettings
}

/** How many settings `settings` sets. */
export function changedCount(settings: PartSettings | undefined): number {
  return Object.keys(setOnly(settings)).length
}

/**
 * What a request sends: each slot that sets something, with only what it sets, in slot
 * order; `null` when nothing is set, so a request that sets nothing sends no field.
 */
export function sentPartSettings(value: PartSettingsMap | null | undefined): PartSettingsMap | null {
  const kept = Object.entries(value ?? {})
    .map(([slot, settings]) => [slot, setOnly(settings)] as const)
    .filter(([, settings]) => Object.keys(settings).length > 0)
    .sort(([a], [b]) => Number(a) - Number(b))
  return kept.length > 0 ? Object.fromEntries(kept) : null
}

/**
 * What slot `slot` prints with when a request sets nothing (#5627, #5626, #9992): the
 * check's `slot_part_settings` for it (the process's values, the slot's filament per-part
 * values over them, then the template's settings), else the process's own
 * (`process_part_settings`); `null` while they are unknown.
 */
export function slotBaseline(
  slot: string,
  process: PartSettings | null | undefined,
  slots: PartSettingsMap | null | undefined,
): PartSettings | null {
  return slots?.[slot] ?? process ?? null
}

/**
 * The slot's default as a setting is compared against it (`withSetting`, `withoutDefaults`):
 * `slotBaseline` without the keys the check rounded to fit a control (`inexact`, the check's
 * `process_inexact`) where the slot still has the process's value. A process density of
 * 15.5% shows 16, but 16 is not what the process prints, so choosing it is a change.
 */
export function comparedBaseline(
  slot: string,
  process: PartSettings | null | undefined,
  slots: PartSettingsMap | null | undefined,
  inexact: readonly string[] = [],
): PartSettings | null {
  const baseline = slotBaseline(slot, process, slots)
  if (baseline === null || inexact.length === 0) return baseline
  return Object.fromEntries(
    Object.entries(baseline).filter(([key, setting]) => !(inexact.includes(key) && process?.[key] === setting)),
  ) as PartSettings
}

/** The slots' baselines as the dialog shows them, and as a setting is compared against them. */
export interface SlotBaselines {
  /** What each slot prints with, for `slotBaseline`. */
  shown: PartSettingsMap | null
  /** The same, with each filament value the check rounded put back as it is, for `comparedBaseline`. */
  compared: PartSettingsMap | null
}

/**
 * #9992 — the check's `slot_part_settings` (`slots`) as the slice applies the slots'
 * filament per-part values (`filament`, the check's `filament_process_values`) now:
 * - a key a "Slicer settings" value sets (`overridden`) is one the slice writes no filament
 *   default for, so the slot falls back to the process's value (`process`), as it does
 *   for every key the filament leaves alone. The check lists the filament's value for
 *   such a key too (what the slice takes when the key is not sent, #10069), so the
 *   dialog lays this itself.
 * - a key the check rounded to fit a control (`inexact`, its `slot_inexact`) is compared
 *   against the filament's own value: a density of 15.5% shows 16, but 16 is a change.
 * The check leaves out of `filament` a key the template sets for the slot, which the
 * slice does not write either.
 */
export function slotBaselines(
  slots: PartSettingsMap | null | undefined,
  process: PartSettings | null | undefined,
  filament: readonly SlotProcessValues[] | null | undefined,
  inexact: Readonly<Record<string, readonly string[]>> = {},
  overridden: readonly string[] = [],
): SlotBaselines {
  if (!slots) return { shown: null, compared: null }
  const shown: PartSettingsMap = { ...slots }
  const compared: PartSettingsMap = { ...slots }
  for (const { slot: number, per_part: own } of filament ?? []) {
    const slot = String(number)
    const settings = slots[slot]
    if (settings === undefined) continue
    const next: Record<string, unknown> = { ...settings }
    for (const key of Object.keys(own)) {
      if (!overridden.includes(key)) continue
      if (process?.[key] != null) next[key] = process[key]
      else delete next[key]
    }
    shown[slot] = next as PartSettings
    const rounded = (inexact[slot] ?? []).filter((key) => key in own && !overridden.includes(key))
    compared[slot] = { ...next, ...Object.fromEntries(rounded.map((key) => [key, own[key]])) } as PartSettings
  }
  return { shown, compared }
}

/**
 * `value` without the settings that equal their slot's default (`comparedBaseline`): such
 * a setting changes nothing, so a remembered or quoted one is not counted as changed. Each
 * slot keeps only what it sets. A value equal to the process's but not to the template's
 * for that slot stays: it is what makes the slot print the process's.
 */
export function withoutDefaults(
  value: PartSettingsMap | null | undefined,
  process: PartSettings | null | undefined,
  slots?: PartSettingsMap | null,
  inexact: readonly string[] = [],
): PartSettingsMap {
  const kept = Object.entries(sentPartSettings(value) ?? {})
    .map(([slot, settings]) => {
      const baseline = comparedBaseline(slot, process, slots, inexact)
      return [
        slot,
        Object.fromEntries(
          Object.entries(settings).filter(
            ([key, setting]) => baseline?.[key] == null || settingText(baseline[key]) !== settingText(setting),
          ),
        ) as PartSettings,
      ] as const
    })
    .filter(([, settings]) => Object.keys(settings).length > 0)
  return Object.fromEntries(kept)
}

/**
 * `current` without the seeded settings (`seeded`: remembered, quoted or a batch step's)
 * that equal their slot's default and are still as seeded. A setting the user set in this
 * dialog is never dropped, even when it equals a default read later.
 */
export function withoutSeededDefaults(
  current: PartSettingsMap,
  seeded: PartSettingsMap,
  process: PartSettings | null | undefined,
  slots?: PartSettingsMap | null,
  inexact: readonly string[] = [],
): PartSettingsMap {
  const changes = withoutDefaults(seeded, process, slots, inexact)
  const next: PartSettingsMap = {}
  for (const [slot, settings] of Object.entries(current)) {
    const kept = Object.fromEntries(
      Object.entries(settings ?? {}).filter(([key, setting]) => {
        const seed = seeded[slot]?.[key]
        const isDefault = seed !== undefined && changes[slot]?.[key] === undefined
        return !(isDefault && seed === setting)
      }),
    ) as PartSettings
    next[slot] = kept
  }
  return next
}

/** Whether two maps set the same, slots that set nothing aside. */
export function samePartSettings(a: PartSettingsMap | null | undefined, b: PartSettingsMap | null | undefined): boolean {
  return JSON.stringify(sortedKeys(sentPartSettings(a))) === JSON.stringify(sortedKeys(sentPartSettings(b)))
}

function sortedKeys(value: PartSettingsMap | null): unknown {
  if (value === null) return null
  return Object.fromEntries(
    Object.entries(value).map(([slot, settings]) => [
      slot,
      Object.fromEntries(
        Object.entries(settings)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, setting]) => [key, settingText(setting)]),
      ),
    ]),
  )
}

/**
 * `settings` with `key` set to `value`. A value of `null`, or the slot's default (`baseline`,
 * from `slotBaseline`: the process's value, or the template's for the slot), is
 * unset: only a setting changed from what the slot would print with is sent.
 */
export function withSetting(
  settings: PartSettings | undefined,
  key: PartSettingKey,
  value: PartSettings[string] | null,
  baseline: unknown,
): PartSettings {
  const next: Record<string, unknown> = { ...setOnly(settings) }
  if (value === null || value === undefined || (baseline != null && settingText(value) === settingText(baseline))) {
    delete next[key]
  } else next[key] = value
  return next as PartSettings
}
