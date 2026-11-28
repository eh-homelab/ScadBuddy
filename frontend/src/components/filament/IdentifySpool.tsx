import { ChevronDownIcon, ListIcon, NfcIcon, QrCodeIcon } from 'lucide-react'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { ApiError } from '../../api/client'
import { getSpool, listLocations, listSpools, postTagRead, resolveCode, type LocationNode, type NdefRecord, type Spool, type TagReadResult } from '../../api/filament'
import { spoolCode } from '../../lib/homeReturns'
import { codeFromScan } from '../../lib/unknownSpools'
import { matchesSearch, parseSearch, spoolSearchDoc, type PropertyText } from '../../lib/filamentSearch'
import { scanSearchQuery, searchesSpools } from '../../lib/scanSearch'
import { takeMifare } from '../../lib/nativeMifare'
import { nfcSupport, type Reading } from '../../lib/webNfc'
import { loadKindPropertyTexts } from '../entities/api'
import { DefinedFields } from '../entities/DefinedFields'
import { SPOOL_FORMATS } from './identify/camera'
import { CodeWay, Said, type CodeCopy, type CodeSearch } from './identify/CodeWay'
import { reasonOf } from './identify/reason'
import { useTagReads } from './identify/useTagReads'
import { useSpoolFromTag } from './scan/useSpoolFromTag'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Switch } from '@/components/ui/switch'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { choicesOf, chosenOf } from '../../lib/filamentPickerFilters'
import { FilterChips } from './FilterChips'
import { RgbaSwatch } from './RgbaSwatch'

/**
 * #7167 — the three ways a person names a spool: an RFID tag held to the phone (only where Web
 * NFC is there), a code from a ScadBuddy label (typed, or read by the camera), or a pick from the
 * list. No way and no spool is chosen at first: ScadBuddy never assumes which spool it is.
 * `onIdentified` gets each spool the person names, and null as soon as none is named any more
 * (the way changes, the code is edited, a lookup, a photo or a tag read names no spool), so the
 * caller never acts on a spool the person has since replaced. An archived spool is named only
 * with `allowArchived`. `nfc` is the page's `nfcSupport()`: in a frame (`embedded`) there is no
 * tag way and no camera. A code that names no thing (a maker's barcode) becomes a "Pick by hand"
 * search (#8372).
 *
 * #8699: `pinned` puts the caller's suggestions above the ways (a pick there goes to its `onPick`,
 * and starts the ways afresh; a spool a way names clears that pick), and `narrow` limits the
 * "Pick by hand" list to the spools it keeps. On a narrow screen the suggestions have no height
 * cap of their own, so the dialog and the spools list are the only scroll areas.
 */

type Way = 'tag' | 'code' | 'hand'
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
}

export interface Pinned {
  /** The heading over the suggestions, which also names their radio group. */
  label: string
  spools: readonly PinnedSpool[]
  onPick: (spool: PinnedSpool) => void
}

/** The spool, or why it cannot be the one: an archived spool is in no box. */
const usable = (spool: Spool, allowArchived = false): Spool | string => (spool.archived_at && !allowArchived ? `${spoolCode(spool)} is archived.` : spool)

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
    if (resolved.kind !== 'spool') return `${resolved.code} is a place, not a spool.`
    if (resolved.archived && !allowArchived) return `${resolved.code} is archived.`
    return usable(await getSpool(resolved.id), allowArchived)
  } catch (cause) {
    const unknown = cause instanceof ApiError && cause.status === 404
    if (unknown && search && searchesSpools(text)) return { search: scanSearchQuery(text) }
    return unknown ? `No spool has the code ${code}.` : reasonOf(cause, 'ScadBuddy could not look up the code. Try again.')
  }
}

const SPOOL_COPY: CodeCopy = { label: 'Spool code', placeholder: 'S-142', noLabel: 'No spool label was found in the photo. Take it again, or type the code.' }

export function IdentifySpool({
  onIdentified,
  nfc,
  allowArchived = false,
  pinned,
  narrow,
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
}) {
  // Asked once for the component's life, not on each render (#7168 review 3).
  const [support] = useState(() => nfc ?? nfcSupport())
  const [way, setWay] = useState<Way | ''>('')
  /** #8372: the search a scanned code gave, which "Pick by hand" opens with. */
  const [scanned, setScanned] = useState<string | null>(null)
  const [pinnedPick, setPinnedPick] = useState<string | null>(null)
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
    setScanned(null)
    // Another way: the spool named the old way is no longer the one.
    onIdentified(null)
  }
  const pickPinned = (spool: PinnedSpool) => {
    setPinnedPick(spool.id)
    // The ways start afresh; the caller's `onPick` replaces what they named.
    setWay('')
    setScanned(null)
    pinned?.onPick(spool)
  }
  const ways = (
    <div className="flex flex-col gap-3">
      <ToggleGroup
        type="single"
        variant="outline"
        aria-label="How do you name the spool?"
        value={way}
        onValueChange={(next) => change(next as Way | '')}
        className="flex-wrap"
      >
        {support === 'ok' && (
          <ToggleGroupItem value="tag">
            <NfcIcon /> Scan tag
          </ToggleGroupItem>
        )}
        <ToggleGroupItem value="code">
          <QrCodeIcon /> QR code
        </ToggleGroupItem>
        <ToggleGroupItem value="hand">
          <ListIcon /> Pick by hand
        </ToggleGroupItem>
      </ToggleGroup>
      {way === 'tag' && <TagWay onIdentified={named} onPickByHand={() => change('hand')} allowArchived={allowArchived} />}
      {way === 'code' && (
        <CodeWay
          kind="spool"
          copy={SPOOL_COPY}
          fromText={fromText}
          fromCode={fromCode}
          onIdentified={named}
          onSearch={(search) => {
            setWay('hand')
            setScanned(search)
          }}
          camera={support !== 'embedded'}
          formats={SPOOL_FORMATS}
        />
      )}
      {way === 'hand' && <HandWay onIdentified={named} initialSearch={scanned ?? ''} fromScan={scanned !== null} allowArchived={allowArchived} narrow={narrow} />}
    </div>
  )
  if (!pinned || pinned.spools.length === 0) return ways
  return (
    <div className="flex flex-col gap-5">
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
          className="gap-0.5 sm:max-h-44 sm:overflow-y-auto"
        >
          {pinned.spools.map((one) => (
            <div key={one.id} className="flex items-center gap-2 rounded-md px-2 py-1 has-[[data-state=checked]]:bg-muted">
              <RadioGroupItem value={one.id} id={`${ids}-${one.id}`} />
              <Label htmlFor={`${ids}-${one.id}`} className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-2 gap-y-0 font-normal">
                {one.rgba && <RgbaSwatch rgba={one.rgba} size="sm" gramsLeft={one.gramsLeft} labelWeight={one.labelWeightG} />}
                <span className="font-medium tabular-nums">{one.code}</span>{' '}
                {(one.colourName || one.material) && <span>{[one.colourName, one.material].filter(Boolean).join(' ')}</span>}{' '}
                <span className="text-muted-foreground">{gramsOfLabel(one.gramsLeft, one.labelWeightG)},</span>{' '}
                <span className="text-muted-foreground">{one.placeName ?? 'No place yet'}</span>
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

/** A 4-byte UID with no NDEF records, as a Bambu tag's side gives: a browser reads no more of it (Web NFC is NDEF only). */
const bambuSide = (uid: string, records: NdefRecord[]) => records.length === 0 && uid.replace(/[^0-9a-f]/gi, '').length === 8

/**
 * One tap's read. In the ScadBuddy app a Bambu tag's MIFARE blocks come with the tap, and core
 * finds the spool by its tray UUID, so either side names it (#8148). A server that does not
 * decode them (503 `mifare_needs_core`, 422 `mifare_unreadable` or `mifare_invalid`, refused
 * before anything is recorded) gets the plain read, as the scan page does it. `blocks` says
 * whether the answer came from the blocks.
 */
async function postTap(uid: string, records: NdefRecord[]): Promise<{ result: TagReadResult; blocks: boolean }> {
  const plain = { uid: uid || null, tag_type: null, records }
  const mifare = takeMifare(uid)
  if (!mifare) return { result: await postTagRead(plain), blocks: false }
  try {
    return { result: await postTagRead({ ...mifare, records: [] }), blocks: true }
  } catch (cause) {
    const undecoded = cause instanceof ApiError && ((cause.status === 422 && (cause.problem.code === 'mifare_unreadable' || cause.problem.code === 'mifare_invalid')) || (cause.status === 503 && cause.problem.code === 'mifare_needs_core'))
    if (!undecoded) throw cause
    return { result: await postTagRead(plain), blocks: false }
  }
}

/** One tap's answer: the spool or the sentence why none (`found`, null when the read names nothing), and the read. */
interface TapAnswer {
  reading: Reading
  result: TagReadResult
  blocks: boolean
  found: Spool | string | null
}

async function readTap(reading: Reading, allowArchived: boolean): Promise<TapAnswer> {
  const { result, blocks } = await postTap(reading.uid, reading.records)
  const found =
    result.next === 'open_spool' && result.spool
      ? usable(result.spool, allowArchived)
      : result.next === 'open_code' && result.resolved
        ? ((await spoolFromText(result.resolved.code, { allowArchived })) as Spool | string)
        : null
  return { reading, result, blocks, found }
}

/** Web NFC: each tap posts the read to `POST /filament/tags/reads`; the newest tap's answer names the spool. */
function TagWay({ onIdentified, onPickByHand, allowArchived }: { onIdentified: OnIdentified; onPickByHand: () => void; allowArchived: boolean }) {
  const [unknown, setUnknown] = useState<{ key: number; uid: string; records: NdefRecord[]; result: TagReadResult } | null>(null)
  const [unseenSide, setUnseenSide] = useState(false)
  const unknowns = useRef(0)
  const { error, setError } = useTagReads({
    read: (reading) => readTap(reading, allowArchived),
    onTap: () => {
      setUnknown(null)
      setUnseenSide(false)
      // A new read: until it names a spool, none is named.
      onIdentified(null)
    },
    onAnswer: ({ reading, result, blocks, found }) => {
      if (found !== null) return typeof found === 'string' ? setError(found) : onIdentified(found)
      // A 4-byte UID with no records, read without the app: no spool holds it, and making one could duplicate a spool.
      if (result.next === 'bind_or_create' && !blocks && bambuSide(reading.uid, reading.records)) return setUnseenSide(true)
      if (result.next === 'bind_or_create') return setUnknown({ key: (unknowns.current += 1), uid: reading.uid, records: reading.records, result })
      setError('This tag has no serial number. Pick the spool by hand.')
    },
  })

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-dashed px-3 py-2.5">
      <p className="flex items-center gap-2 text-[13px]">
        <NfcIcon aria-hidden="true" className="size-4 text-primary motion-safe:animate-pulse" />
        Hold the spool's tag to the phone.
      </p>
      {unseenSide && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Said>This side of the Bambu tag is on no spool yet. Tap the other side, use the QR code, or pick the spool by hand.</Said>
          <Button type="button" size="sm" variant="link" className="h-auto px-0" onClick={onPickByHand}>
            Pick it by hand
          </Button>
        </div>
      )}
      {unknown && (
        <UnknownTag
          key={unknown.key}
          uid={unknown.uid}
          records={unknown.records}
          result={unknown.result}
          onMade={(spool) => {
            setUnknown(null)
            onIdentified(spool)
          }}
          onPickByHand={onPickByHand}
        />
      )}
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
    </div>
  )
}

/**
 * A tag no spool holds: make a spool from its draft (with the spool's required properties) and
 * bind the tag, as the scan page does (`useSpoolFromTag`). A failed bind keeps the made spool,
 * and "Bind to spool #N" binds that one: a retry makes no second spool.
 */
function UnknownTag({ uid, records, result, onMade, onPickByHand }: { uid: string; records: NdefRecord[]; result: TagReadResult; onMade: (spool: Spool) => void; onPickByHand: () => void }) {
  const { schema, defined, setDefined, fieldErrors, made, busy, error, create } = useSpoolFromTag(uid, records, result.draft)
  /** Whether the card is still on the page: a spool made after the person moved on (another way, a suggestion) names nothing. */
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  async function make() {
    const bound = await create()
    if (bound?.spool && mounted.current) onMade(bound.spool)
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="text-[13px] font-medium">This tag is not on a spool yet.</p>
      {!made && result.draft && <DefinedFields schema={schema} values={defined} onChange={setDefined} errors={fieldErrors} />}
      <div className="flex flex-wrap items-center gap-2">
        {(made || result.draft) && (
          <Button type="button" size="sm" disabled={busy} onClick={() => void make()}>
            {made ? `Bind to spool #${made.number}` : 'Make a spool from this tag'}
          </Button>
        )}
        <Button type="button" size="sm" variant="link" className="px-0" onClick={onPickByHand}>
          Pick it by hand
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
    </div>
  )
}

/** "640 of 1000 g left", or less when a weight is not known. */
function gramsOfLabel(grams: number | null | undefined, label: number | null | undefined): string {
  if (grams == null) return 'grams not known'
  const left = Number(grams.toFixed(1))
  return label != null ? `${left} of ${Number(label.toFixed(1))} g left` : `${left} g left`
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

const productOf = (spool: Spool) => [spool.names?.brand, spool.names?.material, spool.names?.subtype].filter(Boolean).join(' ')

/**
 * Every spool that `narrow` keeps (the archived ones too, with `allowArchived` and "Show archived" on). Each word of
 * the box matches its code, colour, material, subtype, brand or place, or the filament search over
 * its and its type's property values (#8372); the Material, Brand and Where filters narrow the list
 * (#8699); none picked until a click. `fromScan` (a scanned code's search in `initialSearch`): once
 * the spools and both property reads have settled, one shown spool is named. That decision is made
 * once, and never after an edit of the box or a filter.
 */
function HandWay({
  onIdentified,
  initialSearch = '',
  fromScan = false,
  allowArchived = false,
  narrow,
}: {
  onIdentified: OnIdentified
  initialSearch?: string
  fromScan?: boolean
  allowArchived?: boolean
  narrow?: (spool: Spool) => boolean
}) {
  const [showArchived, setShowArchived] = useState(false)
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

  const found = useMemo(() => {
    const words = search
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
      .map((word) => ({ word, tokens: parseSearch(word) }))
    return (spools ?? []).filter((spool) => {
      if (materialNow !== null && spool.names?.material !== materialNow) return false
      if (brandNow !== null && spool.names?.brand !== brandNow) return false
      if (whereNow !== null && whereIn(spool, trays) !== whereNow) return false
      const text = searchText(spool)
      const doc = docs.get(spool.id)!
      // Each word matches by one rule or the other, so `S-2 gtin:…` finds S-2.
      return words.every(({ word, tokens }) => text.includes(word) || matchesSearch(doc, tokens))
    })
  }, [spools, search, docs, materialNow, brandNow, whereNow, trays])

  // A pick that the list read again does not hold (an archived spool, once "Show archived" is
  // off) is cleared. A spool restored since then is in the new list, so its pick stays.
  useEffect(() => {
    if (picked === null || spools === null || spools.some((one) => one.id === picked)) return
    setPicked(null)
    onIdentified(null)
  }, [spools, picked, onIdentified])

  const settled = (spools !== null || error !== null) && properties !== null && typeProperties !== null
  const looking = fromScan && !settled
  useEffect(() => {
    if (decided.current || !settled) return
    decided.current = true
    const only = found.length === 1 ? found[0]! : null
    if (!only) return
    setPicked(only.id)
    onIdentified(only)
  }, [settled, found, onIdentified])

  /** After an edit of the box or a filter, the scan names no spool by itself. */
  const edited = () => {
    decided.current = true
  }

  const filtered = search.trim() !== '' || materialNow !== null || brandNow !== null || whereNow !== null
  const pickedSpool = picked === null ? null : (spools?.find((one) => one.id === picked) ?? null)

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={`${ids}-search`} className="sr-only">
        Find a spool
      </Label>
      <Input
        id={`${ids}-search`}
        type="search"
        placeholder="Code, colour, material, brand or place"
        value={search}
        onChange={(event) => {
          edited()
          setSearch(event.target.value)
        }}
      />
      {(materials.length > 1 || brands.length > 1 || trays !== null || allowArchived) && (
        <div className="flex flex-col gap-1.5 text-xs">
          {materials.length > 1 && <FilterRow label="Material" choices={materials} value={materialNow} onChange={(next) => (edited(), setMaterial(next))} />}
          {brands.length > 1 && <FilterRow label="Brand" choices={brands} value={brandNow} onChange={(next) => (edited(), setBrand(next))} />}
          {trays !== null && <FilterRow label="Where" choices={WHERE_CHOICES} value={whereNow} onChange={(next) => (edited(), setWhere(next))} />}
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
      )}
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
      <RadioGroup
        aria-label="Spools"
        value={picked ?? ''}
        onValueChange={(next) => {
          const spool = spools?.find((one) => one.id === next)
          if (!spool) return
          setPicked(spool.id)
          onIdentified(spool)
        }}
        className="max-h-64 gap-0.5 overflow-y-auto rounded-lg border p-1"
      >
        {!looking &&
          found.map((spool) => <SpoolRow key={spool.id} spool={spool} id={`${ids}-${spool.id}`} />)}
      </RadioGroup>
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

/** One spool of the list: the radio and its label. Only radios are in the group, so the list is one tab stop. */
function SpoolRow({ spool, id }: { spool: Spool; id: string }) {
  const rgba = spool.effective?.rgba ?? spool.rgba
  const label = spool.effective?.label_weight_g ?? spool.label_weight_g
  const product = productOf(spool)
  const colour = spool.effective?.colour_name ?? spool.colour_name
  return (
    <div className="flex items-center gap-2 rounded-md px-2 py-1.5 has-[[data-state=checked]]:bg-muted">
      <RadioGroupItem value={spool.id} id={id} />
      <Label htmlFor={id} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 font-normal">
        {rgba ? <RgbaSwatch rgba={rgba} size="sm" gramsLeft={spool.grams_left} labelWeight={label} /> : <span aria-hidden="true" className="size-4 shrink-0 rounded-full border border-dashed" />}
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="flex flex-wrap items-baseline gap-x-1.5">
            <span className="font-medium tabular-nums">{spoolCode(spool)}</span> <span>{colour || product || 'No colour yet'}</span>
            {spool.archived_at && (
              <>
                {' '}
                <span className="rounded-sm border px-1 text-[11px] text-muted-foreground">Archived</span>
              </>
            )}
          </span>
          <span className="text-xs text-muted-foreground">{[colour ? product : null, gramsOfLabel(spool.grams_left, label), spool.names?.location ?? 'No place yet'].filter(Boolean).join(', ')}</span>
        </span>
      </Label>
    </div>
  )
}

/** The picked spool's details, under the list: one disclosure, outside the radio group. */
function SpoolDetails({ spool, id, open, onToggle }: { spool: Spool; id: string; open: boolean; onToggle: () => void }) {
  const product = productOf(spool)
  return (
    <div className="flex flex-col gap-1">
      <Button type="button" variant="ghost" size="sm" className="self-start px-1.5" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <ChevronDownIcon aria-hidden="true" className={open ? 'rotate-180 transition-transform' : 'transition-transform'} />
        Details of {spoolCode(spool)}
      </Button>
      {open && (
        <dl id={id} className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 px-2 text-xs">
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
      )}
    </div>
  )
}
