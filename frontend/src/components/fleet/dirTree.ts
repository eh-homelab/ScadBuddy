/**
 * #10866 — the New session dialog's folder tree: a machine's known folders (core's `machines[].dirs`)
 * as a tree of path segments. A chain of folders with one child each and no known folder among
 * them shows as one row ("/home/elan/repos"). Only a known folder can be picked: core takes no
 * other (`unknown-dir`).
 */

export interface DirNode {
  /** The full path of the row. */
  path: string
  /** The row's text: its segments under the parent row, joined by `/`. */
  label: string
  /** Whether the path is one of the machine's known folders, so it can be picked. */
  known: boolean
  children: DirNode[]
}

/**
 * Whether a folder is a git worktree by its path: a segment `worktrees` or `.worktrees` with a
 * folder under it, as Claude Code's `.claude/worktrees/<name>` and the `.worktrees/<name>` and
 * `worktrees/<name>` folders the worktree skills make.
 */
export function isWorktree(path: string): boolean {
  const parts = path.split('/').filter(Boolean)
  return parts.slice(0, -1).some((part) => part === 'worktrees' || part === '.worktrees')
}

interface Building {
  segment: string
  path: string
  known: boolean
  children: Map<string, Building>
}

/** The tree of `dirs`, each level sorted by name, chains folded into one row. */
export function dirTree(dirs: readonly string[]): DirNode[] {
  const root: Building = { segment: '', path: '', known: false, children: new Map() }
  for (const dir of dirs) {
    let at = root
    for (const segment of dir.split('/').filter(Boolean)) {
      let next = at.children.get(segment)
      if (!next) {
        next = { segment, path: `${at.path}/${segment}`, known: false, children: new Map() }
        at.children.set(segment, next)
      }
      at = next
    }
    if (at !== root) at.known = true
  }
  const fold = (node: Building, prefix: string): DirNode => {
    const label = prefix ? `${prefix}/${node.segment}` : node.segment
    if (!node.known && node.children.size === 1) return fold([...node.children.values()][0]!, label)
    return {
      path: node.path,
      label,
      known: node.known,
      children: [...node.children.values()].sort((a, b) => a.segment.localeCompare(b.segment)).map((child) => fold(child, '')),
    }
  }
  const top = [...root.children.values()].sort((a, b) => a.segment.localeCompare(b.segment)).map((child) => fold(child, ''))
  return top.map((node) => ({ ...node, label: `/${node.label}` }))
}

/** The paths of every row above `path` in `nodes`, so a picked folder shows with its rows open. */
export function ancestorsOf(nodes: readonly DirNode[], path: string): string[] {
  for (const node of nodes) {
    if (node.path === path) return []
    if (path.startsWith(`${node.path}/`)) return [node.path, ...ancestorsOf(node.children, path)]
  }
  return []
}
