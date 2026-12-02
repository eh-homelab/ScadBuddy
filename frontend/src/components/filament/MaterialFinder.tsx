import { CheckIcon, ChevronDownIcon, RefreshCwIcon } from 'lucide-react'
import { useState } from 'react'
import { listCatalog } from '../../api/filament'
import { failure } from '../../lib/mediaFiles'
import { useAsync } from '../../lib/useAsync'
import { cn } from '@/lib/utils'
import { entityApi, type PropertyValue } from '../entities/api'
import { BasisBadge } from '../entities/ValueSources'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { compareRows, type Side } from './materialCompare'
import {
  EMPTY_FILTERS,
  FLAGS,
  MINIMUMS,
  USE_PRESETS,
  filterMaterials,
  presetOf,
  valueOf,
  type FlagKey,
  type Material,
  type MaterialDetails,
  type MaterialFilters,
  type MaterialValues,
  type MinimumKey,
} from './materialFilters'
import { TD, TH } from './formClasses'

/**
 * #8071 — find a material by use or by value, and compare two (plan
 * `docs/superpowers/plans/2026-12-02-material-filters.md`). Shown above the Materials catalog.
 * It reads nothing until the person opens it: the materials, every material's property values
 * with their details and, for the two compared, their properties with units and sources. It
 * reads them again on "Read again" (no realtime topic follows the catalog or the properties).
 * A pick that the filters hide stays in the compare and is listed apart, with its Compare
 * toggle to unpick it.
 */
export function MaterialFinder() {
  const [open, setOpen] = useState(false)
  return (
    <section aria-label="Find a material" className="rounded-md border">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-[13px] focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <span className="font-medium">Find a material</span>
        <span className="text-muted-foreground">by use or by value, and compare two</span>
        <ChevronDownIcon aria-hidden="true" className={cn('ml-auto size-4 text-muted-foreground transition-transform motion-reduce:transition-none', open && 'rotate-180')} />
      </button>
      {open && <Finder />}
    </section>
  )
}

function Finder() {
  const materials = useAsync(() => listCatalog('materials'), [])
  const values = useAsync(() => entityApi.kindPropertiesDetailed('material'), [])
  const [filters, setFilters] = useState<MaterialFilters>(EMPTY_FILTERS)
  const [picked, setPicked] = useState<string[]>([])
  /** Bumped by "Read again", so the compare reads its two materials again too. */
  const [round, setRound] = useState(0)

  if (materials.error || values.error) {
    return (
      <p role="alert" className="border-t px-3 py-2 text-[13px] text-warn">
        The materials could not be loaded: {failure((materials.error ?? values.error)!)}
      </p>
    )
  }
  if (!materials.data || !values.data) return <p className="border-t px-3 py-2 text-[13px] text-muted-foreground">Loading the materials…</p>

  const all = materials.data
  const { values: known, details } = values.data
  const { matches, unknown } = filterMaterials(all, known, filters, details)
  const readAgain = () => {
    materials.refresh()
    values.refresh()
    setRound(round + 1)
  }
  const preset = presetOf(filters)
  const toggleFlag = (flag: FlagKey, on: boolean) =>
    setFilters({ ...filters, flags: on ? [...filters.flags, flag] : filters.flags.filter((one) => one !== flag) })
  const setMinimum = (key: MinimumKey, text: string) => {
    const minimums = { ...filters.minimums }
    if (text.trim() === '' || !Number.isFinite(Number(text))) delete minimums[key]
    else minimums[key] = Number(text)
    setFilters({ ...filters, minimums })
  }
  // Ruling 7: a third pick drops the oldest.
  const togglePick = (id: string) => setPicked(picked.includes(id) ? picked.filter((one) => one !== id) : [...picked, id].slice(-2))
  const pair = picked.map((id) => all.find((one) => one.id === id)).filter((one): one is Material => one !== undefined)
  const hidden = pair.filter((one) => !matches.includes(one))
  const pickButton = (material: Material) => (
    <Button type="button" size="xs" variant={picked.includes(material.id) ? 'secondary' : 'ghost'} aria-pressed={picked.includes(material.id)} onClick={() => togglePick(material.id)}>
      Compare {material.name}
    </Button>
  )

  return (
    <div className="flex flex-col gap-3 border-t px-3 py-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-muted-foreground">Start from a use</span>
        <div role="group" aria-label="Uses" className="flex flex-wrap gap-1">
          {USE_PRESETS.map((one) => (
            <Button key={one.id} type="button" size="xs" variant={preset === one.id ? 'secondary' : 'outline'} aria-pressed={preset === one.id} onClick={() => setFilters(one.filters)}>
              {one.label}
            </Button>
          ))}
        </div>
      </div>
      <fieldset className="flex flex-col gap-2">
        <legend className="sr-only">Filters</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
          {FLAGS.map(({ key, label }) => (
            <label key={key} className="flex items-center gap-1.5">
              <Checkbox checked={filters.flags.includes(key)} onCheckedChange={(on) => toggleFlag(key, on === true)} aria-label={label} />
              {label}
            </label>
          ))}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {MINIMUMS.map(({ key, label, unit }) => (
            <label key={key} className="flex items-center gap-1.5">
              <span>{label}</span>
              <Input
                type="number"
                inputMode="decimal"
                aria-label={`${label} (${unit})`}
                className="h-7 w-20 tabular-nums"
                value={filters.minimums[key] ?? ''}
                onChange={(event) => setMinimum(key, event.target.value)}
              />
              <span className="text-muted-foreground">{unit}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p aria-live="polite">
          {matches.length === 0 ? 'No material matches.' : `${matches.length} ${matches.length === 1 ? 'material matches' : 'materials match'}.`}
          {unknown > 0 && (
            <span className="text-muted-foreground">
              {' '}
              {unknown} more {unknown === 1 ? 'has' : 'have'} no value, or a value in another unit, for a filter. Add it in the material's properties below, then read again.
            </span>
          )}
        </p>
        {(filters.flags.length > 0 || Object.keys(filters.minimums).length > 0) && (
          <Button type="button" size="xs" variant="ghost" onClick={() => setFilters(EMPTY_FILTERS)}>
            Clear the filters
          </Button>
        )}
        <Button type="button" size="xs" variant="ghost" onClick={readAgain} className="ml-auto">
          <RefreshCwIcon aria-hidden="true" />
          Read again
        </Button>
      </div>
      <ul aria-label="Matching materials" className="divide-y rounded-md border">
        {matches.map((material) => (
          <li key={material.id} data-name={material.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2.5 py-1.5">
            <span className="min-w-24 font-medium">{material.name}</span>
            <span className="flex-1 text-muted-foreground">{facts(material, known, details)}</span>
            {pickButton(material)}
          </li>
        ))}
      </ul>
      {hidden.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="text-muted-foreground">Picked to compare, but the filters hide {hidden.length === 1 ? 'it' : 'them'}:</p>
          <ul aria-label="Picked, hidden by the filters" className="divide-y rounded-md border border-dashed">
            {hidden.map((material) => (
              <li key={material.id} data-name={material.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2.5 py-1.5">
                <span className="min-w-24 flex-1 font-medium">{material.name}</span>
                {pickButton(material)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {pair.length === 2 ? <Compare a={pair[0]!} b={pair[1]!} round={round} /> : <p className="text-muted-foreground">Pick two materials to compare them.</p>}
    </div>
  )
}

/** What a match shows beside its name: the values the filters read, where it has them, each in its own unit. */
function facts(material: Material, known: MaterialValues, details: MaterialDetails): string {
  const parts: string[] = []
  for (const { key, label, unit } of MINIMUMS) {
    const have = valueOf(material, known, key)
    if (typeof have === 'number') parts.push(`${label.replace('Lowest ', '')} ${have} ${details[material.id]?.[key]?.unit ?? unit}`)
  }
  for (const { key, label } of FLAGS) if (valueOf(material, known, key) === true) parts.push(label)
  return parts.join(', ')
}

function shown(side: Side): string {
  const value: PropertyValue | undefined = side.value
  if (value === undefined || value === null) return 'Not known'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  return side.unit ? `${String(value)} ${side.unit}` : String(value)
}

function Compare({ a, b, round }: { a: Material; b: Material; round: number }) {
  const properties = useAsync(() => Promise.all([entityApi.properties(`material:${a.id}`), entityApi.properties(`material:${b.id}`)]), [a.id, b.id, round])
  if (properties.error) {
    return (
      <p role="alert" className="text-warn">
        The values could not be loaded: {failure(properties.error)}
      </p>
    )
  }
  if (!properties.data) return <p className="text-muted-foreground">Loading the values…</p>
  const rows = compareRows(a, b, properties.data[0], properties.data[1])
  const cell = (side: Side, better: boolean) => (
    <td data-better={better || undefined} className={cn(TD, 'align-top', better && 'bg-ok/10')}>
      <span className={cn('inline-flex items-center gap-1 tabular-nums', side.value == null && 'text-muted-foreground', better && 'font-medium text-ok')}>
        {better && <CheckIcon aria-hidden="true" className="size-3.5" />}
        {shown(side)}
        {better && <span className="sr-only">Better</span>}
      </span>
      {side.basis && (
        <span className="ml-2">
          <BasisBadge basis={side.basis} />
        </span>
      )}
    </td>
  )
  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full text-left">
        <caption className="sr-only">{`${a.name} and ${b.name} compared`}</caption>
        <thead className="border-b bg-muted/40">
          <tr>
            <th scope="col" className={TH}>
              Value
            </th>
            <th scope="col" className={TH}>
              {a.name}
            </th>
            <th scope="col" className={TH}>
              {b.name}
            </th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.length === 0 ? (
            <tr>
              <td colSpan={3} className={cn(TD, 'text-muted-foreground')}>
                Neither material has a value to compare yet.
              </td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr key={row.key}>
                <th scope="row" className={cn(TH, 'align-top')}>
                  {row.label}
                </th>
                {cell(row.a, row.better === 'a')}
                {cell(row.b, row.better === 'b')}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  )
}
