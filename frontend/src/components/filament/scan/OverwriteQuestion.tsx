import { useId } from 'react'
import { backupKeeps, holdsText, type TagHolds } from '../../../lib/tagGuard'
import { Button } from '@/components/ui/button'

/**
 * #8068 — the write guard's question: what the tag holds, and whether to write over it. It is a
 * region with its own heading, so ScadBuddy's question is not read as part of an agent's records.
 * Keeping the tag is the first button, the safe answer. The backup holds the tag's records, but
 * not data outside an NDEF message (#9566), so the text says which. After "Write over it", the
 * run writes only when the same tag answers again.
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
        <p>
          {backupKeeps(holds) ? 'The backup keeps what the tag holds now.' : 'The backup does not keep this data: the write erases it.'} Keep the tag on the phone. If you write over it, ScadBuddy first
          checks that the same tag is still there.
        </p>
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

/**
 * #9566 — the note for a write to a tag that reads as blank where the reader did not read the
 * tag's raw memory (Web NFC never can). Another app can keep data there, outside an NDEF message. The write
 * goes on; the note stays beside the run and its outcome. It has the question's shape, with a
 * thinner border, as it asks nothing.
 */
export function UncheckedNote() {
  const heading = useId()
  return (
    <section aria-labelledby={heading} className="flex flex-col gap-1 rounded-lg border border-warn bg-background p-3">
      <h3 id={heading} className="font-semibold">
        Not checked for other data
      </h3>
      <p>
        This tag reads as blank, but ScadBuddy could not read its raw memory. Another app can keep data there, outside an NDEF message. The write erases such data, and the backup does not
        keep it. A browser cannot read raw memory; the ScadBuddy app reads it on NTAG, Ultralight and NFC-V tags.
      </p>
    </section>
  )
}
