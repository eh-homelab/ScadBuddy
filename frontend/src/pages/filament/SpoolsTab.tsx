import { ArrowDownIcon, ArrowLeftRightIcon, ArrowUpIcon, CalendarClockIcon, Columns3Icon, DownloadIcon, RefreshCwIcon, LayoutGridIcon, PlusIcon, Rows3Icon, UploadIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { ApiError } from '../../api/client'
import { getInventory, getSummary, listLocations, listSpools, listTags, listTypes, syncAmsWeights, type InventorySummary, type LocationNode, type Spool, type SpoolType } from '../../api/filament'
import { BulkBar, type Place } from '../../components/filament/BulkBar'
import { ScanQueryBox } from '../../components/filament/ScanQueryBox'
import { trayChecks, type TrayCheck } from '../../components/filament/CheckTray'
import { SpoolCards } from '../../components/filament/SpoolCards'
import { SpoolForecast } from '../../components/filament/SpoolForecast'
import { SpoolImport } from '../../components/filament/SpoolImport'
import { SpoolsTable } from '../../components/filament/SpoolsTable'
import { SpoolTiles, type TileFilter } from '../../components/filament/SpoolTiles'
import { TypeProposals } from '../../components/filament/TypeProposals'
import { EXPORT_COLUMNS, spoolsCsv } from '../../components/filament/spoolsCsv'
import {
  COLUMN_IDS,
  COLUMN_TITLES,
  DEFAULT_COLUMNS,
  filterSpools,
  groupSpools,
  readQuery,
  readStoredColumns,
  rememberedSpoolsView,
  rememberingSpoolsView,
  rememberSpoolsView,
  setRememberingSpoolsView,
  SORTABLE,
  sortSpools,
  storeColumns,
  writeQuery,
  type ColumnId,
  type SpoolsGroup,
  type SpoolsQuery,
  type SpoolsStatus,
} from '../../components/filament/spoolsQuery'
import { fixed, withCurrent } from '../../components/search/fields'
import type { QueryField } from '../../components/search/QueryBox'
import { useQueryText } from '../../components/search/useQueryText'
import { readQueryText, writeQueryText } from '../../lib/queryTokens'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { downloadBlob } from '../../lib/embed'
import { readKindPropertyTexts } from '../../components/entities/api'
import { loadTypeSkus, spoolSearchDoc, tagsBySpool, traysBySpool, type PropertyText } from '../../lib/filamentSearch'
import { toast } from '../../lib/toast'
import { syncText } from './syncText'
import { cn } from '@/lib/utils'
import { filamentLinks } from '../../lib/filamentLinks'

interface Loaded {
  spools: Spool[]
  summary: InventorySummary | null
  types: SpoolType[]
  places: Place[]
  /** The places that are a printer's tray. */
  trays: Set<string>
}

const STATUSES: { id: SpoolsStatus; title: string }[] = [
  { id: 'active', title: 'Active' },
  { id: 'archived', title: 'Archived' },
  { id: 'all', title: 'All' },
]
const GROUPS: { id: SpoolsGroup; title: string }[] = [
  { id: 'none', title: 'No grouping' },
  { id: 'colour', title: 'Colour' },
  { id: 'family', title: 'Colour family' },
  { id: 'material', title: 'Material' },
  { id: 'brand', title: 'Brand' },
  { id: 'type', title: 'Type' },
  { id: 'location', title: 'Location' },
]

/** A column's name where it stands alone, in a menu. */
const columnTitle = (column: ColumnId) => (column === 'number' ? 'Spool number' : COLUMN_TITLES[column])

/** Each filter a chip shows and clears. */
const CHIPS: { key: keyof SpoolsQuery; title: (q: SpoolsQuery, place: string) => string }[] = [
  { key: 'needsType', title: (q) => (q.needsType ? 'Needs type' : 'Has a type') },
  { key: 'lowStock', title: (q) => (q.lowStock ? 'Low stock' : 'Not low') },
  { key: 'used', title: (q) => (q.used ? 'Used' : 'Unused') },
  { key: 'fresh', title: (q) => (q.fresh ? 'New' : 'Not new') },
  { key: 'loaded', title: (q) => (q.loaded ? 'Loaded' : 'Not loaded') },
  { key: 'incomplete', title: (q) => (q.incomplete ? 'Incomplete' : 'Complete') },
  { key: 'material', title: (q) => `Material: ${q.material}` },
  { key: 'brand', title: (q) => `Brand: ${q.brand}` },
  { key: 'insertType', title: (q) => `Insert: ${q.insertType}` },
  { key: 'location', title: (q) => `Location: ${q.location}` },
  { key: 'place', title: (_q, place) => `Location: ${place}` },
]

/** The filters picked by name: the box's key, the spool's names they match, and the query key each sets. */
const NAME_FILTERS = [
  { box: 'material', key: 'material', title: 'Material', name: (spool: Spool) => spool.names?.material },
  { box: 'brand', key: 'brand', title: 'Brand', name: (spool: Spool) => spool.names?.brand },
  { box: 'insert', key: 'insertType', title: 'Insert type', name: (spool: Spool) => spool.names?.insert_type },
  { box: 'location', key: 'location', title: 'Location', name: (spool: Spool) => spool.names?.location },
] as const

/** The query box's keys (#9487); any other `key:value` is the search's own (a property, `gtin:…`). */
const SPOOL_KEYS: ReadonlySet<string> = new Set(['is', 'not', 'material', 'brand', 'insert', 'location', 'place'])

/** The yes-or-no filters: `is:<value>` sets one true, `not:<value>` false (#9487). */
const FLAG_FILTERS = [
  { key: 'needsType', value: 'needs_type', label: 'Needs a type' },
  { key: 'lowStock', value: 'low', label: 'Low stock' },
  { key: 'used', value: 'used', label: 'Used: some filament gone' },
  { key: 'fresh', value: 'new', label: 'New: full and never printed' },
  { key: 'loaded', value: 'loaded', label: 'Loaded in a printer' },
  { key: 'incomplete', value: 'incomplete', label: 'Incomplete' },
] as const

/**
 * The box's text for the tab's filters: the flags, the names, the place, then the search.
 * The place is named by its path (`placeText`), by its id while the places are not loaded.
 */
function spoolsText(q: SpoolsQuery, placeText: string): string {
  return writeQueryText(
    [
      ...FLAG_FILTERS.filter((f) => q[f.key] !== undefined).map((f) => [q[f.key] ? 'is' : 'not', f.value] as const),
      ...NAME_FILTERS.map((f) => [f.box, q[f.key] ?? ''] as const),
      ['place', placeText],
    ],
    q.q ?? '',
    SPOOL_KEYS,
  )
}

/** The distinct names in use, in alphabetical order (any case counts once, as the filter matches). */
function namesIn(spools: Spool[], name: (spool: Spool) => string | null | undefined): string[] {
  const found = new Map<string, string>()
  for (const spool of spools) {
    const one = name(spool)
    if (one && !found.has(one.toUpperCase())) found.set(one.toUpperCase(), one)
  }
  return [...found.values()].sort((a, b) => a.localeCompare(b))
}

function flatten(nodes: LocationNode[], trail: string[] = []): { places: Place[]; trays: string[] } {
  const places: Place[] = []
  const trays: string[] = []
  for (const node of nodes) {
    const path = [...trail, node.name]
    // A tray is not a place to move a spool to: loading one is the tray's job (the Locations tab says so too).
    if (node.printer_id) trays.push(node.id)
    else places.push({ id: node.id, path: path.join(' / ') })
    const below = flatten(node.children ?? [], path)
    places.push(...below.places)
    trays.push(...below.trays)
  }
  return { places, trays }
}

const message = (cause: unknown) => (cause instanceof ApiError ? cause.detail : 'The spools could not be loaded. Try again.')

/**
 * #6262 — the Spools tab: the inventory in tiles, then every spool as a dense table, as
 * cards or as a forecast (#6269: when each runs out, and the types to reorder), filtered, grouped and sorted from the URL (`spoolsQuery.ts`).
 * "Remember my view" makes a visit with no query open the last view (R-T8-10). Select spools to
 * archive, restore, delete, move or type them; export what is shown as CSV, or import a
 * CSV (`SpoolImport`). On the Needs-type filter, `TypeProposals` proposes their types (#6701).
 */
export function SpoolsTab() {
  const [params, setParams] = useSearchParams()
  const [restore, setRestore] = useState(() => (params.size === 0 ? rememberedSpoolsView() : null))
  const [keeping, setKeeping] = useState(rememberingSpoolsView)
  const q = useMemo(() => {
    const read = readQuery(params, readStoredColumns() ?? DEFAULT_COLUMNS)
    return params.size === 0 && restore ? { ...read, view: restore } : read
  }, [params, restore])

  useEffect(() => {
    if (restore === null) return
    setRestore(null)
    if (params.size === 0) setParams(writeQuery(q), { replace: true })
  }, [restore, params, setParams, q])
  const [data, setData] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [report, setReport] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [checks, setChecks] = useState<ReadonlyMap<string, TrayCheck>>(new Map())
  /** #6894: the tray each spool is in, and each type's SKUs, for the search; read after the list. */
  const [trayNames, setTrayNames] = useState<ReadonlyMap<string, string>>(new Map())
  const [skus, setSkus] = useState<ReadonlyMap<string, string[]>>(new Map())
  /** #7151: each spool's open tag keys, so the search finds a spool by its tag. */
  const [tagKeys, setTagKeys] = useState<ReadonlyMap<string, string[]>>(new Map())
  const [propertyTexts, setPropertyTexts] = useState<ReadonlyMap<string, PropertyText[]>>(new Map())
  /** #8372: each spool type's property values, so a spool is found by its type's barcode. */
  const [typePropertyTexts, setTypePropertyTexts] = useState<ReadonlyMap<string, PropertyText[]>>(new Map())
  /** #8372: which reads have settled (a failure settles), so a scan-made search decides once all have. */
  const [settled, setSettled] = useState({ list: false, properties: false, typeProperties: false })
  const settle = useCallback(
    (read: keyof typeof settled) => setSettled((current) => (current[read] ? current : { ...current, [read]: true })),
    [],
  )
  const navigate = useNavigate()

  /** Each load takes a number; only the newest one's answer is used. */
  const latest = useRef(0)
  const load = useCallback(async () => {
    const mine = ++latest.current
    // #7026: each spool's property values, searched as text, read on every load so an edit
    // shows; beside the list, never holding it back. A failed read keeps the map it has
    // (empty when the first read fails): the search still runs on everything else.
    readKindPropertyTexts('spool')
      .then(
        (found) => {
          if (mine === latest.current) setPropertyTexts(found)
        },
        () => {},
      )
      .finally(() => {
        if (mine === latest.current) settle('properties')
      })
    // #8372: the types' values too, read and kept the same way.
    readKindPropertyTexts('spool_type')
      .then(
        (found) => {
          if (mine === latest.current) setTypePropertyTexts(found)
        },
        () => {},
      )
      .finally(() => {
        if (mine === latest.current) settle('typeProperties')
      })
    try {
      const [spools, summary, types, tree] = await Promise.all([listSpools({ includeArchived: true }), getSummary(), listTypes(), listLocations()])
      if (mine !== latest.current) return
      const { places, trays } = flatten(tree)
      setData({ spools, summary, types, places, trays: new Set(trays) })
      setError(null)
    } catch (cause) {
      if (mine === latest.current) setError(message(cause))
    }
    // A load that a newer one replaced settles nothing: its answers were dropped.
    if (mine === latest.current) settle('list')
    // The trays read Bambuddy too, so they come after the list and never hold it back;
    // without them, no spool is flagged (#6713).
    try {
      const view = await getInventory()
      if (mine === latest.current) {
        setChecks(trayChecks(view))
        setTrayNames(traysBySpool(view))
      }
    } catch {
      if (mine === latest.current) {
        setChecks(new Map())
        setTrayNames(new Map())
      }
    }
  }, [settle])

  useEffect(() => {
    let live = true
    // Without the suppliers' products a search still runs on everything but the SKU.
    loadTypeSkus().then(
      (found) => {
        if (live) setSkus(found)
      },
      () => {},
    )
    // Without the tags a search still runs on everything but them.
    listTags().then(
      (found) => {
        if (live) setTagKeys(tagsBySpool(found))
      },
      () => {},
    )
    return () => {
      live = false
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const placeText = q.place ? (data?.places.find((one) => one.id === q.place)?.path ?? q.place) : ''
  const box = useQueryText(writeQuery(q).toString(), spoolsText(q, placeText))
  const merge = (next: Partial<SpoolsQuery>) => {
    const merged = { ...q, ...next }
    for (const key of Object.keys(next) as (keyof SpoolsQuery)[]) if (next[key] === undefined) delete merged[key]
    return merged
  }
  /**
   * A change made outside the box. The view, the sort and the columns keep a half-typed text;
   * a filter's change (`filter`) shows in the box.
   */
  const update = (next: Partial<SpoolsQuery>, { filter = false }: { filter?: boolean } = {}) => {
    const merged = merge(next)
    if (filter) box.reset()
    else box.keep(writeQuery(merged).toString())
    setParams(writeQuery(merged), { replace: true })
    if (next.view) rememberSpoolsView(next.view)
  }

  const typeCodes = useMemo(() => new Map((data?.types ?? []).map((type) => [type.id, type.code])), [data])
  const searchDocOf = useMemo(
    () => (spool: Spool) =>
      spoolSearchDoc(spool, {
        typeCode: spool.type_id ? typeCodes.get(spool.type_id) : null,
        skus: spool.type_id ? skus.get(spool.type_id) : undefined,
        tray: trayNames.get(spool.id),
        tags: tagKeys.get(spool.id),
        properties: propertyTexts.get(spool.id),
        typeProperties: spool.type_id ? typePropertyTexts.get(spool.type_id) : undefined,
      }),
    [typeCodes, skus, trayNames, tagKeys, propertyTexts, typePropertyTexts],
  )
  const shown = useMemo(() => {
    if (!data) return []
    return sortSpools(filterSpools(data.spools, q, data.trays, searchDocOf), q.sort)
  }, [data, q, searchDocOf])
  /** #8411: the query with every list filter off and the search kept. */
  const withoutFilters = useMemo<SpoolsQuery>(() => {
    const open: SpoolsQuery = { ...q, status: 'all' }
    for (const chip of CHIPS) delete open[chip.key]
    return open
  }, [q])
  /** #8411: the search matches spools that the list filters hide. */
  const hiddenByFilters = useMemo(
    () => !!q.q && !shown.length && !!data && filterSpools(data.spools, withoutFilters, data.trays, searchDocOf).length > 0,
    [q.q, shown.length, data, withoutFilters, searchDocOf],
  )
  const groups = useMemo(() => groupSpools(shown, q.group, typeCodes), [shown, q.group, typeCodes])
  const descending = q.sort.startsWith('-')
  const sortedBy = (descending ? q.sort.slice(1) : q.sort) as ColumnId
  const chosen = shown.filter((spool) => selected.has(spool.id))

  // #8372: a scan-made search (`from=scan`) waits for the list and both property reads. It does not
  // wait for the SKU, tag or tray reads. Then it
  // decides once: one shown spool opens in the list's place in the history. Else `from` goes
  // out of the address, so the decision does not run again and a later edit of the search never opens a spool.
  const scanning = params.get('from') === 'scan'
  const scanReady = settled.list && settled.properties && settled.typeProperties
  useEffect(() => {
    if (!scanning || !scanReady) return
    if (shown.length === 1) {
      void navigate(filamentLinks.spool(shown[0]!.id), { replace: true })
      return
    }
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        next.delete('from')
        return next
      },
      { replace: true },
    )
  }, [scanning, scanReady, shown, navigate, setParams])
  const lookingUp = scanning && !scanReady

  const select = (ids: string[], on: boolean) =>
    setSelected((current) => {
      const next = new Set(current)
      for (const id of ids) {
        if (on) next.add(id)
        else next.delete(id)
      }
      return next
    })

  const setColumns = (columns: ColumnId[]) => {
    storeColumns(columns)
    update({ columns })
  }

  const tileFilter: TileFilter = { lowStock: q.lowStock, needsType: q.needsType, material: q.material, loaded: q.loaded }
  const filterFromTile = (filter: TileFilter) =>
    update({ lowStock: undefined, needsType: undefined, material: undefined, loaded: undefined, used: undefined, fresh: undefined, ...filter }, { filter: true })

  const names = useMemo(
    () => Object.fromEntries(NAME_FILTERS.map((f) => [f.box, namesIn(data?.spools ?? [], f.name)])) as Record<(typeof NAME_FILTERS)[number]['box'], string[]>,
    [data],
  )
  // Memoized: the box re-reads an open list when its fields change identity.
  const fields = useMemo<QueryField[]>(
    () => [
      { key: 'is', label: 'Is', values: fixed(FLAG_FILTERS.map((f) => ({ value: f.value, label: f.label }))) },
      { key: 'not', label: 'Is not', values: fixed(FLAG_FILTERS.map((f) => ({ value: f.value, label: f.label }))) },
      ...NAME_FILTERS.map((f) => ({ key: f.box, label: f.title, values: fixed(withCurrent(names[f.box].map((n) => ({ value: n, label: n })), q[f.key])) })),
      { key: 'place', label: 'Place', values: fixed(withCurrent((data?.places ?? []).map((p) => ({ value: p.path, label: p.path })), placeText)) },
    ],
    [names, data, q, placeText],
  )

  /**
   * The box's text as the tab's filters. A name or place the list does not hold (a half-typed
   * one) filters nothing, except the one in force; a name matches in any case.
   */
  function onText(text: string) {
    const { values, free } = readQueryText(text, SPOOL_KEYS)
    const last = (key: string) => values.get(key)?.at(-1)
    const next: Partial<SpoolsQuery> = { q: free || undefined }
    for (const f of FLAG_FILTERS) {
      next[f.key] = values.get('is')?.includes(f.value) ? true : values.get('not')?.includes(f.value) ? false : undefined
    }
    for (const f of NAME_FILTERS) {
      const typed = last(f.box)?.toUpperCase()
      const known = typed !== undefined && (typed === q[f.key]?.toUpperCase() || names[f.box].some((n) => n.toUpperCase() === typed))
      next[f.key] = known ? last(f.box) : undefined
    }
    const place = last('place')
    next.place = place === undefined ? undefined : place === placeText ? q.place : data?.places.find((p) => p.path === place || p.id === place)?.id

    const merged = merge(next)
    box.typed(text, writeQuery(merged).toString())
    setParams(writeQuery(merged), { replace: true })
  }

  const exportCsv = async () => {
    try {
      const text = spoolsCsv(shown, EXPORT_COLUMNS, typeCodes)
      await downloadBlob(async () => new Blob([text], { type: 'text/csv;charset=utf-8' }), `spools-${new Date().toISOString().slice(0, 10)}.csv`)
    } catch (cause) {
      setReport(cause instanceof Error ? cause.message : 'The download did not start.')
    }
  }

  /** Books each loaded spool's AMS weight, says what it did and what it skipped, and loads the list again. */
  const syncWeights = async () => {
    setSyncing(true)
    try {
      setSyncError(null)
      toast(syncText(await syncAmsWeights()))
      await load()
    } catch (cause) {
      const detail = cause instanceof ApiError ? cause.detail : 'Try again.'
      setSyncError(detail)
      toast({ title: 'The weights could not be synced.', detail })
    } finally {
      setSyncing(false)
    }
  }

  const chips = CHIPS.filter((chip) => q[chip.key] !== undefined)
  const clearFilters = () => update({ status: 'all', ...Object.fromEntries(CHIPS.map((chip) => [chip.key, undefined])) }, { filter: true })
  /** The `place` filter's path (a tray's, from a spool in it), so two places of one name read apart. */
  const placeName = (q.place && (data?.places.find((one) => one.id === q.place)?.path ?? data?.spools.find((spool) => spool.location_id === q.place)?.names?.location)) || 'one place'
  /** #8411: names the list filters that hide the search's spools, with a way to clear them. */
  const hiddenFilters = !lookingUp && hiddenByFilters && (
    <p role="status" className="flex flex-wrap items-center justify-center gap-2 text-[13px] text-muted-foreground">
      <span>
        Spools match, but these filters hide them: {[...(q.status === 'all' ? [] : [q.status === 'active' ? 'Active only' : 'Archived only']), ...chips.map((chip) => chip.title(q, placeName))].join(', ')}.
      </span>
      <Button size="sm" variant="outline" onClick={clearFilters}>
        Clear filters
      </Button>
    </p>
  )

  return (
    <div className="space-y-3">
      {data?.summary && <SpoolTiles summary={data.summary} active={tileFilter} onFilter={filterFromTile} />}

      <div className="flex flex-wrap items-center gap-2">
        <ScanQueryBox
          label="Search spools"
          placeholder="Search: #87, brand, colour, hex, SKU, place, tag, or key:value"
          value={box.text}
          fields={fields}
          onChange={onText}
          className="w-full sm:w-96"
        />
        <div role="group" aria-label="Status" className="inline-flex rounded-md border p-0.5">
          {STATUSES.map((status) => (
            <button
              key={status.id}
              type="button"
              aria-pressed={q.status === status.id}
              onClick={() => update({ status: status.id })}
              className={cn('rounded-sm px-2 py-0.5 text-[13px] text-muted-foreground hover:text-foreground', q.status === status.id && 'bg-muted text-foreground')}
            >
              {status.title}
            </button>
          ))}
        </div>
        <div role="group" aria-label="View" className="inline-flex rounded-md border p-0.5">
          <button
            type="button"
            aria-pressed={q.view === 'table'}
            aria-label="Table"
            onClick={() => update({ view: 'table' })}
            className={cn('rounded-sm p-1 text-muted-foreground hover:text-foreground', q.view === 'table' && 'bg-muted text-foreground')}
          >
            <Rows3Icon className="size-4" />
          </button>
          <button
            type="button"
            aria-pressed={q.view === 'cards'}
            aria-label="Cards"
            onClick={() => update({ view: 'cards' })}
            className={cn('rounded-sm p-1 text-muted-foreground hover:text-foreground', q.view === 'cards' && 'bg-muted text-foreground')}
          >
            <LayoutGridIcon className="size-4" />
          </button>
          <button
            type="button"
            aria-pressed={q.view === 'forecast'}
            aria-label="Forecast"
            onClick={() => update({ view: 'forecast' })}
            className={cn('rounded-sm p-1 text-muted-foreground hover:text-foreground', q.view === 'forecast' && 'bg-muted text-foreground')}
          >
            <CalendarClockIcon className="size-4" />
          </button>
        </div>
        <label className="flex items-center gap-2 text-[12px] text-muted-foreground">
          <Switch
            size="sm"
            checked={keeping}
            onCheckedChange={(on) => {
              setKeeping(on)
              setRememberingSpoolsView(on, q.view)
            }}
          />
          Remember my view
        </label>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline">
              Group: {GROUPS.find((group) => group.id === (q.group ?? 'none'))!.title}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup value={q.group ?? 'none'} onValueChange={(value) => update({ group: value === 'none' ? undefined : (value as SpoolsGroup) })}>
              {GROUPS.map((group) => (
                <DropdownMenuRadioItem key={group.id} value={group.id}>
                  {group.title}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        {/* #11628: the cards have no headers to sort by. */}
        {q.view === 'cards' && (
          <div className="inline-flex">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="outline" className="rounded-r-none">
                  Sort: {columnTitle(sortedBy)}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuRadioGroup value={sortedBy} onValueChange={(column) => update({ sort: column })}>
                  {SORTABLE.map((column) => (
                    <DropdownMenuRadioItem key={column} value={column}>
                      {columnTitle(column)}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button size="icon-sm" variant="outline" className="-ml-px rounded-l-none" aria-label="Reverse the order" aria-pressed={descending} onClick={() => update({ sort: descending ? sortedBy : `-${sortedBy}` })}>
              {descending ? <ArrowDownIcon /> : <ArrowUpIcon />}
            </Button>
          </div>
        )}
        {q.view === 'table' && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline">
                <Columns3Icon /> Columns
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuLabel>Columns shown</DropdownMenuLabel>
              {COLUMN_IDS.map((column) => (
                <DropdownMenuCheckboxItem
                  key={column}
                  checked={q.columns.includes(column)}
                  disabled={column === 'number'}
                  onSelect={(event) => event.preventDefault()}
                  onCheckedChange={(on) => setColumns(COLUMN_IDS.filter((id) => (id === column ? on : q.columns.includes(id))))}
                >
                  {columnTitle(column)}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <div className="ml-auto flex flex-wrap gap-2">
          <Button size="sm" asChild>
            <Link to={filamentLinks.newSpool}>
              <PlusIcon /> New spool
            </Link>
          </Button>
          <Button size="sm" variant="outline" asChild>
            <Link to={filamentLinks.swap}>
              <ArrowLeftRightIcon /> Swap spools
            </Link>
          </Button>
          <Button size="sm" variant="outline" disabled={syncing} onClick={() => void syncWeights()}>
            <RefreshCwIcon className={syncing ? 'animate-spin motion-reduce:animate-none' : undefined} /> {syncing ? 'Syncing weights…' : 'Sync weights from AMS'}
          </Button>
          <Button size="sm" variant="outline" disabled={!shown.length} onClick={() => void exportCsv()}>
            <DownloadIcon /> Export CSV
          </Button>
          <Button size="sm" variant="outline" onClick={() => setImporting(true)}>
            <UploadIcon /> Import CSV
          </Button>
        </div>
      </div>

      {/* #6701: on the Needs-type filter, the types ScadBuddy proposes for those spools. */}
      {q.needsType === true && data && (
        <TypeProposals
          key={data.spools.filter((spool) => !spool.type_id && !spool.archived_at).length}
          onDone={(text) => {
            setReport(text)
            void load()
          }}
        />
      )}

      {chosen.length > 0 && data && (
        <BulkBar
          selected={chosen}
          places={data.places}
          types={data.types}
          onClear={() => setSelected(new Set())}
          onDone={(text) => {
            setReport(text)
            setSelected(new Set())
            void load()
          }}
        />
      )}
      {syncError && (
        <p role="alert" className="text-[13px] text-destructive">
          The weights could not be synced. {syncError}
        </p>
      )}
      {report && (
        <p role="status" className="text-[13px]">
          {report}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[13px] text-destructive">
          {error}
        </p>
      )}

      {/* While a scan's search settles, no rows: a partial match must not show (#8372). */}
      {lookingUp && (
        <p role="status" className="rounded-md border px-3 py-6 text-center text-[13px] text-muted-foreground">
          {q.q ? `Looking for “${q.q}”…` : 'Looking for the scanned code…'}
        </p>
      )}
      {hiddenFilters}
      {data && !shown.length && !lookingUp && (
        <p className="rounded-md border px-3 py-6 text-center text-[13px] text-muted-foreground">
          {!data.spools.length ? 'No spools yet. Add a spool, or import a CSV.' : q.q ? `No spool matches “${q.q}” with these filters.` : 'No spool matches these filters.'}
        </p>
      )}
      {data && !lookingUp && shown.length > 0 && q.view === 'table' && (
        <SpoolsTable
          groups={groups}
          columns={q.columns.includes('number') ? q.columns : ['number', ...q.columns]}
          sort={q.sort}
          onSort={(sort) => update({ sort })}
          selected={selected}
          onSelect={select}
          typeCodes={typeCodes}
          checks={checks}
        />
      )}
      {data && !lookingUp && shown.length > 0 && q.view === 'cards' && <SpoolCards groups={groups} selected={selected} onSelect={select} checks={checks} />}
      {data && !lookingUp && q.view === 'forecast' && <SpoolForecast spools={shown} />}

      <SpoolImport
        open={importing}
        onOpenChange={setImporting}
        onImported={(done) => {
          const made = done.rows.filter((row) => row.action === 'create').length
          setReport(`Imported: ${made} added, ${done.rows.length - made} changed.`)
          void load()
        }}
      />
    </div>
  )
}
