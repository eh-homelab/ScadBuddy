import { SearchIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { activeDialog } from '../../agent/dom'
import { getSpool } from '../../api/filament'
import { isTyping } from '../../lib/isTyping'
import { parseRead } from '../../lib/scanRead'
import { SpoolScanButton } from './SpoolScanButton'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

/**
 * #6894 — the Spools and Types tabs' text search (`lib/filamentSearch.ts`), kept in the URL
 * as `q=` by the tab. Each keystroke filters at once: the lists are already loaded. "/" puts
 * the cursor in it, as on the other lists, never while typing elsewhere or behind a dialog.
 * Ctrl+K (⌘K) still opens the quick find from inside it (`data-quick-find`).
 * #9030: its Scan button fills it. A spool's label or tag searches for that spool's number
 * (`#87`), as a typed `#87` does; an unknown tag offers a new spool (`SpoolScanButton`).
 */
export function FilamentSearchBox({
  value,
  onChange,
  label,
  placeholder,
  className,
}: {
  value: string
  onChange: (value: string) => void
  label: string
  placeholder: string
  className?: string
}) {
  const input = useRef<HTMLInputElement>(null)
  // Local text, so the cursor never jumps while the URL catches up; a change from outside
  // (back, a link) is taken in.
  const [text, setText] = useState(value)
  const [seen, setSeen] = useState(value)
  if (value !== seen) {
    setSeen(value)
    if (value !== text.trim()) setText(value)
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.defaultPrevented || isTyping(event.target) || activeDialog()) return
      event.preventDefault()
      input.current?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  /** Each fill or keystroke: a read that answers after a newer one fills nothing. */
  const scans = useRef(0)
  /** Keystrokes: a tag read that began before one fills nothing (`SpoolScanButton`'s `generation`). */
  const [typed, setTyped] = useState(0)
  function fill(next: string) {
    scans.current += 1
    setText(next)
    onChange(next.trim())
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
      <div className="relative">
        <SearchIcon aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          ref={input}
          type="search"
          data-quick-find=""
          aria-label={label}
          placeholder={placeholder}
          value={text}
          onChange={(event) => {
            scans.current += 1
            setTyped((count) => count + 1)
            setText(event.target.value)
            onChange(event.target.value.trim())
          }}
          className="h-7 pl-8 text-[13px]"
        />
      </div>
    </SpoolScanButton>
  )
}
