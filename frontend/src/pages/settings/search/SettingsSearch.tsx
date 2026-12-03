import { XIcon } from 'lucide-react'
import { useContext, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { useAiAvailability } from '../../../agent/chat/availability'
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { useSettingsCache } from '../cache'
import { CollapseContext, useReveal } from '../collapseState'
import { pageOf, type SettingsSection } from '../registry'
import { scrollPaneTo } from '../sectionNav'
import { buildIndex, controlId, searchSettings, type SearchEntry } from './index'

/** Results drawn at most; a longer list is narrowed by typing more. */
const SHOWN_MAX = 30
/** How long a result's control is waited for: its page may mount after the address changes. */
const WAIT_MS = 5000
const POLL_MS = 50
/** How long `data-search-hit` stays on the control. */
const HIT_MS = 2000

const FOCUSABLE = 'input, select, textarea, button, [tabindex]'

/** The control, once it is not inside a hidden page or a folded section. */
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
    if (pane) scrollPaneTo(pane, null, element)
    let focusable = element.matches(FOCUSABLE) ? element : element.querySelector<HTMLElement>(FOCUSABLE)
    if (!focusable) {
      // A heading that names a group of controls, or a read-only value: it takes the focus itself.
      element.tabIndex = -1
      focusable = element
    }
    focusable.focus({ preventScroll: true })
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

/** Stops the one highlight under way, from any search field. */
let stopHighlight: (() => void) | null = null

/**
 * Stops the highlight under way, then starts one for `next` when it is given. Only the next
 * result opened stops a highlight, never its field unmounting: on a phone the field is in a
 * sheet that unmounts as it closes, before the result's page may have mounted the control.
 */
export function highlightNext(next?: { id: string; sectionId: string; reveal: (id: string) => void }): void {
  stopHighlight?.()
  stopHighlight = next ? highlightWhenThere(next.id, next.sectionId, next.reveal) : null
}

/**
 * The search field above the Settings tree. While it holds text, its results take the place
 * of `children` (the tree). Opening a result goes to its address, then shows the setting's
 * own control.
 */
export function SettingsSearch({
  sections,
  onOpen,
  children,
}: {
  sections: readonly SettingsSection[]
  /** Called as a result opens; `focusing` is true when a control of the page will take the focus. */
  onOpen?: (focusing: boolean) => void
  children?: ReactNode
}) {
  const navigate = useNavigate()
  const reveal = useReveal()
  const docs = useSettingsCache().settings?.docs
  const empty = useContext(CollapseContext)?.empty
  // A section on a page the agent serves is listed only once the assistant answers configured:
  // before that it may hide itself, and an unmounted one is not in `empty` yet.
  const agentReady = useAiAvailability().state === 'configured'
  const index = useMemo(() => {
    const agentServed = new Set(sections.filter((s) => pageOf(s)?.servedByAgent).map((s) => s.id))
    return buildIndex(
      sections,
      docs ?? {},
      (id) => (empty?.has(id) ?? false) || (!agentReady && agentServed.has(id)),
    )
  }, [sections, docs, empty, agentReady])

  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const results = useMemo(() => searchSettings(index, query).slice(0, SHOWN_MAX), [index, query])
  // The index can change under the same query; the highlighted row stays in the list.
  const current = Math.max(0, Math.min(active, results.length - 1))
  const searching = query.trim() !== ''

  const change = (text: string) => {
    setQuery(text)
    setActive(0)
  }

  const open = (entry: SearchEntry) => {
    setQuery('')
    setActive(0)
    const section = sections.find((s) => s.id === entry.sectionId)
    const target =
      entry.kind === 'setting' && section && entry.key
        ? { id: controlId(section, entry.key), sectionId: section.id, reveal }
        : undefined
    onOpen?.(target !== undefined)
    const hashBefore = window.location.hash
    void navigate(entry.href)
    highlightNext(target)
    // A folded section keeps its address, so no hash change unfolds or scrolls to it: do both here.
    if (entry.kind !== 'setting' && entry.sectionId) {
      reveal(entry.sectionId)
      const at = entry.href.indexOf('#')
      const element = document.getElementById(entry.sectionId)
      if (at >= 0 && entry.href.slice(at) === hashBefore && element) {
        const pane = element.closest<HTMLElement>('.sb-settings')
        if (pane) scrollPaneTo(pane, null, element)
      }
    }
  }

  // cmdk moves the highlight with the arrow keys and calls `onSelect` on Enter; Escape is ours.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || query === '') return
    event.preventDefault()
    change('')
  }

  const listing = searching && results.length > 0
  const entryValue = (entry: SearchEntry) => `${entry.href}|${entry.kind}|${entry.key ?? entry.title}`

  return (
    <>
      <div role="search" className="px-4 pb-2 md:px-3.5 md:pb-3">
        <Command
          shouldFilter={false}
          loop
          label="Search settings"
          value={results[current] ? entryValue(results[current]) : ''}
          onValueChange={(value) => {
            const position = results.findIndex((entry) => entryValue(entry) === value)
            if (position >= 0) setActive(position)
          }}
          onKeyDown={onKeyDown}
          className="h-auto overflow-visible bg-transparent p-0"
        >
          <div className="relative">
            <CommandInput
              aria-label="Search settings"
              autoComplete="off"
              spellCheck={false}
              placeholder="Search settings"
              value={query}
              onValueChange={change}
              className="pr-6"
            />
            {query !== '' && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => change('')}
                className="absolute top-1/2 right-2.5 grid size-6 -translate-y-[calc(50%-2px)] place-items-center rounded-md text-muted-foreground hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                <XIcon aria-hidden className="size-3.5" />
              </button>
            )}
          </div>

          {searching && (
            <CommandEmpty className="px-2 pt-2 pb-0 text-left text-muted-foreground">
              No setting matches &ldquo;{query.trim()}&rdquo;.
            </CommandEmpty>
          )}
          {listing && (
            <CommandList aria-label="Search results" className="max-h-[50vh] px-1 pt-2 pb-0 md:max-h-none">
              {results.map((entry) => (
                <CommandItem
                  key={entryValue(entry)}
                  value={entryValue(entry)}
                  // Keeps the focus in the field, so the arrow keys go on working.
                  onMouseDown={(event) => event.preventDefault()}
                  onSelect={() => open(entry)}
                  className="block px-2 py-1.5"
                >
                  <span className="block text-sm leading-snug font-medium">{entry.title}</span>
                  <span className="block text-xs leading-snug text-muted-foreground">{entry.where}</span>
                </CommandItem>
              ))}
            </CommandList>
          )}
        </Command>
      </div>

      {!searching && children}
    </>
  )
}
