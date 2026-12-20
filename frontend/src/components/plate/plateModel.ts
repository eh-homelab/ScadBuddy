import * as THREE from 'three'
import type { DocObject, DocPart, Matrix34, PlateDocument } from '../../api/plateDocument'
import { previewOpacity } from '../../lib/rgba'
import type { PlateOp } from './usePendingOps'

/**
 * A 3MF transform's 12 numbers as a three.js matrix. The numbers are the 3x3's columns, then
 * the translation (`backend/scadbuddy/render/plate_document.py` `_matrix34`).
 */
export function matrixOf(values: Matrix34): THREE.Matrix4 {
  const [a, b, c, d, e, f, g, h, i, x, y, z] = values as [number, number, number, number, number, number, number, number, number, number, number, number]
  return new THREE.Matrix4().set(a, d, g, x, b, e, h, y, c, f, i, z, 0, 0, 0, 1)
}

/** A part's place on the plate: its object's transform, then its own in the object. */
export function partMatrix(object: DocObject, part: DocPart): THREE.Matrix4 {
  return matrixOf(object.transform).multiply(matrixOf(part.transform))
}

export interface ShownObject {
  object: DocObject
  parts: DocPart[]
}

/** The objects of the document's plate at `index`, in print order, each with its parts. */
export function plateObjects(doc: PlateDocument, index: number): ShownObject[] {
  const plate = doc.plates[index]
  if (!plate) return []
  return plate.objects.flatMap((id) => {
    const object = doc.objects[id]
    if (!object) return []
    return [{ object, parts: object.parts.flatMap((partId) => (doc.parts[partId] ? [doc.parts[partId]] : [])) }]
  })
}

/** The colour slot `slot` (1-based) prints in, or grey when the document names none. */
export function slotColour(doc: PlateDocument, slot: number): string {
  const colour = doc.filaments[slot - 1]
  return colour && /^#[0-9a-f]{6}/i.test(colour) ? colour.slice(0, 7) : '#9aa3ad'
}

/** How a part is drawn: its slot's colour, a translucent slot's alpha (#9636), and a non-printed part faint. */
export function partLook(doc: PlateDocument, part: DocPart): { colour: string; opacity: number; translucent: boolean } {
  const opacity = part.volume_type === 'part' ? previewOpacity(doc.filaments[part.slot - 1]) : GHOST_OPACITY
  return { colour: slotColour(doc, part.slot), opacity, translucent: opacity < 1 }
}

/** The opacity of a modifier, a negative part or a support blocker or enforcer. */
const GHOST_OPACITY = 0.3

/** The document with each slot's colour that `filaments` names in place of its own (slot 1 first; `null` keeps it). */
export function withFilaments(doc: PlateDocument, filaments: readonly (string | null)[] | undefined): PlateDocument {
  if (!filaments || filaments.every((colour) => colour === null)) return doc
  const count = Math.max(doc.filaments.length, filaments.length)
  return {
    ...doc,
    filaments: Array.from({ length: count }, (_, at) => filaments[at] ?? doc.filaments[at] ?? ''),
  }
}

/**
 * The document as the unsaved ops leave it, so far as the browser can tell (#10954): a `delete`,
 * a `merge` and a `split_to_objects` take their objects and parts out as the save route does
 * (`backend/scadbuddy/render/plate_ops.py` `_delete`, `_merge`, `_split_to_objects`); an object
 * whose last part a `delete` takes goes too. What those ops make (a merged object, the split
 * pieces, a duplicate's copies) exists only once the save writes it, so it is not shown.
 * `resplit` holds the parts of each object a `split_to_parts` names: the save may give them new
 * ids, so no later op may name them. Plates stay, empty or not, so the plate chooser keeps its places.
 */
export function afterOps(
  doc: PlateDocument,
  ops: readonly PlateOp[],
): { doc: PlateDocument; resplit: ReadonlySet<string>; made: number } {
  if (ops.length === 0) return { doc, resplit: new Set(), made: 0 }
  const objects: Record<string, DocObject> = { ...doc.objects }
  const parts: Record<string, DocPart> = { ...doc.parts }
  const resplit = new Set<string>()
  // The objects the save adds (`plate_ops.py` `_merge`, `_split_to_objects`, `_duplicate`): not
  // drawn before the save, but they keep the document from being left with no object.
  let made = 0
  const ownerOf = new Map<string, string>()
  for (const object of Object.values(doc.objects)) for (const part of object.parts) ownerOf.set(part, object.id)
  const removeObject = (id: string) => {
    const object = objects[id]
    if (!object) return
    for (const part of object.parts) delete parts[part]
    delete objects[id]
  }
  const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [])
  for (const op of ops) {
    if (op.op === 'delete') {
      for (const id of ids(op.ids)) {
        if (objects[id]) removeObject(id)
        else if (parts[id]) {
          delete parts[id]
          const ownerId = ownerOf.get(id)
          const owner = ownerId === undefined ? undefined : objects[ownerId]
          if (!owner) continue
          const left = owner.parts.filter((part) => part !== id)
          if (left.length === 0) removeObject(owner.id)
          else objects[owner.id] = { ...owner, parts: left }
        }
      }
    } else if (op.op === 'merge') {
      const present = ids(op.ids).filter((id) => objects[id])
      if (present.length > 0) made += 1
      for (const id of present) removeObject(id)
    } else if (op.op === 'split_to_objects' && typeof op.id === 'string') {
      const object = objects[op.id]
      if (object) made += object.parts.length
      removeObject(op.id)
    } else if (op.op === 'duplicate' && typeof op.id === 'string') {
      if (objects[op.id] && typeof op.count === 'number') made += op.count
    } else if (op.op === 'split_to_parts' && typeof op.id === 'string') {
      for (const part of objects[op.id]?.parts ?? []) resplit.add(part)
    }
  }
  const plates = doc.plates.map((plate) => ({ ...plate, objects: plate.objects.filter((id) => objects[id]) }))
  return { doc: { ...doc, plates, objects, parts }, resplit, made }
}

/** Whether an object or a part has settings of its own (spec §4.2's marker). */
export function hasSettings(thing: { settings: Record<string, string> }): boolean {
  return Object.keys(thing.settings).length > 0
}

/** What a part does in the slice, said for a person; null for a printed part. */
export function volumeLabel(part: DocPart): string | null {
  switch (part.volume_type) {
    case 'negative_volume':
      return 'Negative volume'
    case 'modifier':
      return 'Modifier'
    case 'support_blocker':
      return 'Support blocker'
    case 'support_enforcer':
      return 'Support enforcer'
    default:
      return null
  }
}

/** A point on the screen, in the viewport's CSS pixels. */
export interface ScreenPoint {
  x: number
  y: number
}

/** A drag's rectangle, from its start to its end, in any direction. */
export interface ScreenBox {
  from: ScreenPoint
  to: ScreenPoint
}

/** The objects whose centre on the screen lies inside the box. */
export function objectsInBox(centres: ReadonlyMap<string, ScreenPoint>, box: ScreenBox): string[] {
  const left = Math.min(box.from.x, box.to.x)
  const right = Math.max(box.from.x, box.to.x)
  const top = Math.min(box.from.y, box.to.y)
  const bottom = Math.max(box.from.y, box.to.y)
  return [...centres].filter(([, p]) => p.x >= left && p.x <= right && p.y >= top && p.y <= bottom).map(([id]) => id)
}
