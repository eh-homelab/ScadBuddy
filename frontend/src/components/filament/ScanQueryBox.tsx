import { useRef, useState } from 'react'
import { getSpool } from '../../api/filament'
import { tokenize } from '../../lib/queryTokens'
import { parseRead } from '../../lib/scanRead'
import { QueryBox, type QueryField } from '../search/QueryBox'
import { SpoolScanButton } from './SpoolScanButton'
import { cn } from '@/lib/utils'

/**
 * #6894, #9487 — a Filament tab's query box (`components/search/QueryBox.tsx`): its `fields`
 * as `key:value` tokens, and free text searched with `lib/filamentSearch.ts`. Ctrl+K (⌘K)
 * still opens the quick find from inside it (`data-quick-find`).
 * #9030: its Scan button fills the free text and keeps the keys. A spool's label or tag
 * searches for that spool's number (`#87`), as a typed `#87` does; an unknown tag offers a
 * new spool (`SpoolScanButton`).
 */
export function ScanQueryBox({
  value,
  fields,
  onChange,
  label,
  placeholder,
  className,
}: {
  value: string
  fields: QueryField[]
  onChange: (text: string, opts: { typing: boolean }) => void
  label: string
  placeholder: string
  className?: string
}) {
  /** Each fill or keystroke: a read that answers after a newer one fills nothing. */
  const scans = useRef(0)
  /** Keystrokes: a tag read that began before one fills nothing (`SpoolScanButton`'s `generation`). */
  const [typed, setTyped] = useState(0)

  /** The box's keys as they stand, then `free` in place of its free text. */
  function fill(free: string) {
    scans.current += 1
    const keys = new Set(fields.map((f) => f.key))
    const kept = tokenize(value)
      .filter((t) => t.key !== null && t.value !== '' && keys.has(t.key))
      .map((t) => value.slice(t.start, t.end))
    onChange([...kept, free].filter(Boolean).join(' '), { typing: false })
  }

  async function scanned(raw: string) {
    const read = parseRead(raw)
    if (read && 'id' in read) {
      // An old label names the spool by its id: its number is the search.
      const mine = ++scans.current
      let next: string
      try {
        next = `#${(await getSpool(read.id)).number}`
      } catch {
        next = raw.trim()
      }
      if (mine === scans.current) fill(next)
      return
    }
    fill(read?.kind === 'spool' ? `#${read.code.slice(2)}` : (read?.code ?? raw.trim()))
  }

  return (
    <SpoolScanButton small generation={typed} className={cn('min-w-48', className)} onRead={(raw) => void scanned(raw)} onSpool={(spool) => fill(`#${spool.number}`)}>
      <div data-quick-find="">
        <QueryBox
          value={value}
          fields={fields}
          label={label}
          placeholder={placeholder}
          onChange={(text, opts) => {
            scans.current += 1
            setTyped((count) => count + 1)
            onChange(text, opts)
          }}
        />
      </div>
    </SpoolScanButton>
  )
}
