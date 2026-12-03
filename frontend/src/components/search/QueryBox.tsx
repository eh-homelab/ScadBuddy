import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { activeDialog } from '../../agent/dom'
import { isTyping } from '../../lib/isTyping'
import { quote, tokenize } from '../../lib/queryTokens'
import { Command, CommandItem, CommandList, CommandShortcut } from '@/components/ui/command'
import { Input } from '@/components/ui/input'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { cn } from '@/lib/utils'

/** One value a field offers: written as `value`, shown as `label`, with `detail` (a count) beside it. */
export type Suggestion = { value: string; label: string; detail?: string }

/** A key the box completes, and where its values come from (the facets, or a remote finder). */
export type QueryField = { key: string; label: string; values(prefix: string): Promise<Suggestion[]> }

/** Values listed at most for one prefix. */
const MAX_VALUES = 50

/** The word at the caret: its offsets, and either the key being typed or the key and value prefix. */
type Context = { start: number; end: number } & ({ mode: 'key'; prefix: string } | { mode: 'value'; field: QueryField; prefix: string })

type Item = { id: string; insert: string; reopen: boolean; key?: string; label: string; raw?: string; detail?: string }

function contextAt(text: string, caret: number, fields: QueryField[]): Context {
  const token = tokenize(text).find((t) => t.start <= caret && caret <= t.end)
  const start = token?.start ?? caret
  const end = token?.end ?? caret
  const typed = text.slice(start, caret)
  const colon = typed.indexOf(':')
  if (colon > 0) {
    const field = fields.find((f) => f.key === typed.slice(0, colon))
    if (field) return { start, end, mode: 'value', field, prefix: tokenize(typed)[0]?.value ?? '' }
  }
  return { start, end, mode: 'key', prefix: typed }
}

function keyItems(fields: QueryField[], prefix: string): Item[] {
  const p = prefix.toLowerCase()
  return fields
    .filter((f) => f.key.toLowerCase().startsWith(p) || f.label.toLowerCase().startsWith(p))
    .map((f) => ({ id: `key:${f.key}`, insert: `${f.key}:`, reopen: true, key: `${f.key}:`, label: f.label }))
}

function valueItems(field: QueryField, prefix: string, list: Suggestion[]): Item[] {
  const p = prefix.toLowerCase()
  return list
    .filter((s) => s.value.toLowerCase().includes(p) || s.label.toLowerCase().includes(p))
    .slice(0, MAX_VALUES)
    .map((s) => ({
      id: `value:${s.value}`,
      insert: `${field.key}:${quote(s.value)} `,
      reopen: false,
      label: s.label,
      raw: s.value.toLowerCase() === s.label.toLowerCase() ? undefined : s.value,
      detail: s.detail,
    }))
}

/**
 * A search box of `key:value` tokens and free text, with IDE-style completion: Ctrl+Space,
 * or typing after `key:`, lists the keys or that key's values under the box. Arrow keys
 * move, Enter or Tab accepts, Escape closes. "/" puts the cursor in it, never while typing
 * elsewhere or behind a dialog. Typing reports `typing: true`, and so does accepting a key
 * (`status:` filters nothing yet); accepting a value reports `typing: false`.
 */
export function QueryBox({
  value,
  fields,
  onChange,
  placeholder,
  label = 'Search',
}: {
  value: string
  fields: QueryField[]
  onChange: (text: string, opts: { typing: boolean }) => void
  placeholder?: string
  label?: string
}) {
  const input = useRef<HTMLInputElement>(null)
  const anchor = useRef<HTMLDivElement>(null)
  // Local text, so the caret never jumps while the URL catches up; a change from outside
  // (back, a link) is taken in.
  const [text, setText] = useState(value)
  const [seen, setSeen] = useState(value)
  if (value !== seen) {
    setSeen(value)
    if (value !== text) setText(value)
  }
  const [focused, setFocused] = useState(false)
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<Item[]>([])
  const [active, setActive] = useState(0)
  /** Each lookup: an answer that arrives after a newer one began is dropped. */
  const lookups = useRef(0)
  /** Where the caret goes after an accept, once the new text is rendered. */
  const caretAfter = useRef<number | null>(null)

  useLayoutEffect(() => {
    if (caretAfter.current === null || !input.current) return
    input.current.setSelectionRange(caretAfter.current, caretAfter.current)
    caretAfter.current = null
  })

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

  function close() {
    lookups.current += 1
    setOpen(false)
    setItems([])
  }

  /**
   * Lists what fits the word at the caret; `force` opens the list for keys too (Ctrl+Space).
   * A value list starts empty until its field answers, so no earlier list can be accepted.
   */
  function suggest(next: string, caret: number, force: boolean) {
    const context = contextAt(next, caret, fields)
    const mine = ++lookups.current
    if (context.mode === 'key') {
      // Typing past a word (a space) ends the completion; Ctrl+Space starts it again.
      if (!force && (!open || context.prefix === '')) {
        close()
        return
      }
      setItems(keyItems(fields, context.prefix))
      setActive(0)
      setOpen(true)
      return
    }
    setItems([])
    setActive(0)
    setOpen(true)
    const { field, prefix } = context
    void field.values(prefix).then(
      (list) => {
        if (mine !== lookups.current) return
        setItems(valueItems(field, prefix, list))
        setActive(0)
      },
      () => {
        if (mine === lookups.current) close()
      },
    )
  }

  // New fields (the facets loaded, a kind chosen) refresh an open list.
  const refresh = useEffectEvent(() => {
    if (open && input.current) suggest(text, input.current.selectionStart ?? text.length, true)
  })
  useEffect(() => refresh(), [fields])

  function accept(item: Item) {
    const box = input.current
    if (!box) return
    const caret = box.selectionStart ?? text.length
    const context = contextAt(text, caret, fields)
    const before = text.slice(0, context.start) + item.insert
    const after = item.reopen ? text.slice(context.end) : text.slice(context.end).replace(/^\s+/, '')
    const next = before + after
    caretAfter.current = before.length
    setText(next)
    onChange(next, { typing: item.reopen })
    if (item.reopen) suggest(next, before.length, true)
    else close()
  }

  const shown = open && items.length > 0
  /** The Ctrl+Space hint, while the box is empty and has keys to list. */
  const hint = text === '' && !focused && fields.length > 0
  const activeIndex = shown ? Math.min(active, items.length - 1) : -1
  const activeItem = activeIndex >= 0 ? items[activeIndex] : undefined

  // The command list names its own ids (cmdk), so the box's aria-controls and
  // aria-activedescendant are read from it, and again whenever its highlight moves.
  const [list, setList] = useState<HTMLDivElement | null>(null)
  const [ids, setIds] = useState<{ list?: string; option?: string }>({})
  useEffect(() => {
    if (!list) {
      setIds((was) => (was.list || was.option ? {} : was))
      return
    }
    const read = () => {
      const option = list.querySelector('[cmdk-item][data-selected="true"]')?.id || undefined
      setIds((was) => (was.list === list.id && was.option === option ? was : { list: list.id, option }))
    }
    read()
    const observer = new MutationObserver(read)
    observer.observe(list, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-selected'] })
    return () => observer.disconnect()
  }, [list])
  // cmdk scrolls only on its own key handling, not when its `value` is set from here.
  useEffect(() => {
    if (ids.option) document.getElementById(ids.option)?.scrollIntoView?.({ block: 'nearest' })
  }, [ids.option])

  return (
    <Popover
      open={shown}
      onOpenChange={(next) => {
        if (!next) close()
      }}
    >
      <PopoverAnchor asChild>
        <div ref={anchor} className="relative">
          <Input
            ref={input}
            type="text"
            role="combobox"
            aria-label={label}
            aria-autocomplete="list"
            aria-expanded={shown}
            aria-controls={shown ? ids.list : undefined}
            aria-activedescendant={shown ? ids.option : undefined}
            autoComplete="off"
            spellCheck={false}
            placeholder={placeholder}
            value={text}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false)
              close()
            }}
            onChange={(event) => {
              const next = event.target.value
              setText(next)
              onChange(next, { typing: true })
              suggest(next, event.target.selectionStart ?? next.length, false)
            }}
            onKeyDown={(event) => {
              // Ctrl+Space on every platform, macOS included (Cmd+Space is the system's).
              if (event.ctrlKey && !event.metaKey && !event.altKey && (event.key === ' ' || event.code === 'Space')) {
                event.preventDefault()
                suggest(text, event.currentTarget.selectionStart ?? text.length, true)
                return
              }
              if (!shown || event.nativeEvent.isComposing) return
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                const step = event.key === 'ArrowDown' ? 1 : -1
                setActive((activeIndex + step + items.length) % items.length)
              } else if ((event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey)) && activeItem) {
                event.preventDefault()
                accept(activeItem)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                close()
              }
            }}
            className={cn('h-8 font-mono text-[13px]', hint && 'pr-24')}
          />
          {hint && (
            <kbd
              aria-hidden
              className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 rounded border px-1 font-mono text-[11px] text-muted-foreground"
            >
              Ctrl+Space
            </kbd>
          )}
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        className="w-(--radix-popover-trigger-width) min-w-72 gap-0 p-0"
        // Focus, and the caret, stay in the box.
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onMouseDown={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          // A click in the box keeps the list; the caret's word says what it lists.
          if (anchor.current?.contains(event.target as Node)) event.preventDefault()
        }}
      >
        <Command
          shouldFilter={false}
          value={activeItem?.id ?? ''}
          onValueChange={(id) => {
            const at = items.findIndex((item) => item.id === id)
            if (at >= 0 && at !== activeIndex) setActive(at)
          }}
          className="rounded-lg!"
        >
          <CommandList ref={setList} label={`${label} suggestions`}>
            {items.map((item) => (
              <CommandItem key={item.id} value={item.id} onSelect={() => accept(item)} className="min-h-7 items-baseline text-[13px]">
                {item.key && <span className="font-mono text-xs">{item.key}</span>}
                <span className="min-w-0 truncate">{item.label}</span>
                {item.raw && <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{item.raw}</span>}
                {item.detail && <CommandShortcut className="tracking-normal tabular-nums">{item.detail}</CommandShortcut>}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
