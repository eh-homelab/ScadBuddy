import { LinkIcon } from 'lucide-react'
import { useId } from 'react'
import { RgbaSwatch } from '../RgbaSwatch'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { TagCandidate } from './candidates'

/** Each reason as the card says it. A reason the page does not know is not shown. */
const REASONS: Record<string, string> = {
  tray_uuid_seen: 'Seen with this tag before',
  no_tag: 'No tag yet',
  same_subtype: 'Same subtype',
  same_weight: 'Same weight',
  unplaced: 'Not in a place',
  same_material: 'Same material',
  colour_close: 'Close colour',
}

export interface TagCandidatesProps {
  candidates: TagCandidate[]
  busy: boolean
  onChoose: (candidate: TagCandidate) => void
}

/** "Is it one of these?": the ranked spools, each with a "This is spool #N" bind button. */
export function TagCandidates({ candidates, busy, onChoose }: TagCandidatesProps) {
  const headingId = useId()
  if (candidates.length === 0) return null
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <div>
        <h2 id={headingId} className="font-medium">
          Is it one of these spools?
        </h2>
        <p className="text-sm text-muted-foreground">The best match is first.</p>
      </div>
      <ul aria-label="Spools this tag may belong to" className="flex flex-col divide-y divide-border rounded-lg border border-border">
        {candidates.map((candidate) => {
          const reasons = (candidate.reasons ?? []).flatMap((reason) => (REASONS[reason] ? [REASONS[reason]] : []))
          const seen = candidate.reasons?.includes('tray_uuid_seen') ?? false
          return (
            <li key={candidate.spool_id} className={cn('flex flex-col gap-2 px-3 py-3 sm:flex-row sm:items-center', seen && 'bg-primary/5')}>
              <div className="flex min-w-0 flex-1 items-center gap-3">
                {candidate.rgba ? <RgbaSwatch rgba={candidate.rgba} /> : <span className="size-5 shrink-0" aria-hidden="true" />}
                <div className="min-w-0">
                  <p className="truncate">
                    <span className="tabular-nums font-medium">#{candidate.number}</span>{' '}
                    <span className="text-muted-foreground">{[candidate.material, candidate.colour_name].filter(Boolean).join(', ')}</span>
                  </p>
                  {reasons.length > 0 && (
                    <ul aria-label={`Why spool #${candidate.number}`} className="mt-1 flex flex-wrap gap-1">
                      {reasons.map((reason) => (
                        <li key={reason} className={cn('rounded-full border px-2 text-xs', reason === REASONS.tray_uuid_seen ? 'border-primary text-primary' : 'border-border text-muted-foreground')}>
                          {reason}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
              <Button type="button" variant={seen ? 'default' : 'outline'} className="h-11 shrink-0" disabled={busy} onClick={() => onChoose(candidate)}>
                <LinkIcon /> This is spool #{candidate.number}
              </Button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
