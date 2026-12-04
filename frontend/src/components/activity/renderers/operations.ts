import { api } from '../../../api/client'
import type { Activity } from '../../../api/types'

/** The asset an operation's subject names. */
export type Subject =
  | { type: 'output'; id: string }
  | { type: 'library'; id: number }
  | { type: 'archive'; id: number }
  | { type: 'model'; slug: string }
  | { type: 'order_item'; id: string }

/** Operations whose bare subject is an output id; the others in `SLUG_OPERATIONS` name a model. */
const OUTPUT_OPERATIONS = /^(send|output_.+|preview_slice)$/
const SLUG_OPERATIONS = /^(model_.+|preset_.+|model_media_.+|output_create)$/

/**
 * What a row's subject names. The operation decides what a bare string is (an output id
 * or a model slug); a prefix (`output:`, `library:`, `library-`, `archive:`, `order_item:`)
 * names its own kind. Any other subject names none.
 */
export function subjectOfOperation(row: Activity): Subject | null {
  const subject = row.subject
  if (!subject) return null
  const name = row.kind.replace(/^operation\./, '')
  const prefixed = /^(output|library|archive|order_item):(.+)$/.exec(subject)
  if (prefixed) {
    const [, kind, id] = prefixed as unknown as [string, string, string]
    if (kind === 'output') return { type: 'output', id }
    if (kind === 'order_item') return { type: 'order_item', id }
    return /^\d+$/.test(id) ? { type: kind as 'library' | 'archive', id: Number(id) } : null
  }
  const dashed = /^library-(\d+)$/.exec(subject)
  if (dashed) return { type: 'library', id: Number(dashed[1]) }
  if (SLUG_OPERATIONS.test(name)) return /^[a-z0-9][a-z0-9_-]*$/i.test(subject) ? { type: 'model', slug: subject } : null
  if (OUTPUT_OPERATIONS.test(name)) return /^[0-9a-f]{32}$/.test(subject) ? { type: 'output', id: subject } : null
  return null
}

/** The order an operation acted on, and its line item, from the request's ids on the row. */
export interface OrderRef {
  orderId: string
  itemId: string | null
}

function refText(value: unknown): string | null {
  if (typeof value === 'string' && value) return value
  return typeof value === 'number' ? String(value) : null
}

/**
 * The order and line item the row's `detail.refs` names (#9488): the backend copies the
 * request's top-level `*_id` values there. A row with no `order_id` names none.
 */
export function orderOfOperation(row: Activity): OrderRef | null {
  const refs = row.detail.refs
  if (typeof refs !== 'object' || refs === null) return null
  const { order_id: order, item_id: item } = refs as Record<string, unknown>
  const orderId = refText(order)
  return orderId ? { orderId, itemId: refText(item) } : null
}

/**
 * An operation row's list picture: the asset's stored image, read with no fetch of its record.
 * A print archive has none here: its thumbnail route asks Bambuddy, so the list shows the
 * kind's icon and only the drawer (`ArchiveAsset`) reads the archive.
 */
export function operationThumbnail(row: Activity): string | null {
  const subject = subjectOfOperation(row)
  if (!subject) return null
  switch (subject.type) {
    case 'output':
      return api.outputThumbnailUrl(subject.id)
    case 'library':
      return api.libraryThumbnailUrl(subject.id)
    case 'model':
      return api.modelThumbnailUrl({ slug: subject.slug })
    default:
      return null
  }
}
