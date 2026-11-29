import { useCallback, useContext, useId, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import { bulkArchiveSpools, getSpool, type Spool } from '../../api/filament'
import { dismissUnknownTray, problemCode, resolveUnknownTray, routeMissing, type UnknownSpoolCandidate, type UnknownSpoolTray, type UnknownTrayResolved } from '../../api/unknownTrays'
import { filamentLinks } from '../../lib/filamentLinks'
import { spoolCode } from '../../lib/homeReturns'
import { NeedsYouContext } from '../../lib/needsYou'
import { NO_MATERIAL, prefillNetWeight, unknownSpoolTitle } from '../../lib/unknownSpools'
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
  if (kind === 'invalid_input') return `The server refused the request: ${cause instanceof ApiError ? cause.detail : 'it is not valid'}.`
  if (cause instanceof ApiError && cause.status >= 500) return 'The server could not link the spool. Try again.'
  if (cause instanceof ApiError) return cause.detail
  return 'The server could not be reached. Try again.'
}

/**
 * Why the restore of an archived spool failed; the link is then not tried. A 409 `box_full` (its
 * dry box holds another spool) names that spool and its box when ScadBuddy can read them.
 */
async function restoreText(cause: unknown): Promise<string> {
  if (problemCode(cause) === 'box_full' && cause instanceof ApiError) {
    const occupant = cause.problem.occupant_id
    const held = typeof occupant === 'string' ? await getSpool(occupant).catch(() => null) : null
    const box = held?.names?.location
    if (held && box) return `ScadBuddy could not restore the spool: ${box} holds ${spoolCode(held)}. Take ${spoolCode(held)} out of ${box}, or pick another spool.`
    return 'ScadBuddy could not restore the spool: its dry box holds another spool. Take that spool out of the box, or pick another spool.'
  }
  if (cause instanceof ApiError && cause.status >= 500) return 'The server could not restore the spool. Try again.'
  if (cause instanceof ApiError) return `ScadBuddy could not restore the spool: ${cause.detail}`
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

/** The spool the person chose: a suggested candidate, or the one `IdentifySpool` names. */
interface Target {
  spoolId: string
  code: string
  labelWeightG: number | null
  /** Link spool restores it first, because the resolve refuses an archived spool (409 `spool_archived`). */
  archived: boolean
  from: 'suggested' | 'other'
}

/**
 * #7143 — tells ScadBuddy which spool is in a tray it could not match. The person picks one of
 * the ranked candidates ("Suggested"), or names the spool with `IdentifySpool`, as the home
 * return and the swap do (#8699): a tag tap (a new tag can make a spool), a code typed or read by
 * the camera, or a pick from every spool, with search, filters, details and "Show archived". An
 * archived spool is restored (`bulk-restore`) before the link; a failed restore links nothing.
 * The person gives the net weight of the filament. The tray's `seen_at` goes back exactly as it
 * was listed, so the server can tell that the tray changed meanwhile. The form is mounted with
 * the dialog's content: each opening starts afresh.
 */
export function UnknownSpoolDialog({
  tray,
  gone = false,
  open,
  onOpenChange,
  onResolved,
  nfc,
}: {
  /** The tray as it was listed when the person opened the dialog; the dialog keeps that copy (see the form). */
  tray: UnknownSpoolTray
  /** The list no longer has the tray: another client linked it, or the slot was emptied. */
  gone?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onResolved: (resolved: UnknownTrayResolved) => void
  /** The page's `nfcSupport()`, as the other `IdentifySpool` callers pass it; asked once when not given. */
  nfc?: ReturnType<typeof nfcSupport>
}) {
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto pb-0 sm:max-w-xl lg:max-w-4xl xl:max-w-6xl">
        <UnknownSpoolForm tray={tray} gone={gone} busy={busy} setBusy={setBusy} onOpenChange={onOpenChange} onResolved={onResolved} nfc={nfc} />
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
}: {
  tray: UnknownSpoolTray
  gone: boolean
  busy: boolean
  setBusy: (busy: boolean) => void
  onOpenChange: (open: boolean) => void
  onResolved: (resolved: UnknownTrayResolved) => void
  nfc?: ReturnType<typeof nfcSupport>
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
  const ids = useId()

  const trimmedWeight = weight.trim()
  const weightOk = DECIMAL.test(trimmedWeight) && Number(trimmedWeight) > 0
  const ready = target !== null && weightOk && !busy && !gone

  /** The weight the last pick filled in; the field still holding it means the person typed nothing. */
  const prefilled = useRef<string | null>(null)

  // Only state setters, a ref and the kept `tray`, so `IdentifySpool` gets one stable callback.
  const choose = useCallback(
    (next: Target) => {
      setTarget(next)
      setError(null)
      // A weight the person typed stays. An empty field, or one that holds the last pick's
      // prefill, takes the AMS's remain percent of this spool's label weight.
      setWeight((now) => {
        if (now !== '' && now !== prefilled.current) return now
        const net = prefillNetWeight(tray.remain_pct, next.labelWeightG)
        prefilled.current = net === null ? null : String(net)
        return prefilled.current ?? ''
      })
    },
    [tray],
  )

  // The ranked candidates, pinned above the picker; a candidate is never archived.
  const pinned = useMemo(
    (): Pinned => ({
      label: 'Suggested',
      spools: tray.candidates.map(pinnedOf),
      onPick: (one) => choose({ spoolId: one.id, code: one.code, labelWeightG: one.labelWeightG, archived: false, from: 'suggested' }),
    }),
    [tray, choose],
  )

  const identified = useCallback(
    (spool: Spool | null) => {
      // A null clears only a spool that `IdentifySpool` named, never a suggested pick.
      if (spool === null) return setTarget((now) => (now?.from === 'other' ? null : now))
      choose({
        spoolId: spool.id,
        code: spoolCode(spool),
        labelWeightG: spool.effective?.label_weight_g ?? spool.label_weight_g ?? null,
        archived: spool.archived_at != null,
        from: 'other',
      })
    },
    [choose],
  )

  async function link() {
    const chosen = target
    if (!ready || chosen === null) return
    setBusy(true)
    setError(null)
    setOff(false)
    if (chosen.archived) {
      try {
        const restored = await bulkArchiveSpools([chosen.spoolId], false)
        if (!restored.changed.includes(chosen.spoolId) && !restored.unchanged.includes(chosen.spoolId)) {
          setError('That spool does not exist now. Choose another spool.')
          setBusy(false)
          return
        }
      } catch (cause) {
        setError(await restoreText(cause))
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
      const resolved = await resolveUnknownTray(tray.id, { spool_id: chosen.spoolId, net_weight_g: Number(trimmedWeight), seen_at: tray.seen_at })
      onResolved(resolved)
    } catch (cause) {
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

  // No form around the pickers: the code way has a form of its own, and a nested form's submit
  // would reach this one. Only the weight is in the link form; Link spool names it with `form`.
  return (
    <>
      <DialogHeader>
        <DialogTitle>{unknownSpoolTitle(tray)}</DialogTitle>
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
        <ReadTagAgain tray={tray} />
        <IdentifySpool onIdentified={identified} nfc={nfc} allowArchived pinned={pinned} />
        {/* Mounted always, so a screen reader announces each new target when it is filled in. */}
        <div role="status" aria-label="What happens" aria-live="polite">
          {target && (
            <p className="border-l-2 border-primary pl-2 text-[13px]">
              {target.archived ? (
                <>
                  <span className="font-medium">{target.code}</span> is archived. Link spool restores it, then links it to this tray.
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
          <Label htmlFor={`${ids}-weight`}>Net weight (g)</Label>
          <Input
            id={`${ids}-weight`}
            inputMode="decimal"
            value={weight}
            onChange={(event) => setWeight(event.target.value)}
            aria-invalid={trimmedWeight === '' || weightOk ? undefined : true}
            className="max-w-40"
          />
          <p className="text-[13px] text-muted-foreground">The filament left on the spool, without the spool itself.</p>
        </form>
        <p className="text-[13px] text-muted-foreground">
          No spool fits?{' '}
          <Link to={filamentLinks.invoices} className="underline underline-offset-2">
            Add from an invoice
          </Link>
        </p>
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
      <p className="text-xs text-muted-foreground">Dismiss is only for a slot that is no longer there. If a spool is still loaded, the slot comes back on the next report.</p>
      <DialogFooter className="sticky bottom-0 z-10 mb-0 bg-popover shadow-[0_-4px_8px_-6px_rgb(0_0_0/0.25)] sm:justify-between">
        <Button type="button" variant="ghost" size="sm" className="self-start" disabled={busy || gone} onClick={() => void dismiss()}>
          Dismiss
        </Button>
        <div className="flex gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            {gone ? 'Close dialog' : 'Cancel'}
          </Button>
          <Button type="submit" form={formId} disabled={!ready}>
            Link spool
          </Button>
        </div>
      </DialogFooter>
    </>
  )
}
