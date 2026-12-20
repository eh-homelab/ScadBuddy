import { TriangleAlertIcon } from 'lucide-react'
import type { SlotView } from '../../api/types'
import { spoolDescription } from '../../lib/filamentColour'
import { spoolCode } from '../../lib/homeReturns'
import { cn } from '@/lib/utils'

/** The slot's colour as CSS, without the report's alpha byte; `null` when the report has none. */
function cssColour(colour: string | null): string | null {
  return colour && /^#[0-9a-f]{6}/i.test(colour) ? colour.slice(0, 7) : null
}

/** True when dark text reads better than light text on `hex` (`#RRGGBB`). */
function isLight(hex: string): boolean {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.55
}

/** The filament left: the linked spool's grams, else the printer's own percent, else nothing. */
function remaining(slot: SlotView): string | null {
  if (slot.spool_grams_left != null) return `${Math.round(slot.spool_grams_left)} g`
  // The printer reports -1 when it does not know.
  if (slot.remain != null && slot.remain >= 0) return `${Math.round(slot.remain)}%`
  return null
}

/**
 * #8948 — one AMS or external slot: its colour as a chip, the linked spool (#9611: its code and
 * name, else "No spool linked"), the material and the filament left. The preset name is in the
 * button's tooltip and the slot dialog, and on the swatch only with `advanced` (#313, #10975).
 * `nozzleLabel` names the side the slot feeds on a printer with two nozzles. A slot whose preset
 * does not match its spool carries a warning mark and a short line, and a slot whose spool is not
 * what the printer reports in it (`spool_disagrees`) a line of its own. A click calls `onOpen`.
 */
export function SlotSwatch({
  slot,
  nozzleLabel,
  onOpen,
  advanced = false,
}: {
  slot: SlotView
  nozzleLabel: string | null
  onOpen: () => void
  advanced?: boolean
}) {
  const colour = slot.filled ? cssColour(slot.colour) : null
  const left = slot.filled ? remaining(slot) : null
  const number = slot.tray_id + 1
  const spool =
    slot.spool_id && slot.spool_number != null
      ? {
          code: spoolCode({ number: slot.spool_number }),
          name: spoolDescription({ names: slot.spool_names, colourName: slot.spool_colour_name }),
        }
      : null
  const material = slot.material ?? 'Unknown material'
  return (
    <button
      type="button"
      onClick={onOpen}
      title={slot.preset_name ?? undefined}
      className="flex w-full min-w-0 flex-col gap-1 rounded-lg p-1 text-left outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <span className="sr-only">{slot.label}</span>
      <span
        className={cn(
          'relative block h-8 rounded-md',
          slot.filled ? 'ring-1 ring-foreground/15 ring-inset' : 'border border-dashed border-foreground/25',
          slot.filled && !colour && 'bg-muted',
        )}
        style={colour ? { backgroundColor: colour } : undefined}
      >
        <span
          aria-hidden="true"
          className={cn(
            'sb-num absolute top-0.5 left-1.5 text-[11px] font-medium',
            colour ? (isLight(colour) ? 'text-black/60' : 'text-white/80') : 'text-muted-foreground',
          )}
        >
          {number}
        </span>
        {slot.preset_mismatch && (
          <span className="absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full bg-card text-warn ring-1 ring-warn/40">
            <TriangleAlertIcon role="img" aria-label="Preset does not match the spool" className="size-3" />
          </span>
        )}
        {slot.loaded && (
          <span
            className={cn(
              'absolute right-1.5 bottom-0.5 text-[10.5px] font-medium',
              colour && isLight(colour) ? 'text-black/70' : 'text-white/90',
              !colour && 'text-foreground',
            )}
          >
            Loaded
          </span>
        )}
      </span>
      {slot.filled ? (
        <span className="grid min-w-0 gap-0.5 leading-tight">
          {spool ? (
            <span className="truncate text-[12px] font-medium" title={spool.name ? `${spool.code} ${spool.name}` : spool.code} data-testid="slot-spool">
              <span className="sb-num">{spool.code}</span>
              {spool.name && ` ${spool.name}`}
            </span>
          ) : (
            <span className="truncate text-[12px] text-muted-foreground" data-testid="slot-spool">
              No spool linked
            </span>
          )}
          <span className="flex min-w-0 items-baseline gap-1.5 text-[11.5px] text-muted-foreground">
            <span className="truncate">{material}</span>
            {left && <span className="sb-num shrink-0 text-foreground">{left}</span>}
          </span>
          {advanced && slot.preset_name && (
            <span className="truncate text-[11.5px] text-muted-foreground" data-testid="slot-preset">
              {slot.preset_name}
            </span>
          )}
          {/* The mark's accessible name says this already. */}
          {slot.preset_mismatch && (
            <span aria-hidden="true" className="text-[11.5px] text-warn">
              Preset does not match
            </span>
          )}
          {slot.spool_disagrees && (
            <span className="text-[11.5px] text-warn">Spool does not match the slot</span>
          )}
          {nozzleLabel && <span className="text-[11.5px] text-muted-foreground">{nozzleLabel}</span>}
        </span>
      ) : (
        <span className="grid min-w-0 gap-0.5 leading-tight">
          <span className="text-[12px] text-muted-foreground">Empty</span>
          {nozzleLabel && <span className="text-[11.5px] text-muted-foreground">{nozzleLabel}</span>}
        </span>
      )}
    </button>
  )
}
