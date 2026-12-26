import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import { listCatalog, type Spool } from '../../api/filament'
import type { SlotOffer } from '../../api/spoolOffers'
import { dismissUnknownTray, problemCode, resolveUnknownTray, routeMissing, type UnknownSpoolCandidate, type UnknownSpoolTray, type UnknownTrayResolved } from '../../api/unknownTrays'
import { filamentLinks } from '../../lib/filamentLinks'
import { spoolCode } from '../../lib/homeReturns'
import { NeedsYouContext } from '../../lib/needsYou'
import { slotOfferReason } from '../../lib/spoolOffers'
import { restoreSpool } from '../../lib/spoolRestore'
import { sayConfigure } from '../../lib/trayConfigure'
import { NO_MATERIAL, prefillReading, unknownSpoolTitle } from '../../lib/unknownSpools'
import type { nfcSupport } from '../../lib/webNfc'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { IdentifySpool, type Pinned, type PinnedSpool } from './IdentifySpool'
import { ReadTagAgain } from './ReadTagAgain'
import { RgbaSwatch } from './RgbaSwatch'
import { UnknownSpoolAreaOff } from './UnknownSpoolAreaOff'

const DECIMAL = /^\d+(\.\d+)?$/

/** The resolve's answers that mean "this server cannot link here": the area is off (a 404 with no code), or core has no Temporal. */
const cannotLinkHere = (cause: unknown): boolean => routeMissing(cause) || problemCode(cause) === 'writes_not_configured'

function failureText(cause: unknown): string {
  const kind = problemCode(cause)
  if (kind === 'tray_changed') return 'This tray changed since the dialog opened. Close it and open it again.'
  if (kind === 'spool_archived') return 'That spool is archived now. Turn on Show archived in Pick by hand and pick it again. Link spool restores it.'
  if (kind === 'spool_missing') return 'That spool does not exist now. Choose another spool.'
  if (kind === 'no_ams_kind') return 'No location kind is marked AMS, so the tray has no place. Mark one in Filament, Catalog, Location kinds, then try again.'
  if (kind === 'tag_clash') return `The tag in this tray is on another spool. ${cause instanceof ApiError ? cause.detail : ''}`.trim()
  if (kind === 'resolve_pending') return 'The link did not finish in time, and it can still finish. Wait a moment, then close this dialog and look at the list again.'
  if (kind === 'reading_below_empty') return "The number is less than the empty spool weighs. Weigh the whole spool, as it goes into the AMS."
  if (kind === 'invalid_input') return `The server refused the request: ${cause instanceof ApiError ? cause.detail : 'it is not valid'}.`
  if (cause instanceof ApiError && cause.status >= 500) return 'The server could not link the spool. Try again.'
  if (cause instanceof ApiError) return cause.detail
  return 'The server could not be reached. Try again.'
}

const pinnedOf = (one: UnknownSpoolCandidate): PinnedSpool => ({
  id: one.spool_id,
  code: one.code,
  rgba: one.rgba,
  colourName: one.colour_name,
  material: one.material,
  gramsLeft: one.grams_left,
  labelWeightG: one.label_weight_g,
  placeName: one.place_name,
})

/**
 * #11554: the spool core offers for the tray. `spool` is the whole spool, which the dialog fills
 * in; it is absent while it is still read (#11792).
 */
export interface OfferedForTray {
  offer: SlotOffer
  spool?: Spool | undefined
}

const pinnedSpool = (spool: Spool): PinnedSpool => ({
  id: spool.id,
  code: spoolCode(spool),
  rgba: spool.effective?.rgba ?? null,
  colourName: spool.effective?.colour_name ?? null,
  material: spool.names?.material ?? null,
  gramsLeft: spool.grams_left ?? null,
  labelWeightG: spool.effective?.label_weight_g ?? spool.label_weight_g ?? null,
  placeName: spool.names?.location ?? null,
})

const pinnedOffer = ({ offer, spool }: OfferedForTray): PinnedSpool =>
  spool
    ? pinnedSpool(spool)
    : { id: offer.spool.id, code: offer.spool.code, rgba: null, colourName: null, material: null, gramsLeft: null, labelWeightG: null, placeName: null, loading: true }

/** The spool the person chose: a suggested candidate, or the one `IdentifySpool` names. */
interface Target {
  spoolId: string
  code: string
  labelWeightG: number | null
  /**
   * The spool's effective empty weight (its insert's, else its type's); null when none is known
   * (#8760); undefined when the insert catalog could not be read, so the dialog cannot tell.
   */
  emptyWeightG: number | null | undefined
  /** Link spool restores it first, because the resolve refuses an archived spool (409 `spool_archived`). */
  archived: boolean
  from: 'suggested' | 'other'
  /** The place it was in when it was named; null for none. */
  placeId: string | null
}

/**
 * #7143 — tells ScadBuddy which spool is in a tray it could not match. The person picks one of
 * the ranked candidates ("Suggested"), or names the spool with `IdentifySpool`, as the home
 * return and the swap do (#8699): a tag tap (a new tag can make a spool), a code typed or read by
 * the camera, or a pick from every spool, with search, filters, details and "Show archived". An
 * archived spool is restored (`bulk-restore`) before the link; a failed restore links nothing.
 * The person gives the scale's reading of the whole spool, as it goes into the AMS (#8760); the
 * server takes the empty spool off it. When the server knows no empty weight for the spool, the
 * dialog offers to link with the number read as the filament left, or to set the empty weight on
 * the spool's page. The tray's `seen_at` goes back exactly as it
 * was listed, so the server can tell that the tray changed meanwhile. The form is mounted with
 * the dialog's content: each opening starts afresh.
 *
 * #11547: with `named`, the caller already knows the spool (the dry box window: "S-9 is in this
 * slot"), so the dialog shows no picker and asks only for the weight, filled in from its record.
 *
 * #11554: with `offered`, core matched the tray with a spool that came out of a slot shortly
 * before. It is the first suggestion and picked at first, with its weight filled in from its
 * record, and the dialog says why. The person can pick or name another. #11792: while the spool is
 * still read, its row shows the code, and the weight is filled in when the read answers, unless the
 * person chose another spool first.
 */
export function UnknownSpoolDialog({
  tray,
  gone = false,
  open,
  onOpenChange,
  onResolved,
  nfc,
  named,
  offered,
}: {
  /** The tray as it was listed when the person opened the dialog; the dialog keeps that copy (see the form). */
  tray: UnknownSpoolTray
  /** The list no longer has the tray: another client linked it, or the slot was emptied. */
  gone?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  /** `from` is the place the spool was in before (null: none); left out when the spool was archived. */
  onResolved: (resolved: UnknownTrayResolved, from?: string | null) => void
  /** The page's `nfcSupport()`, as the other `IdentifySpool` callers pass it; asked once when not given. */
  nfc?: ReturnType<typeof nfcSupport>
  /** The spool the person already named for this tray; the dialog offers no other. */
  named?: Spool
  /** The spool core offers for this tray (#11554). */
  offered?: OfferedForTray | undefined
}) {
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto pb-0 sm:max-w-xl lg:max-w-4xl xl:max-w-6xl">
        {/* The dialog's own link or dismiss takes the tray off the list before it answers. */}
        <UnknownSpoolForm tray={tray} gone={gone && !busy} busy={busy} setBusy={setBusy} onOpenChange={onOpenChange} onResolved={onResolved} nfc={nfc} named={named} offered={offered} />
      </DialogContent>
    </Dialog>
  )
}

function UnknownSpoolForm({
  tray: listed,
  gone,
  busy,
  setBusy,
  onOpenChange,
  onResolved,
  nfc,
  named,
  offered,
}: {
  tray: UnknownSpoolTray
  gone: boolean
  busy: boolean
  setBusy: (busy: boolean) => void
  onOpenChange: (open: boolean) => void
  onResolved: (resolved: UnknownTrayResolved, from?: string | null) => void
  nfc?: ReturnType<typeof nfcSupport>
  named?: Spool
  offered?: OfferedForTray | undefined
}) {
  const ctx = useContext(NeedsYouContext)
  // The tray as it was when the dialog opened. A later poll changes `listed`, but the person
  // decides on what they saw: the `seen_at` sent is this copy's, so the server's check still
  // guards the tray they saw. After a `tray_changed` they close the dialog and open it again.
  const [tray] = useState(listed)
  const [target, setTarget] = useState<Target | null>(null)
  const [weight, setWeight] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [off, setOff] = useState(false)
  /** The server knows no empty weight for the target (422 `no_empty_weight`): the dialog asks how to read the number. */
  const [noEmpty, setNoEmpty] = useState(false)
  const ids = useId()

  const trimmedWeight = weight.trim()
  const weightOk = DECIMAL.test(trimmedWeight) && Number(trimmedWeight) > 0
  const ready = target !== null && weightOk && !busy && !gone

  /** The weight the last pick filled in; the field still holding it means the person typed nothing. */
  const prefilled = useRef<string | null>(null)
  /** Counts the picks, so a spool named while the empty weights load does not lose to an earlier one. */
  const picks = useRef(0)
  /** The offered spool is still the choice: the person picked or named no other. */
  const wantsOffered = useRef(true)
  /** The insert types' empty weights by id, read once, when `IdentifySpool` first names a spool. */
  const inserts = useRef<Promise<Map<string, number | null> | null> | null>(null)

  // Only state setters, a ref and the kept `tray`, so `IdentifySpool` gets one stable callback.
  const choose = useCallback(
    (next: Target, known?: Spool) => {
      setTarget(next)
      setError(null)
      setNoEmpty(false)
      // A weight the person typed stays. An empty field, or one that holds the last pick's
      // prefill, takes the reading the AMS's remain percent means: that share of the label
      // weight plus the empty spool. With no empty weight known it stays empty.
      setWeight((now) => {
        if (now !== '' && now !== prefilled.current) return now
        // #11547: a spool the caller named or offers has grams on record, which stand in for a missing percent;
        // with no empty weight known the number is the filament alone, as the link then reads it.
        const onRecord = known?.grams_left != null && next.emptyWeightG !== undefined ? Math.round(known.grams_left) + (next.emptyWeightG ?? 0) : null
        const reading = prefillReading(tray.remain_pct, next.labelWeightG, next.emptyWeightG ?? null) ?? onRecord
        prefilled.current = reading === null ? null : String(reading)
        return prefilled.current ?? ''
      })
    },
    [tray],
  )

  /**
   * A named spool's effective empty weight, from its effective insert: null when none is known,
   * undefined when the catalog cannot be read (the server may still know one).
   */
  const emptyWeightOf = useCallback(async (spool: Spool): Promise<number | null | undefined> => {
    const insert = spool.effective?.insert_type_id ?? null
    if (insert === null) return null
    inserts.current ??= listCatalog('insert-types', { includeArchived: true }).then(
      (rows) => new Map(rows.map((row) => [row.id, row.empty_weight_g ?? null])),
      () => {
        inserts.current = null
        return null
      },
    )
    const weights = await inserts.current
    return weights === null ? undefined : (weights.get(insert) ?? null)
  }, [])

  /** Picks the offered spool, as a suggestion: its weight comes from its record. */
  const pickOffered = useCallback(
    (spool: Spool) => {
      const pick = (picks.current += 1)
      setTarget(null)
      void emptyWeightOf(spool).then((emptyWeightG) => {
        if (pick !== picks.current) return
        choose({ spoolId: spool.id, code: spoolCode(spool), labelWeightG: pinnedSpool(spool).labelWeightG, emptyWeightG, archived: false, from: 'suggested', placeId: spool.location_id ?? null }, spool)
      })
    },
    [choose, emptyWeightOf],
  )

  // The offered spool, then the ranked candidates, pinned above the picker; none is archived.
  const pinned = useMemo(
    (): Pinned => ({
      label: 'Suggested',
      ...(offered ? { picked: offered.offer.spool.id } : {}),
      spools: [...(offered ? [pinnedOffer(offered)] : []), ...tray.candidates.filter((one) => one.spool_id !== offered?.offer.spool.id).map(pinnedOf)],
      onPick: (one) => {
        wantsOffered.current = one.id === offered?.offer.spool.id
        if (offered && wantsOffered.current) {
          if (offered.spool) return pickOffered(offered.spool)
          // Still read: the effect below picks it when it is there.
          picks.current += 1
          return setTarget(null)
        }
        picks.current += 1
        const candidate = tray.candidates.find((each) => each.spool_id === one.id)
        const emptyWeightG = candidate?.empty_weight_g ?? null
        choose({ spoolId: one.id, code: one.code, labelWeightG: one.labelWeightG, emptyWeightG, archived: false, from: 'suggested', placeId: candidate?.place_id ?? null })
      },
    }),
    [tray, choose, offered, pickOffered],
  )
  useEffect(() => {
    if (offered?.spool && wantsOffered.current) pickOffered(offered.spool)
  }, [offered, pickOffered])

  const identified = useCallback(
    (spool: Spool | null) => {
      const pick = (picks.current += 1)
      // A null clears only a spool that `IdentifySpool` named, never a suggested pick.
      if (spool === null) return setTarget((now) => (now?.from === 'other' ? null : now))
      wantsOffered.current = false
      // The earlier pick is not the one now: Link spool waits until this spool's empty weight is read.
      setTarget(null)
      void emptyWeightOf(spool).then((emptyWeightG) => {
        if (pick !== picks.current) return
        choose({
          spoolId: spool.id,
          code: spoolCode(spool),
          labelWeightG: spool.effective?.label_weight_g ?? spool.label_weight_g ?? null,
          emptyWeightG,
          archived: spool.archived_at != null,
          from: 'other',
          placeId: spool.location_id ?? null,
        }, spool.id === named?.id ? spool : undefined)
      })
    },
    [choose, emptyWeightOf, named],
  )
  useEffect(() => {
    if (named) identified(named)
  }, [named, identified])

  /** Links the target. The number goes as the scale's reading, or with `asFilament` as the filament left. */
  async function link(asFilament = false) {
    const chosen = target
    if (!ready || chosen === null) return
    // Known to have no empty weight: the choice is already on screen, and the server would only refuse the reading.
    if (!asFilament && chosen.emptyWeightG === null) return
    setBusy(true)
    setError(null)
    setOff(false)
    setNoEmpty(false)
    if (chosen.archived) {
      const failed = await restoreSpool(chosen.spoolId)
      if (failed !== null) {
        setError(failed)
        setBusy(false)
        return
      }
      // Restored: a second Link spool (after a failed link) does not restore again.
      setTarget({ ...chosen, archived: false })
    }
    /** A failed link after a good restore says that the spool is back in use, but not in the tray. */
    const restoredNote = chosen.archived ? `${chosen.code} is restored, but it is not linked to the tray.` : null
    try {
      // `seen_at` is the string the list gave, never a `Date` (a round trip loses the microseconds).
      const grams = Number(trimmedWeight)
      const weight = asFilament ? { net_weight_g: grams } : { reading_g: grams }
      const resolved = await resolveUnknownTray(tray.id, { spool_id: chosen.spoolId, ...weight, seen_at: tray.seen_at })
      // A restored spool has no undo here: `from` is left out.
      onResolved(resolved, chosen.archived ? undefined : chosen.placeId)
      sayConfigure(resolved.configure)
    } catch (cause) {
      if (problemCode(cause) === 'no_empty_weight') {
        setNoEmpty(true)
        setError(restoredNote)
        return
      }
      setOff(cannotLinkHere(cause))
      setError(cannotLinkHere(cause) ? restoredNote : [restoredNote, failureText(cause)].filter(Boolean).join(' '))
      if (problemCode(cause) === 'tray_changed' || problemCode(cause) === 'resolve_pending') ctx?.refresh()
    } finally {
      setBusy(false)
    }
  }

  async function dismiss() {
    setBusy(true)
    setError(null)
    try {
      await dismissUnknownTray(tray.id)
    } catch (cause) {
      // A tray that is gone already is what Dismiss wanted.
      if (problemCode(cause) !== 'tray_gone') {
        setError(failureText(cause))
        setBusy(false)
        return
      }
    }
    setBusy(false)
    ctx?.refresh()
    onOpenChange(false)
  }

  const formId = `${ids}-link`
  /** The spool whose record filled the weight in, while it is the one to link. */
  const onRecord = [named, offered?.spool].find((one) => one !== undefined && one.id === target?.spoolId)

  // No form around the pickers: the code way has a form of its own, and a nested form's submit
  // would reach this one. Only the weight is in the link form; Link spool names it with `form`.
  return (
    <>
      <DialogHeader>
        <DialogTitle className="pr-6">{unknownSpoolTitle(tray)}</DialogTitle>
        <DialogDescription className="flex flex-wrap items-center gap-x-2">
          {tray.material ? (
            <>
              <span>The printer reports</span>
              {tray.colour_rgba && <RgbaSwatch rgba={tray.colour_rgba} size="lg" />}
              <span className="font-medium text-foreground">{tray.material}</span>
              <span>and no spool is linked to it.</span>
            </>
          ) : (
            // #8661: a loaded tray that nobody set a type for on the printer.
            <>
              {tray.colour_rgba && <RgbaSwatch rgba={tray.colour_rgba} size="lg" />}
              <span className="font-medium text-foreground">{NO_MATERIAL}.</span>
              <span>No spool is linked to the tray.</span>
            </>
          )}
        </DialogDescription>
      </DialogHeader>
      <div className="flex min-w-0 flex-col gap-5">
        {offered && <p className="text-[13px]">{slotOfferReason(offered.offer)} Pick another if that is wrong.</p>}
        {!named && (
          <>
            <ReadTagAgain tray={tray} />
            <IdentifySpool onIdentified={identified} nfc={nfc} allowArchived pinned={pinned} />
          </>
        )}
        {/* Mounted always, so a screen reader announces each new target when it is filled in. */}
        <div role="status" aria-label="What happens" aria-live="polite">
          {target && (
            <p className="border-l-2 border-primary pl-2 text-[13px]">
              {target.archived ? (
                <>
                  <span className="font-medium">{target.code}</span> is archived.{' '}
                  {target.emptyWeightG === null ? 'Link with … g of filament' : 'Link spool'} restores it, then links it to this tray.
                </>
              ) : target.emptyWeightG === null ? (
                <>
                  Link with … g of filament links <span className="font-medium">{target.code}</span> to this tray.
                </>
              ) : (
                <>
                  Link spool links <span className="font-medium">{target.code}</span> to this tray.
                </>
              )}
            </p>
          )}
        </div>
        <form
          id={formId}
          className="flex flex-col gap-1"
          onSubmit={(event) => {
            event.preventDefault()
            void link()
          }}
        >
          <Label htmlFor={`${ids}-weight`}>Weight on the scale (g)</Label>
          <Input
            id={`${ids}-weight`}
            inputMode="decimal"
            value={weight}
            onChange={(event) => {
              setWeight(event.target.value)
              setNoEmpty(false)
            }}
            aria-invalid={trimmedWeight === '' || weightOk ? undefined : true}
            aria-describedby={`${ids}-weight-help`}
            className="max-w-40"
          />
          <div id={`${ids}-weight-help`} className="text-[13px] text-muted-foreground">
            <p>The whole spool as it goes into the AMS.</p>
            {onRecord?.grams_left != null && tray.remain_pct == null && (
              <p>
                {spoolCode(onRecord)} has {Math.round(onRecord.grams_left)} g on record. Weigh it if that is not right.
              </p>
            )}
            {target && typeof target.emptyWeightG === 'number' && <p>The empty spool weighs {target.emptyWeightG} g; it is taken off the reading.</p>}
          </div>
        </form>
        {target && (noEmpty || target.emptyWeightG === null) && (
          <div role="alert" className="flex flex-col gap-2 border-l-2 border-warn pl-2 text-[13px]">
            <p>
              ScadBuddy knows no empty weight for <span className="font-medium">{target.code}</span>, so it cannot take the spool off the reading. Link the number as the
              filament alone, or set the spool's empty weight first.
            </p>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <Button type="button" size="sm" variant="outline" disabled={!ready} onClick={() => void link(true)}>
                Link with {weightOk ? `${trimmedWeight} g` : 'the weight'} of filament
              </Button>
              <Link to={filamentLinks.spool(target.spoolId)} className="underline underline-offset-2">
                Set the empty weight of {target.code}
              </Link>
            </div>
          </div>
        )}
        {!named && (
          <p className="text-[13px] text-muted-foreground">
            No spool fits?{' '}
            <Link to={filamentLinks.invoices} className="underline underline-offset-2">
              Add from an invoice
            </Link>
          </p>
        )}
        {gone && (
          <p role="status" className="text-[13px] text-warn">
            This tray is not waiting any more. Someone linked a spool to it, or the slot was emptied. Close this dialog.
          </p>
        )}
        {off && (
          <p className="text-[13px]">
            <UnknownSpoolAreaOff placeId={tray.place_id} role="alert" />
          </p>
        )}
        {error && (
          <p role="alert" className="text-[13px] text-warn">
            {error}
          </p>
        )}
      </div>
      {/* Sticky, so Link spool stays in reach on a phone while the pickers scroll under it. */}
      {!named && <p className="text-xs text-muted-foreground">Dismiss is only for a slot that is no longer there. If a spool is still loaded, the slot comes back on the next report.</p>}
      <DialogFooter className="sticky bottom-0 z-10 mb-0 bg-popover shadow-[0_-4px_8px_-6px_rgb(0_0_0/0.25)] sm:justify-between">
        {!named && (
          <Button type="button" variant="ghost" size="sm" className="self-start" disabled={busy || gone} onClick={() => void dismiss()}>
            Dismiss
          </Button>
        )}
        <div className="ml-auto flex gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            {gone ? 'Close dialog' : 'Cancel'}
          </Button>
          {/* Known to have no empty weight: only "Link with … g of filament" can link it. */}
          <Button type="submit" form={formId} disabled={!ready || target?.emptyWeightG === null}>
            Link spool
          </Button>
        </div>
      </DialogFooter>
    </>
  )
}
