import { ChevronRightIcon, LayersIcon, NfcIcon, SpoolIcon, TriangleAlertIcon } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import { api, ApiError, mayHaveRun } from '../../api/client'
import type { Spool } from '../../api/filament'
import { diffPreset, getPreset, routeMissing, type PresetDetail } from '../../api/filamentPresets'
import type {
  AmsView,
  SavedSlotPreset,
  SlotConfigureBody,
  SlotConfigured,
  SlotPresetBody,
  SlotPresetChoice,
  SlotPresetChoices,
  SlotView,
} from '../../api/types'
import { filamentLinks } from '../../lib/filamentLinks'
import { spoolCode } from '../../lib/homeReturns'
import { toast } from '../../lib/toast'
import { useLatest } from '../../lib/useLatest'
import { IdentifySpool } from '../filament/IdentifySpool'
import { ChoiceSelect, LabeledInput } from '../settings/form'
import { Said, stopped, usePrinterCommand } from '../settings/usePrinterCommand'
import { Spinner } from '../ui/spinner'
import type { SlotTarget } from './PrinterCard'
import { rememberSpoolPreset, type PresetKey } from './presetMemory'
import { savedPresetStale } from './savedPresetStale'
import { SlotActions } from './SlotActions'
import { LinkedSpoolCard } from './LinkedSpoolCard'
import { dryingReason, lockReason } from './slotLock'
import type { WrittenView } from './usePrinterAms'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Switch } from '@/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { cn } from '@/lib/utils'

/**
 * #8948 — the dialog a slot's swatch opens. It sets the slot in one of two ways: from a spool
 * (`IdentifySpool`, opened with the slot's material as its search; the server takes the spool's
 * material, colour, temperatures and preset), or from a preset that fits the printer's model and
 * the slot's nozzle (`api.slotPresetChoices`). Advanced, closed at first, holds the values the
 * configure sends (`ConfigureForm`): they start from the chosen spool and its preset, or the
 * chosen preset, or the slot, and each can be changed. "Set slot" is the confirm: it sends the
 * configure at once. A configure that answers with no warning closes the dialog and says what
 * was set in a toast; one with a warning keeps the dialog open with its message.
 *
 * A named spool's suggested preset comes first. Another row sends its preset id and name with
 * the spool, and "Remember for this spool" (on each time) stores that row as the spool's own
 * preset for the printer's model and nozzle once the configure has answered (`presetMemory.ts`).
 * After an answer, the slot's saved preset follows what was sent, and `onWrote` builds the card's newest view with the slot's sent values: the newest view `usePrinterAms` holds, which a read can have replaced while the configure ran.
 *
 * A slot with an RFID tag (`rfid`) shows the tag's values and offers no way to set it. A slot
 * whose preset is not its linked spool's (`preset_mismatch`) says so in `LinkedSpoolCard`, which
 * offers "Use the spool's preset": it sends the configure with the spool alone. A saved preset that names another
 * filament than the slot (`saved_preset_stale`, #9921) is called out as an earlier
 * spool's, with "Clear saved preset" below. `SlotActions` holds the slot's
 * commands (Load, Unload, Read the tag again, Reset) below the ways.
 *
 * `LinkedSpoolCard` (#9920) leads the body: the slot's linked spool, or a note that none is
 * linked. Its "Change spool" and "Link a spool" open the spool way and focus its search; its
 * "Unlink" sends `api.unlinkTraySpool` (the spool stays, in no place) and reads the slots again.
 */

type PresetSource = NonNullable<SlotPresetBody['preset_source']>
type Way = 'spool' | 'preset'
type Message = { text: string; warn: boolean }

const NOZZLES = [
  { value: '', label: 'As the printer reports' },
  ...['0.2', '0.4', '0.6', '0.8'].map((value) => ({ value, label: `${value} mm` })),
]

const PRESET_SOURCES: { value: PresetSource; label: string }[] = [
  { value: 'cloud', label: 'Bambu cloud' },
  { value: 'local', label: 'Local' },
  { value: 'builtin', label: 'Built-in' },
  { value: 'orca_cloud', label: 'Orca cloud' },
]

/** A hex colour as the configure takes it: six digits, with or without the alpha pair. */
const HEX = /^#?[0-9a-f]{6}([0-9a-f]{2})?$/i

/** The material a Bambuddy spool with none is pulled as (`backend/scadbuddy/filament/bambuddy_pull.py`). */
const UNKNOWN_MATERIAL = 'unknown'

/** `material` trimmed; `null` when it is missing, blank or the unknown material. */
function knownMaterial(material: string | null | undefined): string | null {
  const text = material?.trim()
  return text && text.toLowerCase() !== UNKNOWN_MATERIAL ? text : null
}

function problem(cause: unknown, fallback: string): string {
  return cause instanceof ApiError ? cause.detail : fallback
}

/** A write's `message` is `sent` when the printer acknowledged it, else it says it did not. */
const unconfirmed = (message: string) => message !== 'sent'

/** A write the printer has not answered yet (its route's 202): it was sent, and runs. */
const WAITING: Message = { text: 'Sent to the printer. Waiting for it to answer.', warn: false }

/** Why the answer lists no presets; `null` when it can. */
function listReason(choices: SlotPresetChoices): string | null {
  if (!choices.available) return 'ScadBuddy has no slicer profiles, so it cannot list presets.'
  if (!choices.printer_model) return 'This printer has no model in Settings › Printers, so ScadBuddy cannot list its presets.'
  if (!choices.nozzle_diameter) return 'The printer reports no nozzle for this slot, so ScadBuddy cannot list its presets.'
  return null
}

/** The rows to offer: the suggested one first, then the others. */
function rowsOf(choices: SlotPresetChoices): SlotPresetChoice[] {
  const suggested = choices.suggested ?? choices.choices.find((row) => row.suggested) ?? null
  const rest = choices.choices.filter((row) => row.slicer_filament !== suggested?.slicer_filament)
  return suggested ? [{ ...suggested, suggested: true }, ...rest] : rest
}

/** The key a remembered preset goes under; `null` when the answer names no model or nozzle. */
function keyOf(choices: SlotPresetChoices | null): PresetKey | null {
  return choices?.printer_model && choices.nozzle_diameter
    ? { printer_model: choices.printer_model, nozzle_diameter: choices.nozzle_diameter }
    : null
}

/** As the server's `slot_mismatch`: the spool's preset is set and is not the slot's, and the slot has no tag. */
const mismatch = (rfid: boolean, spoolPreset: string | null | undefined, slotPreset: string) =>
  !rfid && spoolPreset ? spoolPreset !== slotPreset : false

/**
 * `view` with the sent values in the slot, and its saved preset as it now is. `remembered` is the
 * preset id the sent spool now keeps as its own ("Remember for this spool"): the slot's spool preset
 * becomes it, so the mismatch is computed against it.
 */
function viewWith(
  view: AmsView,
  amsId: number,
  trayId: number,
  sent: SlotConfigured,
  saved: SavedSlotPreset | null,
  remembered: string | null = null,
): AmsView {
  return {
    ...view,
    units: view.units.map((unit) =>
      unit.ams_id !== amsId
        ? unit
        : {
            ...unit,
            slots: unit.slots.map((slot) =>
              slot.tray_id !== trayId
                ? slot
                : {
                    ...slot,
                    filled: true,
                    material: sent.material,
                    colour: sent.colour,
                    preset_id: sent.preset_id,
                    preset_name: sent.preset_name,
                    nozzle_temp_min: sent.nozzle_temp_min,
                    nozzle_temp_max: sent.nozzle_temp_max,
                    saved_preset: saved,
                    // As the next read (#9921, #10587).
                    saved_preset_stale: savedPresetStale(saved, sent.preset_id),
                    ...(sent.spool_id != null && sent.spool_id !== slot.spool_id
                      ? // Another spool: the next read says which spool the slot holds and whether its preset matches.
                        {
                          spool_id: null,
                          spool_number: null,
                          spool_grams_left: null,
                          spool_preset_id: null,
                          preset_mismatch: false,
                          spool_names: null,
                          spool_colour_name: null,
                          spool_disagrees: false,
                        }
                      : {
                          spool_preset_id: remembered ?? slot.spool_preset_id,
                          preset_mismatch: mismatch(slot.rfid, remembered ?? slot.spool_preset_id, sent.preset_id),
                          // Unknown until the next read, and unknown is never a disagreement.
                          spool_disagrees: false,
                        }),
                  },
            ),
          },
    ),
  }
}

/** A read of the preset choices: `null` while it runs. A new `round` reads them again. */
function useChoices(
  target: SlotTarget,
  query: { spool_id?: string; material?: string } | null,
  round = 0,
): { choices: SlotPresetChoices | null; error: string | null } {
  const [held, setHeld] = useState<{ key: string; choices: SlotPresetChoices | null; error: string | null } | null>(null)
  const key = query === null ? null : `${round} ${JSON.stringify(query)}`
  const { printerId, unit, slot } = target
  useEffect(() => {
    if (key === null) return
    let live = true
    api.slotPresetChoices(printerId, unit.ams_id, slot.tray_id, JSON.parse(key.slice(key.indexOf(' ') + 1)) as { spool_id?: string; material?: string }).then(
      (choices) => live && setHeld({ key, choices, error: null }),
      (cause: unknown) => live && setHeld({ key, choices: null, error: problem(cause, 'The presets could not be read.') }),
    )
    return () => {
      live = false
    }
  }, [key, printerId, unit.ams_id, slot.tray_id])
  return held && held.key === key ? held : { choices: null, error: null }
}

export function SlotDialog({
  target,
  onClose,
  onWrote,
}: {
  target: SlotTarget | null
  onClose: () => void
  onWrote: (written: WrittenView) => void
}) {
  return (
    <Dialog open={target !== null} onOpenChange={(next) => !next && onClose()}>
      {target && (
        <SlotDialogBody
          key={`${target.printerId}/${target.unit.ams_id}/${target.slot.tray_id}`}
          target={target}
          onClose={onClose}
          onWrote={onWrote}
        />
      )}
    </Dialog>
  )
}

function SlotDialogBody({ target, onClose, onWrote }: { target: SlotTarget; onClose: () => void; onWrote: (written: WrittenView) => void }) {
  const ids = useId()
  // The card's newest view: the page passes it on each read and each write.
  const { printerId, printerName, unit, view, slot } = target
  /** The view a write's answer builds on when the card holds none. */
  const latestView = useLatest(view)
  const commands = usePrinterCommand(printerId)
  const [way, setWay] = useState<Way>('spool')
  const [spool, setSpool] = useState<Spool | null>(null)
  const [spoolRow, setSpoolRow] = useState<string | null>(null)
  /** The spool row the form is keyed on: a pick of the row the form's values already came from keeps it. */
  const [spoolFormRow, setSpoolFormRow] = useState<string | null>(null)
  const [everyMaterial, setEveryMaterial] = useState(false)
  const [presetRow, setPresetRow] = useState<string | null>(null)
  const [colour, setColour] = useState('')
  const [remember, setRemember] = useState(true)
  const [advanced, setAdvanced] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  /** A configure that may have reached the printer: "Set slot" goes, so it is not sent again. */
  const [unsure, setUnsure] = useState(false)
  const [message, setMessage] = useState<Message | null>(null)
  /** A slot command of `SlotActions` runs: "Set slot" waits for it. */
  const [commanding, setCommanding] = useState(false)
  /** Closes the open question of `SlotActions`; `null` when none is open. */
  const cancelAsk = useRef<(() => void) | null>(null)
  const asked = useCallback((cancel: (() => void) | null) => {
    cancelAsk.current = cancel
  }, [])

  // The card reads the slots again as the dialog opens.
  const { refresh } = target.ams
  useEffect(() => refresh(), [refresh])

  /** The slot's material as the dialog opened: the search and the filter stay as they began. */
  const [material] = useState(() => target.slot.material ?? undefined)
  /** Counts the remembered presets: each one reads the spool's choices again, so its suggestion moves. */
  const [remembered, setRemembered] = useState(0)
  const listed = useChoices(target, everyMaterial || !material ? {} : { material })
  // The spool's material limits its list; its suggestion comes first all the same. A spool with
  // no known material lists every fitting preset.
  const spoolMaterial = knownMaterial(spool?.names?.material)
  const forSpool = useChoices(target, spool ? { spool_id: spool.id, ...(spoolMaterial ? { material: spoolMaterial } : {}) } : null, remembered)
  const reason = listed.choices ? listReason(listed.choices) : null
  const advancedOpen = advanced ?? reason !== null
  /** Every preset that fits the printer and nozzle, for Advanced's search: read once it opens. */
  const everyPreset = useChoices(target, advancedOpen ? {} : null)

  const locked = lockReason(view) ?? dryingReason(unit)
  const writable = locked === null && !busy && !unsure && !commanding
  /** A tagged slot takes its values from the tag: the dialog shows them and asks nothing. */
  const tagged = slot.rfid

  const spoolRows = forSpool.choices ? rowsOf(forSpool.choices) : []
  const chosenSpoolRow = spoolRows.find((row) => row.slicer_filament === spoolRow) ?? null
  const presetRows = listed.choices ? rowsOf(listed.choices).map((row) => ({ ...row, suggested: false })) : []
  /** The spool's preset by name when the listed choices hold it, else by its id. */
  const spoolPreset = (slot.spool_preset_id && presetRows.find((row) => row.preset_id === slot.spool_preset_id)?.name) || slot.spool_preset_id
  const chosenPresetRow = presetRows.find((row) => row.slicer_filament === presetRow) ?? null
  const rememberKey = keyOf(forSpool.choices)
  const offersRemember = way === 'spool' && spool !== null && chosenSpoolRow !== null && !chosenSpoolRow.suggested && rememberKey !== null
  // An empty slot's tray colour is stale: the preset way asks for one.
  const slotColour = slot.filled && slot.colour && HEX.test(slot.colour) ? slot.colour : null
  const pickedColour = HEX.test(colour) ? (colour.startsWith('#') ? colour : `#${colour}`).toUpperCase() : null

  async function configure(body: SlotConfigureBody, extra: { presetSource?: PresetSource; remember?: { spool: Spool; key: PresetKey; row: SlotPresetChoice } } = {}) {
    setBusy(true)
    setMessage(null)
    const where = `${unit.ams_id}/${slot.tray_id}`
    try {
      // The answer is the route's own (`printerCommand` follows a 202).
      const sent = await commands.send(where, 'configure', body, (options) =>
        api.configureSlot(printerId, unit.ams_id, slot.tray_id, body, { ...options, onWaiting: () => setMessage(WAITING) }),
      )
      let text = `Set ${slot.label}: ${sent.material} ${sent.preset_name}.`
      let warn = false
      if (unconfirmed(sent.message)) {
        text = `Sent to ${slot.label}; the printer did not confirm it. Read the slots before you send it again.`
        warn = true
      }
      let saved = slot.saved_preset ?? null
      try {
        // The saved preset follows what the slot was sent; none (a material with no generic id
        // answers "") clears it. Only Advanced gives a preset source.
        if (sent.preset_id) {
          saved = await api.setSlotPreset(printerId, unit.ams_id, slot.tray_id, {
            preset_id: sent.preset_id,
            preset_name: sent.preset_name,
            ...(extra.presetSource ? { preset_source: extra.presetSource } : {}),
            tray_info_idx: sent.preset_id,
          })
        } else if (slot.saved_preset) {
          await api.clearSlotPreset(printerId, unit.ams_id, slot.tray_id)
          saved = null
        }
      } catch (cause) {
        warn = true
        text += ` The slot’s saved preset was not changed: ${problem(cause, 'it could not be saved.')}`
      }
      onWrote((latest) => viewWith(latest ?? latestView.current, unit.ams_id, slot.tray_id, sent, saved))
      if (extra.remember) {
        const { spool: named, key, row } = extra.remember
        try {
          await rememberSpoolPreset(named.id, key, row)
          setRemembered((n) => n + 1)
          if (row.preset_id) {
            const remembered = row.preset_id
            onWrote((latest) => viewWith(latest ?? latestView.current, unit.ams_id, slot.tray_id, sent, saved, remembered))
          }
          text += ` ${spoolCode(named)} now suggests ${row.name} on this printer and nozzle.`
        } catch (cause) {
          warn = true
          text += ` ${spoolCode(named)} does not remember the preset: ${problem(cause, 'it could not be saved.')}`
        }
      }
      if (warn) {
        setMessage({ text, warn })
        return
      }
      toast({ title: text })
      onClose()
    } catch (cause) {
      if (stopped(cause)) {
        // The follow is over: leave the status empty rather than a stale "Waiting…".
        setMessage(null)
        return
      }
      if (mayHaveRun(cause)) setUnsure(true)
      setMessage({ text: problem(cause, `Could not set ${slot.label}.`), warn: true })
    } finally {
      setBusy(false)
    }
  }

  function setSlot() {
    if (way === 'spool') {
      if (!spool) return
      const row = chosenSpoolRow
      // The spool's own preset needs no more: the server resolves it with its temperatures.
      const body: SlotConfigureBody =
        row === null || row.suggested ? { spool_id: spool.id } : { spool_id: spool.id, preset_id: row.preset_id, preset_name: row.name }
      void configure(body, offersRemember && remember && row && rememberKey ? { remember: { spool, key: rememberKey, row } } : {})
      return
    }
    const row = chosenPresetRow
    const colourSent = slotColour ?? pickedColour
    const materialSent = row?.material ?? slot.material
    if (!row || !colourSent || !materialSent) return
    void configure({
      material: materialSent,
      colour: colourSent,
      preset_id: row.preset_id,
      preset_name: row.name,
      nozzle_temp_min: row.nozzle_temp_min,
      nozzle_temp_max: row.nozzle_temp_max,
    })
  }

  /** The spool way's picker: "Change spool" focuses its search. */
  const picker = useRef<HTMLDivElement | null>(null)
  function changeSpool() {
    setWay('spool')
    requestAnimationFrame(() => picker.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus())
  }

  /** Takes the linked spool out of the slot: it moves to no place and stays a spool. */
  async function unlinkSpool() {
    const code = slot.spool_number != null ? spoolCode({ number: slot.spool_number }) : 'The spool'
    setBusy(true)
    setMessage(null)
    try {
      await api.unlinkTraySpool(printerId, unit.ams_id, slot.tray_id)
      refresh()
      toast({ title: `${code} is no longer linked to ${slot.label}.` })
    } catch (cause) {
      setMessage({ text: problem(cause, `Could not unlink ${code} from ${slot.label}.`), warn: true })
    } finally {
      setBusy(false)
    }
  }

  /** Sets the slot from its linked spool, so it takes the spool's preset (the one-click fix). */
  function takeSpoolPreset() {
    if (slot.spool_id) void configure({ spool_id: slot.spool_id })
  }

  // A preset way write needs a material: the row's, else the slot's.
  const ready =
    way === 'spool'
      ? spool !== null
      : chosenPresetRow !== null && (slotColour ?? pickedColour) !== null && (chosenPresetRow.material ?? slot.material) != null
  const band = slot.filled && slotColour ? slotColour.slice(0, 7) : null
  const start = startOf({
    slot,
    spool: way === 'spool' ? spool : null,
    spoolRow: chosenSpoolRow ?? spoolRows.find((row) => row.suggested) ?? null,
    presetRow: way === 'preset' ? chosenPresetRow : null,
    colour: slotColour ?? pickedColour,
  })

  return (
    <DialogContent
      showCloseButton={false}
      // Escape closes an open question of the slot's commands first, not the dialog.
      onEscapeKeyDown={(event) => {
        if (!cancelAsk.current) return
        event.preventDefault()
        cancelAsk.current()
      }}
      className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
    >
      {/* The slot's own colour, as on its swatch: the dialog reads as that slot. */}
      <div
        aria-hidden="true"
        className={cn('h-2 shrink-0', !band && 'bg-[repeating-linear-gradient(135deg,transparent_0_4px,var(--color-border)_4px_5px)]')}
        style={band ? { backgroundColor: band } : undefined}
      />
      <DialogHeader className="shrink-0 border-b px-5 py-4">
        <DialogTitle>
          {slot.label} on {printerName}
        </DialogTitle>
        <DialogDescription>
          {slot.filled
            ? slot.material
              ? `It holds ${[slot.material, slot.preset_name].filter(Boolean).join(', ')}.`
              : 'It holds a spool, but its filament is not set.'
            : 'It holds no filament.'}
        </DialogDescription>
      </DialogHeader>

      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
        {/* Mounted always, so the lock coming or going is announced. */}
        <p role="status" className="text-[13px] text-warn empty:sr-only">
          {locked}
        </p>

        <LinkedSpoolCard
          slot={slot}
          presetName={spoolPreset ?? null}
          writable={writable}
          onChange={changeSpool}
          onUnlink={() => void unlinkSpool()}
          onUseSpoolPreset={takeSpoolPreset}
        />

        {tagged && <TagValues slot={slot} />}

        {slot.saved_preset_stale && slot.saved_preset && (
          <p className="flex gap-2 rounded-lg border border-warn/40 bg-warn/5 px-3 py-2.5 text-[13px]">
            <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warn" />
            <span>
              ScadBuddy saved the preset <span className="font-medium">{slot.saved_preset.preset_name}</span> for an
              earlier spool. The slot now has{' '}
              <span className="font-medium">{slot.preset_name ?? slot.preset_id ?? 'no preset'}</span>
              {slot.preset_name && slot.preset_id ? ` (${slot.preset_id})` : ''}. Set the slot again, or clear the
              saved preset below.
            </span>
          </p>
        )}

        {!tagged && (
          <ToggleGroup
            type="single"
            variant="outline"
            aria-label="How do you set the slot?"
            value={way}
            onValueChange={(next) => next && setWay(next as Way)}
            className="flex-wrap"
          >
            <ToggleGroupItem value="spool">
              <SpoolIcon /> Choose a spool
            </ToggleGroupItem>
            <ToggleGroupItem value="preset">
              <LayersIcon /> Choose a preset
            </ToggleGroupItem>
          </ToggleGroup>
        )}

        {!tagged && reason && <p className="text-[13px] text-muted-foreground">{reason}</p>}
        {!tagged && listed.error && (
          <p role="alert" className="text-[13px] text-warn">
            {listed.error}
          </p>
        )}

        {!tagged && way === 'spool' && (
          <div ref={picker} className="flex flex-col gap-4">
            <IdentifySpool
              initialSearch={material}
              openOnHand
              onIdentified={(next) => {
                setSpool(next)
                setSpoolRow(null)
                setSpoolFormRow(null)
              }}
            />
            {spool && (
              <section aria-labelledby={`${ids}-spool-presets`} className="flex flex-col gap-1.5">
                <h3 id={`${ids}-spool-presets`} className="text-sm font-medium">
                  Preset for {spoolCode(spool)}
                </h3>
                <p className="text-xs text-muted-foreground">
                  With no row chosen, the slot takes the spool’s own preset. The temperatures are the spool’s.
                </p>
                {forSpool.error && (
                  <p role="alert" className="text-[13px] text-warn">
                    {forSpool.error}
                  </p>
                )}
                {forSpool.choices === null && !forSpool.error && <p className="text-[13px] text-muted-foreground">Reading the presets…</p>}
                {forSpool.choices && !reason && (
                  <PresetRows
                    label={`Preset for ${spoolCode(spool)}`}
                    rows={spoolRows}
                    value={spoolRow}
                    onChange={(next) => {
                      // The suggested row, picked while no row was chosen, is the row the form already shows.
                      if (next !== start.presetRef) setSpoolFormRow(next)
                      setSpoolRow(next)
                    }}
                  />
                )}
                {offersRemember && (
                  <div className="flex items-center gap-2 pt-1">
                    <Switch id={`${ids}-remember`} checked={remember} onCheckedChange={setRemember} />
                    <Label htmlFor={`${ids}-remember`} className="text-xs font-normal">
                      Remember for this spool
                    </Label>
                  </div>
                )}
              </section>
            )}
          </div>
        )}

        {!tagged && way === 'preset' && (
          <section aria-label="Presets" className="flex flex-col gap-2">
            {material && (
              <div className="flex items-center gap-2">
                <Switch
                  id={`${ids}-every`}
                  checked={everyMaterial}
                  onCheckedChange={(next) => {
                    setEveryMaterial(next)
                    setPresetRow(null)
                  }}
                />
                <Label htmlFor={`${ids}-every`} className="text-xs font-normal">
                  Show every material, not only {material}
                </Label>
              </div>
            )}
            {!slotColour && (
              <div className="flex items-end gap-2">
                <LabeledInput
                  label="Colour"
                  placeholder="#00AE42"
                  maxLength={9}
                  value={colour}
                  onChange={(event) => setColour(event.target.value.trim())}
                  className="w-36"
                />
                <Input
                  type="color"
                  aria-label="Pick the colour"
                  value={(pickedColour ?? '#FFFFFF').slice(0, 7)}
                  onChange={(event) => setColour(event.target.value.toUpperCase())}
                  className="h-9 w-12 p-1"
                />
              </div>
            )}
            {listed.choices === null && !listed.error && <p className="text-[13px] text-muted-foreground">Reading the presets…</p>}
            {listed.choices && !reason && presetRows.length === 0 && (
              <p className="text-[13px] text-muted-foreground">No preset fits this printer and nozzle{material && !everyMaterial ? ` for ${material}` : ''}.</p>
            )}
            {listed.choices && !reason && presetRows.length > 0 && (
              <PresetRows label="Presets" rows={presetRows} value={presetRow} onChange={setPresetRow} />
            )}
          </section>
        )}

        {!tagged && (
          <Collapsible open={advancedOpen} onOpenChange={setAdvanced}>
            <CollapsibleTrigger asChild>
              <Button type="button" size="sm" variant="ghost" aria-expanded={advancedOpen} className="-ml-2 self-start">
                <ChevronRightIcon className={advancedOpen ? 'rotate-90 transition-transform' : 'transition-transform'} />
                Advanced
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              {advancedOpen && (
                <ConfigureForm
                  // Another spool, another way or the user's own pick of a row fills the form again.
                  // A pick of the row the values already came from keeps the form and its edits.
                  // New values from the same source (a slot read, the spool's suggestion) go through the form.
                  key={JSON.stringify([start.spoolId ?? (start.from ? 'preset' : 'slot'), way === 'spool' ? spoolFormRow : presetRow])}
                  start={start}
                  choices={everyPreset.choices && !listReason(everyPreset.choices) ? rowsOf(everyPreset.choices).map((row) => ({ ...row, suggested: false })) : null}
                  choicesError={everyPreset.error}
                  disabled={!writable}
                  onSubmit={(body, presetSource) => void configure(body, { presetSource })}
                />
              )}
            </CollapsibleContent>
          </Collapsible>
        )}

        <SlotActions target={target} disabled={busy} onBusy={setCommanding} onAsking={asked} onDone={setMessage} />
      </div>

      <DialogFooter className="m-0 shrink-0 flex-row flex-wrap items-center justify-end gap-2 border-t px-5 py-3">
        <div className="mr-auto min-w-0 flex-1 basis-60">
          <Said message={message} />
        </div>
        <Button type="button" variant="outline" onClick={onClose}>
          {message ? 'Done' : 'Cancel'}
        </Button>
        {!unsure && !tagged && (
          <Button type="button" disabled={!writable || !ready} onClick={setSlot}>
            {busy && <Spinner />}
            Set slot
          </Button>
        )}
      </DialogFooter>
    </DialogContent>
  )
}

/** The values a tagged slot took from its spool's RFID tag, as the printer reports them. */
function TagValues({ slot }: { slot: SlotView }) {
  const colour = slot.colour && HEX.test(slot.colour) ? slot.colour.slice(0, 7) : null
  const range = slot.nozzle_temp_min != null && slot.nozzle_temp_max != null ? `${slot.nozzle_temp_min}–${slot.nozzle_temp_max} °C` : null
  const rows: { term: string; value: ReactNode }[] = [
    { term: 'Material', value: slot.material ?? 'Not given' },
    {
      term: 'Colour',
      value: colour ? (
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="size-3 rounded-sm ring-1 ring-foreground/20" style={{ backgroundColor: colour }} />
          <span className="tabular-nums">{colour.toUpperCase()}</span>
        </span>
      ) : (
        'Not given'
      ),
    },
    { term: 'Preset', value: slot.preset_name ?? slot.preset_id ?? 'Not given' },
    { term: 'Nozzle temperature', value: range ? <span className="tabular-nums">{range}</span> : 'Not given' },
  ]
  return (
    <section aria-label="The values from the tag" className="flex flex-col gap-2">
      <p className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
        <NfcIcon aria-hidden="true" className="size-4" />
        The printer read these values from the spool’s RFID tag. To change them, read the tag again.
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 rounded-lg border px-3 py-2.5 text-[13px]">
        {rows.map((row) => (
          <div key={row.term} className="contents">
            <dt className="text-muted-foreground">{row.term}</dt>
            <dd className="min-w-0 font-medium break-words">{row.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

/** The temperature range of a row, or nothing when it has none. */
function temps(row: SlotPresetChoice): string | null {
  if (row.nozzle_temp_min == null || row.nozzle_temp_max == null) return null
  return `${row.nozzle_temp_min}–${row.nozzle_temp_max} °C`
}

/** A list of preset rows, none chosen until a click; a row is keyed by its `slicer_filament`. */
function PresetRows({
  label,
  rows,
  value,
  onChange,
}: {
  label: string
  rows: readonly SlotPresetChoice[]
  value: string | null
  onChange: (next: string) => void
}) {
  const ids = useId()
  return (
    <RadioGroup aria-label={label} value={value ?? ''} onValueChange={onChange} className="max-h-72 gap-0.5 overflow-y-auto rounded-lg border p-1">
      {rows.map((row) => {
        const id = `${ids}-${row.slicer_filament}`
        const range = temps(row)
        return (
          <div key={row.slicer_filament} className="flex items-center gap-2.5 rounded-md px-2 py-1.5 has-[[data-state=checked]]:bg-muted">
            <RadioGroupItem value={row.slicer_filament} id={id} />
            <Label htmlFor={id} className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-baseline gap-x-2 gap-y-0.5 font-normal">
              <span className="min-w-0 truncate font-medium">{row.name}</span>
              {row.suggested && (
                <Badge variant="secondary" className="font-normal">
                  Suggested
                </Badge>
              )}
              <span className="ml-auto flex gap-2 text-xs text-muted-foreground">
                {row.material && <span>{row.material}</span>}
                {range && <span className="tabular-nums">{range}</span>}
                <span>{row.source === 'scadbuddy' ? 'ScadBuddy' : 'Slicer'}</span>
              </span>
            </Label>
          </div>
        )
      })}
    </RadioGroup>
  )
}

/** What Advanced's values start from, as text fields hold them. */
interface SlotStart {
  /** The spool (and its preset), or the preset, the values come from; `null` for the slot's own. */
  from: string | null
  spoolId: string | null
  material: string
  /** `#RRGGBB`, as the colour field takes it. */
  colour: string
  /** Empty with a spool: the server takes the spool's own preset. */
  presetId: string
  presetName: string
  /** The preset's catalogue ref (`sb-<id>` for ScadBuddy's own), when known. */
  presetRef: string | null
  low: string
  high: string
}

const asText = (value: number | null | undefined) => (value == null ? '' : String(value))
const sixDigits = (colour: string | null | undefined) => (colour && HEX.test(colour) ? `#${colour.replace('#', '').slice(0, 6).toUpperCase()}` : null)

/**
 * The values Advanced starts from: the chosen spool's (with its chosen or suggested preset), else
 * the chosen preset's, else the slot's. A spool's temperatures are its own, as the server sends them.
 */
function startOf({
  slot,
  spool,
  spoolRow,
  presetRow,
  colour,
}: {
  slot: SlotView
  spool: Spool | null
  spoolRow: SlotPresetChoice | null
  presetRow: SlotPresetChoice | null
  colour: string | null
}): SlotStart {
  if (spool) {
    const values = spool.effective ?? {}
    return {
      from: spoolRow ? `${spoolCode(spool)} and ${spoolRow.name}` : spoolCode(spool),
      spoolId: spool.id,
      material: spoolRow?.material ?? knownMaterial(spool.names?.material) ?? slot.material ?? '',
      colour: sixDigits(values.rgba ?? spool.rgba) ?? sixDigits(slot.colour) ?? '#FFFFFF',
      presetId: spoolRow?.preset_id ?? '',
      presetName: spoolRow?.name ?? '',
      presetRef: spoolRow?.slicer_filament ?? null,
      low: asText(values.nozzle_temp_min ?? spool.nozzle_temp_min ?? spoolRow?.nozzle_temp_min),
      high: asText(values.nozzle_temp_max ?? spool.nozzle_temp_max ?? spoolRow?.nozzle_temp_max),
    }
  }
  if (presetRow) {
    return {
      from: presetRow.name,
      spoolId: null,
      material: presetRow.material ?? slot.material ?? '',
      colour: sixDigits(colour) ?? '#FFFFFF',
      presetId: presetRow.preset_id,
      presetName: presetRow.name,
      presetRef: presetRow.slicer_filament,
      low: asText(presetRow.nozzle_temp_min),
      high: asText(presetRow.nozzle_temp_max),
    }
  }
  return {
    from: null,
    spoolId: null,
    material: slot.material ?? '',
    colour: sixDigits(slot.colour) ?? '#FFFFFF',
    presetId: slot.preset_id ?? '',
    presetName: slot.preset_name ?? '',
    presetRef: null,
    low: asText(slot.nozzle_temp_min),
    high: asText(slot.nozzle_temp_max),
  }
}

/** The preset document keys of the nozzle temperatures (`backend/scadbuddy/filament/profile_fetch.py` `RANGE_KEYS`). */
const TEMP_KEYS = { low: 'nozzle_temperature_range_low', high: 'nozzle_temperature_range_high' } as const

/** The most found presets the search draws. */
const FOUND_MAX = 50

/** The number of ScadBuddy's own preset `sb-<id>`, else `null`. */
function ownPresetNumber(ref: string | null): number | null {
  const match = ref?.match(/^sb-(\d+)$/)
  return match ? Number(match[1]) : null
}

/** A document value as a temperature text: a preset keeps it as a list of one text. */
function tempOf(value: unknown): string {
  const one = Array.isArray(value) ? (value as unknown[])[0] : value
  return typeof one === 'string' || typeof one === 'number' ? String(one) : ''
}

/** Whether `row` holds every word of `query` in its name, id or material. */
function found(row: SlotPresetChoice, query: string): boolean {
  const text = [row.name, row.preset_id, row.material ?? ''].join(' ').toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => text.includes(word))
}

/** ScadBuddy's own preset `id` with its versions; nothing for another preset or where the presets area is off. */
function usePresetDetail(id: number | null): { detail: PresetDetail | null; error: string | null } {
  const [held, setHeld] = useState<{ id: number; detail: PresetDetail | null; error: string | null } | null>(null)
  useEffect(() => {
    if (id === null) return
    let live = true
    getPreset(id).then(
      (detail) => live && setHeld({ id, detail, error: null }),
      (cause: unknown) => live && setHeld({ id, detail: null, error: routeMissing(cause) ? null : problem(cause, 'The preset’s versions could not be read.') }),
    )
    return () => {
      live = false
    }
  }, [id])
  return held && held.id === id ? held : { detail: null, error: null }
}

/**
 * The values the configure sends, each one changeable. They start from `start`; a found preset
 * fills its id, name, material and temperatures, and a version of ScadBuddy's own preset fills the
 * temperatures it had. With a spool, the spool goes too and these values replace its own.
 */
function ConfigureForm({
  start,
  choices,
  choicesError,
  disabled,
  onSubmit,
}: {
  start: SlotStart
  /** Every preset that fits the printer and nozzle; `null` while they are read or when none can be. */
  choices: readonly SlotPresetChoice[] | null
  choicesError: string | null
  disabled: boolean
  onSubmit: (body: SlotConfigureBody, presetSource: PresetSource) => void
}) {
  /** The start the values came from: a new start replaces it only while nothing is changed. */
  const [base, setBase] = useState(start)
  const [material, setMaterial] = useState(start.material)
  const [colour, setColour] = useState(start.colour)
  const [presetId, setPresetId] = useState(start.presetId)
  const [presetName, setPresetName] = useState(start.presetName)
  const [presetRef, setPresetRef] = useState(start.presetRef)
  const [low, setLow] = useState(start.low)
  const [high, setHigh] = useState(start.high)
  const [nozzle, setNozzle] = useState('')
  const [presetSource, setPresetSource] = useState<PresetSource>('cloud')
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<string | null>(null)
  /** The chosen version of ScadBuddy's own preset; empty is its newest. */
  const [version, setVersion] = useState('')
  const [versionError, setVersionError] = useState<string | null>(null)
  /** Counts the version picks: only the newest one's read fills the temperatures. */
  const versionRound = useRef(0)
  const own = usePresetDetail(ownPresetNumber(presetRef))

  const matches = choices && query.trim() ? choices.filter((row) => found(row, query)) : []
  const changes = (
    [
      ['material', base.material, material],
      ['colour', base.colour, colour],
      ['preset id', base.presetId, presetId],
      ['preset name', base.presetName, presetName],
      ['nozzle min', base.low, low],
      ['nozzle max', base.high, high],
    ] as const
  )
    .filter(([, before, after]) => before.trim() !== after.trim())
    .map(([label]) => label)
  const edited = changes.length > 0 || picked !== null || version !== '' || nozzle !== '' || presetSource !== 'cloud'
  const drifted = JSON.stringify(start) !== JSON.stringify(base)
  // New values with nothing changed fill the form. After a change, the form keeps the changes and says so.
  if (drifted && !edited) take(start)
  const moved = drifted && edited

  /** Fills the form from `next`. */
  function take(next: SlotStart) {
    setBase(next)
    setMaterial(next.material)
    setColour(next.colour)
    setPresetId(next.presetId)
    setPresetName(next.presetName)
    setPresetRef(next.presetRef)
    setLow(next.low)
    setHigh(next.high)
  }

  function reset() {
    versionRound.current += 1
    take(start)
    setPicked(null)
    setVersion('')
    setVersionError(null)
    setNozzle('')
    setPresetSource('cloud')
  }

  function pick(ref: string) {
    const row = choices?.find((one) => one.slicer_filament === ref)
    if (!row) return
    versionRound.current += 1
    setPicked(ref)
    setPresetId(row.preset_id)
    setPresetName(row.name)
    setPresetRef(row.slicer_filament)
    if (row.material) setMaterial(row.material)
    if (row.nozzle_temp_min != null) setLow(String(row.nozzle_temp_min))
    if (row.nozzle_temp_max != null) setHigh(String(row.nozzle_temp_max))
    setVersion('')
    setVersionError(null)
  }

  async function pickVersion(next: string) {
    const detail = own.detail
    if (!detail) return
    const round = ++versionRound.current
    setVersion(next)
    setVersionError(null)
    const document = detail.document ?? {}
    let lowText = tempOf(document[TEMP_KEYS.low])
    let highText = tempOf(document[TEMP_KEYS.high])
    if (next !== '' && Number(next) !== detail.version) {
      try {
        // A key's `before` is its value at the chosen version; a key not listed is the same in both.
        const diff = await diffPreset(detail.id, Number(next), detail.version)
        for (const change of diff.changes) {
          if (change.key === TEMP_KEYS.low) lowText = tempOf(change.before)
          if (change.key === TEMP_KEYS.high) highText = tempOf(change.before)
        }
      } catch (cause) {
        if (round === versionRound.current) setVersionError(problem(cause, 'That version could not be read.'))
        return
      }
    }
    if (round !== versionRound.current) return
    if (lowText) setLow(lowText)
    if (highText) setHigh(highText)
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    const body: SlotConfigureBody = {
      ...(base.spoolId ? { spool_id: base.spoolId } : {}),
      material: material.trim(),
      colour,
      preset_id: presetId.trim() || null,
      preset_name: presetName.trim() || null,
      nozzle_temp_min: low ? Number(low) : null,
      nozzle_temp_max: high ? Number(high) : null,
    }
    if (nozzle) body.nozzle_diameter = nozzle as SlotConfigureBody['nozzle_diameter']
    onSubmit(body, presetSource)
  }

  const detail = own.detail
  return (
    <form onSubmit={submit} aria-label="Values to send" className="mt-1 grid gap-2 rounded-md border p-3 sm:grid-cols-2">
      <p className="text-xs text-muted-foreground sm:col-span-2">
        {base.from ? `These are the values of ${base.from}.` : 'These are the slot’s values.'} Change any of them to send your own.
      </p>

      <div className="flex flex-col gap-1.5 sm:col-span-2">
        <LabeledInput label="Find a preset" type="search" placeholder="Name, id or material" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault() }} />
        {choicesError && (
          <p role="alert" className="text-[13px] text-warn">
            {choicesError}
          </p>
        )}
        {query.trim() && choices === null && !choicesError && <p className="text-[13px] text-muted-foreground">Reading the presets…</p>}
        {query.trim() && choices && matches.length === 0 && <p className="text-[13px] text-muted-foreground">No preset matches “{query.trim()}”.</p>}
        {matches.length > 0 && <PresetRows label="Presets found" rows={matches.slice(0, FOUND_MAX)} value={picked} onChange={pick} />}
        {matches.length > FOUND_MAX && (
          <p className="text-xs text-muted-foreground">
            The first {FOUND_MAX} of {matches.length} are shown. Type more to narrow them.
          </p>
        )}
      </div>

      <LabeledInput label="Material" value={material} required maxLength={32} onChange={(e) => setMaterial(e.target.value)} />
      <LabeledInput label="Colour" type="color" value={colour} onChange={(e) => setColour(e.target.value.toUpperCase())} />
      <LabeledInput
        label="Preset id"
        value={presetId}
        maxLength={64}
        placeholder={base.spoolId ? 'The spool’s own' : 'GFA00'}
        onChange={(e) => {
          setPresetId(e.target.value)
          setPresetRef(null)
        }}
      />
      <LabeledInput label="Preset name" value={presetName} maxLength={64} onChange={(e) => setPresetName(e.target.value)} />

      {detail && detail.versions.length > 1 && (
        <div className="grid gap-1.5 sm:col-span-2">
          <span className="text-xs font-normal">Version of {detail.name}</span>
          <ChoiceSelect
            aria-label="Preset version"
            size="sm"
            value={version}
            onValueChange={(next) => void pickVersion(next)}
            choices={[
              { value: '', label: `Newest (version ${detail.version})` },
              ...detail.versions
                .filter((one) => one.version !== detail.version)
                .map((one) => ({ value: String(one.version), label: `Version ${one.version}, ${new Date(one.made_at).toLocaleDateString()}` })),
            ]}
          />
          <p className="text-xs text-muted-foreground">
            A version fills in the nozzle temperatures it had.{' '}
            <Link to={filamentLinks.preset(detail.id)} className="text-primary underline underline-offset-4">
              Compare the versions
            </Link>
          </p>
          {versionError && (
            <p role="alert" className="text-[13px] text-warn">
              {versionError}
            </p>
          )}
        </div>
      )}
      {own.error && <p className="text-[13px] text-warn sm:col-span-2">{own.error}</p>}

      <LabeledInput label="Nozzle min (°C)" type="number" min={0} max={500} required value={low} onChange={(e) => setLow(e.target.value)} />
      <LabeledInput label="Nozzle max (°C)" type="number" min={0} max={500} required value={high} onChange={(e) => setHigh(e.target.value)} />
      <div className="grid gap-1.5">
        <span className="text-xs font-normal">Preset source</span>
        <ChoiceSelect
          aria-label="Preset source"
          size="sm"
          value={presetSource}
          onValueChange={(value) => setPresetSource(value as PresetSource)}
          choices={PRESET_SOURCES}
        />
      </div>
      <div className="grid gap-1.5">
        <span className="text-xs font-normal">Nozzle</span>
        <ChoiceSelect aria-label="Nozzle" size="sm" value={nozzle} onValueChange={setNozzle} choices={NOZZLES} />
      </div>

      {/* Mounted always, so a change is announced. */}
      <p role="status" className="text-xs text-muted-foreground empty:sr-only sm:col-span-2">
        {changes.length > 0 ? `You changed the ${changes.join(', ')}. ` : ''}
        {moved && <span className="text-warn">New values came in while you made changes. Your changes stay.</span>}
      </p>
      <div className="flex flex-wrap gap-2 sm:col-span-2">
        <Button size="sm" type="submit" variant="outline" disabled={disabled}>
          Set slot with these values
        </Button>
        {moved ? (
          <Button size="sm" type="button" variant="ghost" onClick={reset}>
            Use the new values
          </Button>
        ) : (
          changes.length > 0 && (
            <Button size="sm" type="button" variant="ghost" onClick={reset}>
              Undo my changes
            </Button>
          )
        )}
      </div>
    </form>
  )
}
