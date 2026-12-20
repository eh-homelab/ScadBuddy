import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChevronDownIcon } from 'lucide-react'
import { ApiError, api } from '../../api/client'
import type { Spool } from '../../api/filament'
import type { SpoolOption, TrayAssigned, TraySpoolLink, UnknownTray } from '../../api/types'
import { bambuddyBase, useLoadBambuddyLinks } from '../../lib/bambuddyLinks'
import { openExternal } from '../../lib/embed'
import { spoolCode } from '../../lib/homeReturns'
import { restoreSpool } from '../../lib/spoolRestore'
import { toast } from '../../lib/toast'
import { useLatest } from '../../lib/useLatest'
import { howFull, linkKey, linkOf } from '../../lib/trays'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Spinner } from '../ui/spinner'
import { IdentifySpool } from '../filament/IdentifySpool'
import { NeedsTypeBadge } from '../filament/NeedsTypeBadge'
import { SpoolNumberLink } from '../filament/SpoolNumberLink'
import { RgbaSwatch } from '../filament/RgbaSwatch'
import { Swatch } from './Swatch'

/**
 * #11021 — what the answer's slot configure over the LAN came to (`TrayAssigned.configure`,
 * `printers/tray_configure.py`). A skip or an unacknowledged send goes in a toast, because
 * the question closes once the spool is recorded. A sent or running one says nothing.
 */
function sayConfigure(answer: TrayAssigned): void {
  const configure = answer.configure
  if (configure?.outcome === 'skipped') {
    toast({
      title: 'The spool is recorded, but its tray was not set up.',
      detail: configure.detail ?? 'ScadBuddy did not send the spool\'s settings to the printer.',
    })
  } else if (configure?.outcome === 'unconfirmed') {
    toast({
      title: 'The spool is recorded. The printer did not confirm its tray settings.',
      detail: 'Check the tray on the printer.',
    })
  }
}

function candidateName(spool: SpoolOption): string {
  return [spool.brand, spool.color_name].filter(Boolean).join(' ') || `${spool.material} spool`
}

/**
 * The printer the answer is recorded for: a Bambuddy printer, where "yes" posts the SB
 * spool's number (#6262 Task 7) and ScadBuddy places it, then configures the slot over its
 * own LAN link (#7641), or (#3818, plan 2026-10-18 D1) a native run's registry printer, which has no Bambuddy
 * id. There its candidates are the spools no tray holds, and "yes" places the SB spool
 * (`{spool_id}`, `linkOf`) through ScadBuddy's own
 * `PUT /printers/{printer}/trays/{ams}/{tray}/spool`, never Bambuddy's assignment.
 */
type Target = { printerId: number; native?: undefined } | { native: { printer: string }; printerId?: undefined }

type Props = Target & {
  tray: UnknownTray
  spools: readonly SpoolOption[]
  /**
   * #8703 — the SB spools a tray holds now: "Find another spool" refuses them, because a
   * spool is in one tray at a time.
   */
  held?: ReadonlySet<string>
  /**
   * The spool is recorded: re-read the dialog's choices. A native link says what it
   * claimed, so the dialog can stop offering it to another tray until that read lands.
   */
  onAssigned: (link?: TraySpoolLink) => void
  onDecline: () => void
}

/**
 * #2164 — a filled tray Bambuddy has no spool for (untagged filament): which spool is
 * it? "Yes" records the SB spool at the tray, then, on a printer linked over the LAN,
 * configures the slot with the spool's values (#7641); "No / not
 * sure" records nothing, offers the tray itself as a choice and is not
 * asked again until the tray changes.
 *
 * #8703 — under the candidates, "Find another spool" opens the shared spool picker (#8699):
 * a tag tap (a new tag can make a spool), a label code, or a pick by hand with search,
 * filters, details and "Show archived". It lists no spool that a tray holds, and refuses one
 * that a tag or code names. A spool it names replaces the candidate pick; an archived one is
 * restored before the link. With no candidate, the picker shows at once.
 */
export function TrayQuestion({ tray, spools, held, onAssigned, onDecline, ...target }: Props) {
  const native = target.native
  useLoadBambuddyLinks()
  const candidates = (tray.candidates ?? [])
    .map((id) => spools.find((spool) => spool.spool_id === id))
    .filter((spool): spool is SpoolOption => spool !== undefined && (!native || linkOf(spool) !== null))
  /**
   * What a candidate is picked by: natively its link's identity (`linkKey`), the SB
   * spool's id; on the Bambuddy path its `spool_id`, the SB spool's number (#6262).
   */
  // Every candidate has a link natively (filtered above); the index only keeps keys apart.
  const keyOf = (spool: SpoolOption) =>
    (native ? linkKey(linkOf(spool)) : String(spool.spool_id)) ?? `unlinked:${candidates.indexOf(spool)}`
  const [picked, setPicked] = useState<string | null>(candidates[0] ? keyOf(candidates[0]) : null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** The spool "Find another spool" named; it wins over `picked` while it is set. */
  const [other, setOther] = useState<Spool | null>(null)
  const [finding, setFinding] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)
  // A request (a link, a restore, a new spool) that ends after this question unmounted, became
  // another tray's, or was replaced by a newer request does nothing.
  const runs = useRef(0)
  useEffect(() => {
    runs.current += 1
    setSaving(false)
    return () => {
      runs.current += 1
    }
  }, [tray.ams_id, tray.tray_id])
  const ids = useId()
  const heldKey = [...(held ?? [])].join(',')
  const narrow = useMemo(() => {
    const inTray = new Set(heldKey.split(','))
    return (spool: Spool) => !inTray.has(spool.id)
  }, [heldKey])
  const latestHeld = useLatest(held)
  const identified = useCallback(
    (spool: Spool | null) => {
      setRefused(null)
      setError(null)
      if (spool && latestHeld.current?.has(spool.id)) {
        setOther(null)
        setRefused(`${spoolCode(spool)} is in a tray already. Pick a spool that no tray holds.`)
        return
      }
      setOther(spool)
    },
    [latestHeld, setRefused, setError, setOther],
  )
  /** #7150 — one `Idempotency-Key` per question: a second click makes no second spool. */
  const [slotKey] = useState(() => crypto.randomUUID())
  const what = [tray.colour_word, tray.material].filter(Boolean).join(' ')
  const one = candidates.length === 1 ? candidates[0] : undefined
  const base = native ? null : bambuddyBase()

  async function confirm() {
    if (other) return void confirmOther(other)
    if (picked === null) return
    const run = ++runs.current
    setSaving(true)
    setError(null)
    try {
      const spool = candidates.find((entry) => keyOf(entry) === picked)
      if (target.native) {
        const link = spool ? linkOf(spool) : null
        if (!link) {
          // Nothing to name: never report a link that was not made.
          setError('ScadBuddy has no record of that spool to link.')
          return
        }
        await api.linkTraySpool(target.native.printer, tray.ams_id, tray.tray_id, link)
        if (run !== runs.current) return
        onAssigned(link)
      } else {
        if (!spool) return
        const answer = await api.assignTraySpool(target.printerId, tray.ams_id, tray.tray_id, spool.spool_id)
        sayConfigure(answer)
        if (run !== runs.current) return
        onAssigned()
      }
    } catch (cause) {
      if (run !== runs.current) return
      const fallback = native ? 'ScadBuddy could not link it.' : 'ScadBuddy could not record it.'
      setError(cause instanceof ApiError ? cause.detail : fallback)
    } finally {
      if (run === runs.current) setSaving(false)
    }
  }

  /** #8703 — link the spool "Find another spool" named; an archived one is restored first. */
  async function confirmOther(spool: Spool) {
    const run = ++runs.current
    setSaving(true)
    setError(null)
    try {
      if (spool.archived_at != null) {
        // #8840 review: only the native link moves the spool into the tray, so only it restores
        // with no place. Bambuddy's path (assignTraySpool) restores the spool to its old place first; its
        // answer then places it at the tray (FilamentInventory.link) and writes nothing to Bambuddy.
        const failed = await restoreSpool(spool.id, { forTray: target.native != null })
        if (run !== runs.current) return
        if (failed !== null) return setError(failed)
        // Restored: a second click (after a failed link) does not restore again.
        setOther({ ...spool, archived_at: null, ...(target.native && { location_id: null }) })
      }
      // A native restore took the spool out of its old place, so the text says where it is now.
      const restored =
        spool.archived_at == null
          ? ''
          : target.native && spool.location_id
            ? `${spoolCode(spool)} is restored and has no place now, but it is not linked to the tray. `
            : `${spoolCode(spool)} is restored, but it is not linked to the tray. `
      try {
        if (target.native) {
          const link = { spool_id: spool.id }
          await api.linkTraySpool(target.native.printer, tray.ams_id, tray.tray_id, link)
          if (run !== runs.current) return
          onAssigned(link)
        } else {
          const answer = await api.assignTraySpool(target.printerId, tray.ams_id, tray.tray_id, spool.number)
          sayConfigure(answer)
          if (run !== runs.current) return
          onAssigned()
        }
      } catch (cause) {
        if (run !== runs.current) return
        const fallback = native ? 'ScadBuddy could not link it.' : 'ScadBuddy could not record it.'
        setError(restored + (cause instanceof ApiError ? cause.detail : fallback))
      }
    } finally {
      if (run === runs.current) setSaving(false)
    }
  }

  /** #7150 — create from slot: a new SB spool from what the tray reports, placed in it. */
  async function fromSlot(printer: string) {
    const run = ++runs.current
    setSaving(true)
    setError(null)
    try {
      const made = await api.newTraySpool(printer, tray.ams_id, tray.tray_id, slotKey)
      if (run !== runs.current) return
      onAssigned({ spool_id: made.id })
    } catch (cause) {
      if (run !== runs.current) return
      setError(cause instanceof ApiError ? cause.detail : 'ScadBuddy could not make the spool.')
    } finally {
      if (run === runs.current) setSaving(false)
    }
  }

  // Every candidate is an SB spool, named by its number (#6262): natively `sb_number`, on
  // Bambuddy's path `spool_id`, which is that number there (Task 7).
  const spoolRow = (spool: (typeof candidates)[number]) => (
    <>
      <RgbaSwatch
        rgba={spool.rgba ?? spool.colour ?? '#000000'}
        size="row"
        gramsLeft={spool.remaining_g}
        labelWeight={spool.label_weight_g}
      />
      <span>{candidateName(spool)}</span>
      {howFull(spool) && <span className="text-muted-foreground">{howFull(spool)}</span>}
      {spool.storage_location && <span className="text-muted-foreground">· kept in {spool.storage_location}</span>}
      <span className="text-muted-foreground">
        · {native ? <SpoolNumberLink spool={spool}>spool #{spool.sb_number}</SpoolNumberLink> : `spool #${spool.spool_id}`}
      </span>
      <NeedsTypeBadge spool={spool} />
    </>
  )

  return (
    <Card
      size="sm"
      role="region"
      className="gap-2 px-3"
      data-testid={`tray-question-${tray.ams_id}-${tray.tray_id}`}
      aria-label={`Which spool is in ${tray.label}?`}
    >
      <p className="text-sm">
        <span className="mr-1.5 inline-flex align-[-3px]">
          <Swatch colour={tray.colour} size="sm" />
        </span>
        {native
          ? `${tray.label} has ${what}, but no spool record is linked to it.`
          : <>{tray.label} has {what}, but Bambuddy doesn&apos;t know which spool it is.</>}
      </p>
      {candidates.length > 0 && (
        <>
          <p className="text-sm">
            {one
              ? `Is the ${candidateName(one)} spool${howFull(one) ? ` (${howFull(one)})` : ''} in ${tray.label}?`
              : `Which spool is in ${tray.label}?`}
          </p>
          {one ? (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">{spoolRow(one)}</p>
          ) : (
            <RadioGroup
              aria-label={`Spool in ${tray.label}`}
              value={other ? '' : (picked ?? '')}
              onValueChange={(next) => {
                // A candidate again: the other spool is no longer the one.
                setPicked(next)
                setOther(null)
                setRefused(null)
                setFinding(false)
              }}
              className="gap-1.5"
            >
              {candidates.map((spool) => (
                <Label key={keyOf(spool)} className="cursor-pointer flex-wrap gap-x-2 gap-y-0.5 text-xs font-normal">
                  <RadioGroupItem value={keyOf(spool)} />
                  {spoolRow(spool)}
                </Label>
              ))}
            </RadioGroup>
          )}
        </>
      )}
      {candidates.length > 0 ? (
        <div className="flex flex-col gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-auto self-start px-1.5 py-1 text-xs"
            aria-expanded={finding}
            aria-controls={`${ids}-finder`}
            onClick={() => {
              // Closed, the picker names nothing any more: the candidate is the one again.
              if (finding) {
                setOther(null)
                setRefused(null)
              }
              setFinding(!finding)
            }}
          >
            <ChevronDownIcon aria-hidden="true" className={finding ? 'rotate-180 transition-transform' : 'transition-transform'} />
            Find another spool
          </Button>
          {finding && (
            <div id={`${ids}-finder`} className="min-w-0 border-l-2 pl-3">
              <IdentifySpool onIdentified={identified} allowArchived narrow={narrow} />
            </div>
          )}
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-sm">Which spool is in {tray.label}?</p>
          <IdentifySpool onIdentified={identified} allowArchived narrow={narrow} />
        </div>
      )}
      {/* Mounted always, so a screen reader announces each spool the picker names. */}
      <div role="status" aria-live="polite">
        {other && (
          <p className="border-l-2 border-primary pl-2 text-[13px]">
            {other.archived_at != null ? (
              <>
                <span className="font-medium">{spoolCode(other)}</span> is archived. Link restores it, then links it to {tray.label}.
              </>
            ) : (
              <>
                Link puts <span className="font-medium">{spoolCode(other)}</span> in {tray.label}.
              </>
            )}
          </p>
        )}
      </div>
      {refused && (
        <p role="alert" className="text-[13px] text-warn">
          {refused}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {other ? (
          <Button type="button" size="sm" disabled={saving} onClick={() => void confirm()}>
            {saving && <Spinner />}
            Link {spoolCode(other)}
          </Button>
        ) : (
          candidates.length > 0 && (
            <Button type="button" size="sm" disabled={saving || picked === null} onClick={() => void confirm()}>
              {saving && <Spinner />}
              {one ? 'Yes, that one' : 'Yes, this one'}
            </Button>
          )
        )}
        <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onDecline} data-testid="tray-decline">
          {candidates.length > 0 ? 'No / not sure' : 'Print from the tray as it is'}
        </Button>
        {native && (
          <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => void fromSlot(native.printer)}>
            New spool from this tray
          </Button>
        )}
        {base && (
          <Button type="button" size="sm" variant="link" onClick={() => openExternal(`${base}/inventory`)}>
            Add it in Bambuddy&apos;s inventory
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </Card>
  )
}
