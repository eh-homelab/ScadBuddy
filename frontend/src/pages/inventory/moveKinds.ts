import { useMemo } from 'react'
import { useAsync } from '../../lib/useAsync'
import { inventoryApi, type Item, type StockMoveKind } from './api'

const NO_LABELS: ReadonlyMap<string, string> = new Map()

/**
 * #7925 — the kinds of move people record (not `system`, not archived), read once per page, and
 * each unit status's stored label by id (#11281).
 */
export function useMoveKinds() {
  const read = useAsync(() => inventoryApi.moveKinds(), [])
  const statuses = useMemo(() => (read.data ? new Map(read.data.statuses.map((one) => [one.id, one.label])) : NO_LABELS), [read.data])
  return { kinds: read.data?.kinds.filter((kind) => !kind.system && !kind.archived_at) ?? [], statuses }
}

/**
 * The kinds that apply here: their effect, what they track, and an item kind they name (with
 * its descendants, so the item's `kind_path` holds it), or every kind when they name none.
 */
export function kindsFor(kinds: StockMoveKind[], effect: 'in' | 'out', tracking: 'lot' | 'unit', item: Pick<Item, 'kind_path'>): StockMoveKind[] {
  return kinds.filter((kind) => kind.effect === effect && kind.tracking.includes(tracking) && (kind.kind_ids === null || kind.kind_ids.some((id) => item.kind_path.includes(id))))
}

/** An id from a label: lower case without accents, other characters as `_`, a letter first, as `KIND_ID` takes. */
export function idFrom(label: string): string {
  const id = label
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^[^a-z]+|_+$/g, '')
  return id.slice(0, 40).replace(/_+$/, '')
}
