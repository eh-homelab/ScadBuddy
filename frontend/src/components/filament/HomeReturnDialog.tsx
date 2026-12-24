import { ArrowDownToLineIcon, PackageIcon, PackageOpenIcon } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ApiError } from '../../api/client'
import { archiveSpool, getLocation, getSpool, listSpoolEvents, moveSpool, type LocationDetail, type Spool } from '../../api/filament'
import { problemCode } from '../../api/unknownTrays'
import { NotTakenOutError, likelyTrays, recommendedTray, takeOut, type BoxAnswer } from '../../lib/boxSpool'
import { homeReturnTitle, spoolCode } from '../../lib/homeReturns'
import type { DoneStep } from '../../lib/undo'
import { useUnknownSpools } from '../../lib/unknownSpools'
import { nfcSupport } from '../../lib/webNfc'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { BoxSpoolQuestion } from './BoxSpoolQuestion'
import { IdentifySpool } from './IdentifySpool'
import { RgbaSwatch } from './RgbaSwatch'
import { UnknownSpoolDialog } from './UnknownSpoolDialog'

const grams = (value: number) => `${Number(value.toFixed(1))} g`
const reasonOf = (cause: unknown) => (cause instanceof ApiError ? cause.detail : 'The server could not be reached. Try again.')

/** Where the spool came out of: the printer and the slot of its newest move to no place. */
async function cameFrom(spoolId: string): Promise<string | null> {
  const events = await listSpoolEvents(spoolId)
  const out = [...events]
    .sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq)
    .find((event) => event.kind === 'moved' && event.data.to == null && typeof event.data.from === 'string')
  if (!out) return null
  const tray = await getLocation(out.data.from as string)
  const printer = tray.printer_id != null ? tray.path[0]?.name : null
  return printer && printer !== tray.name ? `${printer} ${tray.name}` : tray.name
}

/**
 * #7167 — "Which spool goes into <box>?", after a spool whose home is that dry box (a dry-storage
 * place of capacity 1) came out of its tray. The person names the spool that goes in
 * (`IdentifySpool`): nothing is chosen for them, the unloaded spool included. The box's own spool
 * or an empty box is a plain move (`if_occupied: 'refuse'`).
 *
 * #11547: with another spool in the box's record, the person first says what happened to that one
 * (`BoxSpoolQuestion`). In an AMS slot no spool is linked to: the unknown-spool prompt links it,
 * and the box is empty then. In another place, or not known: it moves there, or to no place, with
 * its grams (`takeOut`), then the named spool goes in. Still in the box: nothing goes in. Empty:
 * only then is it archived at 0 g with its grams booked as non-print waste (`replace`). An
 * unknown spool that fits it is the answer at first (`recommendedTray`), which the person can change.
 *
 * "Leave the box empty" names no spool: a spool in the box's record is asked about all the same,
 * and the unloaded spool answers its own prompt with a move to no place.
 *
 * The move into the box names the unloaded spool in `answers`, which clears its prompt. A failure
 * reads the box again and shows it, since a step before may have gone through. The form is mounted
 * with the dialog's content, so each opening starts afresh.
 */
export function HomeReturnDialog({
  spool,
  open,
  onOpenChange,
  onDone,
}: {
  /** The unloaded spool, waiting for its home answer. */
  spool: Spool
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The prompt is answered; `done` says what happened ("Put S-11 in Dry box 2"), and `steps` what to undo. */
  onDone: (done: string, steps: DoneStep[]) => void
}) {
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto pb-0 sm:max-w-lg">
        <HomeReturnForm spool={spool} busy={busy} setBusy={setBusy} onOpenChange={onOpenChange} onDone={onDone} />
      </DialogContent>
    </Dialog>
  )
}

function HomeReturnForm({
  spool,
  busy,
  setBusy,
  onOpenChange,
  onDone,
}: {
  spool: Spool
  busy: boolean
  setBusy: (busy: boolean) => void
  onOpenChange: (open: boolean) => void
  onDone: (done: string, steps: DoneStep[]) => void
}) {
  const home = spool.home_location_id ?? null
  const [box, setBox] = useState<LocationDetail | null>(null)
  const [from, setFrom] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [chosen, setChosen] = useState<Spool | null>(null)
  /** "Leave the box empty": no spool goes in. */
  const [nothing, setNothing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** What the person said of the box's spool, `of`: another spool there is asked about afresh. */
  const [said, setSaid] = useState<{ of: string; answer: BoxAnswer } | null>(null)
  /** What went through so far, also in a try that stopped part way: all of it is undone together. */
  const steps = useRef<DoneStep[]>([])
  const [pickers, setPickers] = useState(0)
  /** The box's spool while the unknown-spool prompt links it to a slot. */
  const [linking, setLinking] = useState<Spool | null>(null)
  // Asked once for the dialog's life, and passed down.
  const [nfc] = useState(nfcSupport)
  const { data: unknown, refresh: refreshTrays } = useUnknownSpools()
  const code = spoolCode(spool)

  useEffect(() => {
    if (!home) return
    let alive = true
    getLocation(home).then(
      (place) => {
        if (alive) setBox(place)
      },
      (cause: unknown) => {
        if (alive) setLoadError(`The dry box could not be read: ${reasonOf(cause)}`)
      },
    )
    // The title still reads without it.
    cameFrom(spool.id).then(
      (where) => {
        if (alive) setFrom(where)
      },
      () => {},
    )
    return () => {
      alive = false
    }
  }, [home, spool.id])

  // A dry box holds one spool at most.
  // `LocationDetail.spools` lists only the unarchived spools in the box itself, not in places under it.
  const occupant = box?.spools[0] ?? null
  const other = (chosen !== null || nothing) && occupant !== null && occupant.id !== chosen?.id ? occupant : null
  const trays = useMemo(() => (unknown && occupant ? likelyTrays(unknown.trays, occupant) : null), [unknown, occupant])
  const recommended = useMemo(() => (unknown && occupant ? recommendedTray(unknown.trays, occupant) : null), [unknown, occupant])
  const answer: BoxAnswer | null = said !== null && said.of === occupant?.id ? said.answer : recommended ? { kind: 'tray', tray: recommended } : null
  /** The answer once it is complete. The box itself, named as the "other" place, is "still in the box". */
  const settled = answer?.kind !== 'place' ? answer : answer.place === null ? null : answer.place.id === box?.id ? ({ kind: 'still' } as const) : answer
  const title = box ? `Which spool goes into ${box.name}?` : homeReturnTitle(spool)

  const identified = useCallback((next: Spool | null) => {
    setChosen(next)
    if (next) setNothing(false)
    setError(null)
  }, [])

  /** Reads the box again after a failure, and says what stands now. */
  async function reread(place: LocationDetail, say: (now: LocationDetail) => string) {
    try {
      const now = await getLocation(place.id)
      setBox(now)
      setError(say(now))
    } catch (again) {
      setError(reasonOf(again))
    }
  }

  async function put() {
    if ((!chosen && !nothing) || !box || busy || (other && !settled)) return
    setBusy(true)
    setError(null)
    /** The box's spool left the box, so the box is another one than the person saw. */
    let out = false
    // The prompt opens again last, once the unloaded spool is in no place.
    const finish = (done: string) => onDone(done, [{ kind: 'answer', spoolId: spool.id }, ...steps.current])
    try {
      if (other && settled?.kind === 'tray') {
        setLinking(await getSpool(other.id))
        return
      }
      if (other && settled?.kind === 'still') {
        await moveSpool(other.id, box.id, { ifOccupied: 'refuse', answers: spool.id, expectedLocationId: box.id })
        finish(`${other.code} stays in ${box.name}`)
        return
      }
      if (other && (settled?.kind === 'place' || settled?.kind === 'unknown')) {
        await takeOut(other, box, settled.kind === 'place' ? settled.place : null, chosen, steps.current)
        out = true
      }
      if (!chosen) {
        if (other && settled?.kind === 'used_up') {
          // An archive names no place, so look first: a spool that left the box meanwhile may be in a printer.
          if ((await getSpool(other.id)).location_id !== box.id) throw new NotTakenOutError(`${other.code} is not in ${box.name} any more. Check what happens, then try again.`)
          await archiveSpool(other.id, { archived: true, reason: 'finished' })
          steps.current.push({ kind: 'archive', spoolId: other.id })
          out = true
        }
        // The unloaded spool answers its own prompt. One that went into a place meanwhile is refused, not taken out of it.
        await moveSpool(spool.id, null, { ifOccupied: 'refuse', answers: spool.id, expectedLocationId: null })
        finish(`${box.name} is empty`)
        return
      }
      // A replace names the box's spool the person saw: another one there by now is a 409, not archived.
      const replaces = other && settled?.kind === 'used_up'
      await moveSpool(chosen.id, box.id, replaces ? { ifOccupied: 'replace', answers: spool.id, expectedOccupantId: other.id } : { ifOccupied: 'refuse', answers: spool.id })
      if (replaces) steps.current.push({ kind: 'archive', spoolId: other.id })
      // A swap took it out of its place already.
      const from = steps.current.some((step) => step.kind === 'move' && step.spoolId === chosen.id) ? null : (chosen.location_id ?? null)
      if (from !== box.id) steps.current.push({ kind: 'move', spoolId: chosen.id, from, to: box.id })
      finish(`Put ${spoolCode(chosen)} in ${box.name}`)
    } catch (cause) {
      if (cause instanceof NotTakenOutError) await reread(box, () => cause.message)
      else if (problemCode(cause) === 'box_full') {
        // Another spool went in meanwhile: show the box as it is now, and let the person decide again.
        await reread(box, (now) => (now.spools[0] ? `${now.spools[0].code} went into ${now.name} meanwhile. Check which spool goes in, then try again.` : reasonOf(cause)))
      } else if (other && out) await reread(box, (now) => `${other.code} is out of ${now.name}, but ${chosen ? `${spoolCode(chosen)} did not go in` : 'the question is not answered'}. ${reasonOf(cause)}`)
      else setError(reasonOf(cause))
    } finally {
      setBusy(false)
    }
  }

  const goesIn = !box ? '' : !chosen ? `${box.name} stays empty.` : occupant?.id === chosen.id ? `${spoolCode(chosen)} stays in ${box.name}.` : `${spoolCode(chosen)} goes into ${box.name}.`

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-balance">{title}</DialogTitle>
        <DialogDescription>
          {code} came out of {from ?? 'its tray'}
          {box ? `, and ${box.name} is its home` : ''}. Name the spool you put in the box, not one you load into the printer: scan its tag, read its label, or pick it from the list.
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-4">
        {!home && <p className="text-[13px] text-warn">This spool has no dry box to go back to.</p>}
        {loadError && (
          <p role="alert" className="text-[13px] text-warn">
            {loadError}
          </p>
        )}
        {box && (
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-muted px-3 py-2 text-[13px]">
            <PackageIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            {occupant ? (
              <>
                {occupant.colour_rgba && <RgbaSwatch rgba={occupant.colour_rgba} size="sm" />}
                <span>
                  {occupant.code} is in {box.name} now{occupant.grams_left != null ? `, with ${grams(occupant.grams_left)} left` : ''}.
                </span>
              </>
            ) : (
              <span>{box.name} is empty.</span>
            )}
          </p>
        )}
        {/* A new picker when the box is left empty: the spool named before is no longer the one. */}
        <IdentifySpool key={pickers} nfc={nfc} onIdentified={identified} />
        {box && (
          <Button
            type="button"
            variant="outline"
            aria-pressed={nothing}
            className="self-start aria-pressed:bg-muted"
            onClick={() => {
              setNothing(!nothing)
              setChosen(null)
              setPickers((now) => now + 1)
              setError(null)
            }}
          >
            <PackageOpenIcon aria-hidden="true" /> Leave {box.name} empty
          </Button>
        )}
        {box && other && (
          <BoxSpoolQuestion
            key={other.id}
            held={other}
            box={box.name}
            trays={trays}
            recommended={recommended}
            answer={answer}
            onAnswer={(next) => {
              setSaid(next && { of: other.id, answer: next })
              setError(null)
            }}
            nfc={nfc}
          />
        )}
        {/* Mounted always, so a screen reader announces the outcome when it is filled in. */}
        <div role="status" aria-label="What happens" aria-live="polite">
          {(chosen || nothing) && box && (
            <Outcome warns={settled?.kind === 'used_up' && other !== null}>
              {!other ? (
                goesIn
              ) : settled === null ? (
                answer ? `Name the place ${other.code} is in.` : `Say what happened to ${other.code} first. ${box.name} holds one spool.`
              ) : settled.kind === 'still' ? (
                `${other.code} stays in ${box.name}${chosen ? `, and ${spoolCode(chosen)} does not go in` : ''}.`
              ) : settled.kind === 'tray' ? (
                `First link ${other.code} to ${settled.tray.slot}. Then ${chosen ? `${spoolCode(chosen)} goes into ${box.name}` : `${box.name} is empty`}.`
              ) : (
                <>
                  {`${goesIn} `}
                  {settled.kind === 'used_up' ? (
                    <span className="text-warn">
                      {`${other.code} is archived at 0 g${other.grams_left != null && other.grams_left > 0 ? `, and its ${grams(other.grams_left)} are booked as non-print waste` : ''}.`}
                    </span>
                  ) : (
                    `${other.code} ${settled.kind === 'place' ? `moves to ${settled.place!.name}` : 'goes to no place'}${other.grams_left != null ? ` and keeps its ${grams(other.grams_left)}` : ''}.`
                  )}
                </>
              )}
            </Outcome>
          )}
        </div>
        {error && (
          <p role="alert" className="text-[13px] text-warn">
            {error}
          </p>
        )}
      </div>
      {/* Sticky, so the answer is in reach on a phone while the pickers scroll under it (as `UnknownSpoolDialog`). */}
      <DialogFooter className="sticky bottom-0 z-10 mb-0 bg-popover shadow-[0_-4px_8px_-6px_rgb(0_0_0/0.25)]">
        <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
          Not now
        </Button>
        <Button type="button" variant={other && settled?.kind === 'used_up' ? 'destructive' : 'default'} disabled={(!chosen && !nothing) || !box || busy || (other !== null && settled === null)} onClick={() => void put()}>
          {other && settled?.kind === 'tray' ? `Link ${other.code}…` : other && settled?.kind === 'still' ? `Keep ${other.code} in box` : nothing ? 'Leave box empty' : 'Put in box'}
        </Button>
      </DialogFooter>
      {linking && settled?.kind === 'tray' && box && (
        <UnknownSpoolDialog
          tray={settled.tray}
          gone={unknown !== null && !unknown.trays.some((one) => one.id === settled.tray.id)}
          named={linking}
          open
          onOpenChange={(next) => {
            if (!next) setLinking(null)
          }}
          onResolved={(resolved) => {
            if (resolved.location_id) steps.current.push({ kind: 'move', spoolId: resolved.id, from: box.id, to: resolved.location_id })
            setLinking(null)
            setSaid(null)
            refreshTrays()
            // The link moved the spool to its slot: the box is read again, and the named spool can go in.
            getLocation(box.id).then(setBox, (cause: unknown) => setError(reasonOf(cause)))
          }}
          nfc={nfc}
        />
      )}
    </>
  )
}

function Outcome({ warns, children }: { warns: boolean; children: ReactNode }) {
  return (
    <p className={cn('flex items-start gap-2 border-l-[3px] py-1 pl-3 text-[13px] font-medium', warns ? 'border-warn' : 'border-primary')}>
      <ArrowDownToLineIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span>{children}</span>
    </p>
  )
}
