import { useMemo, useState } from 'react'
import { wikiUrl, type CatalogueSetting } from '../../api/settingsCatalogue'
import type { FilamentSettings, SlotNeed } from '../../api/types'
import type { FileChanges } from '../../lib/fileSettings'
import { changedCount, filamentChangedCount, settingText, withText } from '../../lib/processOverrides'
import { useSettingsCatalogue } from '../../lib/useSettingsCatalogue'
import { Swatch } from './Swatch'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'

/** The most rows drawn at once: a process preset has hundreds of keys; a search narrows them. */
export const SHOWN_ROWS = 200

/** #6281 — said of a key Bambu Studio applies to the whole print only, on a list of one object's or part's settings. */
export const WHOLE_PRINT_NOTE = 'Applies to the whole print only: Bambu Studio does not take it per object or part.'

/** #6281 — the section filter's value for every section. */
const ALL_SECTIONS = 'all'

type Props<T extends Record<string, unknown>> = {
  /** Names the disclosure, its fields and its test ids. */
  id: string
  title: string
  /** The disclosure button's test id; `<id>-toggle` when omitted. */
  toggleTestId?: string
  /** What this print sets, only what differs from `baseline`. */
  value: T | undefined
  /**
   * What each setting prints with when none is set: every key of the resolved process
   * preset (`POST /print/process-values`), with any template or slot values laid over
   * them. `null` while they are unknown: the list then holds only what is set.
   */
  baseline: Record<string, unknown> | null
  /**
   * #11654 — what a library file's author changed: laid over `baseline`, each shown as
   * changed in the file, with the ones this print leaves out and why.
   */
  file?: FileChanges | null
  /** Why the values could not be read, said under the list; the editor still works. */
  unread?: string | null
  /** The values are being read. */
  loading?: boolean
  /**
   * #9992 — `baseline` may still lack values laid over it (a check is reading them): a
   * value typed equal to it is kept and sent, since the slice may take another.
   */
  partial?: boolean
  disabled?: boolean
  /** The disclosure opened: the dialog then reads the process's values. */
  onOpen?: () => void
  /** The new key field's example. */
  example?: string
  /**
   * #10024 — the only keys this list takes, and what a key outside them is told: the list
   * shows only these, a key outside them is not added, and one already set shows the note
   * and its Reset. Every key when omitted.
   */
  only?: { keys: readonly string[]; note: string } | null
  /** #6281 — the list sets one object's or part's settings: a key Bambu Studio applies to the whole print only says so. */
  perPart?: boolean
  onChange: (next: T) => void
}

/**
 * #2998 — any Bambu Studio setting, by key (print-flow spec §4 "Any slicer setting").
 * Every key of the resolved process is listed with the value it prints with; a search
 * narrows them by key and "Changed only" shows what this print sets. A key the list lacks
 * is added by name. Only a key outside `only` is refused: a key the process preset has no
 * value for is sent with a note, and the slicer judges it. #6281: with Bambu Studio's settings
 * catalogue (`useSettingsCatalogue`), each row shows the key's label, tooltip, group, a link to
 * its wiki page and a Develop badge, the rows are in Bambu Studio's order, a search also finds a
 * key by its label, page or group, and the sections filter the rows. A key the catalogue lacks
 * is listed and edited by its key. #11654: a list whose library file changed settings opens
 * on what is changed, until a search, a section or "Changed only" says otherwise.
 */
export function SlicerSettingsEditor<T extends Record<string, unknown>>({
  id,
  title,
  toggleTestId,
  value,
  baseline: preset,
  file = null,
  unread = null,
  loading = false,
  partial = false,
  disabled = false,
  onOpen,
  example = 'skirt_loops',
  only = null,
  perPart = false,
  onChange,
}: Props<T>) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  /** `null` until it is ticked or unticked here. */
  const [changedChoice, setChangedChoice] = useState<boolean | null>(null)
  const [section, setSection] = useState(ALL_SECTIONS)
  const catalogue = useSettingsCatalogue(open)
  const [newKey, setNewKey] = useState('')
  const [newValue, setNewValue] = useState('')
  /** A key `add` refused, said under the new key field until it is edited. */
  const [refused, setRefused] = useState<string | null>(null)
  const allowed = useMemo(() => (only === null ? null : new Set(only.keys)), [only])
  /** The field being typed in: its text stays as typed while it has the focus. */
  const [draft, setDraft] = useState<{ key: string; text: string } | null>(null)
  const set = useMemo(
    () => Object.entries(value ?? {}).filter(([, setting]) => setting !== null && setting !== undefined),
    [value],
  )
  const taken = useMemo(() => {
    const own = Object.entries(file?.settings ?? {}).filter(([key]) => allowed === null || allowed.has(key))
    return new Map(own)
  }, [file, allowed])
  const leftOut = useMemo(() => new Map((file?.leftOut ?? []).map((entry) => [entry.key, entry])), [file])
  /** What each setting prints with when this print sets none: the preset's, then the file's. */
  const baseline = useMemo(
    () => (preset === null && taken.size === 0 ? null : { ...(preset ?? {}), ...Object.fromEntries(taken) }),
    [preset, taken],
  )
  const keys = useMemo(() => {
    const listed = Object.keys(baseline ?? {}).filter((key) => allowed === null || allowed.has(key))
    const all = new Set([...listed, ...leftOut.keys(), ...set.map(([key]) => key)])
    // Bambu Studio's order first, then each key the process tab does not show, by key.
    const order = (key: string) => catalogue?.byKey.get(key)?.order ?? Infinity
    return [...all].sort((a, b) => order(a) - order(b) || a.localeCompare(b))
  }, [baseline, leftOut, set, allowed, catalogue])
  const sections = useMemo(
    () => [...new Set(keys.flatMap((key) => catalogue?.byKey.get(key)?.page ?? []))],
    [keys, catalogue],
  )
  // A section the keys no longer have (another baseline was read) filters nothing, and the
  // choice goes back to every section, so a later baseline that has it again does not filter.
  // While a read is on its way (no baseline yet, `loading`) the choice stays (#10818); a
  // baseline that stays null (none to read, or the read failed) resets it as any other (#10831).
  if (!(baseline === null && loading) && section !== ALL_SECTIONS && !sections.includes(section)) setSection(ALL_SECTIONS)
  const shownSection = sections.includes(section) ? section : ALL_SECTIONS
  const words = search.trim().toLowerCase().split(/\s+/).filter((word) => word !== '')
  const changedOnly =
    changedChoice ?? (taken.size + leftOut.size > 0 && words.length === 0 && shownSection === ALL_SECTIONS)
  const matching = keys.filter((key) => {
    if (changedOnly && value?.[key] == null && !taken.has(key) && !leftOut.has(key)) return false
    const setting = catalogue?.byKey.get(key)
    if (shownSection !== ALL_SECTIONS && setting?.page !== shownSection) return false
    const text = [key, setting?.label, setting?.page, setting?.group].join('\n').toLowerCase()
    return words.every((word) => text.includes(word))
  })
  const rows = matching.slice(0, SHOWN_ROWS)
  const changed = changedCount(value)
  const inFile = [...taken.keys()].filter((key) => value?.[key] == null).length
  const counts = [changed > 0 ? `${changed} changed` : '', inFile > 0 ? `${inFile} changed in the file` : ''].filter(
    (count) => count !== '',
  )
  const update = (key: string, text: string | null) => onChange(withText(value, key, text, baseline?.[key], partial))

  function add() {
    const key = newKey.trim()
    if (key === '') return
    if (allowed !== null && !allowed.has(key)) {
      setRefused(key)
      return
    }
    onChange(withText(value, key, newValue, baseline?.[key], partial))
    setNewKey('')
    setNewValue('')
    setSearch(key)
  }

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next) onOpen?.()
      }}
    >
      <CollapsibleTrigger asChild>
        <Button type="button" variant="link" size="sm" className="h-auto w-fit px-0 text-xs" data-testid={toggleTestId ?? `${id}-toggle`}>
          {title}
          {counts.length > 0 && <span className="text-muted-foreground">{` (${counts.join(', ')})`}</span>}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-2 grid gap-2" data-testid={id}>
          <div className="flex flex-wrap items-center gap-3">
            <Input
              type="search"
              aria-label="Search settings by name or key"
              placeholder="Search by name or key"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="h-8 w-56"
              data-testid={`${id}-search`}
            />
            <div className="flex items-center gap-1.5">
              <Checkbox
                id={`${id}-changed-only`}
                checked={changedOnly}
                onCheckedChange={(next) => setChangedChoice(next === true)}
                data-testid={`${id}-changed-only`}
              />
              <Label htmlFor={`${id}-changed-only`} className="text-xs font-normal">
                Changed only
              </Label>
            </div>
          </div>
          {sections.length > 0 && (
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              spacing={0}
              value={shownSection}
              onValueChange={(next) => setSection(next === '' ? ALL_SECTIONS : next)}
              aria-label="Section"
              className="flex-wrap"
              data-testid={`${id}-sections`}
            >
              <ToggleGroupItem value={ALL_SECTIONS} className="text-xs">
                All
              </ToggleGroupItem>
              {sections.map((page) => (
                <ToggleGroupItem key={page} value={page} className="text-xs">
                  {page}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          )}
          {loading && <p className="text-xs text-muted-foreground">Reading the process preset's settings…</p>}
          {unread && (
            <p className="text-xs text-muted-foreground" role="status">
              {`The process preset's values could not be read (${unread}). A setting can still be added by key.`}
            </p>
          )}
          <div className="max-h-72 overflow-y-auto rounded border" role="list" aria-label={`${title}: settings`}>
            {rows.length === 0 && (
              <p className="p-2 text-xs text-muted-foreground">
                {keys.length === 0 ? 'No settings to list yet. Add one by key below.' : 'No setting matches.'}
              </p>
            )}
            {rows.map((key) => {
              const own = value?.[key]
              const isSet = own !== null && own !== undefined
              const base = baseline?.[key]
              // Nothing is known of a filament slot's preset, only what the file set.
              const known = preset === null || key in preset
              const fromFile = taken.has(key)
              const left = leftOut.get(key)
              const mark = isSet ? 'changed' : fromFile ? 'changed in the file' : null
              const outside = allowed !== null && !allowed.has(key)
              const setting = catalogue?.byKey.get(key)
              const fieldId = `${id}-${key}`
              return (
                <div key={key} role="listitem" className="grid gap-1 border-b px-2 py-1.5 last:border-b-0">
                  <div className="flex flex-wrap items-center gap-2">
                    {setting ? (
                      <SettingName setting={setting} fieldId={fieldId} mark={mark} />
                    ) : (
                      <Label htmlFor={fieldId} className="min-w-0 flex-1 font-mono text-xs font-normal break-all">
                        {key}
                        {mark !== null && <span className="font-sans text-foreground">{` · ${mark}`}</span>}
                      </Label>
                    )}
                    <Input
                      id={fieldId}
                      disabled={disabled}
                      value={draft?.key === key ? draft.text : isSet ? settingText(own) : ''}
                      placeholder={base === undefined ? 'Default' : settingText(base)}
                      onFocus={(event) => setDraft({ key, text: event.target.value })}
                      onChange={(event) => {
                        setDraft({ key, text: event.target.value })
                        update(key, event.target.value)
                      }}
                      onBlur={() => setDraft(null)}
                      className="h-7 w-40 text-xs"
                      data-testid={`${fieldId}-value`}
                    />
                    {isSet && (
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto px-0 text-xs"
                        disabled={disabled}
                        onClick={() => {
                          setDraft(null)
                          update(key, null)
                        }}
                        data-testid={`${fieldId}-reset`}
                      >
                        Reset
                      </Button>
                    )}
                    {!isSet && fromFile && preset?.[key] !== undefined && (
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto px-0 text-xs"
                        disabled={disabled}
                        onClick={() => {
                          setDraft(null)
                          update(key, settingText(preset[key]))
                        }}
                        data-testid={`${fieldId}-use-process`}
                      >
                        Use the process&rsquo;s
                      </Button>
                    )}
                    {!isSet && left?.usable && (
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto px-0 text-xs"
                        disabled={disabled}
                        onClick={() => {
                          setDraft(null)
                          onChange({ ...(value ?? {}), [key]: left.value } as unknown as T)
                        }}
                        data-testid={`${fieldId}-use-file`}
                      >
                        Use the file&rsquo;s
                      </Button>
                    )}
                  </div>
                  {setting?.tooltip && (
                    <p className="line-clamp-2 text-[11px] text-muted-foreground" title={setting.tooltip}>
                      {setting.tooltip}
                    </p>
                  )}
                  {(fromFile || base !== undefined) && (
                    <p className="text-[11px] text-muted-foreground" data-testid={`${fieldId}-from`}>
                      {[
                        fromFile ? `File: ${settingText(taken.get(key))}` : '',
                        preset?.[key] !== undefined ? `Process: ${settingText(preset[key])}` : '',
                      ]
                        .filter((text) => text !== '')
                        .join(' · ')}
                    </p>
                  )}
                  {left && !isSet && (
                    <p className="line-clamp-3 text-[11px] text-muted-foreground" data-testid={`${fieldId}-left-out`}>
                      {`File: ${settingText(left.value)}. ${left.note}`}
                    </p>
                  )}
                  {perPart && !outside && setting?.scope === 'print' && (
                    <p className="text-[11px] text-warn" data-testid={`${fieldId}-whole-print`}>
                      {WHOLE_PRINT_NOTE}
                    </p>
                  )}
                  {outside && only && (
                    <p className="text-[11px] text-warn" data-testid={`${fieldId}-outside`}>
                      {only.note}
                    </p>
                  )}
                  {!known && !outside && !left && (
                    <p className="text-[11px] text-warn" data-testid={`${fieldId}-unknown`}>
                      Not in the process preset: sent as set, and Bambu Studio judges whether it knows this key.
                    </p>
                  )}
                </div>
              )
            })}
          </div>
          {matching.length > rows.length && (
            <p className="text-xs text-muted-foreground">{`Showing ${rows.length} of ${matching.length}. Search to narrow them.`}</p>
          )}
          <div className="flex flex-wrap items-end gap-2">
            <div className="grid gap-1">
              <Label htmlFor={`${id}-new-key`} className="text-xs font-normal text-muted-foreground">
                Any setting by key
              </Label>
              <Input
                id={`${id}-new-key`}
                placeholder={`e.g. ${example}`}
                value={newKey}
                disabled={disabled}
                onChange={(event) => {
                  setNewKey(event.target.value)
                  setRefused(null)
                }}
                className="h-8 w-48 font-mono text-xs"
                data-testid={`${id}-new-key`}
              />
            </div>
            <div className="grid gap-1">
              <Label htmlFor={`${id}-new-value`} className="text-xs font-normal text-muted-foreground">
                Value
              </Label>
              <Input
                id={`${id}-new-value`}
                value={newValue}
                disabled={disabled}
                onChange={(event) => setNewValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    add()
                  }
                }}
                className="h-8 w-32 text-xs"
                data-testid={`${id}-new-value`}
              />
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || newKey.trim() === '' || newValue === ''}
              onClick={add}
              data-testid={`${id}-add`}
            >
              Set
            </Button>
          </div>
          {refused !== null && only && (
            <p className="text-xs text-warn" role="alert" data-testid={`${id}-refused`}>
              {`${refused}: ${only.note}`}
            </p>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

/**
 * #6281 — a catalogued key's name: Bambu Studio's label (the field's label), its key under it,
 * the group it is in, a Develop badge for a key Bambu Studio shows only in Develop mode, and a
 * link to its wiki page when the process tab gives it one.
 */
function SettingName({ setting, fieldId, mark }: { setting: CatalogueSetting; fieldId: string; mark: string | null }) {
  return (
    <div className="grid min-w-0 flex-1 gap-0.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <Label htmlFor={fieldId} className="text-xs font-medium">
          {setting.label}
          {mark !== null && <span className="font-normal text-foreground">{` · ${mark}`}</span>}
        </Label>
        {setting.mode === 'develop' && (
          <Badge
            variant="outline"
            className="h-4 px-1.5 text-[10px] font-normal"
            title="Bambu Studio shows this setting only in Develop mode."
            data-testid={`${fieldId}-develop`}
          >
            Develop
          </Badge>
        )}
        {setting.wiki !== null && (
          <a
            href={wikiUrl(setting.wiki)}
            target="_blank"
            rel="noreferrer"
            className="text-[11px] text-primary underline-offset-2 hover:underline"
            aria-label={`${setting.label} in the Bambu Lab wiki`}
            data-testid={`${fieldId}-wiki`}
          >
            Wiki
          </a>
        )}
      </div>
      <p className="text-[11px] text-muted-foreground">
        <span className="font-mono break-all">{setting.key}</span>
        {setting.group !== null && <span>{` in ${setting.page} › ${setting.group}`}</span>}
      </p>
    </div>
  )
}

/**
 * #9179 — any Bambu Studio filament setting, by key, for one filament slot of this print:
 * written into that slot's filament file, over its preset and over a filament profile's
 * settings. One `SlicerSettingsEditor` per slot, each with the slot's colour. The filament
 * preset's own values are not read, so each list holds only what is set; a key is added by
 * name, and the slicer judges it.
 */
export function FilamentSettingsEditor({
  slots,
  value,
  file = {},
  disabled = false,
  onChange,
}: {
  slots: readonly SlotNeed[]
  value: FilamentSettings
  /** #11654 — what a library file's author changed in each slot's filament, by slot id. */
  file?: Record<string, FileChanges>
  disabled?: boolean
  onChange: (next: FilamentSettings) => void
}) {
  const [open, setOpen] = useState(false)
  const changed = filamentChangedCount(value)
  const inFile = Object.entries(file).reduce(
    (sum, [slot, changes]) =>
      sum + Object.keys(changes.settings).filter((key) => value[slot]?.[key] == null).length,
    0,
  )
  const counts = [changed > 0 ? `${changed} changed` : '', inFile > 0 ? `${inFile} changed in the file` : ''].filter(
    (count) => count !== '',
  )
  function setSlot(slot: number, settings: Record<string, unknown>) {
    const next: Record<string, Record<string, unknown>> = { ...value }
    if (changedCount(settings) === 0) delete next[String(slot)]
    else next[String(slot)] = settings
    onChange(next as FilamentSettings)
  }
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <Button type="button" variant="link" size="sm" className="h-auto w-fit px-0 text-xs" data-testid="filament-settings-toggle">
          Filament settings, by key
          {counts.length > 0 && <span className="text-muted-foreground">{` (${counts.join(', ')})`}</span>}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-2 grid gap-2 border-l-2 pl-3" data-testid="filament-settings">
          <p className="text-xs text-muted-foreground">
            Set any filament key for one slot, such as cooling_slowdown_logic. It goes into that slot&apos;s filament
            file and wins over the preset and a filament profile. Only ScadBuddy&apos;s own slicer takes these.
          </p>
          {slots.map((slot) => (
            <div key={slot.slot_id} className="flex items-start gap-2">
              <span className="mt-0.5">
                <Swatch colour={slot.colour} size="sm" />
              </span>
              <SlicerSettingsEditor
                id={`filament-settings-${slot.slot_id}`}
                title={`Slot ${slot.slot_id}${slot.material ? ` (${slot.material})` : ''}`}
                value={value[String(slot.slot_id)] as Record<string, unknown> | undefined}
                baseline={null}
                file={file[String(slot.slot_id)] ?? null}
                disabled={disabled}
                example="cooling_slowdown_logic"
                onChange={(next) => setSlot(slot.slot_id, next)}
              />
            </div>
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}
