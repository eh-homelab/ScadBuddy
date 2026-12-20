import type { MouseEvent } from 'react'
import { Settings2Icon } from 'lucide-react'
import type { PlateDocument } from '../../api/plateDocument'
import { cn } from '@/lib/utils'
import { ActionsContextMenu } from './ObjectActions'
import { hasSettings, slotColour, volumeLabel, type ShownObject } from './plateModel'
import type { PlateAction } from './usePlateActions'
import type { PickOptions, Selection } from './useSelection'

function pickOf(event: MouseEvent): PickOptions {
  return { shift: event.shiftKey, alt: event.altKey }
}

function SettingsMarker({ id, name }: { id: string; name: string }) {
  return (
    <span
      className="ml-auto shrink-0 text-muted-foreground"
      data-testid={`plate-settings-marker-${id}`}
      title={`${name} has its own settings`}
    >
      <Settings2Icon aria-hidden className="size-3.5" />
      <span className="sr-only">Has its own settings</span>
    </span>
  )
}

/**
 * #6277 — the plate's objects in print order, each with its parts when it has more than one
 * (spec §4.2). A row click selects as the viewport does: one selection for both. An object or
 * part with settings of its own carries a marker; a one-part object's row carries its part's.
 * Each row's context menu holds the host's granted `actions` (#6279), on a row the selection can
 * pick only, so the menu acts on the row it names.
 */
export function ObjectList({
  doc,
  objects,
  selection,
  actions = [],
}: {
  doc: PlateDocument
  objects: ShownObject[]
  selection: Selection
  actions?: PlateAction[]
}) {
  const { selected, mode, select } = selection
  const partActions = select === 'parts' || select === 'both' ? actions : []
  if (objects.length === 0) return <p className="p-3 text-sm text-muted-foreground">This plate holds no objects.</p>
  return (
    <ol className="space-y-1 text-[13px]" aria-label="Objects in print order" data-testid="plate-object-list">
      {objects.map(({ object, parts }, at) => {
        const group = object.group ? doc.groups[object.group] : undefined
        const objectOn = mode === 'object' && selected.has(object.id)
        const objectActions =
          select === 'objects' || select === 'both' || (select === 'parts' && parts.length === 1) ? actions : []
        return (
          <li key={object.id}>
            <ActionsContextMenu
              label={object.name}
              actions={objectActions}
              onOpen={() =>
                objectOn || selection.click(object.id, { partId: parts.length === 1 ? parts[0]!.id : undefined })
              }
            >
            <button
              type="button"
              data-testid={`plate-object-${object.id}`}
              aria-pressed={objectOn}
              onClick={(event) =>
                selection.click(object.id, { ...pickOf(event), partId: parts.length === 1 ? parts[0]!.id : undefined })
              }
              className={cn(
                'flex w-full items-center gap-2 rounded-md px-2 py-1 text-left hover:bg-muted/60',
                objectOn && 'bg-primary/15 text-foreground ring-1 ring-primary/40',
              )}
            >
              <span className="w-5 shrink-0 text-right tabular-nums text-muted-foreground">{at + 1}</span>
              <span className="min-w-0 truncate font-medium">{object.name}</span>
              {group && (
                <span className="shrink-0 truncate text-xs text-muted-foreground">in {group.name ?? 'an assembly'}</span>
              )}
              {(hasSettings(object) || (parts.length === 1 && hasSettings(parts[0]!))) && (
                <SettingsMarker id={object.id} name={object.name} />
              )}
            </button>
            </ActionsContextMenu>
            {parts.length > 1 && (
              <ul className="ml-7 border-l pl-2">
                {parts.map((part) => {
                  const partOn = mode === 'part' && selected.has(part.id)
                  const kind = volumeLabel(part)
                  return (
                    <li key={part.id}>
                      <ActionsContextMenu
                        label={part.name}
                        actions={partActions}
                        onOpen={() => partOn || selection.clickPart(part.id)}
                      >
                      <button
                        type="button"
                        data-testid={`plate-part-${part.id}`}
                        aria-pressed={partOn}
                        onClick={(event) => selection.clickPart(part.id, pickOf(event))}
                        className={cn(
                          'flex w-full items-center gap-2 rounded-md px-2 py-0.5 text-left hover:bg-muted/60',
                          partOn && 'bg-primary/15 ring-1 ring-primary/40',
                        )}
                      >
                        <span
                          aria-hidden
                          className="size-2.5 shrink-0 rounded-full ring-1 ring-border"
                          style={{ background: slotColour(doc, part.slot) }}
                        />
                        <span className="min-w-0 truncate">{part.name}</span>
                        {kind && <span className="shrink-0 text-xs text-muted-foreground">{kind}</span>}
                        {hasSettings(part) && <SettingsMarker id={part.id} name={part.name} />}
                      </button>
                      </ActionsContextMenu>
                    </li>
                  )
                })}
              </ul>
            )}
          </li>
        )
      })}
    </ol>
  )
}
