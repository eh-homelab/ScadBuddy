import { api } from '../../../api/client'
import type { Activity } from '../../../api/types'
import { sourceIdOf } from './useRowAsset'

/** The list's thumbnail edge: the route's smallest view, drawn at 32 px. */
const LIST_VIEW_SIZE = 64

/** A render or arrange row's job id. */
export function jobIdOf(row: Activity): string | null {
  return sourceIdOf(row, 'render')
}

/** A finished render's or arrange's view image, read with no fetch of the job. */
export function renderThumbnail(row: Activity): string | null {
  const id = jobIdOf(row)
  return id && row.status === 'succeeded' ? api.jobViewUrl(id, 'iso', LIST_VIEW_SIZE) : null
}
