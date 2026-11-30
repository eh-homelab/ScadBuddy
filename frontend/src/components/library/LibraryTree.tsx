import { useEffect, useEffectEvent, useId, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react'
import { ChevronRightIcon, FolderIcon, FolderOpenIcon, LibraryIcon } from 'lucide-react'
import type { LibraryFolderView } from '../../api/types'
import { ancestry } from '../../lib/libraryPath'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Collapsible, CollapsibleContent } from '@/components/ui/collapsible'

/** The top level's key: a folder id, or this for the library's root. */
const TOP = 'top'
type Key = number | typeof TOP

/** How long files held over a closed folder take to open it, so a deeper folder can be the target. */
export const DRAG_OPEN_MS = 600

/** Whether a drag carries files from the desktop (not text or a link). */
export function carriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files')
}

interface Props {
  /** Bambuddy's folders, flattened depth first as the listing sends them. */
  folders: LibraryFolderView[]
  selected: number | null
  onSelect: (id: number | null) => void
  /** The tree's accessible name; a second tree on the page (a folder picker) needs its own. */
  label?: string
  /** Prefixes each row's test id, so a picker's rows are not the sidebar's. */
  testIdPrefix?: string
  /** The first row, which selects `null`; `null` leaves it out (#3650's project list). */
  rootLabel?: string | null
  /**
   * #3650 — wraps a folder's row (a context menu on right-click or long-press). The
   * tree opens it from the keyboard too: the Menu key or Shift+F10 on a row sends the
   * row a `contextmenu` event.
   */
  wrapRow?: (folder: LibraryFolderView, row: ReactNode) => ReactNode
  /** #2290 — only the folders whose name holds every word, with their parents, all open. */
  filter?: string
  /**
   * Files dropped on a row (`null` for the top level). Without it the rows take no drop.
   * Files held over a closed folder open it after `DRAG_OPEN_MS`; the selection stays.
   */
  onDropFiles?: (id: number | null, files: File[]) => void
}

/**
 * #2290 — the folders whose name holds every word of `filter` (any case), each with
 * the folders above it, in the tree's order; every folder when `filter` has no words.
 */
export function filterFolders(folders: LibraryFolderView[], filter: string): LibraryFolderView[] {
  const words = filter.toLocaleLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return folders
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  const kept = new Set<number>()
  for (const folder of folders) {
    const name = folder.name.toLocaleLowerCase()
    if (!words.every((word) => name.includes(word))) continue
    let at: LibraryFolderView | undefined = folder
    while (at && !kept.has(at.id)) {
      kept.add(at.id)
      at = at.parent_id != null ? byId.get(at.parent_id) : undefined
    }
  }
  return folders.filter((folder) => kept.has(folder.id))
}

/**
 * #975, #2457, #2879 — a folder's count, as its treeitem's description: "49 files". The
 * name is the visible folder name alone (WCAG 2.5.3: "click MakerWorld" works), so a
 * name ending in a number ("v2") never runs into its count ("v2 3 files"). #2724: a
 * folder linked to a Bambuddy project holds that project's files, and says which.
 */
function fileCountText(folder: LibraryFolderView): string | undefined {
  const parts: string[] = []
  if (folder.file_count) parts.push(`${folder.file_count} ${folder.file_count === 1 ? 'file' : 'files'}`)
  if (folder.project_id != null) parts.push(`project ${folder.project_name ?? folder.project_id}`)
  return parts.length ? parts.join(', ') : undefined
}

/** Opens a row's context menu where the row is, as a right-click on it would. */
function openMenuAt(row: HTMLElement | null) {
  if (!row) return
  const box = row.getBoundingClientRect()
  row.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: box.left + Math.min(box.width / 2, 48),
      clientY: box.top + box.height / 2,
    }),
  )
}

/**
 * #2165 — Bambuddy's folders as a tree (WAI-ARIA tree view): it opens on the selected
 * folder's ancestors, the rest collapsed. Up and Down move between the visible rows,
 * Right opens a folder (or moves into it), Left closes it (or moves to its parent),
 * Home and End go to the first and last, and Enter or Space selects. Each branch is a
 * collapsible (#3670).
 */
export function LibraryTree({
  folders: all,
  selected,
  onSelect,
  label = 'Library folders',
  testIdPrefix = 'library-folder',
  rootLabel = 'Top level',
  wrapRow,
  filter = '',
  onDropFiles,
}: Props) {
  const folders = useMemo(() => filterFolders(all, filter), [all, filter])
  const filtering = folders !== all
  const children = useMemo(() => {
    const map = new Map<number | null, LibraryFolderView[]>()
    const known = new Set(folders.map((folder) => folder.id))
    for (const folder of folders) {
      // A parent not in the list (a project list's) makes the row a top one.
      const parent = folder.parent_id != null && known.has(folder.parent_id) ? folder.parent_id : null
      map.set(parent, [...(map.get(parent) ?? []), folder])
    }
    return map
  }, [folders])
  // The count's description id: unique per tree, whatever its test ids (#3029 review).
  const countId = useId()
  const hasChildren = (id: number) => (children.get(id)?.length ?? 0) > 0

  const [opened, setExpanded] = useState<Set<number>>(() => new Set())
  // While filtering, every folder left starts open, so each match shows under its
  // parents; the chevrons and ←/→ then fold and open them as usual (#5291 review). A new
  // filter opens them all again, and clearing it gives back what was open before. The
  // folds are kept by the filter's text, not the list's identity, so a read of the tree
  // again while filtering keeps them; only the ids still listed are kept (#5303 review).
  // Any change of the text drops them, so going back to an earlier text opens all again
  // (#5306 review).
  const allLeft = useMemo(() => new Set(folders.map((folder) => folder.id)), [folders])
  const [filterFolded, setFilterFolded] = useState<{ of: string; ids: Set<number> } | null>(null)
  if (filterFolded && (!filtering || filterFolded.of !== filter)) setFilterFolded(null)
  const folded = filtering && filterFolded?.of === filter ? filterFolded.ids : null
  const expanded = useMemo(
    () => (!filtering ? opened : folded ? new Set([...allLeft].filter((id) => !folded.has(id))) : allLeft),
    [filtering, opened, folded, allLeft],
  )
  // The selected folder and its ancestors open whenever it changes, as a deep link or
  // Back lands on it, so its subfolders show too (#3631); whatever else was opened stays
  // open.
  const selectedChain = ancestry(all, selected)
    .map((folder) => folder.id)
    .filter(hasChildren)
    .join(',')
  useEffect(() => {
    if (selectedChain === '') return
    setExpanded((now) => {
      const ids = selectedChain.split(',').map(Number)
      if (ids.every((id) => now.has(id))) return now
      return new Set([...now, ...ids])
    })
  }, [selectedChain])

  const visible = useMemo(() => {
    const rows: { folder: LibraryFolderView; level: number }[] = []
    const walk = (parent: number | null, level: number) => {
      for (const folder of children.get(parent) ?? []) {
        rows.push({ folder, level })
        if (expanded.has(folder.id)) walk(folder.id, level + 1)
      }
    }
    walk(null, 1)
    return rows
  }, [children, expanded])

  const withRoot = rootLabel !== null
  const keys: Key[] = [...(withRoot ? [TOP as Key] : []), ...visible.map((row) => row.folder.id)]
  const selectedKey: Key = selected ?? TOP
  const [focused, setFocused] = useState<Key>(selectedKey)
  const tabStop = keys.includes(focused) ? focused : keys.includes(selectedKey) ? selectedKey : keys[0]
  const treeRef = useRef<HTMLUListElement>(null)
  const [dropKey, setDropKey] = useState<Key | null>(null)
  // A closed folder that files are held over opens after DRAG_OPEN_MS; moving off it cancels.
  const openHeld = useEffectEvent((key: Key) => {
    if (key !== TOP && hasChildren(key) && !expanded.has(key)) toggle(key, true)
  })
  useEffect(() => {
    if (dropKey === null) return
    const timer = window.setTimeout(() => openHeld(dropKey), DRAG_OPEN_MS)
    return () => window.clearTimeout(timer)
  }, [dropKey])

  // The drop handlers of one row; none without `onDropFiles`.
  function dropProps(key: Key) {
    if (!onDropFiles) return {}
    return {
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (!carriesFiles(event)) return
        event.preventDefault()
        event.stopPropagation()
        event.dataTransfer.dropEffect = 'copy'
        if (dropKey !== key) setDropKey(key)
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        setDropKey((now) => (now === key ? null : now))
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        if (!carriesFiles(event)) return
        event.preventDefault()
        event.stopPropagation()
        setDropKey(null)
        const files = Array.from(event.dataTransfer.files)
        if (files.length > 0) onDropFiles(key === TOP ? null : key, files)
      },
    }
  }

  function rowOf(key: Key): HTMLElement | null {
    return treeRef.current?.querySelector<HTMLElement>(`[data-key="${key}"]`) ?? null
  }

  function focusKey(key: Key) {
    setFocused(key)
    rowOf(key)?.focus()
  }

  function toggle(id: number, open?: boolean) {
    const flip = (now: Set<number>) => {
      const next = new Set(now)
      if (open ?? !now.has(id)) next.add(id)
      else next.delete(id)
      return next
    }
    if (filtering) {
      const open = flip(expanded)
      setFilterFolded({ of: filter, ids: new Set([...allLeft].filter((folder) => !open.has(folder))) })
    } else setExpanded(flip)
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>, key: Key) {
    const index = keys.indexOf(key)
    const folder = key === TOP ? undefined : folders.find((row) => row.id === key)
    if ((event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) && folder && wrapRow) {
      openMenuAt(rowOf(key)?.querySelector<HTMLElement>('[data-row]') ?? null)
      event.preventDefault()
      event.stopPropagation()
      return
    }
    switch (event.key) {
      case 'ArrowDown':
        if (index < keys.length - 1) focusKey(keys[index + 1]!)
        break
      case 'ArrowUp':
        if (index > 0) focusKey(keys[index - 1]!)
        break
      case 'Home':
        focusKey(keys[0]!)
        break
      case 'End':
        focusKey(keys[keys.length - 1]!)
        break
      case 'ArrowRight':
        if (folder && hasChildren(folder.id)) {
          if (!expanded.has(folder.id)) toggle(folder.id, true)
          else focusKey(children.get(folder.id)![0]!.id)
        }
        break
      case 'ArrowLeft':
        if (folder && expanded.has(folder.id)) toggle(folder.id, false)
        else if (folder) {
          const parent = folder.parent_id != null && keys.includes(folder.parent_id) ? folder.parent_id : TOP
          if (keys.includes(parent)) focusKey(parent)
        }
        break
      case 'Enter':
      case ' ':
        onSelect(key === TOP ? null : key)
        break
      default:
        return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  const rowClass = (key: Key) =>
    cn(
      'flex h-8 w-full min-w-0 items-center gap-1.5 rounded-md pr-2 text-left text-sm transition-colors',
      'group-focus-visible/item:ring-2 group-focus-visible/item:ring-ring',
      dropKey === key
        ? 'bg-primary/15 text-foreground ring-1 ring-primary ring-inset'
        : selectedKey === key
          ? 'bg-accent font-medium text-accent-foreground'
          : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
    )

  function renderFolder(folder: LibraryFolderView, level: number) {
    const open = expanded.has(folder.id)
    const branch = hasChildren(folder.id)
    const isSelected = selectedKey === folder.id
    const countText = fileCountText(folder)
    const row = (
      <div
        data-row
        data-drop-target={dropKey === folder.id || undefined}
        className={rowClass(folder.id)}
        style={{ paddingLeft: `${4 + (level - 1) * 14}px` }}
        {...dropProps(folder.id)}
      >
        {branch ? (
          <span
            aria-hidden
            data-testid={`${testIdPrefix}-toggle-${folder.id}`}
            onClick={(event) => {
              event.stopPropagation()
              toggle(folder.id)
            }}
            className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <ChevronRightIcon className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
          </span>
        ) : (
          <span aria-hidden className="size-5 shrink-0" />
        )}
        {isSelected ? (
          <FolderOpenIcon aria-hidden className="size-4 shrink-0" />
        ) : (
          <FolderIcon aria-hidden className="size-4 shrink-0 opacity-70" />
        )}
        <span className="truncate">{folder.name}</span>
        {folder.project_id != null && (
          <span
            className="shrink-0 text-[11px] text-faint"
            aria-hidden
            // The name is in the treeitem's for a screen reader; this is for the eye (#3113).
            title={`Project ${folder.project_name ?? folder.project_id}`}
          >
            project
          </span>
        )}
        {folder.file_count ? (
          <Badge aria-hidden variant="secondary" className="sb-num ml-auto h-4.5 px-1.5 text-[10px] tabular-nums">
            {folder.file_count}
          </Badge>
        ) : null}
        {countText && (
          <span id={`${countId}-${folder.id}`} className="sr-only">
            {countText}
          </span>
        )}
      </div>
    )
    return (
      <Collapsible key={folder.id} open={branch && open} asChild>
        <li
          data-key={folder.id}
          role="treeitem"
          aria-level={level}
          aria-selected={isSelected}
          aria-expanded={branch ? open : undefined}
          aria-label={folder.name}
          aria-describedby={countText ? `${countId}-${folder.id}` : undefined}
          tabIndex={tabStop === folder.id ? 0 : -1}
          data-testid={`${testIdPrefix}-${folder.id}`}
          onKeyDown={(event) => onKeyDown(event, folder.id)}
          onFocus={(event) => {
            if (event.target === event.currentTarget) setFocused(folder.id)
          }}
          onClick={(event) => {
            event.stopPropagation()
            setFocused(folder.id)
            onSelect(folder.id)
          }}
          className="group/item outline-none"
        >
          {wrapRow ? wrapRow(folder, row) : row}
          {branch && (
            <CollapsibleContent asChild>
              <ul role="group" className="mt-0.5 space-y-0.5">
                {(children.get(folder.id) ?? []).map((child) => renderFolder(child, level + 1))}
              </ul>
            </CollapsibleContent>
          )}
        </li>
      </Collapsible>
    )
  }

  return (
    <ul ref={treeRef} role="tree" aria-label={label} className="space-y-0.5">
      {withRoot && (
        <li
          data-key={TOP}
          role="treeitem"
          aria-level={1}
          aria-selected={selectedKey === TOP}
          tabIndex={tabStop === TOP ? 0 : -1}
          data-testid={`${testIdPrefix}-root`}
          onKeyDown={(event) => onKeyDown(event, TOP)}
          onFocus={(event) => {
            if (event.target === event.currentTarget) setFocused(TOP)
          }}
          onClick={() => {
            setFocused(TOP)
            onSelect(null)
          }}
          className="group/item outline-none"
        >
          <div
            data-drop-target={dropKey === TOP || undefined}
            className={rowClass(TOP)}
            style={{ paddingLeft: '4px' }}
            {...dropProps(TOP)}
          >
            <span aria-hidden className="size-5 shrink-0" />
            <LibraryIcon aria-hidden className="size-4 shrink-0 opacity-70" />
            {rootLabel}
          </div>
        </li>
      )}
      {(children.get(null) ?? []).map((folder) => renderFolder(folder, 1))}
      {filtering && folders.length === 0 && (
        <li role="none" className="px-2 py-1 text-xs text-muted-foreground">
          No folder is named so.
        </li>
      )}
    </ul>
  )
}
