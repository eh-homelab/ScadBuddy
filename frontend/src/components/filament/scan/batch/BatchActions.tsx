import { ArrowLeftIcon } from 'lucide-react'
import type { Batch } from '../../../../lib/batchScan'
import type { BatchAction } from './BatchReview'
import { MakeSpools } from './MakeSpools'
import { Button } from '@/components/ui/button'

/** The action the person picked, and the rows it acts on. */
export type Acting = { action: BatchAction; keys: string[] }

/** #9484 — the screen of one batch action. Each action goes back to the review when it is done. */
export function BatchActions({ acting, batch, onUpdate, onDone }: { acting: Acting; batch: Batch; onUpdate(fn: (batch: Batch) => Batch): void; onDone(): void }) {
  if (acting.action === 'make_spools') return <MakeSpools batch={batch} keys={acting.keys} onUpdate={onUpdate} onDone={onDone} />
  return (
    <section aria-label="Batch action" className="flex flex-col gap-3">
      <p className="text-muted-foreground">This action ({acting.action}) is not available yet.</p>
      <Button type="button" variant="outline" className="self-start" onClick={onDone}>
        <ArrowLeftIcon /> Back to the batch
      </Button>
    </section>
  )
}
