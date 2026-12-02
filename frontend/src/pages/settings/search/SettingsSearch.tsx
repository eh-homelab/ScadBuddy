import { SearchIcon, XIcon } from 'lucide-react'
import { useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { Input } from '@/components/ui/input'
import { useSettingsCache } from '../cache'
import { CollapseContext, useReveal } from '../collapseState'
import type { SettingsSection } from '../registry'
import { scrollPaneTo } from '../sectionNav'
import { buildIndex, controlId, searchSettings, type SearchEntry } from './index'

/** Results drawn at most; a longer list is narrowed by typing more. */
const SHOWN_MAX = 30
/** How long a result's control is waited for: its area may mount after the address changes. */
const WAIT_MS = 5000
const POLL_MS = 50
/** How long `data-search-hit` stays on the control. */
const HIT_MS = 2000

const FOCUSABLE = 'input, select, textarea, button, [tabindex]'

/** The control with `id`, once it is in the page and not inside a hidden area or a folded section. */
function visibleControl(element: HTMLElement | null): HTMLElement | null {
  return element && !element.closest('[hidden]') ? element : null
}

/**
 * Waits for the control `id`, then scrolls the Settings pane to it, focuses it and marks it
 * with `data-search-hit` for `HIT_MS`. Returns a function that stops all of that.
 */
function highlightWhenThere(id: string, sectionId: string, reveal: (id: string) => void): () => void {
  let poll: number | undefined
  let clear: number | undefined
  let marked: HTMLElement | null = null
  const started = Date.now()
  let revealed = false
  const attempt = () => {
    const found = document.getElementById(id)
    const element = visibleControl(found)
    // A folded section keeps its address, so no hash change unfolds it: unfold it here.
    if (found && !element && !revealed) {
      revealed = true
      reveal(sectionId)
    }
    if (!element) {
      if (Date.now() - started < WAIT_MS) poll = window.setTimeout(attempt, POLL_MS)
      return
    }
    const pane = element.closest<HTMLElement>('.sb-settings')
    const nav = pane?.querySelector<HTMLElement>('nav[aria-label="Settings sections"]') ?? null
    if (pane) scrollPaneTo(pane, nav, element)
    const focusable = element.matches(FOCUSABLE) ? element : element.querySelector<HTMLElement>(FOCUSABLE)
    focusable?.focus({ preventScroll: true })
    element.setAttribute('data-search-hit', '')
    marked = element
    clear = window.setTimeout(() => marked?.removeAttribute('data-search-hit'), HIT_MS)
  }
  attempt()
  return () => {
    window.clearTimeout(poll)
    window.clearTimeout(clear)
    marked?.removeAttribute('data-search-hit')
  }
}

/**
 * The search field above the Settings area list. While it holds text, its results take the
 * place of `children` (the area list). Opening a result goes to its address, then shows the
 * setting's own control.
 */
export function SettingsSearch({
  sections,
  onOpen,
  children,
}: {
  sections: readonly SettingsSection[]
  onOpen?: () => void
  children?: ReactNode
}) {
  const navigate = useNavigate()
  const reveal = useReveal()
  const docs = useSettingsCache().settings?.docs
  const empty = useContext(CollapseContext)?.empty
  const index = useMemo(() => buildIndex(sections, docs ?? {}, (id) => empty?.has(id) ?? false), [sections, docs, empty])

  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const results = useMemo(() => searchSettings(index, query).slice(0, SHOWN_MAX), [index, query])
  // The index can change under the same query; the highlighted row stays in the list.
  const current = Math.max(0, Math.min(active, results.length - 1))
  const searching = query.trim() !== ''
  const listId = useId()
  const optionId = (position: number) => `${listId}-${position}`

  const stop = useRef<(() => void) | null>(null)
  useEffect(() => () => stop.current?.(), [])

  const change = (text: string) => {
    setQuery(text)
    setActive(0)
  }

  const open = (entry: SearchEntry) => {
    stop.current?.()
    stop.current = null
    setQuery('')
    setActive(0)
    onOpen?.()
    void navigate(entry.href)
    const section = sections.find((s) => s.id === entry.sectionId)
    if (entry.kind === 'setting' && section && entry.key) stop.current = highlightWhenThere(controlId(section, entry.key), section.id, reveal)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      if (query === '') return
      event.preventDefault()
      change('')
      return
    }
    if (results.length === 0) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((current + step + results.length) % results.length)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const entry = results[current]
      if (entry) open(entry)
    }
  }

  const listing = searching && results.length > 0

  return (
    <>
      <div role="search" className="px-4 pb-2 md:px-3.5 md:pb-3">
        <div className="relative">
          <SearchIcon aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            role="combobox"
            aria-label="Search settings"
            aria-autocomplete="list"
            aria-expanded={listing}
            aria-controls={listing ? listId : undefined}
            aria-activedescendant={listing ? optionId(current) : undefined}
            autoComplete="off"
            spellCheck={false}
            placeholder="Search settings"
            value={query}
            onChange={(event) => change(event.target.value)}
            onKeyDown={onKeyDown}
            className="pr-8 pl-8 text-sm"
          />
          {query !== '' && (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => change('')}
              className="absolute top-1/2 right-1.5 grid size-6 -translate-y-1/2 place-items-center rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              <XIcon aria-hidden className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {!searching && children}

      {searching && results.length === 0 && (
        <p role="status" className="px-4 py-2 text-sm text-muted-foreground md:px-3.5">
          No setting matches &ldquo;{query.trim()}&rdquo;.
        </p>
      )}

      {listing && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Search results"
          className="max-h-[50vh] overflow-y-auto px-2 pb-2 md:max-h-none md:px-2.5"
        >
          {results.map((entry, position) => (
            <li
              key={`${entry.href}|${entry.kind}|${entry.key ?? entry.title}`}
              id={optionId(position)}
              role="option"
              aria-selected={position === current}
              // Keeps the focus in the field, so the arrow keys go on working.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => open(entry)}
              onMouseMove={() => position !== current && setActive(position)}
              className="cursor-pointer rounded-md px-2 py-1.5 aria-selected:bg-accent aria-selected:text-accent-foreground"
            >
              <span className="block text-sm leading-snug font-medium">{entry.title}</span>
              <span className="block text-xs leading-snug text-muted-foreground">{entry.where}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}
