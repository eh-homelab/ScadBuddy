import { useState } from 'react'
import { ApiError } from '../../../api/client'
import { planConsumedWeight } from '../../../api/filament'
import { nfcvBridge } from '../../../lib/nfcv'
import { Button } from '@/components/ui/button'

type State = { kind: 'idle' } | { kind: 'busy' } | { kind: 'done'; text: string } | { kind: 'failed'; text: string }

/** Core's refusal, or the app's: the bridge rejects with a `DOMException`, which is not always an `Error` in this realm. */
function reasonOf(cause: unknown): string {
  if (cause instanceof ApiError) return cause.detail
  const message = (cause as { message?: unknown } | null)?.message
  return typeof message === 'string' && message ? message : 'The tag did not answer. Hold it still and try again.'
}

/**
 * Writes the spool's used weight to its OpenPrintTag tag (#8067), in the ScadBuddy app only:
 * the app reads the tag's memory, core plans the aux blocks that change from the spool's weight
 * left, and the app writes them (`lib/nfcv.ts`). Nothing shows in a browser without the app.
 * `onWritten` gets the weight the tag says after a write that the app read back.
 */
export function WriteConsumedWeight({ spoolId, onWritten }: { spoolId: string; onWritten?: (consumedWeightG: number) => void }) {
  const [state, setState] = useState<State>({ kind: 'idle' })
  const bridge = nfcvBridge()
  if (!bridge) return null

  async function write(app: NonNullable<ReturnType<typeof nfcvBridge>>) {
    setState({ kind: 'busy' })
    try {
      const memory = await app.nfcvRead()
      const plan = await planConsumedWeight({ uid: memory.uid, spool_id: spoolId, memory_hex: memory.memoryHex, block_size: memory.blockSize })
      if (plan.writes.length === 0) {
        setState({ kind: 'done', text: `The tag already says ${plan.consumed_weight_g} g used.` })
        return
      }
      await app.nfcvWrite({
        uid: memory.uid,
        blockSize: plan.block_size,
        auxFirstBlock: plan.aux_first_block,
        auxLastBlock: plan.aux_last_block,
        writes: plan.writes.map((w) => ({ block: w.block, oldHex: w.old_hex, newHex: w.new_hex })),
      })
      setState({ kind: 'done', text: `The tag now says ${plan.consumed_weight_g} g used.` })
      onWritten?.(plan.consumed_weight_g)
    } catch (cause) {
      setState({ kind: 'failed', text: reasonOf(cause) })
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <Button type="button" variant="outline" className="h-12 text-base" disabled={state.kind === 'busy'} onClick={() => void write(bridge)}>
        {state.kind === 'busy' ? 'Writing… hold the tag to the phone' : 'Write the used weight to the tag'}
      </Button>
      {state.kind === 'done' && <p role="status">{state.text}</p>}
      {state.kind === 'failed' && (
        <p role="alert" className="text-destructive">
          {state.text}
        </p>
      )}
    </div>
  )
}
