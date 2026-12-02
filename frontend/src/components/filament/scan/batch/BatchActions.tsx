import { ArrowLeftIcon } from 'lucide-react'
import type { Batch } from '../../../../lib/batchScan'
import type { BatchAction } from './BatchReview'
import { AddPhotos } from './AddPhotos'
import { AddToInvoice } from './AddToInvoice'
import { MakeSpools } from './MakeSpools'
import { SetLocation } from './SetLocation'
import { Button } from '@/components/ui/button'

/** The action the person picked, and the rows it acts on. */
export type Acting = { action: BatchAction; keys: string[] }

/** #9484 — the screen of one batch action. Each action goes back to the review when it is done. */
export function BatchActions({ acting, batch, onUpdate, onDone }: { acting: Acting; batch: Batch; onUpdate(fn: (batch: Batch) => Batch): void; onDone(): void }) {
  const props = { batch, keys: acting.keys, onUpdate, onDone }
  if (acting.action === 'make_spools') return <MakeSpools {...props} />
  if (acting.action === 'location') return <SetLocation {...props} />
  if (acting.action === 'photo') return <AddPhotos {...props} />
  if (acting.action === 'invoice') return <AddToInvoice {...props} />
  return (
    <section aria-label="Batch action" className="flex flex-col gap-3">
      <p className="text-muted-foreground">This action ({acting.action}) is not available yet.</p>
      <Button type="button" variant="outline" className="self-start" onClick={onDone}>
        <ArrowLeftIcon /> Back to the batch
      </Button>
    </section>
  )
}
