import type { Output } from '../api/types'
import { ArrangedPlates } from './ArrangedPlates'
import { OutputDownloads } from './OutputDownloads'
import { Button } from '@/components/ui/button'

/**
 * #2287 — what follows an Arrange, where it ends: its result is saved, and nothing of it
 * has gone to Bambuddy yet. Print opens the print dialog with it; the downloads save its 3MF
 * (`OutputDownloads`: the saved file and the project for the printer).
 * #2282 — the result itself comes first: its plates, so the layout is seen before it prints.
 */
export function ArrangedNext({ output, sent, onPrint }: { output: Output; sent: boolean; onPrint: () => void }) {
  return (
    <>
      <ArrangedPlates outputId={output.id} />
      <div role="group" aria-label="Next step" className="mt-1.5 flex flex-wrap items-center gap-2">
        {!sent && <span className="text-[12px] text-subtle">Not sent to Bambuddy yet: nothing is queued or in its library.</span>}
        <Button type="button" size="sm" onClick={onPrint}>
          Print
        </Button>
        <OutputDownloads
          output={output}
          variant="link"
          className="text-[13px] font-medium text-primary underline-offset-4 hover:underline"
        />
      </div>
    </>
  )
}
