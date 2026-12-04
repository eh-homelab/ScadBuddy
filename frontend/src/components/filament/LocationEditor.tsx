import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import type { Location, LocationCreate, LocationNode, LocationPatch } from '../../api/filament'
import { PlaceSelect } from '../../pages/inventory/PlaceSelect'
import { capacityProblem, conflictsOf, createOf, draftOf, editsOf, parentChoices, patchOf, rebaseOf, type Draft, type Field } from './locationRules'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

/** What a save sends: a changed place's PATCH, with only the changed fields, or a new place's body. */
export type LocationChange = { id: string; patch: LocationPatch } | { id: null; create: LocationCreate }

export interface LocationEditorProps {
  /**
   * The place being changed, as last loaded; `null` for a new one. A field the person has not
   * changed shows the reloaded place's value (#9845); a save sends only the fields the person
   * changed, and names a field the reloaded place also changed (#9843).
   */
  place: Location | null
  /** The location kinds; `undefined` while they load. */
  kinds: readonly { id: string; name: string; dry_storage: boolean }[] | undefined
  /** The place tree "Inside" offers from (`parentChoices`); `undefined` while it loads. */
  nodes: readonly LocationNode[] | undefined
  /** The path of the place's parent, shown when "Inside" leaves that parent out; `undefined` while it loads. */
  parentPath?: string
  /** The kind's name, shown until the kinds load. */
  kindName?: string
  /** The form's accessible name. */
  label: string
  /** The submit button's text. */
  submitText: string
  /** Sends the change; a throw shows its `ApiError` detail in the form, which stays open. */
  onSave: (change: LocationChange) => Promise<void>
  /** Closes the form; a save that changes nothing calls it too, and sends nothing. */
  onCancel: () => void
  /** Load failures the caller says inside the form. */
  problems?: ReactNode
}

/**
 * #9830 — the editor of a place's own fields that the Locations tab (adding and changing a place)
 * and a place's page ("Edit details") share. What it shows and sends follows
 * `locationRules.ts`: `editsOf` (the fields per role), `parentChoices` ("Inside"), `patchOf`
 * (the changed fields only) and `conflictsOf` (the fields someone else changed meanwhile).
 */
export function LocationEditor({ place, kinds, nodes, parentPath, kindName, label, submitText, onSave, onCancel, problems }: LocationEditorProps) {
  const id = useId()
  const fields = editsOf(place)
  const shows = (field: Field) => fields.includes(field)
  /**
   * What the person's changes are counted from: the place as the editor opened on it, with each
   * field the person has not changed taken from the reloaded place (`rebaseOf`, #9845).
   */
  const [opened, setOpened] = useState(place)
  const [draft, setDraft] = useState<Draft>(() => draftOf(place, kinds?.[0]?.id ?? ''))
  /** The `place` the form last took in; a new one is rebased onto during render. */
  const [seen, setSeen] = useState(place)
  if (place !== seen) {
    setSeen(place)
    if (opened && place) {
      const next = rebaseOf(opened, place, draft)
      setOpened(next.opened)
      setDraft(next.draft)
    }
  }
  /** Save was pressed while someone else's change would be written over: the form names those fields. */
  const [asked, setAsked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** The capacity field, whose `validity.badInput` (text the browser cannot read as a number) is read at save. */
  const capacityRef = useRef<HTMLInputElement>(null)
  const set = (change: Partial<Draft>) => setDraft((was) => ({ ...was, ...change }))

  const current = place?.parent_id ? { id: place.parent_id, name: parentPath ?? 'Loading…' } : undefined
  const choices = parentChoices(nodes ?? [], place?.id ?? null, current)
  const dryKind = (kinds ?? []).some((kind) => kind.id === draft.kind_id && kind.dry_storage)
  const conflicts = opened && place ? conflictsOf(opened, place, draft, fields) : []

  /** `place`'s value of `field` as the form names it. */
  function shown(field: Field): string {
    const value = place?.[field]
    if (value == null || value === '') return 'none'
    if (typeof value === 'boolean') return value ? 'on' : 'off'
    if (field === 'kind_id') return kinds?.find((kind) => kind.id === value)?.name ?? String(value)
    if (field === 'parent_id') return choices.find((one) => one.id === value)?.name ?? 'another place'
    return String(value)
  }

  async function submit(event?: FormEvent, anyway = false) {
    event?.preventDefault()
    if (shows('kind_id') && !draft.kind_id) return setError('Choose a kind.')
    const capacity = shows('capacity') ? capacityProblem(draft.capacity, capacityRef.current?.validity.badInput ?? false) : null
    if (capacity) return setError(capacity)
    let change: LocationChange
    if (opened) {
      const patch = patchOf(opened, draft, fields)
      if (Object.keys(patch).length === 0) return onCancel()
      if (conflicts.length > 0 && !anyway) return setAsked(true)
      change = { id: opened.id, patch }
    } else {
      change = { id: null, create: createOf(draft) }
    }
    setError(null)
    setBusy(true)
    try {
      await onSave(change)
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.detail : 'The place could not be saved. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form aria-label={label} onSubmit={(event) => void submit(event)} className="flex max-w-2xl flex-col gap-3 rounded-md border p-3 text-[13px]">
      <div className="flex flex-wrap items-end gap-3">
        {shows('name') && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-name`}>Name</Label>
            <Input id={`${id}-name`} value={draft.name} required onChange={(e) => set({ name: e.target.value })} className="w-56 max-w-full" />
          </div>
        )}
        {shows('kind_id') && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-kind`}>Kind</Label>
            <Select value={draft.kind_id} onValueChange={(next) => set({ kind_id: next })}>
              <SelectTrigger id={`${id}-kind`} aria-label="Kind" aria-required className="w-40 max-w-full">
                <SelectValue placeholder={kindName} />
              </SelectTrigger>
              <SelectContent position="popper">
                {(kinds ?? []).map((kind) => (
                  <SelectItem key={kind.id} value={kind.id}>
                    {kind.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {shows('parent_id') && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-inside`}>Inside</Label>
            <PlaceSelect id={`${id}-inside`} label="Inside" none="Nowhere (top level)" places={choices} value={draft.parent_id} onChange={(next) => set({ parent_id: next })} />
          </div>
        )}
        {shows('identifier') && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-label`}>Label</Label>
            <Input id={`${id}-label`} value={draft.identifier} onChange={(e) => set({ identifier: e.target.value })} className="w-32 max-w-full" />
          </div>
        )}
        {shows('capacity') && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-capacity`}>Capacity (spools)</Label>
            <Input
              id={`${id}-capacity`}
              ref={capacityRef}
              type="number"
              min={1}
              step={1}
              inputMode="numeric"
              value={draft.capacity}
              onChange={(e) => set({ capacity: e.target.value })}
              className="w-24"
            />
          </div>
        )}
      </div>
      {/* #7167: a dry box is a dry-storage place of capacity 1; a spool that comes out of its tray is asked about it. */}
      {shows('capacity') && dryKind && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Switch
              id={`${id}-dry-box`}
              checked={draft.capacity.trim() === '1'}
              onCheckedChange={(on) => set({ capacity: on ? '1' : '' })}
            />
            <Label htmlFor={`${id}-dry-box`}>Dry box</Label>
          </div>
          <p className="text-muted-foreground">Holds one spool. When that spool comes out of a printer, ScadBuddy asks which spool goes back in.</p>
        </div>
      )}
      {shows('station') && (
        <div className="flex flex-wrap items-center gap-2">
          <Switch id={`${id}-station`} checked={draft.station} onCheckedChange={(on) => set({ station: on })} />
          <Label htmlFor={`${id}-station`}>Station for flow tasks</Label>
          {place && draft.station && (
            <Link to={`/station/${place.id}`} className="text-muted-foreground underline">
              Open the station
            </Link>
          )}
        </div>
      )}
      {shows('note') && (
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-note`}>Note</Label>
          <Textarea id={`${id}-note`} rows={2} value={draft.note} onChange={(e) => set({ note: e.target.value })} className="min-h-0 max-w-xl text-[13px] md:text-[13px]" />
        </div>
      )}
      {asked && conflicts.length > 0 && (
        <div className="flex flex-col gap-1 rounded-md border border-warn p-2">
          <p>Someone else changed this place while you edited it. Saving writes your values over theirs:</p>
          <ul aria-label="Changed by someone else" className="list-disc pl-5">
            {conflicts.map((field) => (
              <li key={field}>
                {FIELD_NAMES[field]}: {shown(field)}
              </li>
            ))}
          </ul>
          <div>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void submit(undefined, true)}>
              Save anyway
            </Button>
          </div>
        </div>
      )}
      {problems}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          {submitText}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-warn">
          {error}
        </p>
      )}
    </form>
  )
}

/** Each field's name in the form. */
const FIELD_NAMES: Record<Field, string> = {
  name: 'Name',
  kind_id: 'Kind',
  parent_id: 'Inside',
  identifier: 'Label',
  capacity: 'Capacity',
  note: 'Note',
  station: 'Station for flow tasks',
}
