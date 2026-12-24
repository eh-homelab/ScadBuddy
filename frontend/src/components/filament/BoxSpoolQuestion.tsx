import { useEffect, useId, useRef } from 'react'
import type { UnknownSpoolTray } from '../../api/unknownTrays'
import type { BoxAnswer, BoxSpool } from '../../lib/boxSpool'
import { NO_MATERIAL } from '../../lib/unknownSpools'
import type { nfcSupport } from '../../lib/webNfc'
import { Badge } from '@/components/ui/badge'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { IdentifyPlace } from './IdentifyPlace'
import { RgbaSwatch } from './RgbaSwatch'

const TRAY = 'tray:'

/**
 * #11547 — "What happened to S-9?": the box's record holds a spool, and the person puts another
 * one in. Each loaded AMS slot that no spool is linked to is an answer of its own, since the spool
 * may be in it, and the one that fits it is marked as recommended (the caller chooses it at first).
 */
export function BoxSpoolQuestion({
  held,
  box,
  trays,
  recommended,
  answer,
  onAnswer,
  nfc,
}: {
  held: BoxSpool
  /** The box's name. */
  box: string
  /** The loaded trays with no spool linked, the likeliest first; null while they are read. */
  trays: readonly UnknownSpoolTray[] | null
  /** The slot the spool is likely in (`recommendedTray`). */
  recommended: UnknownSpoolTray | null
  answer: BoxAnswer | null
  onAnswer: (answer: BoxAnswer | null) => void
  nfc: ReturnType<typeof nfcSupport>
}) {
  const ids = useId()
  const section = useRef<HTMLElement>(null)
  // The question comes up under the picker, which can fill a phone's screen: bring it into view (jsdom has no `scrollIntoView`).
  useEffect(() => {
    section.current?.scrollIntoView?.({ block: 'center' })
  }, [])
  const value = answer === null ? '' : answer.kind === 'tray' ? `${TRAY}${answer.tray.id}` : answer.kind

  function choose(next: string) {
    if (next.startsWith(TRAY)) {
      const tray = trays?.find((one) => `${TRAY}${one.id}` === next)
      if (tray) onAnswer({ kind: 'tray', tray })
    } else if (next === 'place') onAnswer({ kind: 'place', place: null })
    else onAnswer({ kind: next as 'used_up' | 'unknown' | 'still' })
  }

  const row = (one: string, label: React.ReactNode) => (
    <div key={one} className="flex items-center gap-2.5 rounded-md px-2 py-1.5 has-[[data-state=checked]]:bg-muted">
      <RadioGroupItem value={one} id={`${ids}-${one}`} />
      <Label htmlFor={`${ids}-${one}`} className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5 font-normal">
        {label}
      </Label>
    </div>
  )

  return (
    <section ref={section} aria-labelledby={`${ids}-q`} className="flex flex-col gap-1.5">
      <h3 id={`${ids}-q`} className="text-sm font-medium">
        What happened to {held.code}?
      </h3>
      <RadioGroup aria-labelledby={`${ids}-q`} value={value} onValueChange={choose} className="gap-0.5">
        {trays?.map((tray) =>
          row(
            `${TRAY}${tray.id}`,
            <>
              <span>
                It is in {tray.printer_name} {tray.slot}
              </span>{' '}
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {tray.colour_rgba && <RgbaSwatch rgba={tray.colour_rgba} size="sm" />}
                {tray.material || NO_MATERIAL}, no spool linked
              </span>
              {tray.id === recommended?.id && <Badge variant="secondary">Likely</Badge>}
            </>,
          ),
        )}
        {row('place', 'It is in another place')}
        {answer?.kind === 'place' && (
          <div className="py-1 pl-8">
            <IdentifyPlace nfc={nfc} onIdentified={(place) => onAnswer({ kind: 'place', place })} />
          </div>
        )}
        {row('still', `It is still in ${box}`)}
        {row('used_up', 'It is empty, so remove it')}
        {row('unknown', 'I don’t know')}
      </RadioGroup>
      {trays?.length === 0 && <p className="px-2 text-xs text-muted-foreground">No AMS slot holds a spool that ScadBuddy doesn’t know.</p>}
    </section>
  )
}
