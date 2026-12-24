import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { api } from '../../api/client'
import type { SpoolType } from '../../api/filament'
import type { DensityFillRow, Filament, FilamentInput, SpoolImport, SpoolImportRow } from '../../api/types'
import { sortByColour } from '../../lib/colourOrder'
import { ariaSortOf, type ColourSort } from '../../lib/colourSort'
import { useAsync } from '../../lib/useAsync'
import { displayHex, swatchStyle } from '../../lib/filamentSwatch'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ColourSortHeader } from '../filament/ColourSortHeader'
import { LinkTypeDialog } from '../filament/LinkTypeDialog'
import { entityApi, type PropertyValue } from '../entities/api'
import { requiredOf } from '../entities/definedProperties'
import { RequiredKeysDialog } from '../entities/RequiredKeysDialog'
import { bookRowIds, linkTypeToBook, makeTypeFromBook, rankCandidates, type BookRowIds, type TypeCandidate } from '../filament/makeType'
import { DataTable, type Column } from '../records/DataTable'
import { refusalText } from './refusal'
import { filamentLinks } from '../../lib/filamentLinks'

type Draft = {
  material: string
  subtype: string
  brand: string
  colour_name: string
  colour: string
  cost_per_kg: string
  density_g_cm3: string
}

const EMPTY: Draft = { material: '', subtype: '', brand: '', colour_name: '', colour: '#FFFFFF', cost_per_kg: '', density_g_cm3: '' }
const DECIMAL = /^\d+(\.\d+)?$/

function draftOf(filament: Filament): Draft {
  return {
    material: filament.material,
    subtype: filament.subtype ?? '',
    brand: filament.brand ?? '',
    colour_name: filament.colour_name ?? '',
    colour: displayHex(filament.colour, filament.alpha),
    cost_per_kg: filament.cost_per_kg,
    density_g_cm3: filament.density_g_cm3 ?? '',
  }
}

/** The body a draft makes: an empty optional field is null, the decimals as typed. */
function bodyOf(draft: Draft): FilamentInput | string {
  if (!draft.material.trim()) return 'Enter the material, such as PLA.'
  const colour = draft.colour.trim()
  if (!/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(colour)) return 'Enter the colour as #RRGGBB, or #RRGGBBAA for a translucent filament.'
  if (!DECIMAL.test(draft.cost_per_kg.trim())) return 'Enter the cost per kilogram, such as 25.50.'
  if (draft.density_g_cm3.trim() && !DECIMAL.test(draft.density_g_cm3.trim())) return 'Enter the density in g/cm³, such as 1.24, or leave it empty.'
  const optional = (text: string) => (text.trim() ? text.trim() : null)
  return {
    material: draft.material.trim(),
    subtype: optional(draft.subtype),
    brand: optional(draft.brand),
    colour_name: optional(draft.colour_name),
    // #6209: `colour` stays #RRGGBB for the render; the alpha byte goes beside it.
    colour: colour.slice(0, 7),
    alpha: colour.length === 9 ? parseInt(colour.slice(7), 16) : 255,
    cost_per_kg: draft.cost_per_kg.trim(),
    density_g_cm3: optional(draft.density_g_cm3),
  }
}

/** `PLA Basic`, with the colour's name when it has one. */
export function filamentLabel(filament: { material: string; subtype?: string | null; colour_name?: string | null; brand?: string | null }): string {
  return [filament.brand, filament.material, filament.subtype, filament.colour_name].filter(Boolean).join(' ')
}

const ACTIONS: Record<SpoolImportRow['action'], string> = { created: 'added', updated: 'updated', unchanged: 'unchanged', skipped: 'skipped' }
const REASONS: Record<NonNullable<SpoolImportRow['reason']>, string> = {
  no_colour: 'its spools have only a colour name, no colour',
  no_price: 'neither its spools, its types nor the default cost gives a price',
  too_long: 'a name is longer than a filament record takes (100 characters)',
  colour_taken: 'another filament of it already has this colour',
}

const COST_KEPT: Record<NonNullable<SpoolImportRow['cost_kept']>, string> = {
  kept_manual: 'as set by hand',
  no_answer: 'as no spool, type or default cost gives a price',
}

/** One line of an import's answer: what happened to a filament, and the spread of its spools' prices. */
function importLine(row: SpoolImportRow): string {
  const name = filamentLabel(row) || row.material
  if (row.action === 'skipped') return `${name}: skipped, ${row.reason ? REASONS[row.reason] : 'nothing to import'}`
  const cost = row.cost_kept
    ? `, cost kept at ${row.cost_per_kg} per kg, ${COST_KEPT[row.cost_kept]}`
    : ` at ${row.action === 'updated' && row.previous_cost_per_kg !== row.cost_per_kg ? `${row.previous_cost_per_kg} → ${row.cost_per_kg}` : row.cost_per_kg} per kg`
  const spread = row.min_cost_per_kg && row.max_cost_per_kg ? ` (spools priced ${row.min_cost_per_kg} to ${row.max_cost_per_kg}; the cost follows the spool cost setting)` : ''
  const density = row.density_profile ? `; density ${row.density_g_cm3} g/cm³ from ${row.density_profile}` : ''
  const kept = row.reason === 'colour_taken' ? `; colour kept at ${row.colour}, as another filament of it already has its spools' colour` : ''
  return `${name}: ${ACTIONS[row.action]}${cost}${spread}${density}${kept}`
}

/**
 * Where a record's density came from (#6136, #6262 Task 9): a spool's own density, the
 * slicer preset its spools name, the preset the tray holding it reports, or a person. An
 * empty one says that an estimate of it is refused, never a bare dash.
 */
function densityText(f: Pick<Filament, 'density_g_cm3' | 'density_profile'>): { text: string; missing: boolean } {
  if (f.density_g_cm3) return { text: f.density_profile ? `${f.density_g_cm3} g/cm³, from ${f.density_profile}` : `${f.density_g_cm3} g/cm³`, missing: false }
  return { text: 'Not set: no estimate', missing: true }
}

function fillLine(row: DensityFillRow): string {
  const name = filamentLabel(row) || row.material
  return row.density_g_cm3 ? `${name}: filled, ${row.density_g_cm3} g/cm³ from ${row.density_profile}` : `${name}: no source (none of its spools has a density or names a preset, nor does its tray); enter its density`
}

/**
 * #4250 — the price book's filaments (spec 2026-10-18 §5.1, plan Ruling 4): what a
 * kilogram of each costs, and its density for the rough estimate. A record is never
 * deleted, only archived: a quote priced with it keeps its lines, and an item may still name it. "Show archived" lists the archived ones, each
 * with an Unarchive that brings the same record back (#4977). "Import from spools" makes
 * or updates one record per filament of ScadBuddy's spools (names and `#RRGGBBAA`, so an
 * opaque and a translucent spool are two records, #6316), and core's `price_book`
 * subscriber runs the same import when spools, spool types or price settings change
 * (#9301): a quote never reads spools (#4253, spec §8.3; #6262 Task 9: no Bambuddy needed, `spool_import` is
 * always true). Each density says where it came from; "Fill densities" writes into every
 * empty one the density its spools give: their own, else their slicer preset's, else
 * the preset's their tray reports (#6136).
 *
 * #6262 Task 16 (Decision 8): the Filament section's Types tab mounts this as its "Price
 * book" panel, the book's one UI. With `types`, each row shows the type it is linked to
 * (`SpoolType.filament_id`) as a link, or "Make a type" for a row with none. #7159: when a
 * type of the row's brand and colour exists, "Make a type" offers to link it instead
 * (`LinkTypeDialog`), naming each with its catalog `names` and its `spoolsOf` count.
 */
export function FilamentsEditor({
  types,
  names = new Map(),
  spoolsOf,
  onTypesChanged,
}: { types?: SpoolType[]; names?: ReadonlyMap<string, string>; spoolsOf?: ReadonlyMap<string, number>; onTypesChanged?: () => void } = {}) {
  const [showArchived, setShowArchived] = useState(false)
  const book = useAsync(() => api.priceBook(showArchived), [showArchived])
  const [draft, setDraft] = useState<Draft>(EMPTY)
  const [editing, setEditing] = useState<string | null>(null)
  /** The cost the open edit started with: a save sends `cost_per_kg` only when the person changed it. */
  const [openedCost, setOpenedCost] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [imported, setImported] = useState<SpoolImport | null>(null)
  const [filled, setFilled] = useState<DensityFillRow[] | null>(null)
  /** #7159: the row whose "Make a type" found types of its brand and colour, and its catalog ids. */
  const [choice, setChoice] = useState<{ row: Filament; ids: BookRowIds } | null>(null)
  // #7703: a new type is made with the keys its kind requires, asked first.
  const typeKeys = useAsync(() => entityApi.propertySchema('spool_type'), [])
  const typeSchema = typeKeys.data?.schema ?? {}
  const [askFor, setAskFor] = useState<Filament | null>(null)
  /**
   * #7344 R-7344-1: the choice's types come from the current `types`, so a reload while it is
   * open adds, drops or updates them; with none left the choice closes.
   */
  const candidates = choice && types ? rankCandidates(choice.row, choice.ids, types) : []
  if (choice && candidates.length === 0) setChoice(null)
  /** The newest `types`, for a click whose catalog reads end after a reload. */
  const latestTypes = useRef(types)
  useEffect(() => {
    latestTypes.current = types
  })
  const [linked, setLinked] = useState<string | null>(null)
  const filaments = book.data?.filaments ?? []
  /** #11628: the Colour header's sort; null is the book's own order. */
  const [sort, setSort] = useState<ColourSort>(null)
  const rows = sort ? sortByColour(filaments, (f) => ({ rgba: displayHex(f.colour, f.alpha), extra: f.extra_colours }), sort === '-colour') : filaments
  const emptyDensities = filaments.some((f) => !f.archived_at && !f.density_g_cm3)

  /** Each action starts with no error and no earlier link notice on screen. */
  function clearNotices() {
    setError(null)
    setLinked(null)
  }

  async function act(action: () => Promise<unknown>) {
    setBusy(true)
    clearNotices()
    try {
      await action()
      setDraft(EMPTY)
      setEditing(null)
      setOpenedCost(null)
      book.refresh()
    } catch (err) {
      setError(refusalText(err))
    } finally {
      setBusy(false)
    }
  }

  // Not `act`: a draft being typed stays.
  async function importSpools() {
    setBusy(true)
    clearNotices()
    try {
      setImported(await api.importSpools())
      book.refresh()
    } catch (err) {
      setError(refusalText(err))
    } finally {
      setBusy(false)
    }
  }

  /**
   * #7159 — "Make a type" first looks for types of the row's brand and colour (R-7159-1); with
   * one or more it opens the choice (R-7159-3), else it makes the type as before. Every click
   * comes here, so each row gets the check (R-7159-6). Not `act`: a draft being typed stays.
   */
  async function makeType(filament: Filament) {
    setBusy(true)
    clearNotices()
    try {
      const ids = types ? await bookRowIds(filament) : null
      // Ranked on the types of now, not of the click: an empty choice would close unseen.
      const now = latestTypes.current
      if (ids && now && rankCandidates(filament, ids, now).length > 0) setChoice({ row: filament, ids })
      else await makeNewType(filament)
    } catch (err) {
      setError(refusalText(err))
    } finally {
      setBusy(false)
    }
  }

  async function makeNewType(filament: Filament) {
    if (requiredOf(typeSchema).length > 0) {
      setAskFor(filament)
      return
    }
    try {
      await makeTypeFromBook(filament)
      onTypesChanged?.()
    } catch (err) {
      setError(refusalText(err))
    }
  }

  async function chooseNew(filament: Filament) {
    setBusy(true)
    clearNotices()
    setChoice(null)
    try {
      await makeNewType(filament)
    } finally {
      setBusy(false)
    }
  }

  /**
   * R-7159-4: only the type's cost; the server names the book row of the type's own identity.
   * R-7344-2: the answer's `filament_id` says which row that is, whatever the dialog forecast;
   * `null` when the book has none yet, which the price book import adds (#9301).
   */
  async function linkType(filament: Filament, candidate: TypeCandidate) {
    setBusy(true)
    clearNotices()
    setChoice(null)
    try {
      const type = await linkTypeToBook(candidate.type, filament)
      setLinked(
        type.filament_id === filament.id
          ? `Linked ${type.code} to ${filamentLabel(filament)}.`
          : type.filament_id === null
            ? `${type.code} now costs ${filament.cost_per_kg} per kg. The price book adds its own row at its next update, so ${filamentLabel(filament)} still has no type.`
            : `${type.code} now costs ${filament.cost_per_kg} per kg. It is linked to its own price book row, so ${filamentLabel(filament)} still has no type.`,
      )
      onTypesChanged?.()
      book.refresh()
    } catch (err) {
      setError(refusalText(err))
    } finally {
      setBusy(false)
    }
  }

  async function fillDensities() {
    setBusy(true)
    clearNotices()
    try {
      setFilled((await api.fillDensities()).rows)
      book.refresh()
    } catch (err) {
      setError(refusalText(err))
    } finally {
      setBusy(false)
    }
  }

  function save() {
    const body = bodyOf(draft)
    if (typeof body === 'string') {
      setError(body)
      return
    }
    if (!editing) {
      void act(() => api.createFilament(body))
      return
    }
    // A cost sent back unchanged would mark the row as set by hand and keep a stale price over an import's.
    const { cost_per_kg, ...rest } = body
    const patch = cost_per_kg === openedCost ? rest : body
    void act(() => api.updateFilament(editing, patch))
  }

  const field = (name: keyof Draft, label: string, extra: { width?: string; placeholder?: string; inputMode?: 'decimal' } = {}) => (
    <div className="flex flex-col gap-1">
      <Label htmlFor={`filament-${name}`}>{label}</Label>
      <Input
        id={`filament-${name}`}
        className={extra.width ?? 'w-28'}
        placeholder={extra.placeholder}
        inputMode={extra.inputMode}
        value={draft[name]}
        onChange={(event) => setDraft((was) => ({ ...was, [name]: event.target.value }))}
      />
    </div>
  )

  const columns: Column<Filament>[] = [
    {
      key: 'filament',
      header: 'Filament',
      className: 'break-words',
      cell: (f) => (
        <span className="inline-flex items-center gap-2">
          <span aria-hidden="true" data-testid="filament-swatch" className="inline-block size-3 shrink-0 rounded-sm border" style={swatchStyle(f)} />
          {filamentLabel(f)}
          {f.archived_at && <span className="text-xs text-muted-foreground">Archived</span>}
        </span>
      ),
    },
    {
      key: 'colour',
      header: <ColourSortHeader sort={sort} onSort={setSort} />,
      sort: ariaSortOf(sort),
      className: 'text-xs',
      cell: (f) => (
        <span className="inline-flex flex-col">
          <span className="font-mono">{displayHex(f.colour, f.alpha)}</span>
          {(f.effect || f.colour_source === 'manual') && (
            <span className="text-muted-foreground">{[f.effect, f.colour_source === 'manual' && 'set by hand'].filter(Boolean).join(', ')}</span>
          )}
        </span>
      ),
    },
    {
      key: 'cost',
      header: 'Cost per kg',
      className: 'sb-num',
      cell: (f) => (
        <span className="inline-flex flex-col">
          <span className="sb-num">{f.cost_per_kg}</span>
          {f.cost_source === 'manual' && <span data-testid="cost-set-by-hand" className="text-xs text-muted-foreground">set by hand</span>}
        </span>
      ),
    },
    {
      key: 'density',
      header: 'Density',
      cell: (f) => {
        const { text, missing } = densityText(f)
        return <span className={missing ? 'text-xs text-warn' : 'sb-num'}>{text}</span>
      },
    },
    ...(types
      ? [
          {
            key: 'type',
            header: 'Type',
            className: 'whitespace-nowrap',
            cell: (f: Filament) => {
              const linked = types.find((one) => one.filament_id === f.id)
              if (linked) {
                return (
                  <Link to={filamentLinks.type(linked.id)} className="underline-offset-4 hover:underline">
                    {linked.code}
                  </Link>
                )
              }
              if (f.archived_at) return <span className="text-xs text-muted-foreground">None</span>
              return (
                <Button size="xs" variant="outline" disabled={busy || typeKeys.loading} onClick={() => void makeType(f)} aria-label={`Make a type from ${filamentLabel(f)}`}>
                  Make a type
                </Button>
              )
            },
          } satisfies Column<Filament>,
        ]
      : []),
    {
      key: 'actions',
      header: <span className="sr-only">Actions</span>,
      className: 'whitespace-nowrap text-right',
      cell: (f) =>
        f.archived_at ? (
          <Button size="xs" variant="outline" disabled={busy} onClick={() => void act(() => api.unarchiveFilament(f.id))} aria-label={`Unarchive ${filamentLabel(f)}`}>
            Unarchive
          </Button>
        ) : (
          <span className="inline-flex gap-1">
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setEditing(f.id)
                setOpenedCost(f.cost_per_kg)
                setDraft(draftOf(f))
                clearNotices()
              }}
            >
              Edit
            </Button>
            {f.colour_source === 'manual' && f.spool_linked && book.data?.spool_import && (
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => void act(() => api.updateFilament(f.id, { colour_source: 'import' }))}
                aria-label={`Use the spool colour for ${filamentLabel(f)}`}
                title="The next Import from spools sets its colour from the spools"
              >
                Use spool colour
              </Button>
            )}
            {f.cost_source === 'manual' && book.data?.spool_import && (
              <Button
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() => void act(() => api.updateFilament(f.id, { cost_source: 'import' }))}
                aria-label={`Use the spools' cost for ${filamentLabel(f)}`}
                title="The next import from spools sets its cost from the spools"
              >
                Use spools' cost
              </Button>
            )}
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => void act(() => api.archiveFilament(f.id))} aria-label={`Archive ${filamentLabel(f)}`}>
              Archive
            </Button>
          </span>
        ),
    },
  ]

  return (
    <section className="flex flex-col gap-2" aria-label="Filaments">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium">Filaments</h4>
        <span className="inline-flex gap-1">
          {emptyDensities && book.data?.spool_import && (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void fillDensities()}>
              Fill densities
            </Button>
          )}
          {book.data?.spool_import && (
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void importSpools()}>
              Import from spools
            </Button>
          )}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        What a kilogram of each filament costs, in {book.data?.currency ?? 'the orders currency'}. A slice quote prices each colour at the filament it names; archiving one hides it from new quotes until it is unarchived.
      </p>
      <label className="flex items-center gap-2 text-xs text-muted-foreground">
        <Checkbox checked={showArchived} onCheckedChange={(checked) => setShowArchived(checked === true)} aria-label="Show archived" />
        Show archived
      </label>
      {book.error && (
        <p role="alert" className="text-[13px] text-warn">
          The price book could not be read: {book.error.message}
        </p>
      )}
      {filled && (
        <div role="status" aria-label="Density fill" className="text-xs text-muted-foreground">
          {filled.length === 0 ? (
            <p>Every filament has a density.</p>
          ) : (
            <ul className="list-disc pl-4">
              {filled.map((row) => (
                <li key={row.filament_id}>{fillLine(row)}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {imported && (
        <div role="status" aria-label="Spool import" className="text-xs text-muted-foreground">
          {imported.rows.length === 0 ? (
            <p>ScadBuddy has no spools to import.</p>
          ) : (
            <>
              {imported.method && <p>Costs by the {imported.method === 'newest' ? 'newest spool' : 'average of the spools left'} (the spool cost setting).</p>}
              <ul className="list-disc pl-4">
                {imported.rows.map((row) => (
                  <li key={row.filament_id ?? `${row.spool_ids.join(',')}|${(row.type_ids ?? []).join(',')}`}>{importLine(row)}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      <DataTable
        label="Filaments"
        columns={columns}
        rows={rows}
        rowKey={(f) => f.id}
        rowTestId={(f) => `filament-${f.id}`}
        empty="No filaments yet. Add the ones you price prints with."
      />
      <form
        className="flex flex-wrap items-end gap-2"
        aria-label={editing ? 'Edit filament' : 'Add a filament'}
        onSubmit={(event) => {
          event.preventDefault()
          save()
        }}
      >
        {field('material', 'Material', { placeholder: 'PLA' })}
        {field('subtype', 'Subtype', { placeholder: 'Basic' })}
        {field('brand', 'Brand', { placeholder: 'Bambu' })}
        {field('colour_name', 'Colour name', { width: 'w-36', placeholder: 'Jade White' })}
        {field('colour', 'Colour', { width: 'w-28', placeholder: '#FFFFFF' })}
        {field('cost_per_kg', 'Cost per kg', { width: 'w-24', placeholder: '25.50', inputMode: 'decimal' })}
        {field('density_g_cm3', 'Density g/cm³', { width: 'w-24', placeholder: '1.24', inputMode: 'decimal' })}
        <Button type="submit" size="sm" disabled={busy}>
          {editing ? 'Save filament' : 'Add filament'}
        </Button>
        {editing && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setEditing(null)
              setOpenedCost(null)
              setDraft(EMPTY)
            }}
          >
            Cancel
          </Button>
        )}
      </form>
      {linked && (
        <p role="status" aria-label="Type link" className="text-[13px] text-muted-foreground">
          {linked}
        </p>
      )}
      {error && (
        <p role="alert" className="text-[13px] text-warn">
          {error}
        </p>
      )}
      {choice && candidates.length > 0 && (
        <LinkTypeDialog
          row={choice.row}
          label={filamentLabel(choice.row)}
          candidates={candidates}
          names={names}
          spoolsOf={spoolsOf}
          busy={busy}
          onLink={(candidate) => void linkType(choice.row, candidate)}
          onMake={() => void chooseNew(choice.row)}
          onClose={() => setChoice(null)}
        />
      )}
      <RequiredKeysDialog
        schema={typeSchema}
        title="The new type needs these properties"
        action="Create type"
        open={askFor !== null}
        onCancel={() => setAskFor(null)}
        onSubmit={async (properties: Record<string, PropertyValue>) => {
          // The dialog marks the fields from the server's refusal; a refused type adds no catalog row (#8228).
          await makeTypeFromBook(askFor!, properties)
          setAskFor(null)
          onTypesChanged?.()
        }}
      />
    </section>
  )
}
