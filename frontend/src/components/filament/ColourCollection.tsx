import { ChevronDownIcon, RefreshCwIcon } from 'lucide-react'
import { useState } from 'react'
import { listCatalog, listSpools, type CatalogRows, type Spool } from '../../api/filament'
import { filamentLinks } from '../../lib/filamentLinks'
import { failure } from '../../lib/mediaFiles'
import { sortByColour } from '../../lib/colourOrder'
import { useSortByColour } from '../../lib/colourSort'
import { useAsync } from '../../lib/useAsync'
import { cn } from '@/lib/utils'
import { AppLink } from '../AppLink'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { RgbaSwatch } from './RgbaSwatch'
import { spoolLook } from './spoolsQuery'
import { brandKeys, collection, spoolLines, type Line } from './colourCollection'

type Colour = CatalogRows['colours']

/**
 * #8071 — my collection: for one line (a brand, a material and a subtype), the catalog
 * colours a spool holds and the ones no spool holds (plan
 * `docs/superpowers/plans/2026-12-02-material-filters.md`, Rulings 8 to 11). Shown above the
 * Colours catalog. It reads nothing until the person opens it, and reads again on "Read again"
 * (no realtime topic follows the catalog or the spools).
 */
export function ColourCollection() {
  const [open, setOpen] = useState(false)
  return (
    <section aria-label="My collection" className="rounded-md border">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-[13px] focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <span className="font-medium">My collection</span>
        <span className="text-muted-foreground">the colours of a line you own, and the ones you do not</span>
        <ChevronDownIcon aria-hidden="true" className={cn('ml-auto size-4 text-muted-foreground transition-transform motion-reduce:transition-none', open && 'rotate-180')} />
      </button>
      {open && <Lines />}
    </section>
  )
}

/** The line a person sees first: the one with the most spools, then by name. */
const fullest = (lines: Line[]) => [...lines].sort((a, b) => b.spools.length - a.spools.length || a.name.localeCompare(b.name))[0]

function Lines() {
  const spools = useAsync(() => listSpools(), [])
  const brands = useAsync(() => listCatalog('brands', { includeArchived: true }), [])
  // Ruling 10: the whole colour catalog, once; `q` would drop a colour with no material name.
  const colours = useAsync(() => listCatalog('colours'), [])
  const [chosen, setChosen] = useState<string | null>(null)
  /** #11628: by colour, or by name. */
  const [byColour, setByColour] = useSortByColour('collection')

  const failed = spools.error ? { what: 'Your spools', error: spools.error } : brands.error ? { what: 'The brands', error: brands.error } : null
  if (failed) {
    return (
      <p role="alert" className="border-t px-3 py-2 text-[13px] text-warn">
        {failed.what} could not be loaded: {failure(failed.error)}
      </p>
    )
  }
  if (!spools.data || !brands.data) return <p className="border-t px-3 py-2 text-[13px] text-muted-foreground">Loading your spools…</p>
  const lines = spoolLines(spools.data)
  if (lines.length === 0) {
    return <p className="border-t px-3 py-2 text-[13px] text-muted-foreground">No spool has a brand and a material yet. Give your spools a type to see their lines here.</p>
  }
  const line = lines.find((one) => one.key === chosen) ?? fullest(lines)!
  const brand = brands.data.find((one) => one.id === line.brandId)
  const readAgain = () => {
    spools.refresh()
    brands.refresh()
    colours.refresh()
  }
  return (
    <div className="flex flex-col gap-3 border-t px-3 py-3 text-[13px]">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex flex-wrap items-center gap-2">
          <span>Line</span>
          <Select value={line.key} onValueChange={setChosen}>
            <SelectTrigger size="sm" aria-label="Line" className="min-w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {lines.map((one) => (
                <SelectItem key={one.key} value={one.key}>
                  {one.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <label className="flex items-center gap-2 text-muted-foreground">
          <Checkbox checked={byColour} aria-label="Sort by colour" onCheckedChange={(on) => setByColour(on === true)} />
          Sort by colour
        </label>
        <Button type="button" size="xs" variant="ghost" onClick={readAgain} className="ml-auto">
          <RefreshCwIcon aria-hidden="true" />
          Read again
        </Button>
      </div>
      {colours.error ? (
        <p role="alert" className="text-warn">
          The colours could not be loaded: {failure(colours.error)}
        </p>
      ) : !colours.data ? (
        <p className="text-muted-foreground">Loading the colours…</p>
      ) : (
        <LineColours line={line} colours={colours.data} brands={brandKeys(brand ?? { name: line.brand })} byColour={byColour} />
      )}
    </div>
  )
}

const lookOf = (colour: Colour) => ({ rgba: colour.rgba, extra: colour.extra_colours })

function LineColours({ line, colours, brands, byColour }: { line: Line; colours: readonly Colour[]; brands: Set<string>; byColour: boolean }) {
  const found = collection(line, colours, brands)
  const owned = byColour ? sortByColour(found.owned, (one) => lookOf(one.colour)) : found.owned
  const missing = byColour ? sortByColour(found.missing, lookOf) : found.missing
  const uncatalogued = byColour ? sortByColour(found.uncatalogued, spoolLook) : found.uncatalogued
  const total = owned.length + missing.length
  return (
    <div className="flex flex-col gap-3">
      {total === 0 ? (
        <p className="text-muted-foreground">The catalog has no colour of this line. Add its colours in the Colours list below, then read again.</p>
      ) : (
        <>
          <p>
            <span className="font-medium tabular-nums">{`${owned.length} of ${total} colours owned`}</span>
          </p>
          <Group title="Owned" label="Owned colours" empty="No colour of this line is on a spool.">
            {owned.map(({ colour, spools }) => (
              <Tile key={colour.id} name={colour.name} rgba={colour.rgba} approximate={colour.rgba_basis === 'approximate'}>
                <Numbers spools={spools} />
              </Tile>
            ))}
          </Group>
          <Group title="Missing" label="Missing colours" empty="You own every colour of this line." missing>
            {missing.map((colour) => (
              <Tile key={colour.id} name={colour.name} rgba={colour.rgba} approximate={colour.rgba_basis === 'approximate'} missing />
            ))}
          </Group>
        </>
      )}
      {uncatalogued.length > 0 && (
        <Group title="Not in the catalog" label="Spools not in the catalog" empty="">
          {uncatalogued.map((spool) => (
            <Tile key={spool.id} name={spool.effective?.colour_name ?? 'No colour name'} rgba={spool.effective?.rgba ?? null}>
              <Numbers spools={[spool]} />
            </Tile>
          ))}
        </Group>
      )}
    </div>
  )
}

function Group({ title, label, empty, missing = false, children }: { title: string; label: string; empty: string; missing?: boolean; children: React.ReactNode[] }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h4 className={cn('font-medium', missing && 'text-muted-foreground')}>
        {title} <span className="tabular-nums text-muted-foreground">({children.length})</span>
      </h4>
      {children.length === 0 ? (
        <p className="text-muted-foreground">{empty}</p>
      ) : (
        <ul aria-label={label} className="grid grid-cols-[repeat(auto-fill,minmax(10rem,1fr))] gap-1.5">
          {children}
        </ul>
      )}
    </div>
  )
}

/** A colour as a sample chip: solid when a spool holds it, an empty dashed slot when none does. */
function Tile({ name, rgba, approximate = false, missing = false, children }: { name: string; rgba: string | null; approximate?: boolean; missing?: boolean; children?: React.ReactNode }) {
  return (
    <li data-name={name} className={cn('flex items-center gap-2 rounded-md border px-2 py-1.5', missing && 'border-dashed text-muted-foreground')}>
      {rgba ? <RgbaSwatch rgba={rgba} size="sm" approximate={approximate} className={cn(missing && 'opacity-60')} /> : <span aria-hidden="true" className="size-4 rounded-full border border-dashed" />}
      <span className="min-w-0 flex-1 truncate" title={name}>
        {name}
      </span>
      {children}
    </li>
  )
}

function Numbers({ spools }: { spools: Spool[] }) {
  return (
    <span className="flex shrink-0 gap-1 tabular-nums">
      {spools.map((spool) => (
        <AppLink key={spool.id} href={filamentLinks.spool(spool.id)} className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
          #{spool.number}
        </AppLink>
      ))}
    </span>
  )
}
