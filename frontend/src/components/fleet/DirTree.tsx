import { useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ChevronRightIcon, FolderIcon, FolderOpenIcon } from 'lucide-react'
import { ancestorsOf, type DirNode } from './dirTree'
import { cn } from '@/lib/utils'

interface Row {
  node: DirNode
  level: number
  parent: string | null
}

function visibleRows(nodes: readonly DirNode[], open: ReadonlySet<string>, level = 1, parent: string | null = null): Row[] {
  return nodes.flatMap((node) => [
    { node, level, parent },
    ...(node.children.length > 0 && open.has(node.path) ? visibleRows(node.children, open, level + 1, node.path) : []),
  ])
}

function allPaths(nodes: readonly DirNode[]): string[] {
  return nodes.flatMap((node) => [node.path, ...allPaths(node.children)])
}

/**
 * #10866 — the folder tree of the New session dialog (WAI-ARIA tree: the arrows move and open,
 * Home and End jump, Enter or Space picks). Every row starts open. Only a known folder is picked;
 * a click on any other row opens or closes it.
 */
export function DirTree({ nodes, value, onChange, label }: { nodes: readonly DirNode[]; value: string; onChange: (path: string) => void; label: string }) {
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set())
  const open = useMemo(() => {
    const shown = new Set(allPaths(nodes).filter((path) => !closed.has(path)))
    for (const path of ancestorsOf(nodes, value)) shown.add(path)
    return shown
  }, [nodes, closed, value])
  const rows = useMemo(() => visibleRows(nodes, open), [nodes, open])
  const [focused, setFocused] = useState<string>()
  const refs = useRef(new Map<string, HTMLLIElement>())

  const current = rows.some((row) => row.node.path === focused) ? focused : rows.some((row) => row.node.path === value) ? value : rows[0]?.node.path

  const focus = (path: string | undefined) => {
    if (path === undefined) return
    setFocused(path)
    refs.current.get(path)?.focus()
  }
  const setOpen = (path: string, next: boolean) =>
    setClosed((was) => {
      const now = new Set(was)
      if (next) now.delete(path)
      else now.add(path)
      return now
    })

  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const row = rows[index]!
    const hasChildren = row.node.children.length > 0
    switch (event.key) {
      case 'ArrowDown':
        focus(rows[index + 1]?.node.path)
        break
      case 'ArrowUp':
        focus(rows[index - 1]?.node.path)
        break
      case 'Home':
        focus(rows[0]?.node.path)
        break
      case 'End':
        focus(rows.at(-1)?.node.path)
        break
      case 'ArrowRight':
        if (hasChildren && !open.has(row.node.path)) setOpen(row.node.path, true)
        else if (hasChildren) focus(rows[index + 1]?.node.path)
        break
      case 'ArrowLeft':
        if (hasChildren && open.has(row.node.path)) setOpen(row.node.path, false)
        else if (row.parent) focus(row.parent)
        break
      case 'Enter':
      case ' ':
        if (row.node.known) onChange(row.node.path)
        else if (hasChildren) setOpen(row.node.path, !open.has(row.node.path))
        break
      default:
        return
    }
    event.preventDefault()
  }

  return (
    <ul role="tree" aria-label={label} className="max-h-72 overflow-y-auto rounded-md border border-line py-1">
      {rows.map((row, index) => {
        const { node } = row
        const hasChildren = node.children.length > 0
        const isOpen = hasChildren && open.has(node.path)
        const picked = node.known && node.path === value
        const Icon = isOpen ? FolderOpenIcon : FolderIcon
        return (
          <li
            key={node.path}
            ref={(element) => {
              if (element) refs.current.set(node.path, element)
              else refs.current.delete(node.path)
            }}
            role="treeitem"
            aria-level={row.level}
            aria-expanded={hasChildren ? isOpen : undefined}
            aria-selected={node.known ? picked : undefined}
            aria-disabled={node.known ? undefined : true}
            aria-label={node.label}
            title={node.path}
            tabIndex={node.path === current ? 0 : -1}
            onFocus={() => setFocused(node.path)}
            onKeyDown={(event) => onKeyDown(event, index)}
            onClick={() => {
              setFocused(node.path)
              if (node.known) onChange(node.path)
              else if (hasChildren) setOpen(node.path, !isOpen)
            }}
            style={{ paddingLeft: `${0.5 + (row.level - 1) * 1.125}rem` }}
            className={cn(
              'flex cursor-pointer items-center gap-1.5 py-1.5 pr-3 font-mono text-[0.8125rem] outline-none focus-visible:ring-2 focus-visible:ring-ring',
              picked ? 'bg-accent font-medium text-accent-foreground' : node.known ? 'hover:bg-muted' : 'text-muted-foreground',
            )}
          >
            <span
              aria-hidden="true"
              className={cn('grid size-4 shrink-0 place-items-center', !hasChildren && 'invisible')}
              onClick={(event) => {
                if (!hasChildren) return
                event.stopPropagation()
                setFocused(node.path)
                setOpen(node.path, !isOpen)
              }}
            >
              <ChevronRightIcon className={cn('size-3.5 transition-transform', isOpen && 'rotate-90')} />
            </span>
            <Icon aria-hidden="true" className={cn('size-3.5 shrink-0', !node.known && 'opacity-70')} />
            <span className="break-all">{node.label}</span>
          </li>
        )
      })}
    </ul>
  )
}
