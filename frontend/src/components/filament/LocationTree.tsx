import { ArchiveIcon, ArchiveRestoreIcon, PencilIcon, PrinterIcon } from 'lucide-react'
import { Link } from 'react-router'
import type { LocationNode, Sensor, Spool } from '../../api/filament'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { LocationSensors } from './LocationSensors'
import { filamentLinks } from '../../lib/filamentLinks'
import { EntityLink } from './EntityLink'

export interface LocationTreeProps {
  nodes: LocationNode[]
  /** Each place's name for its kind. */
  kinds: ReadonlyMap<string, string>
  /** The unarchived spools in each place, by place id. */
  spoolsAt: ReadonlyMap<string, Spool[]>
  /** The unarchived sensors in each place, by place id. */
  sensorsAt: ReadonlyMap<string, Sensor[]>
  onSensorsChanged: () => void
  onEdit: (node: LocationNode) => void
  onArchive: (node: LocationNode, archived: boolean) => void
  /** #9828: the places the filters show; a place outside it is drawn greyed, for the path to a match. */
  matches: ReadonlySet<string>
  /** The shown places' ids in the order drawn, for "Select all shown". */
  shown: readonly string[]
  selected: ReadonlySet<string>
  onSelect: (ids: readonly string[], on: boolean) => void
  /** The history state the labels page's Back reads. */
  back: { back: string }
}

/** What a spool is called in a place's list: its number and colour. */
const spoolLabel = (spool: Spool) => `#${spool.number} ${spool.effective?.colour_name ?? spool.names?.material ?? ''}`.trim()

type TreeProps = Omit<LocationTreeProps, 'nodes' | 'shown'>

/** A parent the filters hide, kept greyed so its matching places keep their path. */
function PathOnly({ node, ...tree }: TreeProps & { node: LocationNode }) {
  return (
    <li data-place={node.id} data-match="false">
      <div className="py-1.5 text-muted-foreground">
        <EntityLink to={filamentLinks.location(node.id)} className="text-muted-foreground">
          {node.name}
        </EntityLink>
      </div>
      <Children node={node} {...tree} />
    </li>
  )
}

function Children({ node, ...tree }: TreeProps & { node: LocationNode }) {
  if ((node.children ?? []).length === 0) return null
  return (
    <ul className="ml-4 border-l pl-3">
      {(node.children ?? []).map((child) =>
        tree.matches.has(child.id) ? <Place key={child.id} node={child} {...tree} /> : <PathOnly key={child.id} node={child} {...tree} />,
      )}
    </ul>
  )
}

function Place({ node, ...tree }: TreeProps & { node: LocationNode }) {
  // A tray is the printer's: the registry and Bambuddy name it, so it is not edited here.
  // An AMS unit's place (#7153, R-7153-8) is the one printer place a person renames here; its
  // Bambuddy label is set on the printer's card, and archiving it would only make a new one.
  const unit = node.printer_id != null && node.ams_id != null && node.ams_id !== 255 && node.tray_id == null
  const tray = node.printer_id != null && !unit
  const archived = node.archived_at != null
  const spools = tree.spoolsAt.get(node.id) ?? []
  return (
    <li data-place={node.id} data-match="true">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
        <Checkbox aria-label={`Select ${node.name}`} checked={tree.selected.has(node.id)} onCheckedChange={(on) => tree.onSelect([node.id], on === true)} />
        {/* The name opens the place's own page (#6955); the spools in it are `filamentLinks.locationSpools`. */}
        <EntityLink to={filamentLinks.location(node.id)} className={archived ? 'font-medium text-muted-foreground line-through' : 'font-medium'}>
          {node.name}
        </EntityLink>
        {tree.kinds.has(node.kind_id) && (
          <EntityLink to={filamentLinks.catalog('location-kinds')} className="text-muted-foreground">
            {tree.kinds.get(node.kind_id)}
          </EntityLink>
        )}
        {node.identifier && <span className="text-muted-foreground">{node.identifier}</span>}
        <EntityLink
          to={filamentLinks.locationSpools(node.id)}
          aria-label={`${node.spool_count} ${node.spool_count === 1 ? 'spool' : 'spools'} in ${node.name}`}
          className="rounded-full bg-muted px-2 text-[12px] tabular-nums text-muted-foreground"
        >
          {node.spool_count}
          {node.capacity != null ? ` / ${node.capacity}` : ''}
        </EntityLink>
        {tray && <span className="text-[12px] text-muted-foreground">AMS tray, read only</span>}
        {archived && <span className="text-[12px] text-muted-foreground">Archived</span>}
        {unit && (
          <span className="ml-auto flex gap-1">
            <Button type="button" size="xs" variant="ghost" aria-label={`Edit ${node.name}`} onClick={() => tree.onEdit(node)}>
              <PencilIcon /> Edit
            </Button>
          </span>
        )}
        {!tray && !unit && (
          <span className="ml-auto flex gap-1">
            {/* #7167: a dry box is a place, so its label is the place label (#6955). */}
            <Button asChild size="xs" variant="ghost">
              <Link to={filamentLinks.locationLabel(node.id)} state={tree.back} aria-label={`Print label for ${node.name}`}>
                <PrinterIcon /> Print label
              </Link>
            </Button>
            <Button type="button" size="xs" variant="ghost" aria-label={`Edit ${node.name}`} onClick={() => tree.onEdit(node)}>
              <PencilIcon /> Edit
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={`${archived ? 'Restore' : 'Archive'} ${node.name}`}
              onClick={() => tree.onArchive(node, !archived)}
            >
              {archived ? <ArchiveRestoreIcon /> : <ArchiveIcon />} {archived ? 'Restore' : 'Archive'}
            </Button>
          </span>
        )}
      </div>
      {spools.length > 0 && (
        <ul className="flex flex-wrap gap-x-3 gap-y-0.5 pb-1.5 pl-4 text-[12px]">
          {spools.map((spool) => (
            <li key={spool.id}>
              <EntityLink to={filamentLinks.spool(spool.id)}>{spoolLabel(spool)}</EntityLink>
            </li>
          ))}
        </ul>
      )}
      {!archived && (
        <LocationSensors
          locationId={node.id}
          locationName={node.name}
          sensors={tree.sensorsAt.get(node.id) ?? []}
          canAdd={!tray && !unit}
          onChanged={tree.onSensorsChanged}
        />
      )}
      <Children node={node} {...tree} />
    </li>
  )
}

/**
 * #6262 — the places spools are kept, nested under their parents, each with its spools.
 * #9828: each shown place has a checkbox, and the header's "Select all shown" picks or drops
 * only the shown ones, as the Spools table's header box does.
 */
export function LocationTree({ nodes, shown, ...tree }: LocationTreeProps) {
  if (nodes.length === 0) return <p className="text-[13px] text-muted-foreground">No places yet. Add a room or a shelf to start.</p>
  const chosen = shown.filter((id) => tree.selected.has(id)).length
  return (
    <div className="rounded-md border text-[13px]">
      <label className="flex items-center gap-2 border-b bg-muted/50 px-3 py-1.5 text-muted-foreground">
        <Checkbox
          aria-label="Select all shown"
          checked={chosen > 0 && chosen === shown.length ? true : chosen > 0 ? 'indeterminate' : false}
          onCheckedChange={(on) => tree.onSelect(shown, on === true)}
        />
        Select all shown <span className="tabular-nums">({shown.length})</span>
      </label>
      <ul aria-label="Locations" className="px-3 py-1">
        {nodes.map((node) =>
          tree.matches.has(node.id) ? <Place key={node.id} node={node} {...tree} /> : <PathOnly key={node.id} node={node} {...tree} />,
        )}
      </ul>
    </div>
  )
}
