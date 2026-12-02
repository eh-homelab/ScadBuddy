import { ImportedPrintHero } from './ImportedPrint'
import { renderThumbnail } from './jobs'
import { OperationHero } from './Operation'
import { operationThumbnail } from './operations'
import { printRunThumbnail } from './prints'
import { PrintRunHero } from './PrintRun'
import { RenderHero } from './Render'
import type { Renderer } from './types'

export type { Renderer, RendererProps } from './types'

/** Every kind's renderer; the first that matches a kind wins. */
const RENDERERS: Renderer[] = [
  { match: (kind) => kind === 'render' || kind === 'arrange', Hero: RenderHero, thumbnail: renderThumbnail },
  { match: (kind) => kind === 'print_run', Hero: PrintRunHero, thumbnail: printRunThumbnail },
  { match: (kind) => kind === 'print_auto_import', Hero: ImportedPrintHero },
  { match: (kind) => kind.startsWith('operation.'), Hero: OperationHero, thumbnail: operationThumbnail },
]

/** The renderer for `kind`, or null: such a row shows the generic view only. */
export function rendererFor(kind: string): Renderer | null {
  return RENDERERS.find((r) => r.match(kind)) ?? null
}
