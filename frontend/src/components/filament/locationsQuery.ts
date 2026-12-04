/**
 * #9828 — the Locations tab's filters, kept in the URL as the Spools tab's are
 * (`?q=&kind=&inside=&printer=&status=`), and the tree they leave.
 */
import type { LocationNode } from '../../api/filament'
import { MAX_LABELS } from './labelSheet'

export type LocationsStatus = 'active' | 'archived' | 'all'

export interface LocationsQuery {
  /** Free text: every word must match the name, the code (`L-12`, whole) or the label. */
  q?: string
  /** A kind's id. */
  kind?: string
  /** A place's id: the places at any depth below it match. */
  inside?: string
  /** `true` shows only a printer's places, `false` hides them. */
  printer?: boolean
  status: LocationsStatus
}

/** A place's code, as its label prints it. */
export const placeCode = (node: Pick<LocationNode, 'number'>) => `L-${node.number}`

export function readLocationsQuery(params: URLSearchParams): LocationsQuery {
  const status = params.get('status')
  const printer = params.get('printer')
  const q: LocationsQuery = {
    // `archived=true` reads as `all`: archived places beside the others.
    status: status === 'archived' || status === 'all' ? status : params.get('archived') === 'true' ? 'all' : 'active',
  }
  for (const key of ['q', 'kind', 'inside'] as const) {
    const value = params.get(key)?.trim()
    if (value) q[key] = value
  }
  if (printer === 'true' || printer === 'false') q.printer = printer === 'true'
  return q
}

export function writeLocationsQuery(q: LocationsQuery): URLSearchParams {
  const params = new URLSearchParams()
  if (q.q) params.set('q', q.q)
  if (q.kind) params.set('kind', q.kind)
  if (q.inside) params.set('inside', q.inside)
  if (q.printer !== undefined) params.set('printer', String(q.printer))
  if (q.status !== 'active') params.set('status', q.status)
  return params
}

export interface FilteredPlaces {
  /** The places that match, with the parents that lead to them; a parent kept only for its path is not in `matches`. */
  tree: LocationNode[]
  matches: ReadonlySet<string>
  /** The matching places' ids in the order the tree draws them. */
  shown: string[]
}

function matchesText(node: LocationNode, words: string[]): boolean {
  const name = node.name.toLowerCase()
  const label = node.identifier?.toLowerCase() ?? ''
  const code = placeCode(node).toLowerCase()
  return words.every((word) => word === code || name.includes(word) || label.includes(word))
}

/** The tree the filters leave: each match, and each parent of a match so its path still shows. */
export function filterPlaces(nodes: LocationNode[], q: LocationsQuery): FilteredPlaces {
  const words = (q.q ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const matches = new Set<string>()
  const shown: string[] = []
  const walk = (list: LocationNode[], above: readonly string[]): LocationNode[] =>
    list.flatMap((node) => {
      const archived = node.archived_at != null
      const match =
        (q.status === 'all' || (q.status === 'archived') === archived) &&
        (q.printer === undefined || (node.printer_id != null) === q.printer) &&
        (!q.kind || node.kind_id === q.kind) &&
        (!q.inside || above.includes(q.inside)) &&
        matchesText(node, words)
      if (match) {
        matches.add(node.id)
        shown.push(node.id)
      }
      const children = walk(node.children ?? [], [...above, node.id])
      return match || children.length > 0 ? [{ ...node, children }] : []
    })
  return { tree: walk(nodes, []), matches, shown }
}

/** Every place's id in the order the whole tree draws them. */
export function treeOrder(nodes: LocationNode[]): string[] {
  return nodes.flatMap((node) => [node.id, ...treeOrder(node.children ?? [])])
}

/**
 * The picked places' ids for the Labels page: in the tree's order, then any picked place the
 * list does not hold (an archived one while archived places are hidden). The Labels page draws
 * at most `MAX_LABELS`, so only the first that many go; `left` counts the rest.
 */
export function labelIds(selected: Iterable<string>, order: readonly string[]): { ids: string[]; left: number } {
  const picked = new Set(selected)
  const known = order.filter((id) => picked.has(id))
  const inTree = new Set(known)
  const rest = [...picked].filter((id) => !inTree.has(id))
  const all = [...known, ...rest]
  return { ids: all.slice(0, MAX_LABELS), left: Math.max(0, all.length - MAX_LABELS) }
}

/** Every place with its path from the top ("Workshop / Shelf A"), in the tree's order. */
export function placePaths(nodes: LocationNode[], trail: readonly string[] = []): { node: LocationNode; path: string }[] {
  return nodes.flatMap((node) => {
    const path = [...trail, node.name]
    return [{ node, path: path.join(' / ') }, ...placePaths(node.children ?? [], path)]
  })
}
