import { holdsText, type TagHolds } from '../../../lib/tagGuard'
import { Button } from '@/components/ui/button'

/**
 * #8068 — the write guard's question: what the tag holds, and whether to write over it. Keeping
 * the tag is the first button, the safe answer; the backup already holds the tag's contents.
 */
export function OverwriteQuestion({ holds, onAnswer }: { holds: TagHolds; onAnswer: (yes: boolean) => void }) {
  return (
    <div role="group" aria-label="Write over the tag?" className="flex flex-col gap-3 border-l-4 border-warn py-1 pl-3">
      <div aria-live="polite" className="flex flex-col gap-1">
        <p className="text-base font-semibold">{holdsText(holds)}</p>
        <p>The backup keeps what the tag holds now. Write over it, or keep the tag as it is?</p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Button type="button" className="h-11" onClick={() => onAnswer(false)}>
          Keep the tag
        </Button>
        <Button type="button" variant="outline" className="h-11" onClick={() => onAnswer(true)}>
          Write over it
        </Button>
      </div>
    </div>
  )
}
