import { useId, useState } from 'react'
import type { PrintRunResult } from '../../../api/types'
import { Button } from '@/components/ui/button'

/** The rows shown before "Show all". */
const FOLDED_ROWS = 8

type Setting = { group: string | null; key: string; value: string }

function text(value: unknown): string {
  if (Array.isArray(value)) return value.map(text).join(', ')
  return value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/**
 * Every setting a run sliced with: the process overrides, then each filament slot's, then
 * each slot's part settings (`backend/scadbuddy/bambuddy/part_settings.py` `PartSettingsMap`).
 */
function settingsOf(result: Pick<PrintRunResult, 'process_overrides' | 'filament_settings' | 'part_settings'>): Setting[] {
  const rows: Setting[] = []
  for (const [key, value] of Object.entries(result.process_overrides ?? {})) rows.push({ group: null, key, value: text(value) })
  for (const [slot, settings] of Object.entries(result.filament_settings ?? {})) {
    for (const [key, value] of Object.entries(settings)) rows.push({ group: `Filament ${slot}`, key, value: text(value) })
  }
  for (const [slot, settings] of Object.entries(result.part_settings ?? {})) {
    for (const [key, value] of Object.entries(settings)) {
      if (value !== null && value !== undefined) rows.push({ group: `Parts, slot ${slot}`, key, value: text(value) })
    }
  }
  return rows
}

/** The settings a run sliced with, as keys and values; a long list folds. */
export function SliceSettings({ result }: { result: PrintRunResult }) {
  const heading = useId()
  const [open, setOpen] = useState(false)
  const settings = settingsOf(result)
  if (settings.length === 0) return null
  const shown = open ? settings : settings.slice(0, FOLDED_ROWS)
  return (
    <section role="group" aria-labelledby={heading}>
      <h3 id={heading} className="mb-2 text-xs text-muted-foreground">
        Slice settings
      </h3>
      <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1 font-mono text-[12px]">
        {shown.map((s, i) => (
          <div key={`${i}:${s.group}:${s.key}`} className="contents">
            <dt className="min-w-0 break-words text-muted-foreground">
              {s.group && <span className="font-sans">{s.group} </span>}
              <span>{s.key}</span>
            </dt>
            <dd className="min-w-0 break-words">{s.value}</dd>
          </div>
        ))}
      </dl>
      {settings.length > FOLDED_ROWS && !open && (
        <Button variant="link" size="sm" className="mt-1 h-auto px-0" onClick={() => setOpen(true)}>
          Show all {settings.length}
        </Button>
      )}
    </section>
  )
}
