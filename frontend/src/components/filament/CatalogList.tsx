import { ArchiveIcon, ArchiveRestoreIcon, ArrowDownIcon, ArrowUpIcon, PencilIcon, PlusIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { useSearchParams } from 'react-router'
import { ApiError } from '../../api/client'
import { isAliasedKind, listCatalog, upsertCatalog, type CatalogInput, type CatalogKind } from '../../api/filament'
import { useAsync } from '../../lib/useAsync'
import { entityApi, type PropertyValue } from '../entities/api'
import { AttachmentsPanel } from '../entities/AttachmentsPanel'
import { DefinedFields } from '../entities/DefinedFields'
import { IncompleteMark } from '../entities/IncompleteMark'
import { definedKeys, fieldErrorsOf, isIncomplete, propertiesPatch, refusalText, type FieldErrors } from '../entities/definedProperties'
import { KindKeysForm } from '../entities/KindKeysForm'
import { LinksPanel } from '../entities/LinksPanel'
import { PropertiesPanel } from '../entities/PropertiesPanel'
import { ValueSources } from '../entities/ValueSources'
import { AliasChips, AliasList } from './AliasChips'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { TD, TH } from './formClasses'
import { RgbaColourField } from './RgbaColourField'
import { COLOUR_FAMILIES, colourFamily, familyLabel, sortByColour } from '../../lib/colourOrder'
import { parseRgba } from '../../lib/rgba'
import { RgbaSwatch } from './RgbaSwatch'
import { CATALOGS, type Field } from './catalogs'
import { ColourSources } from './ColourSources'
import { FilterChips } from './FilterChips'

type Row = { id: string; name: string; sort_order: number; archived_at: string | null; missing_properties?: string[]; invalid_properties?: string[] } & Record<string, unknown>
type Value = string | boolean | null
/** `basisPicked`: the person chose the colour's basis in this form, so a hex change keeps it. */
type Draft = { id: string | null; name: string; values: Record<string, Value>; basisPicked?: boolean }

/** What a colour's row shows of its colour (#11628). */
const lookOf = (row: Row) => ({ rgba: typeof row.rgba === 'string' ? row.rgba : null, extra: Array.isArray(row.extra_colours) ? (row.extra_colours as string[]) : null })

const NONE = '__none'
/** #6907: the most rows the table draws; a synced colour catalog holds thousands, so a search narrows it. */
const SHOWN_MAX = 200
/** How long the search waits after the last key before it asks. */
const SEARCH_MS = 250
const SOURCE_NAMES: Record<string, string> = { bambuddy: 'Bambuddy', filamentcolors: 'filamentcolors.xyz', bambu: "Bambu Studio's colour codes" }

/** Where a synced colour came from, and whether a person edited it since (the sync then leaves it alone). */
function provenance(row: Row): string | null {
  if (typeof row.source !== 'string') return null
  const from = `From ${SOURCE_NAMES[row.source] ?? row.source}`
  // A person's write of a value a sync writes clears `synced_at` (#6907 Decision 217).
  const edited = row.synced_at === null
  return edited ? `${from}, edited since (syncs leave it as it is)` : from
}
const message = (cause: unknown) => (cause instanceof ApiError ? cause.detail : 'The change could not be saved. Try again.')

/**
 * The route takes any object and checks it against the kind's model, so the body is built
 * from the field list; this is the one place it is typed as the kind's input.
 */
const write = (kind: CatalogKind, body: Record<string, unknown>, id?: string) =>
  upsertCatalog<CatalogKind>(kind, body as CatalogInput<CatalogKind>, id)

const draftOf = (fields: Field[], row?: Row): Draft => ({
  id: row?.id ?? null,
  name: row?.name ?? '',
  values: Object.fromEntries(
    fields.map((field) => {
      const have = row?.[field.name]
      // A new row's choice starts at the field's first value.
      if (field.kind === 'choice' && have == null) return [field.name, field.choices?.[0]?.value ?? null]
      return [field.name, field.kind === 'bool' ? have === true : Array.isArray(have) ? have.join(', ') : have == null ? null : typeof have === 'string' ? have : String(have)]
    }),
  ),
})

/** A field's value as the body sends it: `null` for an empty box, a number for a whole number. */
function sent(field: Field, value: Value): unknown {
  if (field.kind === 'bool' || field.kind === 'rgba' || field.kind === 'ref' || field.kind === 'choice') return value === '' ? null : value
  const textual = typeof value === 'string' ? value.trim() : ''
  if (textual === '') return null
  if (field.kind === 'hex') {
    const parsed = parseRgba(textual)
    if (parsed === null) throw new Error(`${field.label}: "${textual}" is not a colour. Use #RRGGBB or #RRGGBBAA.`)
    return parsed
  }
  if (field.kind === 'rgbalist') {
    const colours = textual.split(/[\s,]+/).filter(Boolean).map((one) => {
      const parsed = parseRgba(one)
      if (parsed === null) throw new Error(`${field.label}: "${one}" is not a colour. Use #RRGGBB or #RRGGBBAA, separated by commas.`)
      return parsed
    })
    if (colours.length > 16) throw new Error(`${field.label}: at most 16 colours.`)
    // Commas alone name no colour: the field is cleared.
    return colours.length === 0 ? null : colours
  }
  return field.kind === 'int' ? Number(textual) : textual
}

/** What a row shows besides its name: its set values, in words. */
function details(fields: Field[], row: Row, names: ReadonlyMap<string, string>): string {
  const parts: string[] = []
  for (const field of fields) {
    const have = row[field.name]
    if (have == null || have === '' || have === false) continue
    if (field.kind === 'bool') parts.push(field.label)
    else if (field.kind === 'ref') parts.push(`${field.label}: ${names.get(String(have)) ?? ''}`)
    else if (field.kind === 'rgba') parts.push(String(have))
    else if (field.kind === 'choice') parts.push(field.choices?.find((one) => one.value === have)?.label ?? String(have))
    else if (Array.isArray(have)) parts.push(`${field.label}: ${have.join(' ')}`)
    else parts.push(`${field.label}: ${String(have)}`)
  }
  return parts.join(', ')
}

/**
 * #6262 — one catalog as a dense table: add, rename, re-order (`sort_order`), archive and
 * restore a row, and edit its value columns. Archived rows show only with "Show archived"
 * (`?archived=true`). Colours use `RgbaColourField`; a colour's swatch is dashed when its
 * hex is approximate, and its row says how the hex is known (#8070). An insert type's Bambuddy catalog id
 * is read only (the pull sets it). A material, subtype, brand, category or effect shows
 * its aliases under its name, and its edit form adds and removes them (`AliasChips`,
 * #6706); the pickers elsewhere list names only. Under a saved row's edit form are its
 * files, links and properties, which are kept as they are added, apart from the form's Save.
 */
export function CatalogList({ kind }: { kind: CatalogKind }) {
  const spec = CATALOGS.find((one) => one.kind === kind)!
  const [params, setParams] = useSearchParams()
  const archived = params.get('archived') === 'true'
  // #7703: only the rows their required properties leave incomplete; a re-order needs every row, so it is off then.
  const onlyIncomplete = params.get('incomplete') === 'true'
  const [rows, setRows] = useState<Row[] | null>(null)
  const [names, setNames] = useState<Map<string, string>>(new Map())
  const [options, setOptions] = useState<Partial<Record<CatalogKind, Row[]>>>({})
  const [error, setError] = useState<string | null>(null)
  const [adding, setAdding] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [editingKeys, setEditingKeys] = useState(false)
  // #7703: the kind's defined keys are fields of the row's form, saved with it.
  const keys = useAsync(() => entityApi.propertySchema(spec.entity), [spec.entity, editingKeys])
  const schema = keys.data?.schema ?? {}
  const requiresKeys = Array.isArray(schema.required) && schema.required.length > 0
  const [defined, setDefined] = useState<Record<string, PropertyValue | undefined>>({})
  const [definedBefore, setDefinedBefore] = useState<Record<string, PropertyValue | undefined>>({})
  const [fieldErrors, setFieldErrors] = useState<FieldErrors | undefined>()
  const [search, setSearch] = useState('')
  const [asked, setAsked] = useState('')
  // A catalog where every row is drawn and may be re-ordered; colours are searched instead.
  const searched = kind === 'colours'
  // The rows the Incomplete filter keeps; the footer and empty state count these (#7703).
  const complete = rows?.filter((row) => !onlyIncomplete || isIncomplete(row)) ?? []
  // #11628: the colours in the order of `lib/colourOrder.ts`, and the ones of one family, in the address as the other filters are.
  const byColour = searched && params.get('sort') === 'colour'
  const present = new Set(searched ? complete.map((row) => colourFamily(lookOf(row))) : [])
  const families = COLOUR_FAMILIES.filter(([one]) => present.has(one))
  const family = families.find(([one]) => one === params.get('family'))?.[0] ?? null
  /** The address names a family that the rows read have no colour of, so no button shows it. */
  const familyGone = searched && rows !== null && family === null && params.has('family')
  const inFamily = family === null ? complete : complete.filter((row) => colourFamily(lookOf(row)) === family)
  const visible = byColour ? sortByColour(inFamily, lookOf) : inFamily
  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params)
    if (value === null) next.delete(key)
    else next.set(key, value)
    setParams(next, { replace: true })
  }

  // #11669: it leaves the address, so more rows (a wider search, a filter turned off) do not bring back a filter that nobody sees.
  useEffect(() => {
    if (!familyGone) return
    setParams(
      (now) => {
        const next = new URLSearchParams(now)
        next.delete('family')
        return next
      },
      { replace: true },
    )
  }, [familyGone, setParams])

  useEffect(() => {
    if (!searched) return
    const wait = setTimeout(() => setAsked(search.trim()), SEARCH_MS)
    return () => clearTimeout(wait)
  }, [search, searched])

  const refs = [...new Set(spec.fields.flatMap((field) => (field.ref ? [field.ref] : [])))]
  // Until the schema answers (or when it cannot be read), the full form: a name-only add could be refused (#7953).
  const needsMore = spec.fields.some((field) => field.required) || requiresKeys || !keys.data

  /** Opens the row's form (a new row's without one), with its defined properties. */
  async function open(row?: Row) {
    setFormError(null)
    setFieldErrors(undefined)
    let values: Record<string, PropertyValue | undefined> = {}
    if (row) {
      try {
        values = Object.fromEntries((await entityApi.properties(`${spec.entity}:${row.id}`)).map((p) => [p.key, p.value]))
      } catch (cause) {
        setError(message(cause))
        return
      }
    }
    setDefined(values)
    setDefinedBefore(values)
    setDraft(draftOf(spec.fields, row))
  }

  // Each load's number: an answer to any but the newest is dropped, so a late answer to
  // an older search never replaces a newer one's rows.
  const loads = useRef(0)

  const load = useCallback(async (): Promise<boolean> => {
    const mineLoad = ++loads.current
    try {
      const [mine, ...others] = await Promise.all([listCatalog(kind, { includeArchived: archived, q: asked || undefined }), ...refs.map((to) => listCatalog(to, { includeArchived: true }))])
      if (mineLoad !== loads.current) return true
      setRows(mine as Row[])
      setOptions(Object.fromEntries(refs.map((to, at) => [to, others[at] as Row[]])))
      setNames(new Map(others.flat().map((row) => [row.id, row.archived_at ? `${row.name} (archived)` : row.name])))
      setError(null)
      return true
    } catch (cause) {
      if (mineLoad !== loads.current) return true
      setError(message(cause))
      return false
    }
    // `refs` is the kind's own constant list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, archived, asked])

  useEffect(() => {
    void load()
  }, [load])

  async function run(job: () => Promise<unknown>) {
    setError(null)
    try {
      await job()
      await load()
    } catch (cause) {
      setError(message(cause))
    }
  }

  async function add(event: FormEvent) {
    event.preventDefault()
    setAddError(null)
    try {
      await write(kind, { name: adding.trim() })
      setAdding('')
      await load()
    } catch (cause) {
      setAddError(message(cause))
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!draft) return
    const was = draft.id ? rows?.find((row) => row.id === draft.id) : undefined
    setSaving(true)
    setFormError(null)
    try {
      const body: Record<string, unknown> = {}
      if (!was || draft.name.trim() !== was.name) body.name = draft.name.trim()
      for (const field of spec.fields) {
        const value = sent(field, draft.values[field.name] ?? null)
        const before = was ? sent(field, draftOf(spec.fields, was).values[field.name] ?? null) : null
        if (was ? JSON.stringify(value) !== JSON.stringify(before) : value !== null && value !== false) body[field.name] = value
      }
      // #8070: a new hex goes with the basis the form shows, so a hex is never saved with a stale basis.
      if (kind === 'colours' && 'rgba' in body) body.rgba_basis = draft.values.rgba_basis ?? 'approximate'
      const properties = propertiesPatch(schema, definedBefore, defined)
      if (Object.keys(properties).length > 0) body.properties = properties
      if (was) {
        if (Object.keys(body).length > 0) await write(kind, body, was.id)
      } else {
        await write(kind, body)
      }
      setDraft(null)
      await load()
    } catch (cause) {
      const refused = fieldErrorsOf(cause)
      setFieldErrors(refused ?? undefined)
      if (refused) return setFormError(refusalText(refused))
      setFormError(cause instanceof Error && !(cause instanceof ApiError) ? cause.message : message(cause))
    } finally {
      setSaving(false)
    }
  }

  const table = useRef<HTMLTableElement>(null)
  const refocus = useRef<{ name: string; by: -1 | 1 } | null>(null)

  // After a re-order the moved row's button keeps the focus: the one it was pressed on, or
  // the other when the row has reached an end and that one is disabled.
  useEffect(() => {
    const goal = refocus.current
    if (!goal || !rows) return
    refocus.current = null
    const row = [...(table.current?.querySelectorAll<HTMLElement>('tr[data-name]') ?? [])].find((one) => one.dataset.name === goal.name)
    const buttons = [...(row?.querySelectorAll<HTMLButtonElement>('button[data-move]') ?? [])]
    const same = buttons.find((one) => one.dataset.move === String(goal.by))
    const target = same && !same.disabled ? same : buttons.find((one) => !one.disabled)
    target?.focus()
  }, [rows])

  async function move(at: number, by: -1 | 1) {
    const order = [...(rows ?? [])]
    const moved = order[at]!
    order.splice(at, 1)
    order.splice(at + by, 0, moved)
    setError(null)
    let failure: string | null = null
    refocus.current = { name: moved.name, by }
    for (const [index, row] of order.entries()) {
      if (row.sort_order === index) continue
      try {
        await write(kind, { sort_order: index }, row.id)
      } catch (cause) {
        failure = `Could not move ${row.name}: ${message(cause)}`
        break
      }
    }
    // Whatever was written stays: show the order the server holds now.
    // A failed reload shows no new order, so no row is waiting for the focus.
    if (!(await load())) refocus.current = null
    if (failure) setError(failure)
  }

  const form = draft && (
    <form aria-label={draft.id ? `Edit ${draft.name}` : `New ${spec.title.toLowerCase()} row`} onSubmit={(event) => void save(event)} className="grid gap-3 rounded-md border bg-muted/20 p-3 text-[13px] sm:grid-cols-2">
      <label className="flex flex-col gap-1">
        Name
        <Input value={draft.name} required onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
      </label>
      {spec.fields.map((field) => {
        const value = draft.values[field.name] ?? null
        const set = (next: Value) => setDraft({ ...draft, values: { ...draft.values, [field.name]: next }, ...(field.name === 'rgba_basis' ? { basisPicked: true } : {}) })
        if (field.kind === 'bool')
          return (
            <label key={field.name} className="flex items-center gap-2 self-end pb-1.5">
              <Checkbox checked={value === true} aria-label={field.label} onCheckedChange={(on) => set(on === true)} />
              {field.label}
            </label>
          )
        if (field.kind === 'rgba')
          return (
            <div key={field.name} className="flex flex-col gap-1 sm:col-span-2">
              {field.label}
              <RgbaColourField
                value={typeof value === 'string' ? value : null}
                onChange={(next) => {
                  // #8070: a new hex is approximate until the person says how it is known. The
                  // saved hex keeps the saved basis, so `save` sends no basis change (#9533).
                  const saved = rows?.find((row) => row.id === draft.id)
                  const same = typeof saved?.rgba === 'string' && saved.rgba.toUpperCase() === next.toUpperCase()
                  const basis = same && typeof saved.rgba_basis === 'string' ? saved.rgba_basis : 'approximate'
                  setDraft({ ...draft, values: { ...draft.values, [field.name]: next, ...('rgba_basis' in draft.values && !draft.basisPicked ? { rgba_basis: basis } : {}) } })
                }}
              />
            </div>
          )
        if (field.kind === 'choice')
          return (
            <label key={field.name} className="flex flex-col gap-1">
              {field.label}
              <Select value={typeof value === 'string' ? value : undefined} onValueChange={set}>
                <SelectTrigger aria-label={field.label} className="w-full text-[13px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(field.choices ?? []).map((one) => (
                    <SelectItem key={one.value} value={one.value}>
                      {one.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          )
        if (field.kind === 'ref')
          return (
            <label key={field.name} className="flex flex-col gap-1">
              {field.label}
              <Select value={typeof value === 'string' && value ? value : NONE} onValueChange={(next) => set(next === NONE ? null : next)}>
                <SelectTrigger aria-label={field.label} className="w-full text-[13px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>None</SelectItem>
                  {(options[field.ref!] ?? []).filter((row) => !row.archived_at || row.id === value).map((row) => (
                    <SelectItem key={row.id} value={row.id}>
                      {row.archived_at ? `${row.name} (archived)` : row.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          )
        return (
          <label key={field.name} className="flex flex-col gap-1">
            {field.label}
            <Input
              type={field.kind === 'text' || field.kind === 'rgbalist' || field.kind === 'hex' ? 'text' : 'number'}
              step={field.kind === 'decimal' ? 'any' : undefined}
              placeholder={field.kind === 'rgbalist' ? '#RRGGBB, #RRGGBBAA' : field.kind === 'hex' ? '#RRGGBB' : undefined}
              required={field.required}
              value={typeof value === 'string' ? value : ''}
              onChange={(event) => set(event.target.value)}
            />
          </label>
        )
      })}
      <DefinedFields schema={schema} values={defined} onChange={setDefined} errors={fieldErrors} />
      {isAliasedKind(kind) && draft.id && (
        <AliasChips kind={kind} id={draft.id} aliases={(rows?.find((row) => row.id === draft.id)?.aliases as string[] | undefined) ?? []} onSaved={load} />
      )}
      {kind === 'insert-types' && draft.id && (
        <div className="flex flex-col gap-1">
          <span>Bambuddy catalog id</span>
          <span className="tabular-nums text-muted-foreground">
            {String(rows?.find((row) => row.id === draft.id)?.bb_catalog_id ?? 'Not linked')}
          </span>
        </div>
      )}
      {formError && (
        <p role="alert" className="text-warn sm:col-span-2">
          {formError}
        </p>
      )}
      <div className="flex gap-2 sm:col-span-2">
        <Button type="submit" size="sm" disabled={saving}>
          Save
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>
          Cancel
        </Button>
      </div>
    </form>
  )

  return (
    <section aria-label={`${spec.title} catalog`} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <Checkbox
            checked={archived}
            aria-label="Show archived"
            onCheckedChange={(on) => {
              const next = new URLSearchParams(params)
              if (on === true) next.set('archived', 'true')
              else next.delete('archived')
              setParams(next, { replace: true })
            }}
          />
          Show archived
        </label>
        <label className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <Checkbox
            checked={onlyIncomplete}
            aria-label="Only incomplete"
            onCheckedChange={(on) => {
              const next = new URLSearchParams(params)
              if (on === true) next.set('incomplete', 'true')
              else next.delete('incomplete')
              setParams(next, { replace: true })
            }}
          />
          Incomplete
        </label>
        {searched && (
          <label className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Checkbox checked={byColour} aria-label="Sort by colour" onCheckedChange={(on) => setParam('sort', on === true ? 'colour' : null)} />
            Sort by colour
          </label>
        )}
        <Button type="button" size="sm" variant="ghost" className="ml-auto" aria-expanded={editingKeys} onClick={() => setEditingKeys((open) => !open)}>
          Property keys
        </Button>
        {needsMore ? (
          <Button type="button" size="sm" onClick={() => void open()}>
            <PlusIcon /> Add
          </Button>
        ) : (
          <form onSubmit={(event) => void add(event)} className="flex items-center gap-2">
            <Input aria-label="New name" placeholder="New name" value={adding} className="w-48 text-[13px]" onChange={(event) => setAdding(event.target.value)} />
            <Button type="submit" size="sm" disabled={adding.trim() === ''}>
              <PlusIcon /> Add
            </Button>
          </form>
        )}
      </div>
      {editingKeys && <KindKeysForm kind={spec.entity} onSaved={() => setEditingKeys(false)} onCancel={() => setEditingKeys(false)} />}
      {searched && <ColourSources onSynced={() => void load()} />}
      {searched && (
        <Input
          type="search"
          aria-label="Search colours"
          placeholder="Search by name, maker, material or hex"
          value={search}
          className="max-w-sm text-[13px]"
          onChange={(event) => setSearch(event.target.value)}
        />
      )}
      {families.length > 1 && <FilterChips label="Colour family" choices={families} value={family} onChange={(next) => setParam('family', next)} />}
      {addError && (
        <p role="alert" className="text-[13px] text-warn">
          {addError}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
      {!draft?.id && form}
      {!rows && !error && <p className="text-[13px] text-muted-foreground">Loading {spec.title.toLowerCase()}…</p>}
      {rows && (
        <div className="overflow-x-auto rounded-md border">
          <table ref={table} aria-label={spec.title} className="w-full text-left text-[13px]">
            <thead className="bg-muted/50 text-muted-foreground">
              <tr>
                <th scope="col" className={TH}>Name</th>
                <th scope="col" className={TH}>Values</th>
                <th scope="col" className={`${TH} text-right`}>Order</th>
                <th scope="col" className={TH}>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {(searched ? visible.slice(0, SHOWN_MAX) : visible).flatMap((row, at) => {
                const gone = row.archived_at != null
                const from = provenance(row)
                return [
                  <tr key={row.id} data-name={row.name} className="border-t">
                    <td className={TD}>
                      <span className="inline-flex items-center gap-2">
                        {typeof row.rgba === 'string' && <RgbaSwatch rgba={row.rgba} size="md" approximate={row.rgba_basis === 'approximate'} />}
                        <span className={gone ? 'text-muted-foreground line-through' : 'font-medium'}>{row.name}</span>
                        {gone && <span className="text-[12px] text-muted-foreground">Archived</span>}
                        <IncompleteMark row={row} />
                      </span>
                      {Array.isArray(row.aliases) && row.aliases.length > 0 && (
                        <span className="mt-1 block">
                          <AliasList aliases={row.aliases as string[]} />
                        </span>
                      )}
                    </td>
                    <td className={`${TD} text-muted-foreground`}>
                      {details(spec.fields, row, names)}
                      {from && <span className="block text-[12px]">{from}</span>}
                    </td>
                    <td className={`${TD} text-right tabular-nums`}>{row.sort_order}</td>
                    <td className={`${TD} whitespace-nowrap text-right`}>
                      {!searched && !onlyIncomplete && (
                        <>
                          <Button type="button" size="xs" variant="ghost" data-move="-1" aria-label={`Move ${row.name} up`} disabled={at === 0} onClick={() => void move(at, -1)}>
                            <ArrowUpIcon />
                          </Button>
                          <Button type="button" size="xs" variant="ghost" data-move="1" aria-label={`Move ${row.name} down`} disabled={at === rows.length - 1} onClick={() => void move(at, 1)}>
                            <ArrowDownIcon />
                          </Button>
                        </>
                      )}
                      <Button type="button" size="xs" variant="ghost" aria-label={`Edit ${row.name}`} onClick={() => void open(row)}>
                        <PencilIcon /> Edit
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-label={`${gone ? 'Restore' : 'Archive'} ${row.name}`}
                        onClick={() => void run(() => write(kind, { archived: !gone }, row.id))}
                      >
                        {gone ? <ArchiveRestoreIcon /> : <ArchiveIcon />} {gone ? 'Restore' : 'Archive'}
                      </Button>
                    </td>
                  </tr>,
                  ...(draft?.id === row.id
                    ? [
                        <tr key={`${row.id}-edit`} className="border-t">
                          <td colSpan={4} className="p-2">
                            {/* On a phone the table scrolls sideways: the form stays in view at its left edge. */}
                            <div className="sticky left-2 max-w-[calc(100vw-3rem)] sm:static sm:max-w-none">
                              {form}
                              <section aria-label={`${row.name}: files, links and properties`} className="mt-3 grid gap-6 rounded-md border p-3 lg:grid-cols-2">
                                <AttachmentsPanel entity={`${spec.entity}:${row.id}`} />
                                <div className="flex flex-col gap-6">
                                  <LinksPanel entity={`${spec.entity}:${row.id}`} />
                                  {/* #8070: a material's datasheet values with their units, tests and sources. */}
                                  {kind === 'materials' && <ValueSources entity={`${spec.entity}:${row.id}`} schema={schema} />}
                                  <PropertiesPanel entity={`${spec.entity}:${row.id}`} hideKeys={definedKeys(schema)} />
                                </div>
                              </section>
                            </div>
                          </td>
                        </tr>,
                      ]
                    : []),
                ]
              })}
              {searched && visible.length > SHOWN_MAX && (
                <tr className="border-t">
                  <td colSpan={4} className="px-2 py-3 text-muted-foreground">
                    Showing {SHOWN_MAX.toLocaleString()} of {visible.length.toLocaleString()} {onlyIncomplete ? 'incomplete ' : ''}{family ? `${familyLabel(family).toLowerCase()} ` : ''}colours. Search{family ? '' : ' or pick a family'} to narrow the list.
                  </td>
                </tr>
              )}
              {onlyIncomplete && rows.length > 0 && visible.length === 0 && (
                <tr className="border-t">
                  <td colSpan={4} className="px-2 py-3 text-muted-foreground">
                    No row is incomplete.
                  </td>
                </tr>
              )}
              {rows.length === 0 && (
                <tr className="border-t">
                  <td colSpan={4} className="px-2 py-3 text-muted-foreground">
                    {asked ? `No colour matches "${asked}".` : `Nothing here yet. Add the first ${spec.title.toLowerCase().replace(/s$/, '')}.`}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
