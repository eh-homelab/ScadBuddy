import type { Location, LocationCreate, LocationNode, LocationPatch } from '../../api/filament'
import type { Place as PlaceChoice } from '../../pages/inventory/places'

/**
 * #9830 — the rules of the place editor (`LocationEditor.tsx`), which the Locations tab and a
 * place's page share.
 *
 * What a place is to the printer: a person's own `place`, a printer's own place (`printer_root`),
 * an AMS `unit` (not the external holder, AMS 255) or a `tray`, which the printer's reports name
 * and place.
 */
export type Role = 'place' | 'printer' | 'unit' | 'tray'

export function roleOf(place: Pick<Location, 'printer_id' | 'printer_root' | 'ams_id' | 'tray_id'>): Role {
  if (place.printer_id == null) return 'place'
  if (place.printer_root) return 'printer'
  if (place.ams_id != null && place.ams_id !== 255 && place.tray_id == null) return 'unit'
  return 'tray'
}

export type Field = 'name' | 'kind_id' | 'parent_id' | 'identifier' | 'capacity' | 'note' | 'station'

/**
 * #9827 — the `LocationPatch` fields a person changes on each role. A printer's place takes its
 * name from the printer and its kind from capture, so only where it stands and its note change;
 * capture hangs a unit under its printer, so a unit keeps its parent and takes a name and a note.
 */
const EDITS: Record<Role, readonly Field[]> = {
  place: ['name', 'kind_id', 'parent_id', 'identifier', 'capacity', 'note', 'station'],
  printer: ['parent_id', 'note'],
  unit: ['name', 'note'],
  tray: [],
}

/** The fields the editor shows and sends for `place`; a new place (`null`) is a person's. */
export const editsOf = (place: Location | null): readonly Field[] => EDITS[place ? roleOf(place) : 'place']

/**
 * The places `self` can go into, by path: not itself or a place under it (the API's 409 loop),
 * not an archived one, and not a printer's (a tray or a unit holds spools, not places). The
 * `current` parent is still shown, first, when the rule leaves it out (a printer's place).
 */
export function parentChoices(nodes: readonly LocationNode[], self: string | null, current?: PlaceChoice): PlaceChoice[] {
  const walk = (level: readonly LocationNode[], trail: string[]): PlaceChoice[] =>
    level.flatMap((node) => {
      if (node.id === self || node.archived_at) return []
      const path = [...trail, node.name]
      return [...(node.printer_id == null ? [{ id: node.id, name: path.join(' / ') }] : []), ...walk(node.children ?? [], path)]
    })
  const choices = walk(nodes, [])
  return current && !choices.some((choice) => choice.id === current.id) ? [current, ...choices] : choices
}

/** The form's text, as typed. */
export interface Draft {
  name: string
  kind_id: string
  parent_id: string | null
  identifier: string
  capacity: string
  note: string
  station: boolean
}

/** The draft of `place`, or of a new place of kind `kindId`. */
export const draftOf = (place: Location | null, kindId: string): Draft => ({
  name: place?.name ?? '',
  kind_id: place?.kind_id ?? kindId,
  parent_id: place?.parent_id ?? null,
  identifier: place?.identifier ?? '',
  capacity: place?.capacity == null ? '' : String(place.capacity),
  note: place?.note ?? '',
  station: place?.station ?? false,
})

/**
 * Why the capacity text is refused, or `null`: it is empty or a whole number of 1 or more.
 * `unreadable` is the field's `validity.badInput`: a number field holding text the browser cannot
 * parse (`1e`) gives its value as empty, which must not save as no capacity (#9843).
 */
export function capacityProblem(text: string, unreadable = false): string | null {
  const capacity = text.trim()
  return unreadable || (capacity && !(/^\d+$/.test(capacity) && Number(capacity) >= 1)) ? 'Capacity is a whole number of spools, 1 or more, or empty.' : null
}

/** The draft as the API's values: trimmed, and a blank label, capacity or note as none. */
function valuesOf(draft: Draft): Record<Field, string | number | boolean | null> {
  const capacity = draft.capacity.trim()
  return {
    name: draft.name.trim(),
    kind_id: draft.kind_id,
    parent_id: draft.parent_id,
    identifier: draft.identifier.trim() || null,
    capacity: capacity ? Number(capacity) : null,
    note: draft.note.trim() || null,
    station: draft.station,
  }
}

/**
 * The PATCH of `place`'s `fields` that `draft` changes, and no other: a field sent as it was would
 * still count as an edit of it. A stored blank label or note counts as none, as the draft's does;
 * any other stored text is compared as stored, so a save strips the spaces around it (#9839).
 */
export function patchOf(place: Location, draft: Draft, fields: readonly Field[]): LocationPatch {
  const values = valuesOf(draft)
  return Object.fromEntries(fields.filter((field) => values[field] !== storedOf(place, field)).map((field) => [field, values[field]]))
}

/** `place`'s value of `field` as a draft would give it: a blank label or note is none. */
const storedOf = (place: Location, field: Field) => (field === 'identifier' || field === 'note' ? place[field] || null : place[field])

/**
 * #9843 — the fields of `patchOf(opened, draft, fields)` that `current` (the place as reloaded) also
 * changed since `opened`, to a value other than the draft's: a save would write over that change.
 */
export function conflictsOf(opened: Location, current: Location, draft: Draft, fields: readonly Field[]): Field[] {
  const values = valuesOf(draft)
  return Object.keys(patchOf(opened, draft, fields))
    .map((key) => key as Field)
    .filter((field) => storedOf(current, field) !== storedOf(opened, field) && storedOf(current, field) !== values[field])
}

/** Every field: a person's place edits them all. */
const FIELDS = EDITS.place

/**
 * #9845 — the editor's place and draft after `current` (the place as reloaded) arrives: each field
 * the person has not changed (not in `patchOf(opened, draft, …)`) that `current` changed takes
 * `current`'s value in both, so the form shows it and a save still sends only the person's
 * changes. A field the person changed keeps the draft and `opened`'s value, so `conflictsOf` can
 * name it. With no such field, it answers `opened` and `draft` themselves.
 */
export function rebaseOf(opened: Location, current: Location, draft: Draft): { opened: Location; draft: Draft } {
  const edited = new Set(Object.keys(patchOf(opened, draft, FIELDS)))
  const moved = FIELDS.filter((field) => !edited.has(field) && storedOf(current, field) !== storedOf(opened, field))
  if (moved.length === 0) return { opened, draft }
  const reloaded = draftOf(current, draft.kind_id)
  return {
    opened: { ...opened, ...Object.fromEntries(moved.map((field) => [field, current[field]])) },
    draft: { ...draft, ...Object.fromEntries(moved.map((field) => [field, reloaded[field]])) },
  }
}

/** A new place's body: its name, its kind, and each other field the draft gives. */
export function createOf(draft: Draft): LocationCreate {
  const values = valuesOf(draft)
  const body: LocationCreate = { name: values.name as string, kind_id: draft.kind_id, sort_order: 0 }
  for (const key of ['parent_id', 'identifier', 'capacity', 'note'] as const) {
    if (values[key] !== null) Object.assign(body, { [key]: values[key] })
  }
  if (draft.station) body.station = true
  return body
}
