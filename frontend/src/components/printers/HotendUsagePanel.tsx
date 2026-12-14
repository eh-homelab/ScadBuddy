import { useEffect } from 'react'
import { api, ApiError } from '../../api/client'
import { getRegistryRackUsage } from '../../api/rackUsage'
import type { RackHotendUsage, RackSpoolUse } from '../../api/types'
import { flowLabel } from '../print/rackLabels'
import { Badge } from '@/components/ui/badge'
import { LoadingLines, Tip } from '../settings/form'
import { formatDuration, normalizeHex, timeAgo } from '../../lib/format'
import { useAsync } from '../../lib/useAsync'

/** A registry printer as the page lists it. */
export interface RackPrinter {
  id: string
  name: string
  /** The Bambuddy printer the row links, or null. */
  bambuddyId: number | null
  /** The card's path (`PrinterNow.path`): `bambuddy` when ScadBuddy reads the printer through Bambuddy. */
  path: string
}

type Read = { id: string; name: string; hotends: RackHotendUsage[]; error: string | null }

/** Core's reason for a registry id no printer has (`tools/go/core/internal/rackusage` `read`). */
const PRINTER_NOT_FOUND = 'printer_not_found'

/**
 * #10307 — the rack from the printer's stored LAN report (Go core's route, by registry id).
 * A printer that ScadBuddy reads through Bambuddy, and has no rack report for, is read from
 * Bambuddy's status (Python's route, by Bambuddy id). A 404 with no reason from the registry
 * route is a core that does not serve the area (Python answers the forwarded path): a printer
 * linked to Bambuddy is then read from Bambuddy whatever its path, and any other lists no
 * rack. Core's own 404 `printer_not_found` is a printer deleted since the list was read: it
 * lists no rack and asks Bambuddy nothing.
 */
async function readOne(printer: RackPrinter): Promise<Read> {
  const read = (hotends: RackHotendUsage[]): Read => ({ id: printer.id, name: printer.name, hotends, error: null })
  try {
    let hotends: RackHotendUsage[] = []
    let served = true
    try {
      hotends = (await getRegistryRackUsage(printer.id)).hotends
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 404)) throw cause
      if (cause.problem.reason === PRINTER_NOT_FOUND) return read([])
      if (cause.problem.reason !== undefined) throw cause
      served = false
    }
    const throughBambuddy = printer.path === 'bambuddy' || !served
    if (hotends.length > 0 || !throughBambuddy || printer.bambuddyId === null) return read(hotends)
    return read((await api.getPrinterRackUsage(printer.bambuddyId)).hotends)
  } catch (cause) {
    const error = cause instanceof ApiError ? cause.detail : 'Could not read its hotend usage.'
    return { id: printer.id, name: printer.name, hotends: [], error }
  }
}

function Swatch({ colour, label }: { colour: string | null | undefined; label: string }) {
  if (!colour) {
    return <span aria-hidden="true" className="size-3.5 shrink-0 rounded-[3px] border border-dashed" />
  }
  const hex = normalizeHex(colour)
  return (
    <Tip content={hex}>
      <span
        role="img"
        aria-label={label}
        tabIndex={0}
        style={{ background: hex }}
        className="size-3.5 shrink-0 rounded-[3px] ring-1 ring-black/25 outline-none ring-inset focus-visible:ring-2 focus-visible:ring-ring"
      />
    </Tip>
  )
}

/** The firmware's wear figure is a percentage; the H2C reports 128 for most hotends, which is not one. */
function wearKnown(wear: number | null | undefined): wear is number {
  return wear !== null && wear !== undefined && wear >= 0 && wear <= 100
}

function wearLabel(wear: number | null | undefined): string {
  return wearKnown(wear) ? `${wear}%` : 'not reported'
}

/** What the hotend last ran, as the printer reports it (#2170). */
function loadedLabel(hotend: RackHotendUsage): string {
  if (hotend.filament_name) return hotend.filament_name
  if (hotend.filament_material) return hotend.filament_material
  if (hotend.filament_id) return hotend.filament_id
  return hotend.filament_colour ? 'Unknown filament' : 'Nothing loaded'
}

function spoolName(spool: RackSpoolUse): string {
  return spool.label || spool.material || (spool.spool_id !== null && spool.spool_id !== undefined ? `Spool #${spool.spool_id}` : 'Unknown spool')
}

function HotendRow({ hotend }: { hotend: RackHotendUsage }) {
  const loaded = loadedLabel(hotend)
  const spools = hotend.spools ?? []
  return (
    <li aria-label={`Position ${hotend.position}`} className="space-y-1.5 border-t py-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="font-medium">
          Position <span className="sb-num">{hotend.position}</span> · {hotend.nozzle_diameter} mm{' '}
          {flowLabel(hotend.high_flow ? 'high_flow' : 'standard')}
        </span>
        <span className="font-mono text-[12px] break-all text-muted-foreground">
          {hotend.serial ? `Serial ${hotend.serial}` : 'No serial reported'}
        </span>
      </div>
      <dl className="flex flex-wrap gap-x-4 gap-y-1 text-[12px]">
        <div className="flex items-center gap-1.5">
          <dt className="text-muted-foreground">Loaded</dt>
          <dd className="flex items-center gap-1.5">
            <Swatch colour={hotend.filament_colour} label={`${loaded} ${hotend.filament_colour ?? ''}`.trim()} />
            {loaded}
          </dd>
        </div>
        <div className="flex gap-1.5">
          <dt className="text-muted-foreground">Wear</dt>
          <dd className={wearKnown(hotend.wear) ? 'sb-num' : 'text-muted-foreground'}>{wearLabel(hotend.wear)}</dd>
        </div>
        <div className="flex gap-1.5">
          <dt className="text-muted-foreground">Prints</dt>
          <dd className="sb-num">
            {hotend.prints}
            {hotend.pending > 0 && <span className="text-muted-foreground"> (+{hotend.pending} queued)</span>}
          </dd>
        </div>
        <div className="flex gap-1.5">
          <dt className="text-muted-foreground">Print time</dt>
          <dd className="sb-num">{hotend.print_seconds > 0 ? formatDuration(hotend.print_seconds) : '—'}</dd>
        </div>
        <div className="flex gap-1.5">
          <dt className="text-muted-foreground">Last used</dt>
          <dd>{hotend.last_used_at ? timeAgo(hotend.last_used_at) : 'Never'}</dd>
        </div>
      </dl>
      {spools.length > 0 && (
        <div className="flex items-baseline gap-1.5 text-[12px]">
          <span className="text-muted-foreground">Ran</span>
          <ul aria-label={`Spools run through position ${hotend.position}`} className="flex min-w-0 flex-wrap gap-1.5">
            {spools.map((spool, index) => (
              <li key={spool.spool_id ?? `label-${spool.label ?? index}`}>
                <Badge variant="outline" className="h-6 gap-1.5 font-normal">
                  <Swatch colour={spool.colour} label={`${spoolName(spool)} ${spool.colour ?? ''}`.trim()} />
                  <span>{spoolName(spool)}</span>
                  <span className="sb-num whitespace-nowrap text-muted-foreground">
                    ×{spool.prints}
                    {spool.grams > 0 && ` · ${Math.round(spool.grams)} g`}
                  </span>
                </Badge>
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  )
}

/**
 * #1298, #2170 — each hotend on a printer's rack: its serial, wear and what it has loaded,
 * the counts behind the Least used rack algorithm, and every spool that ran through it.
 * The usage follows the serial, so a hotend moved to another position keeps it. Every
 * registry printer is read (`readOne`), linked to Bambuddy or not. Printers with no rack
 * are left out, and one whose read failed is named in one quiet note (#2102): an offline
 * printer with no rack is no rack problem.
 */
export function HotendUsagePanel({
  printers,
  onDrawn,
}: {
  printers: RackPrinter[] | null | undefined
  /** Called once the panel shows a rack or the failed note, so a page can scroll to it. */
  onDrawn?: () => void
}) {
  // The list is read again only when its printers change, not on each refresh of the cards.
  const key = printers ? printers.map((p) => [p.id, p.name, p.bambuddyId, p.path]) : null
  const state = useAsync(() => (printers ? Promise.all(printers.map(readOne)) : Promise.resolve([])), [key])
  const reads = state.data ?? []
  const racks = reads.filter((read) => read.hotends.length > 0)
  const failed = reads.filter((read) => read.error !== null)
  const drawn = !!printers && !state.loading && (racks.length > 0 || failed.length > 0)
  useEffect(() => {
    if (drawn) onDrawn?.()
  }, [drawn, onDrawn])

  if (!printers) return null
  if (state.loading) {
    return <LoadingLines label="Loading hotend usage" lines={['w-1/3', 'w-full', 'w-5/6']} />
  }
  if (!drawn) return null

  return (
    <div className="space-y-3">
      {racks.map((read) => (
        <section key={read.id} aria-label={`Hotend usage for ${read.name}`} className="min-w-0">
          <h3 className="text-sm font-medium">{read.name}</h3>
          <ul className="text-sm">
            {read.hotends.map((hotend) => (
              <HotendRow key={hotend.serial ?? `position-${hotend.position}`} hotend={hotend} />
            ))}
          </ul>
        </section>
      ))}
      {failed.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Hotend usage could not be read for {failed.map((read) => `${read.name} (${read.error})`).join(', ')}.
        </p>
      )}
    </div>
  )
}
