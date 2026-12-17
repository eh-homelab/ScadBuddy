import { Link } from 'react-router'
import { listPresets, type PresetRow } from '../../api/filamentPresets'
import { listSlotSpools, type SlotSpools } from '../../api/printGroups'
import type { FilamentOptions, SpoolOption } from '../../api/types'
import { filamentLinks } from '../../lib/filamentLinks'
import { spoolLabel } from '../../lib/filaments'
import { useAsync } from '../../lib/useAsync'
import { Swatch } from '../print/Swatch'
import { colourText, SPOOLS_SHOWN, spoolsOnHand } from './librarySlots'

/**
 * #9876 — the Library file sidebar's Filaments: each slot's colour, the preset the file
 * names (linked, with its version, when it is one of ScadBuddy's presets) and the
 * spools on hand that match it, linked, with their grams left; and the spools this file's
 * prints used in that slot, from the filament ledger (Go core's area `print-groups`; the
 * row is left out where core does not serve it, and says it could not be read when the
 * read fails).
 */
export function LibrarySlots({ fileId, filaments }: { fileId: number; filaments: FilamentOptions }) {
  const slots = filaments.slots ?? []
  const spools = filaments.spools ?? []
  const named = [...new Set(slots.flatMap((slot) => (slot.preset ? [slot.preset] : [])))].sort()
  const presets = useAsync(
    () => (named.length > 0 ? listPresets({ kind: 'filament' }) : Promise.resolve(null)),
    [named.join('\n')],
  )
  const byName = new Map((presets.data?.rows ?? []).map((row) => [row.name, row]))
  const used = useAsync(() => listSlotSpools(`file:library:${fileId}`), [fileId])
  const usedBySlot = new Map((used.data?.slots ?? []).map((slot) => [slot.slot_id, slot]))
  return (
    <ul className="space-y-3 text-sm">
      {slots.map((slot) => {
        const onHand = spoolsOnHand(slot, spools, filaments.printer_id)
        return (
          <li key={slot.slot_id} className="space-y-1" data-testid={`library-slot-${slot.slot_id}`}>
            <div className="flex items-center gap-2">
              <Swatch colour={slot.colour} size="sm" />
              <span className="text-muted-foreground">Slot {slot.slot_id}:</span>
              <span>{slot.material ?? 'Unknown material'}</span>
              {slot.used_grams != null && (
                <span className="sb-num ml-auto text-muted-foreground">{slot.used_grams.toFixed(1)} g</span>
              )}
            </div>
            <dl className="ml-6 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
              <dt className="text-muted-foreground">Colour</dt>
              <dd className="sb-num">{colourText(slot)}</dd>
              {slot.preset && (
                <>
                  <dt className="text-muted-foreground">Preset</dt>
                  <dd className="min-w-0 break-words">
                    <PresetName name={slot.preset} row={byName.get(slot.preset)} />
                  </dd>
                </>
              )}
              <dt className="text-muted-foreground">On hand</dt>
              <dd className="min-w-0">
                <SpoolList spools={onHand} />
              </dd>
              {used.data?.served ? (
                <>
                  <dt className="text-muted-foreground">Used before</dt>
                  <dd className="min-w-0">
                    <UsedList used={usedBySlot.get(slot.slot_id)} />
                  </dd>
                </>
              ) : (
                used.error && (
                  <>
                    <dt className="text-muted-foreground">Used before</dt>
                    <dd className="min-w-0 text-muted-foreground" data-testid="library-slot-used-error">
                      Could not read the spools used before.
                    </dd>
                  </>
                )
              )}
            </dl>
          </li>
        )
      })}
    </ul>
  )
}

function PresetName({ name, row }: { name: string; row: PresetRow | undefined }) {
  if (!row) return <>{name}</>
  return (
    <>
      <Link to={filamentLinks.preset(row.id)} className="text-primary underline-offset-4 hover:underline">
        {name}
      </Link>{' '}
      <span className="text-muted-foreground">version {row.version}</span>
    </>
  )
}

function SpoolList({ spools }: { spools: SpoolOption[] }) {
  if (spools.length === 0) return <span className="text-muted-foreground">No matching spool</span>
  const shown = spools.slice(0, SPOOLS_SHOWN)
  return (
    <ul className="space-y-0.5">
      {shown.map((spool) => (
        <li key={spool.spool_id} className="flex flex-wrap items-baseline gap-x-2">
          {spool.sb_spool_id ? (
            <Link to={filamentLinks.spool(spool.sb_spool_id)} className="min-w-0 text-primary underline-offset-4 hover:underline">
              {spoolName(spool)}
            </Link>
          ) : (
            <span className="min-w-0">{spoolName(spool)}</span>
          )}
          {spool.remaining_g != null && (
            <span className="sb-num text-muted-foreground">{Math.round(spool.remaining_g)} g left</span>
          )}
        </li>
      ))}
      {spools.length > shown.length && (
        <li className="text-muted-foreground">and {spools.length - shown.length} more</li>
      )}
    </ul>
  )
}

function spoolName(spool: SpoolOption): string {
  const label = spoolLabel(spool)
  return spool.sb_number != null ? `#${spool.sb_number} ${label}` : label
}

function UsedList({ used }: { used: SlotSpools | undefined }) {
  if (!used || used.spools.length === 0) return <span className="text-muted-foreground">No print recorded</span>
  const shown = used.spools.slice(0, SPOOLS_SHOWN)
  return (
    <ul className="space-y-0.5">
      {shown.map((spool) => (
        <li key={spool.sb_spool_id} className="flex flex-wrap items-baseline gap-x-2">
          <Link to={filamentLinks.spool(spool.sb_spool_id)} className="min-w-0 text-primary underline-offset-4 hover:underline">
            #{spool.sb_number} {[spool.material, spool.colour_name].filter(Boolean).join(' ')}
          </Link>
          <span className="sb-num text-muted-foreground">
            {spool.prints === 1 ? '1 print' : `${spool.prints} prints`}
            {spool.used_g != null && `, ${spool.used_g.toFixed(1)} g`}
            {spool.archived && ', archived'}
          </span>
        </li>
      ))}
      {used.total > shown.length && <li className="text-muted-foreground">and {used.total - shown.length} more</li>}
    </ul>
  )
}
