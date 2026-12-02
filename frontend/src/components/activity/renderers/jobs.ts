import { api } from '../../../api/client'
import type { Activity } from '../../../api/types'
import { sourceIdOf } from './useRowAsset'

/** A render or arrange row's job id. */
export function jobIdOf(row: Activity): string | null {
  return sourceIdOf(row, 'render')
}

/**
 * The list's picture of a render or arrange row: its model's thumbnail, by the row's
 * subject (the job's slug). The model route serves a stored image with an `ETag`; the
 * job's own view (`/jobs/{id}/views/{view}.png`) is drawn at every request, so the list
 * never asks for it.
 */
export function renderThumbnail(row: Activity): string | null {
  return row.subject ? api.modelThumbnailUrl({ slug: row.subject }) : null
}
