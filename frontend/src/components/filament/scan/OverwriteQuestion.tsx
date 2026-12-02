import { useId } from 'react'
import { holdsText, type TagHolds } from '../../../lib/tagGuard'
import { Button } from '@/components/ui/button'

/**
 * #8068 — the write guard's question: what the tag holds, and whether to write over it. It is a
 * region with its own heading, so ScadBuddy's question is not read as part of an agent's records.
 * Keeping the tag is the first button, the safe answer; the backup already holds the tag's
 * contents. After "Write over it", the run writes only when the same tag answers again.
 */
export function OverwriteQuestion({ holds, onAnswer }: { holds: TagHolds; onAnswer: (yes: boolean) => void }) {
  const heading = useId()
  return (
    <section aria-labelledby={heading} className="flex flex-col gap-3 rounded-lg border-2 border-warn bg-background p-3">
      <h3 id={heading} className="text-base font-semibold">
        Write over the tag?
      </h3>
      <div aria-live="polite" className="flex flex-col gap-1">
        <p className="font-semibold">{holdsText(holds)}</p>
        <p>The backup keeps what the tag holds now. Keep the tag on the phone. If you write over it, ScadBuddy first checks that the same tag is still there.</p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Button type="button" className="h-11" onClick={() => onAnswer(false)}>
          Keep the tag
        </Button>
        <Button type="button" variant="outline" className="h-11" onClick={() => onAnswer(true)}>
          Write over it
        </Button>
      </div>
    </section>
  )
}
