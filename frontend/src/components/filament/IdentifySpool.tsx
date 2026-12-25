import { ChevronDownIcon, ListIcon, ScanQrCodeIcon } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { ApiError } from '../../api/client'
import { getSpool, listLocations, listSpools, resolveCode, type LocationNode, type Resolved, type Spool } from '../../api/filament'
import { spoolCode } from '../../lib/homeReturns'
import { codeFromScan } from '../../lib/unknownSpools'
import { matchesSearch, parseSearch, spoolSearchDoc, type PropertyText } from '../../lib/filamentSearch'
import { scanSearchQuery, searchesSpools } from '../../lib/scanSearch'
import { sortByColour } from '../../lib/colourOrder'
import { useSortByColour } from '../../lib/colourSort'
import { useSpoolPickerChoice, type PickerWay } from '../../lib/spoolPickerChoice'
import { nfcSupport } from '../../lib/webNfc'
import { loadKindPropertyTexts } from '../entities/api'
import type { CodeSearch } from './identify/CodeWay'
import { reasonOf } from './identify/reason'
import { NoColour } from './identify/NoColour'
import { gramsOfLabel, productOf, spoolFacts } from './identify/spoolFacts'
import { SpoolPalette } from './identify/SpoolPalette'
import { SpoolScanWay } from './identify/SpoolScanWay'
import { SpoolTiles } from './identify/SpoolTiles'
import { StyleSwitch } from './identify/StyleSwitch'
import { usable } from './identify/usable'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Switch } from '@/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { choicesOf, chosenOf } from '../../lib/filamentPickerFilters'
import { FilterChips } from './FilterChips'
import { RgbaSwatch } from './RgbaSwatch'
import { spoolLook } from './spoolsQuery'

/**
 * #7167, #8758 — the two ways a person names a spool. "Scan a label, barcode or tag"
 * (`SpoolScanWay`) listens on every reader at once: the ScadBuddy app on a paired phone (tap or
 * scan), a typed code, the live camera, an attached photo, and Web NFC where the browser has it.
 * "Pick by hand" lists the spools. No way and no spool is chosen at first: ScadBuddy never
 * assumes which spool it is.
 * `onIdentified` gets each spool the person names, and null as soon as none is named any more
 * (the way changes, the code is edited, a lookup, a photo or a tag read names no spool), so the
 * caller never acts on a spool the person has since replaced. An archived spool is named only
 * with `allowArchived`. `nfc` is the page's `nfcSupport()`: in a frame (`embedded`) there is no
 * Web NFC and no live camera; the phone and an attached photo still read there. A code that names no thing (a maker's barcode) becomes a "Pick by hand"
 * search (#8372).
 *
 * #8699: `pinned` puts the caller's suggestions above the ways (a pick there goes to its `onPick`,
 * and starts the ways afresh; a spool a way names clears that pick), and `narrow` limits the
 * "Pick by hand" list to the spools it keeps. On a narrow screen the suggestions have no height
 * cap of their own, so the dialog and the spools list are the only scroll areas.
 *
 * #8758 layout: one column on a phone. From `lg` up, the suggestions and the ways sit side by
 * side, and the spools list grows with the window's height. A row shows its colour as a 32 px
 * swatch, and in a wide list its product, grams and place in columns.
 */

type Way = 'scan' | 'hand'
type OnIdentified = (spool: Spool | null) => void

/** A suggested spool as a caller has it (the unknown tray's ranked candidates), not a whole `Spool`. */
export interface PinnedSpool {
  id: string
  code: string
  rgba: string | null
  colourName: string | null
  material: string | null
  gramsLeft: number | null
  labelWeightG: number | null
  placeName: string | null
  /** #11792: only the id and the code are known yet; the row says that the rest is loading. */
  loading?: boolean
}

export interface Pinned {
  /** The heading over the suggestions, which also names their radio group. */
  label: string
  spools: readonly PinnedSpool[]
  onPick: (spool: PinnedSpool) => void
  /** #11554: the suggestion that is picked at first, for a caller that filled it in; none when not given. */
  picked?: string | undefined
}

/** What each thing a code names that is no spool is called (`codes/resolve.py` `PREFIXES`). */
const NOT_A_SPOOL: Record<Exclude<Resolved['kind'], 'spool'>, string> = {
  location: 'a place',
  spool_type: 'a spool type',
  item: 'an item',
  item_kind: 'an item kind',
  unit: 'an inventory unit',
}

/** An old spool label's QR text: `scadbuddy:spool:<id>` (`labelPayload`). */
const SPOOL_TEXT = /^scadbuddy:spool:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/** The code a typed or scanned text names: `S-142` from `s142` or a label's URL; any other code (`L-4`) as written. */
function codeOf(text: string): string {
  const last = text.trim().split(/[?#]/)[0]!.split('/').filter(Boolean).pop() ?? ''
  return codeFromScan(text) ?? last.trim().toUpperCase()
}

/**
 * The spool a label's text names, or the sentence that says why it names none. With `search`
 * (#8372), a text that no code resolves and that is not a ScadBuddy code (a barcode) gives its
 * spool search instead.
 */
async function spoolFromText(text: string, { search = false, allowArchived = false }: { search?: boolean; allowArchived?: boolean } = {}): Promise<Spool | string | CodeSearch> {
  const direct = SPOOL_TEXT.exec(text.trim())
  if (direct) {
    try {
      return usable(await getSpool(direct[1]!.toLowerCase()), allowArchived)
    } catch (cause) {
      return cause instanceof ApiError && cause.status === 404 ? 'This label names a spool that is no longer here.' : reasonOf(cause, 'ScadBuddy could not look up the label. Try again.')
    }
  }
  const code = codeOf(text)
  if (!code) return 'Type a spool code, such as S-142.'
  try {
    const resolved = await resolveCode(code)
    // A spool type a code names (by its property value, #8470) is no spool: its spools are a search.
    if (resolved.kind === 'spool_type' && search && searchesSpools(text)) return { search: scanSearchQuery(text) }
    if (resolved.kind !== 'spool') return `${resolved.code} is ${NOT_A_SPOOL[resolved.kind]}, not a spool.`
    if (resolved.archived && !allowArchived) return `${resolved.code} is archived.`
    return usable(await getSpool(resolved.id), allowArchived)
  } catch (cause) {
    const unknown = cause instanceof ApiError && cause.status === 404
    if (unknown && search && searchesSpools(text)) return { search: scanSearchQuery(text) }
    return unknown ? `No spool has the code ${code}.` : reasonOf(cause, 'ScadBuddy could not look up the code. Try again.')
  }
}

export function IdentifySpool({
  onIdentified,
  nfc,
  allowArchived = false,
  pinned,
  narrow,
  initialSearch,
  openOnHand = false,
}: {
  onIdentified: OnIdentified
  nfc?: ReturnType<typeof nfcSupport>
  /**
   * #8699: the caller can restore an archived spool, so each way names one too (`archived_at`
   * set), and "Pick by hand" offers "Show archived". Off by default: a box takes no archived spool.
   */
  allowArchived?: boolean
  /** #8699: suggestions shown first; none picked until a click. */
  pinned?: Pinned
  /**
   * #8699: the spools "Pick by hand" may list; every spool when not given. No caller passes it
   * yet: the first is #8703.
   */
  narrow?: (spool: Spool) => boolean
  /** #8948: the search "Pick by hand" opens with when no code was scanned (a slot's material). */
  initialSearch?: string
  /** #8948: with no remembered way, the picker opens on "Pick by hand". That way is not stored. */
  openOnHand?: boolean
}) {
  // Asked once for the component's life, not on each render (#7168 review 3).
  const [support] = useState(() => nfc ?? nfcSupport())
  const remembered = useSpoolPickerChoice()
  const fromStore = (stored: PickerWay | null): Way | '' =>
    stored === 'scan' ? 'scan' : stored === 'pick' || openOnHand ? 'hand' : ''
  /**
   * #8704: this picker takes the remembered way once, when the read has answered (at mount when
   * it has), and then follows only its own changes. Null: not taken yet.
   */
  const [way, setWay] = useState<Way | '' | null>(() => (remembered.loaded ? fromStore(remembered.way) : null))
  /** A remembered scan way waits for "Start scan": no reader and no camera starts by itself. */
  const [paused, setPaused] = useState(() => remembered.loaded && remembered.way === 'scan')
  if (way === null && remembered.loaded) {
    const taken = fromStore(remembered.way)
    setWay(taken)
    setPaused(taken === 'scan')
  }
  /** #8372: the search a scanned code gave, which "Pick by hand" opens with. */
  const [scanned, setScanned] = useState<string | null>(null)
  const [pinnedPick, setPinnedPick] = useState<string | null>(pinned?.picked ?? null)
  /** #11792: a caller that takes its filled-in suggestion back takes the pick of it back too. */
  const [filledIn, setFilledIn] = useState(pinned?.picked)
  if (filledIn !== pinned?.picked) {
    setFilledIn(pinned?.picked)
    if (pinnedPick === filledIn) setPinnedPick(pinned?.picked ?? null)
  }
  const ids = useId()
  const fromCode = useMemo(() => (text: string) => spoolFromText(text, { allowArchived }) as Promise<Spool | string>, [allowArchived])
  const fromText = useMemo(() => (text: string) => spoolFromText(text, { search: true, allowArchived }), [allowArchived])
  // A spool a way names replaces a pinned pick.
  const named = useCallback(
    (spool: Spool | null) => {
      if (spool) setPinnedPick(null)
      onIdentified(spool)
    },
    [onIdentified],
  )
  const change = (next: Way | '') => {
    setWay(next)
    setPaused(false)
    // The private `hand` way is stored as `pick`. A way change never names a spool.
    remembered.setWay(next === 'scan' ? 'scan' : next === 'hand' ? 'pick' : null)
    setScanned(null)
    // Another way: the spool named the old way is no longer the one.
    onIdentified(null)
  }
  const pickPinned = (spool: PinnedSpool) => {
    setPinnedPick(spool.id)
    // The ways start afresh; the caller's `onPick` replaces what they named.
    setWay('')
    setPaused(false)
    setScanned(null)
    pinned?.onPick(spool)
  }
  const ways = (
    <div className="flex flex-col gap-3">
      <ToggleGroup
        type="single"
        variant="outline"
        aria-label="How do you name the spool?"
        value={way ?? ''}
        onValueChange={(next) => {
          // A press on the remembered scan way starts it.
          if (next === '' && paused) setPaused(false)
          else change(next as Way | '')
        }}
        className="flex-wrap"
      >
        <ToggleGroupItem value="scan">
          <ScanQrCodeIcon /> Scan a label, barcode or tag
        </ToggleGroupItem>
        <ToggleGroupItem value="hand">
          <ListIcon /> Pick by hand
        </ToggleGroupItem>
      </ToggleGroup>
      <div className="flex items-center gap-2">
        <Switch id={`${ids}-remember`} checked={remembered.remember} onCheckedChange={remembered.setRemember} />
        <Label htmlFor={`${ids}-remember`} className="text-xs font-normal text-muted-foreground">
          Remember my picker choice
        </Label>
      </div>
      {way === 'scan' && paused && (
        <Button type="button" size="sm" variant="outline" className="self-start" onClick={() => setPaused(false)}>
          Start scan
        </Button>
      )}
      {way === 'scan' && !paused && (
        <SpoolScanWay
          onIdentified={named}
          onPickByHand={() => change('hand')}
          onSearch={(search) => {
            setWay('hand')
            setScanned(search)
          }}
          allowArchived={allowArchived}
          nfc={support}
          fromText={fromText}
          fromCode={fromCode}
        />
      )}
      {way === 'hand' && <HandWay onIdentified={named} initialSearch={scanned ?? initialSearch ?? ''} fromScan={scanned !== null} allowArchived={allowArchived} narrow={narrow} />}
    </div>
  )
  if (!pinned || pinned.spools.length === 0) return ways
  return (
    <div data-layout="two-column" className="flex flex-col gap-5 lg:grid lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:items-start lg:gap-6">
      <section aria-labelledby={`${ids}-pinned`} className="flex flex-col gap-1.5">
        <h3 id={`${ids}-pinned`} className="text-sm font-medium">
          {pinned.label}
        </h3>
        <RadioGroup
          aria-labelledby={`${ids}-pinned`}
          value={pinnedPick ?? ''}
          onValueChange={(next) => {
            const spool = pinned.spools.find((one) => one.id === next)
            if (spool) pickPinned(spool)
          }}
          className="gap-0.5 sm:max-h-56 sm:overflow-y-auto lg:max-h-[min(60dvh,40rem)]"
        >
          {pinned.spools.map((one) => (
            <div key={one.id} className="flex items-center gap-2.5 rounded-md px-2 py-1.5 has-[[data-state=checked]]:bg-muted">
              <RadioGroupItem value={one.id} id={`${ids}-${one.id}`} />
              <Label htmlFor={`${ids}-${one.id}`} className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 font-normal">
                {one.rgba ? <RgbaSwatch rgba={one.rgba} size="row" gramsLeft={one.gramsLeft} labelWeight={one.labelWeightG} /> : <NoColour />}
                <span className="flex min-w-0 flex-col leading-tight">
                  <span className="flex flex-wrap items-baseline gap-x-1.5">
                    <span className="font-medium tabular-nums">{one.code}</span>{' '}
                    {(one.colourName || one.material) && <span>{[one.colourName, one.material].filter(Boolean).join(' ')}</span>}
                  </span>{' '}
                  <span className="text-xs text-muted-foreground">
                    {one.loading ? 'Loading…' : `${gramsOfLabel(one.gramsLeft, one.labelWeightG)}, ${one.placeName ?? 'No place yet'}`}
                  </span>
                </span>
              </Label>
            </div>
          ))}
        </RadioGroup>
      </section>
      <section aria-labelledby={`${ids}-other`} className="flex flex-col gap-1.5">
        <h3 id={`${ids}-other`} className="text-sm font-medium">
          Another spool
        </h3>
        {ways}
      </section>
    </div>
  )
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-[13px] text-muted-foreground">{children}</p>
}

/** Where a spool is, for the "Where" filter: in a printer's tray, on another place, or in no place. */
type Where = 'tray' | 'shelf' | 'none'
const WHERE_CHOICES: readonly (readonly [Where, string])[] = [
  ['tray', 'In a tray'],
  ['shelf', 'On a shelf'],
  ['none', 'No place'],
]

/** Each place's id and whether it is a printer's tray, from the locations tree. */
function trayPlaces(nodes: readonly LocationNode[], into = new Map<string, boolean>()): Map<string, boolean> {
  for (const node of nodes) {
    into.set(node.id, node.printer_id != null && node.tray_id != null)
    trayPlaces(node.children ?? [], into)
  }
  return into
}

const whereIn = (spool: Spool, trays: ReadonlyMap<string, boolean> | null): Where => (!spool.location_id ? 'none' : trays?.get(spool.location_id) ? 'tray' : 'shelf')

function searchText(spool: Spool): string {
  return [spoolCode(spool), `#${spool.number}`, spool.names?.material, spool.names?.subtype, spool.names?.brand, spool.effective?.colour_name ?? spool.colour_name, spool.names?.location]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

/**
 * Every spool that `narrow` keeps (the archived ones too, with `allowArchived` and "Show archived" on). Each word of
 * the box matches its code, colour, material, subtype, brand or place, or the filament search over
 * its and its type's property values (#8372); the Material, Brand and Where filters narrow the list
 * (#8699); none picked until a click. `fromScan` (a scanned code's search in `initialSearch`): once
 * the spools and both property reads have settled, one shown spool is named. That decision is made
 * once, and never after an edit of the box or a filter. A task's scan field opens it too, for a
 * read with no match (#8787, `flows/widgets/ScanField.tsx`).
 *
 * With `multiple` (#8756) each row is a checkbox and `selected` holds the ticked ids. A row past
 * `max` is off unless ticked. The list calls `multiple.onChange`, never `onIdentified`, and
 * names no spool by itself after a scan. Then `onIdentified` is not needed.
 *
 * #8704: the switch in the header draws the same spools as a List, Tiles (`identify/SpoolTiles`)
 * or a Palette (`identify/SpoolPalette`, which puts the focus in the search box). The style is the
 * remembered `spool_picker` choice (`useSpoolPickerChoice`), shared by every picker on the page.
 * A tick list offers List and Tiles, and shows a remembered Palette as the List.
 *
 * `archivedAtStart` turns "Show archived" on when the list opens (with `allowArchived`).
 */
export function HandWay({
  onIdentified,
  initialSearch = '',
  fromScan = false,
  allowArchived = false,
  archivedAtStart = false,
  narrow,
  multiple,
}: {
  initialSearch?: string
  fromScan?: boolean
  allowArchived?: boolean
  archivedAtStart?: boolean
  narrow?: (spool: Spool) => boolean
} & (
  | { onIdentified: OnIdentified; multiple?: undefined }
  | { onIdentified?: OnIdentified; multiple: { selected: readonly string[]; max: number; onChange: (next: string[]) => void } }
)) {
  const ticks = multiple !== undefined
  const [showArchived, setShowArchived] = useState(allowArchived && archivedAtStart)
  const [loaded, setSpools] = useState<Spool[] | null>(null)
  /** The spools the list may show: the caller's `narrow` of what was read. */
  const spools = useMemo(() => (loaded && narrow ? loaded.filter(narrow) : loaded), [loaded, narrow])
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState(initialSearch)
  const [material, setMaterial] = useState<string | null>(null)
  const [brand, setBrand] = useState<string | null>(null)
  const [where, setWhere] = useState<string | null>(null)
  const [picked, setPicked] = useState<string | null>(null)
  /** Whether the picked spool's details show; it stays as set when another spool is picked. */
  const [open, setOpen] = useState(false)
  const [properties, setProperties] = useState<ReadonlyMap<string, PropertyText[]> | null>(null)
  const [typeProperties, setTypeProperties] = useState<ReadonlyMap<string, PropertyText[]> | null>(null)
  /** Each place id: true for a printer's tray. Null until read, or when the read failed (no Where filter then). */
  const [trays, setTrays] = useState<ReadonlyMap<string, boolean> | null>(null)
  /** Whether the scan's one decision is made (or there is none to make). A ref, so StrictMode's second effect run does not make it again. */
  const decided = useRef(!fromScan)
  const ids = useId()
  const { style, setStyle } = useSpoolPickerChoice()
  const shown = ticks && style === 'palette' ? 'list' : style
  const root = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLInputElement>(null)
  /** What had the focus when the list opened: the "Pick by hand" button, or a dialog's trigger. */
  const [focusAtOpen] = useState(() => document.activeElement)

  // The Palette puts the focus in the search box when it opens, also when a late read gives a
  // remembered Palette. It moves the focus only if the person has not moved it since the list
  // opened: the focus is still where it was then, on the body, or in the list. So a late read
  // never takes it from another field, or from where a dialog's own autofocus put it.
  useEffect(() => {
    if (shown !== 'palette') return
    const now = document.activeElement
    if (!now || now === document.body || now === focusAtOpen || root.current?.contains(now)) box.current?.focus()
  }, [shown, focusAtOpen])

  useEffect(() => {
    let alive = true
    listSpools({ includeArchived: showArchived }).then(
      (rows) => {
        if (!alive) return
        setError(null)
        setSpools(rows)
      },
      (cause: unknown) => {
        if (alive) setError(`The spools could not be loaded: ${reasonOf(cause, 'try again')}.`)
      },
    )
    return () => {
      alive = false
    }
  }, [showArchived])

  useEffect(() => {
    let alive = true
    // A failed read gives an empty map, so it settles too.
    void loadKindPropertyTexts('spool').then((found) => {
      if (alive) setProperties(found)
    })
    void loadKindPropertyTexts('spool_type').then((found) => {
      if (alive) setTypeProperties(found)
    })
    listLocations().then(
      (nodes) => {
        if (alive) setTrays(trayPlaces(nodes))
      },
      () => {},
    )
    return () => {
      alive = false
    }
  }, [])

  const docs = useMemo(
    () =>
      new Map(
        (spools ?? []).map((spool) => [
          spool.id,
          spoolSearchDoc(spool, { properties: properties?.get(spool.id), typeProperties: spool.type_id ? typeProperties?.get(spool.type_id) : undefined }),
        ]),
      ),
    [spools, properties, typeProperties],
  )

  const materials = choicesOf((spools ?? []).map((spool) => spool.names?.material))
  const brands = choicesOf((spools ?? []).map((spool) => spool.names?.brand))
  const materialNow = chosenOf(material, materials)
  const brandNow = chosenOf(brand, brands)
  const whereNow = trays === null ? null : where

  /** #11628: by colour, or in the order the spools came in (by number). */
  const [byColour, setByColour] = useSortByColour('picker')
  const found = useMemo(() => {
    const words = search
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .map((word) => ({ word, tokens: parseSearch(word) }))
    const kept = (spools ?? []).filter((spool) => {
      if (materialNow !== null && spool.names?.material !== materialNow) return false
      if (brandNow !== null && spool.names?.brand !== brandNow) return false
      if (whereNow !== null && whereIn(spool, trays) !== whereNow) return false
      const text = searchText(spool)
      const doc = docs.get(spool.id)!
      // Each word matches by one rule or the other, so `S-2 gtin:…` finds S-2.
      return words.every(({ word, tokens }) => text.includes(word) || matchesSearch(doc, tokens))
    })
    return byColour ? sortByColour(kept, spoolLook) : kept
  }, [spools, search, docs, materialNow, brandNow, whereNow, trays, byColour])

  // A pick that the list read again does not hold (an archived spool, once "Show archived" is
  // off) is cleared. A spool restored since then is in the new list, so its pick stays.
  useEffect(() => {
    if (ticks || picked === null || spools === null || spools.some((one) => one.id === picked)) return
    setPicked(null)
    onIdentified?.(null)
  }, [spools, picked, onIdentified, ticks])

  const settled = (spools !== null || error !== null) && properties !== null && typeProperties !== null
  const looking = fromScan && !settled
  useEffect(() => {
    if (decided.current || !settled) return
    decided.current = true
    if (ticks) return
    const only = found.length === 1 ? found[0]! : null
    if (!only) return
    setPicked(only.id)
    onIdentified?.(only)
  }, [settled, found, onIdentified, ticks])

  /** After an edit of the box or a filter, the scan names no spool by itself. */
  const edited = () => {
    decided.current = true
  }

  const filtered = search.trim() !== '' || materialNow !== null || brandNow !== null || whereNow !== null
  const pickedSpool = picked === null ? null : (spools?.find((one) => one.id === picked) ?? null)
  /** A single pick, in every style: it selects the spool and names it. */
  const pick = (next: string) => {
    const spool = spools?.find((one) => one.id === next)
    if (!spool) return
    setPicked(spool.id)
    onIdentified?.(spool)
  }

  return (
    <div ref={root} className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Label htmlFor={`${ids}-search`} className="sr-only">
          Find a spool
        </Label>
        <Input
          ref={box}
          id={`${ids}-search`}
          type="search"
          placeholder="Code, colour, material, brand or place"
          className="min-w-0 flex-1"
          value={search}
          onChange={(event) => {
            edited()
            setSearch(event.target.value)
          }}
        />
        <StyleSwitch value={shown} onChange={setStyle} multiple={ticks} />
      </div>
      <div className="flex flex-col gap-1.5 text-xs">
        {materials.length > 1 && <FilterRow label="Material" choices={materials} value={materialNow} onChange={(next) => (edited(), setMaterial(next))} />}
        {brands.length > 1 && <FilterRow label="Brand" choices={brands} value={brandNow} onChange={(next) => (edited(), setBrand(next))} />}
        {trays !== null && <FilterRow label="Where" choices={WHERE_CHOICES} value={whereNow} onChange={(next) => (edited(), setWhere(next))} />}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
          <div className="flex items-center gap-2">
            <Switch id={`${ids}-by-colour`} checked={byColour} onCheckedChange={setByColour} />
            <Label htmlFor={`${ids}-by-colour`} className="text-xs font-normal">
              Sort by colour
            </Label>
          </div>
          {allowArchived && (
            <div className="flex items-center gap-2">
              <Switch
                id={`${ids}-archived`}
                checked={showArchived}
                onCheckedChange={(next) => {
                  edited()
                  setShowArchived(next)
                }}
              />
              <Label htmlFor={`${ids}-archived`} className="text-xs font-normal">
                Show archived
              </Label>
            </div>
          )}
        </div>
      </div>
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
      {looking && <Note>Looking for “{search}”…</Note>}
      {spools === null && !error && !looking && <Note>Loading the spools…</Note>}
      {spools !== null && !looking && found.length === 0 && <Note>No spool matches. Check the code on its label.</Note>}
      {/* Mounted always, so each new count is announced in place, not as a new region. */}
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
        {spools !== null && !looking && filtered && found.length > 0 ? `${found.length} of ${spools.length} spools match.` : ''}
      </p>
      {shown === 'tiles' ? (
        <SpoolTiles spools={looking ? [] : found} ids={ids} picked={picked} onPick={pick} multiple={multiple} />
      ) : shown === 'palette' ? (
        <SpoolPalette spools={looking ? [] : found} ids={ids} picked={picked} onPick={pick} />
      ) : multiple ? (
        <div role="group" aria-label="Spools" data-style="list" className={`grid ${LIST_CLASS}`}>
          {!looking &&
            found.map((spool) => {
              const on = multiple.selected.includes(spool.id)
              const id = `${ids}-${spool.id}`
              const next = on ? multiple.selected.filter((one) => one !== spool.id) : [...multiple.selected, spool.id]
              return (
                <SpoolRow
                  key={spool.id}
                  spool={spool}
                  id={id}
                  control={<Checkbox id={id} checked={on} disabled={!on && multiple.selected.length >= multiple.max} onCheckedChange={() => multiple.onChange(next)} />}
                />
              )
            })}
        </div>
      ) : (
      <RadioGroup aria-label="Spools" data-style="list" value={picked ?? ''} onValueChange={pick} className={LIST_CLASS}>
        {!looking &&
          found.map((spool) => {
            const id = `${ids}-${spool.id}`
            return <SpoolRow key={spool.id} spool={spool} id={id} control={<RadioGroupItem value={spool.id} id={id} />} />
          })}
      </RadioGroup>
      )}
      {pickedSpool && <SpoolDetails spool={pickedSpool} id={`${ids}-details`} open={open} onToggle={() => setOpen(!open)} />}
    </div>
  )
}

function FilterRow<V extends string>({
  label,
  choices,
  value,
  onChange,
}: {
  label: string
  choices: readonly (V | readonly [V, string])[]
  value: string | null
  onChange: (next: V | null) => void
}) {
  return (
    <div className="flex items-baseline gap-2">
      <span aria-hidden="true" className="w-16 shrink-0 text-muted-foreground">
        {label}
      </span>
      <FilterChips label={label} choices={choices} value={value} onChange={(next) => onChange(next as V | null)} />
    </div>
  )
}

const LIST_CLASS = '@container max-h-72 gap-0.5 overflow-y-auto rounded-lg border p-1 sm:max-h-[min(55dvh,36rem)]'

/**
 * One spool of the list: its control (a radio, or a checkbox in a multi list), its colour and its label. A radio list is one tab stop.
 * In a tick list, each box is its own tab stop. In a list at least 32rem wide (`@lg`) the product, the grams and the
 * place stand in columns; in a narrower one they share a second line.
 */
function SpoolRow({ spool, id, control }: { spool: Spool; id: string; control: ReactNode }) {
  const { code, rgba, label, name, shownProduct, place, grams } = spoolFacts(spool)
  return (
    <div className="flex items-center gap-2.5 rounded-md px-2 py-1.5 has-[[data-state=checked]]:bg-muted">
      {control}
      <Label
        htmlFor={id}
        data-row="spool"
        className="grid min-w-0 flex-1 cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 font-normal @lg:grid-cols-[auto_minmax(0,1.3fr)_minmax(0,1.2fr)_minmax(0,0.9fr)_minmax(0,1fr)]"
      >
        {rgba ? <RgbaSwatch rgba={rgba} size="row" gramsLeft={spool.grams_left} labelWeight={label} /> : <NoColour />}
        {/* One set of texts: `@lg:contents` lifts the second line's parts into the row's columns. */}
        <span className="flex min-w-0 flex-col leading-tight @lg:contents">
          <span className="flex flex-wrap items-baseline gap-x-1.5">
            <span className="font-medium tabular-nums">{code}</span> <span>{name}</span>
            {spool.archived_at && (
              <>
                {' '}
                <span className="rounded-sm border px-1 text-[11px] text-muted-foreground">Archived</span>
              </>
            )}
          </span>
          <span className="text-xs text-muted-foreground @lg:contents">
            <span className="@lg:truncate">{shownProduct}</span>
            {shownProduct && <span className="@lg:hidden">, </span>}
            <span className="tabular-nums @lg:text-foreground">{grams}</span>
            <span className="@lg:hidden">, </span>
            <span className="@lg:truncate">{place}</span>
          </span>
        </span>
      </Label>
    </div>
  )
}

/** The picked spool's details, under the list: one disclosure, outside the radio group. */
function SpoolDetails({ spool, id, open, onToggle }: { spool: Spool; id: string; open: boolean; onToggle: () => void }) {
  const product = productOf(spool)
  const rgba = spool.effective?.rgba ?? spool.rgba
  return (
    <div className="flex flex-col gap-1">
      <Button type="button" variant="ghost" size="sm" className="self-start px-1.5" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <ChevronDownIcon aria-hidden="true" className={open ? 'rotate-180 transition-transform' : 'transition-transform'} />
        Details of {spoolCode(spool)}
      </Button>
      {open && (
        <div className="flex items-start gap-3 px-2">
          {rgba && <RgbaSwatch rgba={rgba} size="lg" gramsLeft={spool.grams_left} labelWeight={spool.effective?.label_weight_g ?? spool.label_weight_g} />}
          <dl id={id} className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
            <dt className="text-muted-foreground">Type</dt>
            <dd>{spool.type_id ? product || 'Linked, no name' : 'No type yet'}</dd>
            <dt className="text-muted-foreground">Place</dt>
            <dd>{spool.names?.location ?? 'No place yet'}</dd>
            <dt className="text-muted-foreground">Last use</dt>
            <dd>{spool.last_used_at ? new Date(spool.last_used_at).toLocaleDateString() : 'Not used yet'}</dd>
            {spool.archived_at && (
              <>
                <dt className="text-muted-foreground">Archived</dt>
                <dd>{new Date(spool.archived_at).toLocaleDateString()}</dd>
              </>
            )}
            {spool.note && (
              <>
                <dt className="text-muted-foreground">Note</dt>
                <dd className="whitespace-pre-line">{spool.note}</dd>
              </>
            )}
          </dl>
        </div>
      )}
    </div>
  )
}
