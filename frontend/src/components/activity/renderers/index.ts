import { renderThumbnail } from './jobs'
import { RenderHero } from './Render'
import type { Renderer } from './types'

export type { Renderer, RendererProps } from './types'

/** Every kind's renderer; the first that matches a kind wins. */
const RENDERERS: Renderer[] = [
  { match: (kind) => kind === 'render' || kind === 'arrange', Hero: RenderHero, thumbnail: renderThumbnail },
]

/** The renderer for `kind`, or null: such a row shows the generic view only. */
export function rendererFor(kind: string): Renderer | null {
  return RENDERERS.find((r) => r.match(kind)) ?? null
}
