import { LinkIcon } from 'lucide-react'
import { useId } from 'react'
import { formatFullTime, formatLocalTime } from '../../../lib/format'
import { RgbaSwatch } from '../RgbaSwatch'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { TagCandidate } from './candidates'

/** Each reason as the card says it. A reason the page does not know is not shown. */
const REASONS: Record<string, string> = {
  tray_uuid_seen: 'Seen with this tag before',
  same_code: 'Same Bambu code',
  same_colour: 'Same colour',
  no_tag: 'No tag yet',
  same_subtype: 'Same subtype',
  same_weight: 'Same weight',
  unplaced: 'Not in a place',
  same_material: 'Same material',
  colour_close: 'Close colour',
}

/** The reasons that point at a spool from the tag's own history. */
const HISTORY = new Set(['last_bound', 'tray_uuid_seen'])

const STRONG_CHIP = 'border-primary text-primary'

export interface TagCandidatesProps {
  candidates: TagCandidate[]
  busy: boolean
  onChoose: (candidate: TagCandidate) => void
}

/** The chip text of the spool the tag was last bound to: when the binding ended. */
function LastBound({ at }: { at: string | null | undefined }) {
  const when = at ? Date.parse(at) : NaN
  if (!at || Number.isNaN(when)) return <>Held this tag last</>
  return (
    <>
      Held this tag until{' '}
      <time dateTime={at} title={formatFullTime(when)}>
        {formatLocalTime(when)}
      </time>
    </>
  )
}

/**
 * "Is it one of these spools?": the ranked spools, each with a "This is spool #N" bind button.
 * The spool the tag was last bound to comes first (#8472). A spool from the tag's history has
 * the strong button. A spool in an AMS tray names the printer and the slot.
 */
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
          const all = candidate.reasons ?? []
          const last = all.includes('last_bound')
          const fromHistory = all.some((reason) => HISTORY.has(reason))
          // The last spool's own chip says more than "Seen with this tag before".
          const reasons = all.filter((reason) => !(last && reason === 'tray_uuid_seen')).flatMap((reason) => (REASONS[reason] ? [REASONS[reason]] : []))
          const tray = candidate.in_tray
          return (
            <li
              key={candidate.spool_id}
              className={cn('flex flex-col gap-2 px-3 py-3 sm:flex-row sm:items-center', fromHistory && 'bg-primary/5', last && 'border-l-4 border-l-primary')}
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                {candidate.rgba ? <RgbaSwatch rgba={candidate.rgba} /> : <span className="size-5 shrink-0" aria-hidden="true" />}
                <div className="min-w-0">
                  <p className="truncate">
                    <span className="tabular-nums font-medium">#{candidate.number}</span>{' '}
                    <span className="text-muted-foreground">{[candidate.material, candidate.colour_name].filter(Boolean).join(', ')}</span>
                  </p>
                  {(last || reasons.length > 0 || tray) && (
                    <ul aria-label={`Why spool #${candidate.number}`} className="mt-1 flex flex-wrap gap-1">
                      {last && (
                        <li className={cn('rounded-full border px-2 text-xs', STRONG_CHIP)}>
                          <LastBound at={candidate.unbound_at} />
                        </li>
                      )}
                      {reasons.map((reason) => (
                        <li key={reason} className={cn('rounded-full border px-2 text-xs', reason === REASONS.tray_uuid_seen ? STRONG_CHIP : 'border-border text-muted-foreground')}>
                          {reason}
                        </li>
                      ))}
                      {tray && (
                        <li className="rounded-full border border-border bg-muted px-2 text-xs">
                          In {tray.printer_name} {tray.slot}
                        </li>
                      )}
                    </ul>
                  )}
                </div>
              </div>
              <Button type="button" variant={fromHistory ? 'default' : 'outline'} className="h-11 shrink-0" disabled={busy} onClick={() => onChoose(candidate)}>
                <LinkIcon /> This is spool #{candidate.number}
              </Button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
