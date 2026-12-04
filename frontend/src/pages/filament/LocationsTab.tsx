import { PlusIcon, PrinterIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router'
import { ApiError } from '../../api/client'
import { getLocation, listCatalog, listLocations, listSensors, listSpools, upsertLocation, type LocationNode, type Sensor, type Spool } from '../../api/filament'
import { LocationEditor, type LocationChange } from '../../components/filament/LocationEditor'
import { LocationTree } from '../../components/filament/LocationTree'
import { PlaceLabelsBar } from '../../components/filament/PlaceLabelsBar'
import { keepPlaceSelection, readPlaceSelection } from '../../components/filament/placeSelection'
import { ScanQueryBox } from '../../components/filament/ScanQueryBox'
import {
  filterPlaces,
  placePaths,
  readLocationsQuery,
  treeOrder,
  writeLocationsQuery,
  type LocationsQuery,
  type LocationsStatus,
} from '../../components/filament/locationsQuery'
import { UnknownSpoolButton } from '../../components/filament/UnknownSpoolButton'
import { fixed, withCurrent } from '../../components/search/fields'
import type { QueryField } from '../../components/search/QueryBox'
import { useQueryText } from '../../components/search/useQueryText'
import { readQueryText, writeQueryText } from '../../lib/queryTokens'
import { unknownSpoolTitle, useUnknownTrayList } from '../../lib/unknownSpools'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

interface Loaded {
  /** Whether the load included the archived places, so `nodes` holds every place. */
  complete: boolean
  nodes: LocationNode[]
  kinds: { id: string; name: string; dry_storage: boolean }[]
  spools: Spool[]
}

/** The open editor: the place being changed (`null` for a new one), and a number per opening, so each opening starts afresh. */
interface Editing {
  node: LocationNode | null
  opened: number
}

const STATUSES: { id: LocationsStatus; title: string }[] = [
  { id: 'active', title: 'Active' },
  { id: 'archived', title: 'Archived' },
  { id: 'all', title: 'All' },
]

/** The query box's keys (#9828); the rest of the text searches the name, the code and the label. */
const KEYS: ReadonlySet<string> = new Set(['is', 'not', 'kind', 'inside'])
const PRINTER_FLAG = [{ value: 'printer', label: 'A printer place' }]
const message = (cause: unknown, fallback: string) => (cause instanceof ApiError ? cause.detail : fallback)

function find(nodes: LocationNode[], id: string): LocationNode | undefined {
  for (const node of nodes) {
    const found = node.id === id ? node : find(node.children ?? [], id)
    if (found) return found
  }
  return undefined
}

/** #6262 — the Locations tab: the tree of places spools are kept in, and the editor that adds or changes one (`LocationEditor`). */
export function LocationsTab() {
  const [params, setParams] = useSearchParams()
  /** The labels page's "Back to Locations" returns to this list with its filters (`LabelsPage` `locationsBack`). */
  const back = { back: useLocation().search }
  const q = useMemo(() => readLocationsQuery(params), [params])
  const includeArchived = q.status !== 'active'
  const [data, setData] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState<Editing | null>(null)
  const [notice, setNotice] = useState('')
  const [sensors, setSensors] = useState<Sensor[]>([])
  const [sensorsError, setSensorsError] = useState(false)
  const { trays: unknown, reload: reloadUnknown } = useUnknownTrayList()
  /** #9828: the places picked for labels; a filter change keeps them, and so does a visit to the labels page (`placeSelection.ts`). */
  const [selected, setSelected] = useState<ReadonlySet<string>>(readPlaceSelection)
  useEffect(() => keepPlaceSelection(selected), [selected])
  /** A kept id of a place no loaded tree holds (deleted since) leaves the selection once every place has loaded. */
  useEffect(() => {
    if (!data?.complete) return
    const known = new Set(treeOrder(data.nodes))
    setSelected((current) => {
      const stale = [...current].filter((id) => !known.has(id))
      return stale.length === 0 ? current : new Set([...current].filter((id) => known.has(id)))
    })
  }, [data])

  /** Each load takes a number; only the newest one's answer is used. */
  const latest = useRef(0)
  const load = useCallback(async () => {
    const mine = ++latest.current
    try {
      const [nodes, kinds, spools] = await Promise.all([
        listLocations({ includeArchived }),
        listCatalog('location-kinds'),
        listSpools({ includeArchived: false }),
      ])
      if (mine !== latest.current) return
      setData({ complete: includeArchived, nodes, kinds, spools })
      setError(null)
    } catch (cause) {
      if (mine === latest.current) setError(message(cause, 'The places could not be loaded. Try again.'))
    }
  }, [includeArchived])

  /** The sensors load apart from the places, so a sensors failure leaves the tree usable. */
  const latestSensors = useRef(0)
  const loadSensors = useCallback(async () => {
    const mine = ++latestSensors.current
    try {
      const rows = await listSensors()
      if (mine !== latestSensors.current) return
      setSensors(rows)
      setSensorsError(false)
    } catch {
      if (mine === latestSensors.current) setSensorsError(true)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    void loadSensors()
  }, [loadSensors])

  const kinds = useMemo(() => new Map((data?.kinds ?? []).map((kind) => [kind.id, kind.name])), [data])
  const spoolsAt = useMemo(() => {
    const at = new Map<string, Spool[]>()
    for (const spool of data?.spools ?? []) {
      if (spool.location_id) at.set(spool.location_id, [...(at.get(spool.location_id) ?? []), spool])
    }
    return at
  }, [data])
  const sensorsAt = useMemo(() => {
    const at = new Map<string, Sensor[]>()
    for (const sensor of sensors) at.set(sensor.location_id, [...(at.get(sensor.location_id) ?? []), sensor])
    return at
  }, [sensors])
  const paths = useMemo(() => placePaths(data?.nodes ?? []), [data])
  const filtered = useMemo(() => filterPlaces(data?.nodes ?? [], q), [data, q])
  const order = useMemo(() => treeOrder(data?.nodes ?? []), [data])

  /** The edited place as the newest load holds it, which the editor checks for someone else's changes (#9843). */
  const loadedPlace = editing?.node && data ? find(data.nodes, editing.node.id) : undefined
  /** The edited place as a load of this opening last held it. */
  const [lastLoaded, setLastLoaded] = useState<{ opened: number; node: LocationNode } | null>(null)
  if (editing && loadedPlace && (lastLoaded?.opened !== editing.opened || lastLoaded.node !== loadedPlace)) setLastLoaded({ opened: editing.opened, node: loadedPlace })
  /**
   * Once the place left the list, the editor keeps the place it last took in, so the form is not
   * rebased onto older values (#9849); the save then says the place is no longer in the list.
   */
  const editedPlace = editing?.node ? (loadedPlace ?? (lastLoaded?.opened === editing.opened ? lastLoaded.node : editing.node)) : null
  /**
   * #9843: a parent the loaded tree leaves out (an archived one under Active) is read by id, and named "(a place that could not be read)" when that read fails.
   * Each load reads it again while the last read failed (#9845), so a failed read does not stay until the editor closes; a good read is not repeated while the editor stays open (#9849), and each opening reads it again (#9853).
   */
  const parentId = editedPlace?.parent_id ?? null
  const loadedParentPath = parentId ? paths.find((one) => one.node.id === parentId)?.path : undefined
  const [readParent, setReadParent] = useState<{ opened: number; id: string; path: string; failed: boolean } | null>(null)
  const readHere = readParent?.opened === editing?.opened && readParent?.id === parentId
  const parentRead = readHere && !readParent.failed
  useEffect(() => {
    if (!parentId || loadedParentPath !== undefined || parentRead || !editing) return
    const opened = editing.opened
    let live = true
    getLocation(parentId).then(
      (parent) => live && setReadParent({ opened, id: parentId, path: [...parent.path.map((step) => step.name), parent.name].join(' / '), failed: false }),
      () => live && setReadParent({ opened, id: parentId, path: '(a place that could not be read)', failed: true }),
    )
    return () => {
      live = false
    }
  }, [parentId, loadedParentPath, parentRead, data, editing])
  const parentPath = loadedParentPath ?? (readHere ? readParent.path : undefined)

  /** The kind and the place a filter names, as the box writes them; by id while the list is not loaded. */
  const kindText = q.kind ? (kinds.get(q.kind) ?? q.kind) : ''
  const insideText = q.inside ? (paths.find((one) => one.node.id === q.inside)?.path ?? q.inside) : ''
  const box = useQueryText(
    writeLocationsQuery(q).toString(),
    writeQueryText(
      [
        [q.printer === false ? 'not' : 'is', q.printer === undefined ? '' : 'printer'],
        ['kind', kindText],
        ['inside', insideText],
      ],
      q.q ?? '',
      KEYS,
    ),
  )
  // Memoized: the box re-reads an open list when its fields change identity.
  const fields = useMemo<QueryField[]>(
    () => [
      { key: 'is', label: 'Is', values: fixed(PRINTER_FLAG) },
      { key: 'not', label: 'Is not', values: fixed(PRINTER_FLAG) },
      { key: 'kind', label: 'Kind', values: fixed(withCurrent((data?.kinds ?? []).map((kind) => ({ value: kind.name, label: kind.name })), kindText || undefined)) },
      {
        key: 'inside',
        label: 'Inside',
        values: fixed(withCurrent(paths.filter(({ node }) => (node.children ?? []).length > 0).map(({ path }) => ({ value: path, label: path })), insideText || undefined)),
      },
    ],
    [data, paths, kindText, insideText],
  )

  /** The box's text as the filters. A kind or place the list does not hold (a half-typed one) filters nothing, except the one in force. */
  function onText(text: string) {
    const { values, free } = readQueryText(text, KEYS)
    const last = (key: string) => values.get(key)?.at(-1)
    const kind = last('kind')
    const inside = last('inside')
    const next: LocationsQuery = {
      status: q.status,
      q: free.trim() || undefined,
      printer: values.get('is')?.includes('printer') ? true : values.get('not')?.includes('printer') ? false : undefined,
      kind:
        kind === undefined
          ? undefined
          : kind === kindText
            ? q.kind
            : data?.kinds.find((one) => one.name.toUpperCase() === kind.toUpperCase() || one.id === kind)?.id,
      inside: inside === undefined ? undefined : inside === insideText ? q.inside : paths.find((one) => one.path === inside || one.node.id === inside)?.node.id,
    }
    const written = writeLocationsQuery(next)
    box.typed(text, written.toString())
    setParams(written, { replace: true })
  }

  function setStatus(status: LocationsStatus) {
    const written = writeLocationsQuery({ ...q, status })
    box.keep(written.toString())
    setParams(written, { replace: true })
  }

  const select = (ids: readonly string[], on: boolean) =>
    setSelected((current) => {
      const next = new Set(current)
      for (const id of ids) {
        if (on) next.add(id)
        else next.delete(id)
      }
      return next
    })

  /** The linked places leave the selection before the labels page opens, so Back shows only the rest picked. */
  function printing(ids: readonly string[]) {
    const rest = new Set(selected)
    for (const id of ids) rest.delete(id)
    keepPlaceSelection(rest)
    setSelected(rest)
  }

  const opened = useRef(0)
  function open(node?: LocationNode) {
    setNotice('')
    setEditing({ node: node ?? null, opened: ++opened.current })
  }

  /** The editor's change; its refusal throws back into the editor, which shows it. */
  async function save(change: LocationChange) {
    if (change.id !== null && !(data && find(data.nodes, change.id))) {
      // The list was reloaded without this place (an archived one): the tab changes only what it shows.
      setEditing(null)
      setError('That place is no longer in the list. Choose Archived or All under Status to change it.')
      return
    }
    if (change.id === null) await upsertLocation(change.create)
    else await upsertLocation(change.patch, change.id)
    setEditing(null)
    setNotice('Saved')
    await load()
  }

  async function archive(node: LocationNode, value: boolean) {
    setNotice('')
    setError(null)
    try {
      await upsertLocation({ archived: value }, node.id)
      setNotice(value ? 'Archived' : 'Restored')
      await load()
    } catch (cause) {
      setError(message(cause, 'The place could not be changed. Try again.'))
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <ScanQueryBox
          label="Search places"
          placeholder="Search: name, code (L-12), label, or key:value"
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
              onClick={() => setStatus(status.id)}
              className={cn('rounded-sm px-2 py-0.5 text-[13px] text-muted-foreground hover:text-foreground', q.status === status.id && 'bg-muted text-foreground')}
            >
              {status.title}
            </button>
          ))}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-3">
          <Link to="/filament/labels?printers=all" state={back} className="inline-flex items-center gap-1 text-[13px] underline">
            <PrinterIcon className="size-3.5" /> Print printer labels
          </Link>
          <Button type="button" size="sm" disabled={!data} onClick={() => open()}>
            <PlusIcon /> Add a place
          </Button>
        </div>
      </div>
      {selected.size > 0 && <PlaceLabelsBar selected={selected} order={order} back={back} onPrint={printing} onClear={() => setSelected(new Set())} />}
      <p role="status" className="min-h-5 text-[13px] text-muted-foreground">
        {notice}
      </p>
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
      {!data && !error && <p className="text-[13px] text-muted-foreground">Loading places…</p>}
      {editing && data && (
        <LocationEditor
          key={editing.opened}
          place={editedPlace}
          kinds={data.kinds}
          nodes={data.nodes}
          parentPath={parentPath}
          label="Place"
          submitText="Save"
          onSave={save}
          onCancel={() => setEditing(null)}
        />
      )}
      {sensorsError && (
        <div className="flex items-center gap-3 text-[13px]">
          <p role="alert" className="text-warn">
            The sensors could not be loaded. The places below are still right.
          </p>
          <Button type="button" size="sm" variant="outline" onClick={() => void loadSensors()}>
            Retry
          </Button>
        </div>
      )}
      {unknown.length > 0 && (
        <ul aria-label="Unknown spools" className="flex flex-col gap-2 rounded-lg border border-primary/50 bg-primary/10 px-3 py-2 text-[13px]">
          {unknown.map((tray) => (
            <li key={tray.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="min-w-0 break-words">{unknownSpoolTitle(tray)}</span>
              <UnknownSpoolButton trayId={tray.id} onResolved={reloadUnknown} />
            </li>
          ))}
        </ul>
      )}
      {data && data.nodes.length > 0 && filtered.shown.length === 0 ? (
        <p className="rounded-md border px-3 py-6 text-center text-[13px] text-muted-foreground">No place matches these filters.</p>
      ) : (
        data && (
          <LocationTree
            nodes={filtered.tree}
            matches={filtered.matches}
            shown={filtered.shown}
            selected={selected}
            onSelect={select}
            back={back}
            kinds={kinds}
            spoolsAt={spoolsAt}
            sensorsAt={sensorsAt}
            onSensorsChanged={() => void loadSensors()}
            onEdit={open}
            onArchive={(node, value) => void archive(node, value)}
          />
        )
      )}
    </div>
  )
}
