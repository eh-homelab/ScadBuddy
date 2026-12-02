import { XIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { TagScanRef } from '../../agent/chat/protocol'
import { ApiError } from '../../api/client'
import { getTagRead, type TagReadView } from '../../api/tagReads'
import { useAsync } from '../../lib/useAsync'
import { RgbaSwatch } from '../filament/RgbaSwatch'
import { tagScanLabel } from './tagScanLabel'
import { Tip } from './Tip'

/**
 * #7905 — a tag scan attached to a message, as a pill: the tag's colour, the material, and a
 * quieter line with the spool that holds the tag (and, for an AMS slot's read, the slot and
 * when it reported). With no `view` it reads the scan by id. A tag is untrusted: every value
 * is React text, and the swatch shows only a hex colour (`tagScanLabel`). With `onRemove`
 * it has the composer's remove button, as an attached image has.
 */
export function TagScanChip({ scan, view, onRemove }: { scan: TagScanRef; view?: TagReadView; onRemove?: () => void }) {
  const read = useAsync(() => (view ? Promise.resolve(view) : getTagRead(scan.id)), [scan.id, view === undefined])
  const shown = view ?? read.data
  const label = shown ? tagScanLabel(shown) : null
  const failure = !shown && read.error ? (read.error instanceof ApiError && read.error.status === 404 ? 'This scan is not kept any more' : 'Could not read this scan') : null
  const removeName = label ? `Remove the scan of ${label.title}` : 'Remove this scan'

  return (
    <div
      data-testid="tag-scan-chip"
      className={cn(
        'relative inline-flex max-w-[18rem] min-h-9 items-center gap-2 rounded-full border border-border bg-background py-1 pr-3.5 text-xs',
        label?.colour ? 'pl-1.5' : 'pl-3.5',
      )}
    >
      {label?.colour && <RgbaSwatch rgba={label.colour} size="md" className="ring-1 ring-foreground/20 ring-offset-1 ring-offset-background" />}
      <span className="flex min-w-0 flex-col leading-tight">
        {label ? (
          <>
            <span className="truncate font-medium text-foreground" title={label.title}>
              {label.title}
            </span>
            <span className="truncate text-[11px] text-muted-foreground">{label.spool}</span>
            {label.origin && (
              <span className="truncate text-[11px] text-muted-foreground" title={label.origin}>
                {label.origin}
              </span>
            )}
          </>
        ) : (
          <span className={cn('truncate', failure ? 'text-foreground' : 'text-muted-foreground')}>
            {failure ?? 'Reading the scan…'}
          </span>
        )}
      </span>
      {onRemove && (
        <Tip content={removeName}>
          <Button
            type="button"
            variant="secondary"
            size="icon-xs"
            aria-label={removeName}
            onClick={onRemove}
            className="absolute -top-1.5 -right-1.5 rounded-full border border-border"
          >
            <XIcon />
          </Button>
        </Tip>
      )}
    </div>
  )
}
