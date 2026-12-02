import { ArrowLeftIcon, MapPinIcon } from 'lucide-react'
import { useId, useState } from 'react'
import { ApiError } from '../../../../api/client'
import { listLocations, moveSpool, type LocationNode } from '../../../../api/filament'
import { addMark, type Batch } from '../../../../lib/batchScan'
import { useAsync } from '../../../../lib/useAsync'
import { hasNewTags } from './batchSpools'
import { MakeSpools } from './MakeSpools'
import { plural, rowKind, rowLabel } from './rowText'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

/** A place to move to, its path from the top ("Room / Shelf A"). */
interface Place {
  id: string
  name: string
  path: string
}

/** Every place a spool can move to: a printer's tray is not one (loading a tray is the tray's job). */
function placesOf(nodes: LocationNode[], trail: string[] = []): Place[] {
  return nodes.flatMap((node) => {
    const path = [...trail, node.name]
    return [...(node.printer_id ? [] : [{ id: node.id, name: node.name, path: path.join(' / ') }]), ...placesOf(node.children ?? [], path)]
  })
}

/**
 * #9484 — Set location: new tags in the selection become spools first (`MakeSpools`); then a
 * place, one the selection holds or one from the place list, and each selected spool moves
 * there with its own call, refusing an occupied box. A refusal marks its row and the rest go on.
 */
export function SetLocation({ batch, keys, onUpdate, onDone }: { batch: Batch; keys: string[]; onUpdate(fn: (batch: Batch) => Batch): void; onDone(): void }) {
  const [making, setMaking] = useState(() => hasNewTags(batch, keys))
  const tree = useAsync(() => listLocations(), [])
  const [chosen, setChosen] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const [moved, setMoved] = useState<string | null>(null)
  const pickerId = useId()
  if (making) return <MakeSpools batch={batch} keys={keys} onUpdate={onUpdate} onDone={() => setMaking(false)} doneLabel="Next: place" />

  const rows = batch.rows.filter((row) => keys.includes(row.key))
  const spools = rows.filter((row) => row.spoolId)
  const inSelection = rows.flatMap((row) => {
    const resolved = row.resolved ?? row.result?.resolved ?? null
    return rowKind(row) === 'place' && resolved ? [{ id: resolved.id, name: resolved.name ?? resolved.code, label: rowLabel(row) }] : []
  })
  const places = tree.data ? placesOf(tree.data) : []

  async function move(place: { id: string; name: string }) {
    setBusy(true)
    for (const row of spools) {
      const at = new Date().toISOString()
      try {
        await moveSpool(row.spoolId!, place.id, { ifOccupied: 'refuse' })
        onUpdate((now) => addMark(now, [row.key], { kind: 'moved', text: `Moved to ${place.name}`, at }))
      } catch (cause) {
        const text = cause instanceof ApiError ? cause.detail : 'The move did not go through.'
        onUpdate((now) => addMark(now, [row.key], { kind: 'refused', text, at }))
      }
    }
    setBusy(false)
    setMoved(place.name)
  }

  return (
    <section aria-labelledby="set-location" className="flex flex-col gap-4">
      <h2 id="set-location" className="text-base font-medium">
        Set location of {plural(spools.length, 'spool', 'spools')}
      </h2>
      {moved ? (
        <p role="status">Done. Each row says where its spool went, or why it did not move.</p>
      ) : spools.length === 0 ? (
        <p className="text-muted-foreground">The selection holds no spool to move.</p>
      ) : (
        <>
          {inSelection.map((place) => (
            <Button key={place.id} type="button" className="h-11 justify-start" disabled={busy} onClick={() => void move(place)}>
              <MapPinIcon /> Move to {place.label}
            </Button>
          ))}
          <div className="flex flex-col gap-2">
            <label id={pickerId} className="font-medium">
              {inSelection.length > 0 ? 'Or pick another place' : 'Place'}
            </label>
            <Select value={chosen} onValueChange={setChosen}>
              <SelectTrigger aria-labelledby={pickerId} aria-label="Place" className="h-11 min-w-0">
                <SelectValue placeholder={tree.loading ? 'Loading the places…' : 'Pick a place'} />
              </SelectTrigger>
              <SelectContent>
                {places.map((place) => (
                  <SelectItem key={place.id} value={place.id}>
                    {place.path}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant={inSelection.length > 0 ? 'outline' : 'default'}
              className="h-11 self-start"
              disabled={busy || !chosen}
              onClick={() => {
                const place = places.find((one) => one.id === chosen)
                if (place) void move(place)
              }}
            >
              <MapPinIcon /> {busy ? 'Moving…' : `Move ${plural(spools.length, 'spool', 'spools')}`}
            </Button>
          </div>
        </>
      )}
      <Button type="button" variant={moved ? 'default' : 'ghost'} className="h-11 self-start" disabled={busy} onClick={onDone}>
        <ArrowLeftIcon /> Back to the batch
      </Button>
    </section>
  )
}
