import { BotIcon, CameraIcon, MapPinIcon, PackagePlusIcon, ReceiptIcon, Trash2Icon } from 'lucide-react'
import { useState } from 'react'
import { count, type Batch } from '../../../../lib/batchScan'
import { BatchRowView } from './BatchRowView'
import { isSpoolLike } from './rowText'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'

export type BatchAction = 'make_spools' | 'invoice' | 'location' | 'photo' | 'assistant'

/** The actions, in the order the bar shows them. Each but the assistant needs a spool or a new tag in the selection. */
const ACTIONS: { action: BatchAction; label: string; icon: typeof BotIcon; spools: boolean }[] = [
  { action: 'make_spools', label: 'Make spools', icon: PackagePlusIcon, spools: true },
  { action: 'invoice', label: 'Add to invoice', icon: ReceiptIcon, spools: true },
  { action: 'location', label: 'Set location', icon: MapPinIcon, spools: true },
  { action: 'photo', label: 'Add photo', icon: CameraIcon, spools: true },
  { action: 'assistant', label: 'Ask the assistant', icon: BotIcon, spools: false },
]

/**
 * #9484 — the Review screen of a batch: first "N scanned. Is that the count?", then each row with
 * its details and a check box, and an action bar for the selection that sticks to the bottom of
 * the screen.
 */
export function BatchReview({
  batch,
  onUpdate,
  onAction,
  onClear,
}: {
  batch: Batch
  onUpdate(fn: (batch: Batch) => Batch): void
  onAction(action: BatchAction, keys: string[]): void
  onClear(): void
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [clearing, setClearing] = useState(false)
  // Keys of rows that left the list (a rebind changes a key) are not selected.
  const keys = batch.rows.filter((row) => selected.has(row.key)).map((row) => row.key)
  const rows = batch.rows.filter((row) => selected.has(row.key))
  const anySpool = rows.some(isSpoolLike)
  const all = batch.rows.length > 0 && keys.length === batch.rows.length

  if (!batch.confirmed) {
    return (
      <section aria-labelledby="batch-count" className="flex flex-col gap-3 rounded-xl border border-border p-4">
        <h2 id="batch-count" className="text-base font-medium">
          {count(batch)} scanned. Is that the count?
        </h2>
        <p className="text-muted-foreground">Count the items in the box. A spool with two tags is one item.</p>
        <div className="flex gap-2">
          <Button type="button" className="h-11 flex-1" onClick={() => onUpdate((now) => ({ ...now, confirmed: true }))}>
            Yes
          </Button>
          <Button type="button" variant="outline" className="h-11 flex-1" onClick={() => onUpdate((now) => ({ ...now, phase: 'collect' }))}>
            Scan more
          </Button>
        </div>
      </section>
    )
  }

  const toggle = (key: string, on: boolean) =>
    setSelected((now) => {
      const next = new Set(now)
      if (on) next.add(key)
      else next.delete(key)
      return next
    })

  return (
    <section aria-labelledby="batch-review" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h2 id="batch-review" className="font-medium">
          Batch of {count(batch)}
        </h2>
        <Button type="button" variant="ghost" size="sm" onClick={() => onUpdate((now) => ({ ...now, phase: 'collect' }))}>
          Scan more
        </Button>
      </div>
      <label className="flex items-center gap-3 px-3">
        <Checkbox checked={all} onCheckedChange={(on) => setSelected(on === true ? new Set(batch.rows.map((row) => row.key)) : new Set())} aria-label="Select all" />
        <span aria-hidden="true">Select all</span>
      </label>
      <ul aria-label="Batch" className="flex flex-col divide-y divide-border rounded-lg border border-border">
        {batch.rows.map((row) => (
          <BatchRowView key={row.key} row={row} selected={selected.has(row.key)} onSelect={(on) => toggle(row.key, on)} onUpdate={onUpdate} />
        ))}
      </ul>
      {clearing ? (
        <div role="group" aria-label="Clear the batch" className="flex flex-col gap-2 rounded-lg border border-warn/40 p-3">
          <p>Clear the batch? The list goes; what the actions saved stays.</p>
          <div className="flex gap-2">
            <Button type="button" variant="destructive" onClick={onClear}>
              Yes, clear the batch
            </Button>
            <Button type="button" variant="ghost" onClick={() => setClearing(false)}>
              Keep it
            </Button>
          </div>
        </div>
      ) : (
        <Button type="button" variant="ghost" className="self-start" onClick={() => setClearing(true)}>
          <Trash2Icon /> Clear batch
        </Button>
      )}
      {keys.length > 0 && (
        <div
          role="toolbar"
          aria-label="Act on the selection"
          className="sticky bottom-0 z-10 -mx-4 flex flex-col gap-2 border-t border-border bg-background/95 px-4 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur supports-[backdrop-filter]:bg-background/85"
        >
          <p className="font-medium tabular-nums">{keys.length} selected</p>
          <div className="grid grid-cols-2 gap-2 min-[420px]:grid-cols-3">
            {ACTIONS.map(({ action, label, icon: Icon, spools }) => (
              <Button key={action} type="button" variant={action === 'assistant' ? 'secondary' : 'outline'} className="h-11 justify-start" disabled={spools && !anySpool} onClick={() => onAction(action, keys)}>
                <Icon /> {label}
              </Button>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}
