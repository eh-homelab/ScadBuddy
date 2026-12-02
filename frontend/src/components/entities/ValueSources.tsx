import { useState, type FormEvent } from 'react'
import { PencilIcon } from 'lucide-react'
import { failure } from '../../lib/mediaFiles'
import { useAsync } from '../../lib/useAsync'
import { cn } from '@/lib/utils'
import { entityApi, type EntityProperty, type PropertyDetail } from './api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

type Basis = NonNullable<PropertyDetail['basis']>

/** Each basis in words (`backend/scadbuddy/entities/properties.py` `Basis`). */
const BASES: readonly { value: Basis; label: string }[] = [
  { value: 'datasheet', label: 'Datasheet' },
  { value: 'measured', label: 'Measured' },
  { value: 'approximate', label: 'Approximate' },
]
const NOT_GIVEN = '__not_given__'
/** The backend's `UNIT_MAX` and `METHOD_MAX`. */
const UNIT_MAX = 32
const METHOD_MAX = 100

type KeyDoc = { title?: string; description?: string }

/**
 * #8070 — each number value of an entity with its unit, its test method and its basis (where
 * the value comes from). A datasheet or measured value has a solid badge; an approximate one a
 * dashed badge, as a catalog colour's swatch. A new value clears its old detail (the trigger
 * `entity_properties_clear_detail`). `schema` is the kind's property schema: a key's title
 * names it and its description gives the usual unit and test.
 */
export function ValueSources({ entity, schema }: { entity: string; schema: Record<string, unknown> }) {
  const list = useAsync(() => entityApi.properties(entity), [entity])
  const docs = (schema.properties && typeof schema.properties === 'object' ? schema.properties : {}) as Record<string, KeyDoc>
  const values = (list.data ?? []).filter((property) => typeof property.value === 'number')
  const [editing, setEditing] = useState<string | null>(null)
  return (
    <section aria-label="Values and sources" className="flex flex-col gap-2 text-[13px]">
      <h3 className="font-medium">Values and sources</h3>
      {list.error ? (
        <p role="alert" className="text-warn">
          The values could not be loaded: {failure(list.error)}
        </p>
      ) : !list.data ? (
        <p className="text-muted-foreground">Loading the values…</p>
      ) : values.length === 0 ? (
        <p className="text-muted-foreground">No number values yet. Set a value above, save it, then give its source here.</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {values.map((property) =>
            editing === property.key ? (
              <DetailForm
                key={property.key}
                entity={entity}
                property={property}
                doc={docs[property.key]}
                onDone={(next) => {
                  if (next) list.setData(next, { supersede: true })
                  setEditing(null)
                }}
              />
            ) : (
              <li key={property.key} data-key={property.key} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2.5 py-2">
                <span className="min-w-32 flex-1 font-medium">{docs[property.key]?.title ?? property.key}</span>
                <span className="sb-num tabular-nums">
                  {String(property.value)}
                  {property.unit ? ` ${property.unit}` : ''}
                </span>
                <span className={property.method ? '' : 'text-muted-foreground'}>{property.method ?? 'No test method'}</span>
                <BasisBadge basis={property.basis ?? null} />
                <Button type="button" size="xs" variant="ghost" aria-label={`Edit the source of ${docs[property.key]?.title ?? property.key}`} onClick={() => setEditing(property.key)}>
                  <PencilIcon /> Edit
                </Button>
              </li>
            ),
          )}
        </ul>
      )}
    </section>
  )
}

/** A solid badge for a datasheet or measured value, a dashed one for an approximate value. */
export function BasisBadge({ basis }: { basis: Basis | null }) {
  if (basis === null) return <span className="text-muted-foreground">Source not given</span>
  return (
    <span
      data-basis={basis}
      className={cn('rounded-full border px-2 py-0.5 text-xs', basis === 'approximate' ? 'border-dashed border-foreground/50 text-muted-foreground' : 'border-foreground/70')}
    >
      {BASES.find((one) => one.value === basis)!.label}
    </span>
  )
}

function DetailForm({ entity, property, doc, onDone }: { entity: string; property: EntityProperty; doc?: KeyDoc; onDone: (next?: EntityProperty[]) => void }) {
  const label = doc?.title ?? property.key
  const [unit, setUnit] = useState(property.unit ?? '')
  const [method, setMethod] = useState(property.method ?? '')
  const [basis, setBasis] = useState<Basis | null>(property.basis ?? null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save(event: FormEvent) {
    event.preventDefault()
    setSaving(true)
    setError(null)
    try {
      onDone(await entityApi.setDetails(entity, { [property.key]: { unit: unit.trim() || null, method: method.trim() || null, basis } }))
    } catch (cause) {
      setError(failure(cause))
      setSaving(false)
    }
  }

  return (
    <li data-key={property.key} className="px-2.5 py-2">
      <form aria-label={`Source of ${label}`} onSubmit={(event) => void save(event)} className="flex flex-col gap-2">
        <span className="font-medium">
          {label}: <span className="sb-num tabular-nums">{String(property.value)}</span>
        </span>
        {doc?.description && <span className="text-xs text-muted-foreground">{doc.description}</span>}
        <div className="grid gap-2 sm:grid-cols-3">
          <label className="flex flex-col gap-1">
            Unit
            <Input value={unit} maxLength={UNIT_MAX} placeholder="MPa" onChange={(event) => setUnit(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1">
            Test method
            <Input value={method} maxLength={METHOD_MAX} placeholder="ISO 527" onChange={(event) => setMethod(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1">
            Source
            <Select value={basis ?? NOT_GIVEN} onValueChange={(next) => setBasis(next === NOT_GIVEN ? null : (next as Basis))}>
              <SelectTrigger aria-label="Source" className="w-full text-[13px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NOT_GIVEN}>Not given</SelectItem>
                {BASES.map((one) => (
                  <SelectItem key={one.value} value={one.value}>
                    {one.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        </div>
        {error && (
          <p role="alert" className="text-warn">
            {error}
          </p>
        )}
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={saving}>
            Save
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => onDone()}>
            Cancel
          </Button>
        </div>
      </form>
    </li>
  )
}
