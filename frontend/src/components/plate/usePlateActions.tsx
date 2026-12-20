import { useState, type ComponentType, type ReactNode } from 'react'
import { CombineIcon, CopyPlusIcon, PaletteIcon, SplitIcon, Trash2Icon, UngroupIcon } from 'lucide-react'
import type { DocPart, PlateDocument } from '../../api/plateDocument'
import type { Capabilities } from './capabilities'
import { DuplicateDialog } from './ObjectActions'
import { slotColour, type ShownObject } from './plateModel'
import type { PlateOp } from './usePendingOps'
import type { Selection } from './useSelection'

/** The most copies one `duplicate` makes: the save route's `plate_ops.py` `MAX_COPIES`. */
export const MAX_COPIES = 100

/** One filament slot a part can print with, in the plate's spool colour. */
export interface SlotChoice {
  slot: number
  colour: string
}

/**
 * One object or part action the host granted (spec §4.3). It is off, with `reason`, while the
 * selection does not fit it. `slots` and `pick` belong to the filament action, `run` to the rest.
 */
export interface PlateAction {
  key: 'delete' | 'duplicate' | 'split_to_objects' | 'split_to_parts' | 'merge' | 'filament'
  label: string
  icon: ComponentType<{ className?: string }>
  disabled: boolean
  reason?: string
  destructive?: boolean
  run?: () => void
  slots?: SlotChoice[]
  /** The target part's slot now. */
  current?: number
  pick?: (slot: number) => void
}

/**
 * The slots a part can take: each of the document's own `slots`, which the save route allows
 * (`plate_ops.py` `_set_filament`), drawn in `doc`'s colours.
 */
function slotChoices(doc: PlateDocument, slots: number): SlotChoice[] {
  const count = Math.max(slots, 1)
  return Array.from({ length: count }, (_, at) => ({ slot: at + 1, colour: slotColour(doc, at + 1) }))
}

/**
 * #6279 — the actions on the selection that the host's capabilities grant: delete (objects or
 * parts), duplicate with a count, split to objects, split to parts and merge (objects), and a
 * part's filament slot. Each one pushes one operation of the save route (#6276). `dialog` is the
 * duplicate count's dialog, drawn once by the editor for the toolbar and the context menu alike.
 */
export function usePlateActions({
  doc,
  objects,
  resplit = NONE,
  made = 0,
  selection,
  slots,
  capabilities,
  push,
}: {
  /** The document as the unsaved edits leave it (`plateModel.ts` `afterOps`). */
  doc: PlateDocument
  /** How many filament slots the document read has; a host's `filaments` may colour more. */
  slots: number
  objects: ShownObject[]
  /** Parts an unsaved `split_to_parts` may replace: no action may name them before a save. */
  resplit?: ReadonlySet<string>
  /** How many objects the unsaved edits add on save (`plateModel.ts` `afterOps`). */
  made?: number
  selection: Selection
  capabilities: Capabilities
  push: (op: PlateOp) => void
}): { actions: PlateAction[]; dialog: ReactNode } {
  const [duplicating, setDuplicating] = useState<ShownObject | null>(null)
  const { selected, mode } = selection
  // In print order, so a merge keeps the first object's place whichever was picked first.
  const chosen = mode === 'object' ? objects.filter(({ object }) => selected.has(object.id)) : []
  const one = chosen.length === 1 ? chosen[0]! : null
  const part = onePart(objects, selection)
  // The selection less what an earlier edit took away, which the save would refuse to find.
  const live = [...selected].filter((id) => id in doc.objects || id in doc.parts)
  const deletion = deleteBlock(doc, live, resplit, made)
  const actions: PlateAction[] = []

  if (capabilities.delete)
    actions.push({
      key: 'delete',
      label: 'Delete',
      icon: Trash2Icon,
      destructive: true,
      disabled: deletion !== null,
      reason: deletion ?? undefined,
      run: () => {
        push({ op: 'delete', ids: live })
        selection.clear()
      },
    })
  if (capabilities.duplicate)
    actions.push({
      key: 'duplicate',
      label: 'Duplicate…',
      icon: CopyPlusIcon,
      disabled: one === null,
      reason: 'Select one object',
      run: () => setDuplicating(one),
    })
  if (capabilities.split?.toObjects)
    actions.push({
      key: 'split_to_objects',
      label: 'Split to objects',
      icon: UngroupIcon,
      disabled: one === null,
      reason: 'Select one object',
      run: () => one && push({ op: 'split_to_objects', id: one.object.id }),
    })
  if (capabilities.split?.toParts)
    actions.push({
      key: 'split_to_parts',
      label: 'Split to parts',
      icon: SplitIcon,
      disabled: one === null,
      reason: 'Select one object',
      run: () => one && push({ op: 'split_to_parts', id: one.object.id }),
    })
  if (capabilities.merge)
    actions.push({
      key: 'merge',
      label: 'Merge',
      icon: CombineIcon,
      disabled: chosen.length < 2,
      reason: 'Select two or more objects',
      run: () => push({ op: 'merge', ids: chosen.map(({ object }) => object.id) }),
    })
  if (capabilities.filament)
    actions.push({
      key: 'filament',
      label: 'Filament',
      icon: PaletteIcon,
      disabled: part === null || resplit.has(part.id),
      reason: part === null ? 'Select one part' : RESPLIT,
      slots: part ? slotChoices(doc, slots) : [],
      current: part?.slot,
      pick: (slot) => part && slot !== part.slot && push({ op: 'set_filament', part: part.id, slot }),
    })

  const dialog = capabilities.duplicate ? (
    <DuplicateDialog
      target={duplicating}
      onClose={() => setDuplicating(null)}
      onConfirm={(count) => {
        if (duplicating) push({ op: 'duplicate', id: duplicating.object.id, count })
        setDuplicating(null)
      }}
    />
  ) : null
  return { actions, dialog }
}

const NONE: ReadonlySet<string> = new Set()

const RESPLIT = 'Save first: Split to parts may replace this part'

/**
 * Why Delete is off for the `live` ids, or null when it is on. The save route refuses a delete
 * that leaves the document no object (`plate_ops.py` `_delete`), which the `made` objects an
 * unsaved merge, split or duplicate adds first rule out, and the parts an unsaved split may
 * replace.
 */
function deleteBlock(
  doc: PlateDocument,
  live: readonly string[],
  resplit: ReadonlySet<string>,
  made: number,
): string | null {
  if (live.length === 0) return 'Select objects or parts first'
  if (live.some((id) => resplit.has(id))) return RESPLIT
  if (made > 0) return null
  const gone = new Set(live)
  // An object goes with its last part (`_delete`).
  const left = Object.values(doc.objects).some(
    (object) => !gone.has(object.id) && (object.parts.length === 0 || object.parts.some((id) => !gone.has(id))),
  )
  return left ? null : 'A plate keeps at least one object'
}

/** The one part the filament action sets: a selected part, or the part of a selected one-part object. */
function onePart(objects: ShownObject[], { selected, mode }: Selection): DocPart | null {
  if (selected.size !== 1) return null
  const [id] = selected
  for (const { object, parts } of objects) {
    if (mode === 'object' && object.id === id) return parts.length === 1 ? parts[0]! : null
    if (mode === 'part') {
      const part = parts.find((p) => p.id === id)
      if (part) return part
    }
  }
  return null
}

