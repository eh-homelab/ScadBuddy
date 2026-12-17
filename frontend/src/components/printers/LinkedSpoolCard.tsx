import { NfcIcon, TriangleAlertIcon } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { ApiError } from '../../api/client'
import { getSpool, type SpoolDetail } from '../../api/filament'
import type { SlotView } from '../../api/types'
import { filamentLinks } from '../../lib/filamentLinks'
import { spoolCode } from '../../lib/homeReturns'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/**
 * #9920 — the spool linked to an AMS slot, at the top of the slot's dialog: its number (a
 * link to its page), colour, brand, material and subtype, its grams left and what they rest
 * on (`SpoolDetail.basis`), how the slot found it (its RFID tag, else a person's link) and
 * the preset it prints with on this printer and nozzle (`SlotView.spool_preset_id`), marked
 * when the slot holds another (`preset_mismatch`): the card then names the slot's preset and
 * offers `onUseSpoolPreset`, which sets the slot from the spool. The slot's own number and grams show
 * while the spool is read, and when the read fails. With no spool linked it says so and
 * offers `onLink`. A tagged slot (`rfid`) takes its spool from the tag: it offers no change.
 */
export function LinkedSpoolCard({
  slot,
  presetName,
  writable,
  onChange,
  onUnlink,
  onUseSpoolPreset,
}: {
  slot: SlotView
  /** The spool's preset by name, else by its id; `null` when the spool has none for this nozzle. */
  presetName: string | null
  writable: boolean
  /** Opens the spool way of the dialog: "Change spool" and "Link a spool". */
  onChange: () => void
  onUnlink: () => void
  onUseSpoolPreset: () => void
}) {
  const read = useSpool(slot.spool_id ?? null)
  const tagged = slot.rfid

  if (!slot.spool_id) {
    return (
      <section aria-label="Linked spool" className="flex items-center gap-3 rounded-lg border border-dashed px-3 py-2.5">
        <SpoolRing rgba={null} />
        <p className="min-w-0 flex-1 text-[13px] text-muted-foreground">No spool is linked to this slot.</p>
        {!tagged && (
          <Button type="button" size="sm" variant="outline" onClick={onChange}>
            Link a spool
          </Button>
        )}
      </section>
    )
  }

  const detail = read.detail
  const code = spoolCode({ number: detail?.number ?? slot.spool_number ?? 0 })
  const grams = detail ? detail.grams_left : (slot.spool_grams_left ?? null)
  const colourName = detail?.effective.colour_name ?? detail?.colour_name ?? null
  const kind = detail ? [detail.names.brand, detail.names.material, detail.names.subtype].filter(Boolean).join(' ') : ''
  const rows: { term: string; value: ReactNode }[] = []
  if (detail) rows.push({ term: 'Grams from', value: gramsSource(detail) })
  rows.push({
    term: 'Linked',
    value: tagged ? (
      <span className="inline-flex items-center gap-1.5">
        <NfcIcon aria-hidden="true" className="size-3.5" />
        By its RFID tag
      </span>
    ) : (
      'By hand'
    ),
  })
  rows.push({
    term: 'Preset',
    value: presetName ? (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <span className="font-medium break-words">{presetName}</span>
        {slot.preset_mismatch && (
          <Badge variant="outline" className="border-warn/50 text-warn">
            <TriangleAlertIcon aria-hidden="true" />
            Not the slot’s preset
          </Badge>
        )}
      </span>
    ) : (
      <span className="text-muted-foreground">None for this printer and nozzle</span>
    ),
  })

  return (
    <section aria-label="Linked spool" className="rounded-lg border">
      <div className="flex items-center gap-3 px-3 py-3">
        <SpoolRing rgba={detail?.effective.rgba ?? detail?.rgba ?? null} />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-baseline gap-x-2">
            <Link to={filamentLinks.spool(slot.spool_id)} className="font-semibold tabular-nums underline-offset-2 hover:underline">
              {code}
            </Link>
            {colourName && <span className="text-[13px]">{colourName}</span>}
          </p>
          {kind && <p className="truncate text-[13px] text-muted-foreground">{kind}</p>}
          {read.error && (
            <p role="alert" className="text-[13px] text-warn">
              {read.error}
            </p>
          )}
        </div>
        {grams != null && (
          <p className="shrink-0 text-right leading-tight">
            <span className="text-lg font-semibold tabular-nums">{Math.round(grams)} g</span>
            <span className="block text-xs text-muted-foreground">left</span>
          </p>
        )}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 border-t px-3 py-2 text-[13px]">
        {rows.map((row) => (
          <div key={row.term} className="contents">
            <dt className="text-muted-foreground">{row.term}</dt>
            <dd className="min-w-0">{row.value}</dd>
          </div>
        ))}
      </dl>
      {!tagged && slot.preset_mismatch && (
        <div className="flex flex-col gap-2 border-t border-warn/40 bg-warn/5 px-3 py-2.5 sm:flex-row sm:items-center">
          <p className="flex min-w-0 flex-1 gap-2 text-[13px]">
            <TriangleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warn" />
            <span>
              The slot has <span className="font-medium">{slot.preset_name ?? slot.preset_id ?? 'no preset'}</span>
              {slot.preset_name && slot.preset_id ? ` (${slot.preset_id})` : ''}.
            </span>
          </p>
          <Button type="button" size="sm" variant="outline" className="shrink-0 self-start sm:self-auto" disabled={!writable} onClick={onUseSpoolPreset}>
            Use the spool’s preset
          </Button>
        </div>
      )}
      <div className="flex flex-wrap gap-2 border-t px-3 py-2">
        <Button asChild size="sm" variant="outline">
          <Link to={filamentLinks.spool(slot.spool_id)}>Open spool</Link>
        </Button>
        <Button asChild size="sm" variant="outline">
          <Link to={`${filamentLinks.spool(slot.spool_id)}#weight`}>Log a weighing</Link>
        </Button>
        {!tagged && (
          <>
            <Button type="button" size="sm" variant="outline" onClick={onChange}>
              Change spool
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={!writable} onClick={onUnlink}>
              Unlink
            </Button>
          </>
        )}
      </div>
    </section>
  )
}

/** The spool drawn as a spool: a ring of its colour round a hub; dashed with no colour known. */
function SpoolRing({ rgba }: { rgba: string | null }) {
  const colour = rgba && /^#[0-9a-f]{6}/i.test(rgba) ? rgba.slice(0, 7) : null
  return (
    <svg aria-hidden="true" viewBox="0 0 40 40" className={cn('size-10 shrink-0', !colour && 'text-muted-foreground')}>
      <circle cx="20" cy="20" r="18" fill={colour ?? 'none'} stroke="currentColor" strokeOpacity={colour ? 0.25 : 0.6} strokeDasharray={colour ? undefined : '3 3'} />
      <circle cx="20" cy="20" r="7" className="fill-background" stroke="currentColor" strokeOpacity={0.35} />
    </svg>
  )
}

const day = (at: string) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

/** What the grams left rest on: the reading they start from, and whether use was taken off since. */
function gramsSource(detail: SpoolDetail): string {
  const { anchor, deltas } = detail.basis
  if (!anchor) return 'Not known'
  const since = deltas.length > 0 ? ', less the use since' : ''
  if (anchor.kind === 'weighed') return `Weighed ${day(anchor.at)}${since}`
  if (anchor.kind === 'ams_reading' || anchor.source === 'ams_remain') return `The AMS’s remaining percent, ${day(anchor.at)}${since}`
  if (anchor.kind === 'created') return `${detail.added_full ? 'The label weight' : 'The starting amount'}${since}`
  if (anchor.source === 'bb') return `Bambuddy, ${day(anchor.at)}${since}`
  return `A reading, ${day(anchor.at)}${since}`
}

/** Reads the spool `id` names; a new id drops the last answer. */
function useSpool(id: string | null): { detail: SpoolDetail | null; error: string | null } {
  const [state, setState] = useState<{ id: string | null; detail: SpoolDetail | null; error: string | null }>({ id: null, detail: null, error: null })
  useEffect(() => {
    if (!id) return
    let live = true
    getSpool(id).then(
      (detail) => live && setState({ id, detail, error: null }),
      (cause: unknown) =>
        live &&
        setState({
          id,
          detail: null,
          error: cause instanceof ApiError && cause.status === 404 ? 'ScadBuddy has no spool with this id.' : 'Could not read the spool.',
        }),
    )
    return () => {
      live = false
    }
  }, [id])
  return state.id === id ? state : { detail: null, error: null }
}
