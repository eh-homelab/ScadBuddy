import { useState } from 'react'
import { addMark, type Batch } from '../../../../lib/batchScan'
import { PhotoButtons } from '../PhotoButtons'
import { hasNewTags } from './batchSpools'
import { MakeSpools } from './MakeSpools'
import { rowLabel } from './rowText'
import { Button } from '@/components/ui/button'

/**
 * #9484 — Add photo: new tags in the selection become spools first (`MakeSpools`); then each
 * selected spool, one at a time, with the spool label's camera button. A saved photo marks its row.
 */
export function AddPhotos({ batch, keys, onUpdate, onDone }: { batch: Batch; keys: string[]; onUpdate(fn: (batch: Batch) => Batch): void; onDone(): void }) {
  const [making, setMaking] = useState(() => hasNewTags(batch, keys))
  const [at, setAt] = useState(0)
  if (making) return <MakeSpools batch={batch} keys={keys} onUpdate={onUpdate} onDone={() => setMaking(false)} doneLabel="Next: photos" />

  const rows = batch.rows.filter((row) => keys.includes(row.key) && row.spoolId)
  const row = rows[Math.min(at, rows.length - 1)]
  const last = at >= rows.length - 1

  return (
    <section aria-labelledby="add-photos" className="flex flex-col gap-4">
      <h2 id="add-photos" className="text-base font-medium">
        Add photos
      </h2>
      {row ? (
        <>
          <p className="font-medium tabular-nums">
            {at + 1} of {rows.length}: {rowLabel(row)}
          </p>
          <PhotoButtons
            key={row.key}
            spool={{ id: row.spoolId!, type_id: row.result?.spool?.type_id ?? null }}
            roles={['spool_label']}
            onSaved={() => onUpdate((now) => addMark(now, [row.key], { kind: 'photo', text: 'Photo added', at: new Date().toISOString() }))}
          />
        </>
      ) : (
        <p className="text-muted-foreground">The selection holds no spool for a photo.</p>
      )}
      <div className="flex gap-2">
        {!last && row && (
          <Button type="button" className="h-11" onClick={() => setAt(at + 1)}>
            Next
          </Button>
        )}
        <Button type="button" variant={last ? 'default' : 'ghost'} className="h-11" onClick={onDone}>
          Done
        </Button>
      </div>
    </section>
  )
}
