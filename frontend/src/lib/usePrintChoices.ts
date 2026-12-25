import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../api/client'
import type {
  ChoicesView,
  FilamentSettings,
  NozzleChoice,
  OutputPlate,
  PartSettings,
  PartSettingsMap,
  PresetRef,
  PrintChoices,
  PrintSequence,
  ProcessOverrides,
} from '../api/types'
import { sentPartSettings } from './partSettings'
import { sentFilamentSettings, sentOverrides } from './processOverrides'
import type { PlateChoice } from './plateChoice'
import { DEFAULT_NOZZLES, defaultsOf, refKey } from './printChoices'
import { sourceApi, sourceKey, type PrintSource } from './printSource'
import type { CarryBox } from './useFilamentPlan'
import { useLatest } from './useLatest'

export type Tier = NonNullable<PrintChoices['tier']>

/** Both sides of one flow: what Simple mode's one flow choice can say (#2166). */
export function oneFlow(nozzles: NozzleChoice[]): boolean {
  return nozzles.every((nozzle) => nozzle.flow === nozzles[0]?.flow)
}

/**
 * #11654 — the process a library file opens on when nothing is remembered for it: the one
 * the file was saved with, as the server found it among the printer's (`opening_choices`).
 */
function processOfFile(choices: ChoicesView): string | null {
  const last = choices.model_choices
  if (choices.sliced || last?.process_name || last?.tier) return null
  return choices.opening_choices?.process_name ?? null
}

/** What the run sends of the choices made over the read (the spools aside). */
export interface PrintSelection {
  nozzles: NozzleChoice[]
  tier: Tier | null
  processName: string | null
  bedType: string | null
  /** A filament preset per slot id, in place of the spool's own: in each slot's panel, in both modes. */
  overrides: Record<string, PresetRef>
  /** #83, #3652 — the plates to print: every one, or a set of them. */
  plate: PlateChoice
  /** #2166 — a slot printed on the side chosen by hand, by slot id: set in Advanced, or from Print again's recorded sides (#9740). */
  sides: Record<string, Side>
}

export type Side = 'L' | 'R'

/**
 * The print dialog's one read, the source's choices read, for the chosen printer,
 * and the choices made over it: the nozzles, tier or process, plate type, per-slot preset
 * overrides and which plate of the output (#83).
 *
 * `reload` re-reads for `askedPrinter` — `null`, so the server's remembered printer,
 * unless the user picked one — and is what the load effect itself runs.
 * `reset` puts the choices back as a fresh open finds them, for when the dialog closes.
 * `sourceKey` identifies what is being printed; what belongs to one source is reset when
 * it changes, here and by the caller's own effect keyed on it.
 */
export function usePrintChoices(
  open: boolean,
  source: PrintSource | undefined,
  /** §7 — set while a re-arrange carries the dialog's choices onto its new output. */
  carry?: CarryBox,
  /**
   * #5627 — the settings per slot an open starts with in place of the model's remembered
   * ones: an order item's accepted quote's (its print) or newest slice quote's (a quote).
   */
  partSeed?: PartSettingsMap | null,
) {
  const key = sourceKey(source)
  const latest = useLatest(source)
  /** The last read, with the source and the printer it was read for. */
  const [read, setRead] = useState<{
    key: string | undefined
    printer: number | null
    registry: string | null
    view: ChoicesView
  } | null>(null)
  /**
   * #2186 — only the source's own read: the dialog stays mounted when it closes, so
   * another file opened later would otherwise show the last one's slots, and be
   * printable on them, until its own read lands. A re-arrange keeps the old output's
   * on screen while the new one's is read.
   *
   * `carry` is a mutable box read here while rendering, which React does not track:
   * every `carry.set` must come with a state change that re-renders (as each one in
   * PrintPicker and useFilamentPlan does), or this keeps showing the old output's
   * choices after the carry is cleared (#2250).
   */
  const choices = read && (read.key === key || carry?.get()) ? read.view : null
  /** The printer asked for; `null` lets the server open on the remembered one. */
  const [askedPrinter, setAskedPrinter] = useState<number | null>(null)
  /**
   * #3818 — a registry printer asked for by its row: the one way to choose a printer only
   * the LAN reaches, which has no Bambuddy id. Sent as `printer` beside `printer_id`.
   */
  const [askedRegistry, setAskedRegistry] = useState<string | null>(null)
  const askPrinter = useCallback((next: number | null) => {
    setAskedRegistry(null)
    setAskedPrinter(next)
  }, [])
  const askRegistry = useCallback((next: string | null) => {
    setAskedPrinter(null)
    setAskedRegistry(next)
  }, [])
  const [nozzles, setNozzles] = useState<NozzleChoice[]>(DEFAULT_NOZZLES)
  const [tier, setTier] = useState<Tier | null>('standard')
  const [processName, setProcessName] = useState<string | null>(null)
  /**
   * #11654 — the process a library file was saved with, while the dialog still prints with
   * it unasked: nothing is remembered for the file, and nobody changed the quality. It is
   * the file's own choice, so it is not remembered and does not open Advanced.
   */
  const [fileProcess, setFileProcess] = useState<string | null>(null)
  const fileProcessNow = useLatest(fileProcess)
  const [bedType, setBedType] = useState<string | null>(null)
  const [advanced, setAdvanced] = useState(false)
  const [overrides, setOverrides] = useState<Record<string, PresetRef>>({})
  const [sides, setSides] = useState<Record<string, Side>>({})
  /**
   * #1862 — this print's sequence, `null` for the template's or the process's. Remembered
   * by subject with the other choices (#4970), so a fresh open seeds it from the read.
   */
  const [printSequence, setPrintSequence] = useState<PrintSequence | null>(null)
  /**
   * #2998 — any Bambu Studio process settings, by key: only what is changed. Remembered by
   * subject with the other choices, so a fresh open seeds them from the read. A sliced file
   * prints as it was sliced, so it takes none.
   */
  const [processOverrides, setProcessOverrides] = useState<Record<string, ProcessOverrides[string]>>({})
  /**
   * #9179 — any Bambu Studio filament settings, by key, per filament slot. Set only in
   * Advanced; in Simple they are the remembered ones (`seededFilament`).
   */
  const [filamentSettings, setFilamentSettings] = useState<FilamentSettings>({})
  /** #9179 — the remembered filament settings the open seeded: what Simple sends. */
  const [seededFilament, setSeededFilament] = useState<FilamentSettings>({})
  /**
   * #5627 — the slicer settings per filament slot, by slot id: only what is changed from
   * the slot's default (the process's value, or a template's for the slot). An output or a library file (#5628) takes them, and its open seeds them
   * from the quote's or the remembered ones. A sliced file prints as it was sliced, so it
   * takes none and the dialog shows no controls for it.
   */
  const [partSettings, setPartSettings] = useState<PartSettingsMap>({})
  /**
   * #5627 — the settings the open seeded (remembered, quoted or a batch step's), per slot,
   * until the user changes that slot: the only ones the dialog drops once it knows they
   * equal the slot's default. A value the user set is never dropped.
   */
  const [seededParts, setSeededParts] = useState<PartSettingsMap>({})
  // Read when the first read lands, as the other seeds are.
  const partSeedLatest = useLatest(partSeed)
  /** #83 — the output's plates, and the ones to print: every plate unless chosen (#3652). */
  const [plates, setPlates] = useState<OutputPlate[]>([])
  const [plate, setPlate] = useState<PlateChoice>('all')

  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  /**
   * #4601 — the registry printers a run reaches natively, as a failed read's problem
   * names them (`lan_printers`): the dialog offers them in place of the read it lacks.
   */
  const [offeredLan, setOfferedLan] = useState<string[]>([])

  /**
   * Supersedes an in-flight read. The dialog is not unmounted when it closes, so a read
   * started for one output or printer can resolve after another has been asked for.
   */
  const attempt = useRef(0)
  /** The `attempt` of the read the current `choices` came from. */
  const [choicesRead, setChoicesRead] = useState(0)
  /**
   * Spec §7 — the nozzles, tier and process this model last printed with are applied
   * once per open, on the first read: a later read for another printer must not undo
   * what the user has changed since.
   */
  const seeded = useRef(false)
  /**
   * #1895 — the nozzles are still the chosen printer's defaults: the model remembers
   * none and the user has not changed them, so a read for another printer applies
   * that printer's defaults instead.
   */
  const defaulted = useRef(false)
  function seedDialog(next: ChoicesView, partSeedNow: PartSettingsMap | null | undefined) {
    const last = next.model_choices
    const remembered = last?.nozzles ?? []
    // A remembered choice wins, a Standard one included: the run still warns when the
    // mounted nozzle is of the other flow (#797).
    defaulted.current = remembered.length === 0
    const nextNozzles = remembered.length > 0 ? remembered : defaultsOf(next)
    const nextProcess = remembered.length > 0 ? (last?.process_name ?? null) : null
    // #11654: what the file's author changed are changes to the process they chose.
    const nextFile = nextProcess === null ? processOfFile(next) : null
    const nextTier = nextProcess || nextFile ? null : (last?.tier ?? 'standard')
    // A sliced file shows no Print sequence step, so a remembered one would be sent unseen.
    const nextSequence = next.sliced ? null : (last?.print_sequence ?? null)
    const nextOverrides = next.sliced ? {} : (sentOverrides(last?.process_overrides) ?? {})
    setNozzles(nextNozzles)
    setTier(nextTier)
    setProcessName(nextProcess ?? nextFile)
    setFileProcess(nextFile)
    setPrintSequence(nextSequence)
    setProcessOverrides(nextOverrides)
    // #9179: remembered filament settings apply in Simple too, which names them; they do
    // not open Advanced.
    const nextFilament = next.sliced ? {} : (sentFilamentSettings(last?.filament_settings) ?? {})
    setFilamentSettings(nextFilament)
    setSeededFilament(nextFilament)
    const seedSource = partSeedNow === undefined ? last?.part_settings : partSeedNow
    const seeds = next.sliced ? {} : (sentPartSettings(seedSource) ?? {})
    setPartSettings(seeds)
    setSeededParts(seeds)
    // A print sequence (#4970) and slicer settings (#2998) are Advanced choices; opening
    // in Simple would send them unseen. A named process and a different flow per side
    // also open Advanced, as before #6885, though Simple's summary row now names both.
    setAdvanced(
      nextProcess !== null ||
        nextSequence !== null ||
        Object.keys(nextOverrides).length > 0 ||
        !oneFlow(nextNozzles),
    )
  }
  const reload = useCallback(() => {
    const current = latest.current
    if (!open || !current || sourceKey(current) !== key) return
    const token = (attempt.current += 1)
    setLoading(true)
    setLoadError(null)
    setOfferedLan([])
    sourceApi(current)
      .getChoices(askedPrinter, askedRegistry)
      .then((next) => {
        if (token !== attempt.current) return
        setRead({ key: sourceKey(current), printer: askedPrinter, registry: askedRegistry, view: next })
        setChoicesRead(token)
        // The server already applied last archive → remembered → default.
        setBedType(next.bed_type)
        if (carry?.get()) {
          // A re-arrange keeps the dialog's nozzles, tier, process and Advanced.
          carry.markReady()
        } else if (!seeded.current) {
          seeded.current = true
          seedDialog(next, partSeedLatest.current)
        } else {
          if (defaulted.current) {
            const defaults = defaultsOf(next)
            setNozzles(defaults)
            // Opened, never closed: a flow per side opens Advanced, as the first read does.
            if (!oneFlow(defaults)) setAdvanced(true)
          }
          if (fileProcessNow.current !== null) {
            // #11654: another printer has a process of its own for the file's, or none.
            const process = processOfFile(next)
            setFileProcess(process)
            setProcessName(process)
            setTier(process === null ? 'standard' : null)
          }
        }
      })
      .catch((cause: unknown) => {
        if (token !== attempt.current) return
        // A carry survives a failed read: a Retry of the same output still applies it.
        // A different output clears it (PrintPicker), and a stale read never lands here.
        setRead(null)
        setLoadError(cause instanceof ApiError ? cause.detail : 'Could not read the print choices.')
        const offered = cause instanceof ApiError ? (cause.problem as { lan_printers?: unknown }).lan_printers : undefined
        setOfferedLan(Array.isArray(offered) ? offered.filter((id): id is string => typeof id === 'string') : [])
      })
      .finally(() => {
        if (token === attempt.current) setLoading(false)
      })
  }, [open, key, askedPrinter, askedRegistry, latest, carry, partSeedLatest, fileProcessNow])
  useEffect(() => {
    reload()
  }, [reload])

  // One output's plates and overrides do not survive a change of output. PrintPicker
  // resets its print options on the same `sourceKey`; the two are one reset.
  const resetKey = key
  useEffect(() => {
    setPlate('all')
    setPlates([])
    // Except onto the output a re-arrange made, which keeps the dialog's choices.
    if (carry?.get()) return
    setOverrides({})
    setSides({})
    setPrintSequence(null)
    setProcessOverrides({})
    setFilamentSettings({})
    setSeededFilament({})
    setPartSettings({})
    setSeededParts({})
    seeded.current = false
  }, [resetKey, carry])

  useEffect(() => {
    if (!open || !latest.current) return
    let live = true
    sourceApi(latest.current)
      .getPlates()
      .then((next) => live && setPlates(next))
      // One plate is what every ScadBuddy render is, so an unreadable list asks nothing.
      .catch(() => live && setPlates([]))
    return () => {
      live = false
    }
  }, [open, key, latest])

  const printerId = choices?.printer_id ?? null
  const printers = choices?.printers ?? []
  const printer = printers.find((entry) => entry.id === printerId)
  const size = nozzles[0]?.size ?? '0.4'

  function reset() {
    setAskedPrinter(null)
    setAskedRegistry(null)
    setNozzles(DEFAULT_NOZZLES)
    setTier('standard')
    setProcessName(null)
    setFileProcess(null)
    setAdvanced(false)
    setOverrides({})
    setSides({})
    setPrintSequence(null)
    setProcessOverrides({})
    setFilamentSettings({})
    setSeededFilament({})
    setPartSettings({})
    setSeededParts({})
    seeded.current = false
    defaulted.current = false
  }

  /** #5627 — one slot's settings, only what is changed from the slot's default. */
  const setSlotPartSettings = useCallback((slotId: number, settings: PartSettings) => {
    setPartSettings((current) => ({ ...current, [String(slotId)]: settings }))
    setSeededParts((current) => {
      if (!(String(slotId) in current)) return current
      const { [String(slotId)]: _changed, ...rest } = current
      return rest
    })
  }, [])

  /** #2166, Advanced — print a slot on a side chosen by hand, or `null` to plan it. */
  function setSide(slotId: number, side: Side | null) {
    setSides((current) => {
      const next = { ...current }
      if (side) next[String(slotId)] = side
      else delete next[String(slotId)]
      return next
    })
  }

  function changeNozzles(next: NozzleChoice[]) {
    defaulted.current = false
    // A preset chosen for one size is not one the other size takes.
    if (next[0]?.size !== size) {
      setOverrides({})
      setProcessName(null)
      setFileProcess(null)
      setTier((current) => current ?? 'standard')
    }
    setNozzles(next)
  }

  function changeQuality(next: { tier: Tier | null; processName: string | null }) {
    setTier(next.tier)
    setProcessName(next.processName)
    setFileProcess(null)
  }

  function toggleAdvanced() {
    if (advanced) {
      defaulted.current = false
      // Back to Simple: a side chosen by hand, print sequence or slicer setting would be
      // sent unseen. A slot's preset stays: its panel shows it in Simple too. Simple starts again from one flow, the first side's
      // (#2166), and the tier's process, as its summary row then shows (#6885).
      setNozzles((current) => current.map((nozzle) => ({ ...nozzle, flow: current[0]?.flow ?? 'standard' })))
      if (fileProcess === null) {
        setProcessName(null)
        setTier((current) => current ?? 'standard')
      }
      setSides({})
      setPrintSequence(null)
      setProcessOverrides({})
      // #9179: Simple's filament settings are the remembered ones.
      setFilamentSettings(seededFilament)
    }
    setAdvanced(!advanced)
  }

  function setOverride(slotId: number, key: string) {
    const ref = (choices?.filament_presets?.[size] ?? []).find((row) => refKey(row.ref) === key)
    setOverrides((current) => {
      const next = { ...current }
      if (ref) next[String(slotId)] = ref.ref
      else delete next[String(slotId)]
      return next
    })
  }

  const selection: PrintSelection = { nozzles, tier, processName, bedType, overrides, plate, sides }
  return {
    sourceKey: resetKey,
    choices,
    /** The read `choices` came from, comparable with `readsStarted`. */
    choicesRead,
    /** How many choices reads have started: a read numbered above it starts later. */
    readsStarted: attempt,
    loading,
    loadError,
    /** #4601 — the native printers a failed read's problem offers instead. */
    offeredLan,
    reload,
    printers,
    printerId,
    printer,
    askPrinter,
    /** The Bambuddy printer asked for, or `null` (the server's remembered one). */
    printerAsked: askedPrinter,
    /** #3818 — the registry printer asked for, or `null`. */
    registryAsked: askedRegistry,
    askRegistry,
    /** #11708 — another printer is asked for, and `choices` are still the last one's. */
    printerPending: choices !== null && (read?.printer !== askedPrinter || read.registry !== askedRegistry),
    plates,
    selection,
    size,
    /** #11654 — the file's own process, while the dialog prints with it unasked. */
    fileProcess,
    advanced,
    changeNozzles,
    setSide,
    /** #9740 — every side chosen by hand at once: Print again's recorded ones. */
    setSides,
    changeQuality,
    setBedType,
    setOverride,
    setPlate,
    printSequence,
    setPrintSequence,
    processOverrides,
    setProcessOverrides,
    filamentSettings,
    setFilamentSettings,
    setSeededFilament,
    partSettings,
    setPartSettings,
    seededParts,
    setSeededParts,
    setSlotPartSettings,
    toggleAdvanced,
    reset,
  }
}
