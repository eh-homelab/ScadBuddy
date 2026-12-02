import { RotateCwIcon, SquareIcon, Undo2Icon } from 'lucide-react'
import { isBambu, tagsRead, type Batch } from '../../../../lib/batchScan'
import { countText, rowKind, rowLabel } from './rowText'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/**
 * #9484 — the Collect screen of a batch: each row, newest first, with what the read is. A Bambu
 * spool's row says how many of its two tags were read and can arm the next read for the
 * second; a failed read offers Retry.
 */
export function BatchCollect({
  batch,
  refused,
  onUndo,
  onStop,
  onArm,
  onRetry,
}: {
  batch: Batch
  refused: string | null
  onUndo(): void
  onStop(): void
  onArm(key: string): void
  onRetry(key: string): void
}) {
  const rows = [...batch.rows].reverse()
  return (
    <section aria-labelledby="batch-collect" className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="batch-collect" className="font-medium">
          Batch: tap or scan each item
        </h2>
        <p className="tabular-nums text-muted-foreground">{countText(batch)}</p>
      </div>
      {rows.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-4 text-muted-foreground">Hold the first tag to the phone, or scan its code.</p>
      ) : (
        <ol aria-label="Scanned items" className="flex flex-col divide-y divide-border rounded-lg border border-border">
          {rows.map((row, index) => {
            const armed = batch.armedSecondTag === row.key
            const failed = rowKind(row) === 'failed'
            const bambu = isBambu(row)
            const tags = tagsRead(row)
            return (
              <li key={row.key} className={cn('flex flex-col gap-1 px-3 py-2', armed && 'bg-primary/5')}>
                <div className="grid min-h-10 grid-cols-[2ch_1fr_auto] items-center gap-3">
                  <span className="text-right tabular-nums text-muted-foreground">{rows.length - index}</span>
                  <span className="min-w-0 font-medium break-words">{rowLabel(row)}</span>
                  {failed ? (
                    <Button type="button" variant="outline" size="sm" onClick={() => onRetry(row.key)}>
                      <RotateCwIcon /> Retry
                    </Button>
                  ) : (
                    bambu && <span className="tabular-nums text-muted-foreground">{tags} of 2 tags</span>
                  )}
                </div>
                {failed && <p className="pl-[calc(2ch+0.75rem)] text-warn">{row.error}</p>}
                {bambu && tags < 2 && !armed && (
                  <Button type="button" variant="ghost" size="sm" className="self-start" onClick={() => onArm(row.key)}>
                    Scan second tag
                  </Button>
                )}
                {armed && <p className="pl-[calc(2ch+0.75rem)] text-muted-foreground">Hold the second tag of this spool to the phone.</p>}
                {armed && refused && (
                  <p role="alert" className="pl-[calc(2ch+0.75rem)] text-warn">
                    {refused}
                  </p>
                )}
              </li>
            )
          })}
        </ol>
      )}
      <div className="flex gap-2">
        <Button type="button" variant="outline" className="h-11" disabled={rows.length === 0} onClick={onUndo}>
          <Undo2Icon /> Undo last
        </Button>
        <Button type="button" className="ml-auto h-11" onClick={onStop}>
          <SquareIcon /> Stop
        </Button>
      </div>
    </section>
  )
}
