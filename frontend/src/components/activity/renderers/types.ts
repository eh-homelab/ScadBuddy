import type { ComponentType } from 'react'
import type { Activity, ActivityDetail } from '../../../api/types'

export type RendererProps = { row: Activity; detail: ActivityDetail; advanced: boolean }

/** How the Activity page shows one kind: its hero above the generic view, and its list thumbnail. */
export type Renderer = {
  match(kind: string): boolean
  Hero: ComponentType<RendererProps>
  thumbnail?(row: Activity): string | null
}
