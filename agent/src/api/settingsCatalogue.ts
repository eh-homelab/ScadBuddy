import type { Client } from 'openapi-fetch'
import type { BackendClient } from './backend.js'

// #6273: Bambu Studio's slicer settings catalogue. Go core serves it
// (`tools/go/core/internal/settingscatalogue`, area `settings-catalogue`), so `pnpm gen:api`,
// which exports Python's OpenAPI only, has no types for it. These types are written by hand from
// the route's JSON (tools/go/core/README.md, "Settings catalogue").

export type SettingScope = 'print' | 'object' | 'region' | 'filament' | 'machine'

/** One Bambu Studio option. `page`, `group`, `order` and `wiki` are its place in the process tab. */
export interface CatalogueSetting {
  key: string
  label: string
  tooltip: string
  type: string
  unit: string | null
  min: number | null
  max: number | null
  enum_values: string[]
  enum_labels: string[]
  mode: 'simple' | 'advanced' | 'develop'
  page: string | null
  group: string | null
  order: number | null
  wiki: string | null
  scope: SettingScope | null
}

export interface SettingsCatalogueAnswer {
  version: string
  source: string
  total: number
  items: CatalogueSetting[]
}

export interface SettingsCatalogueQuery {
  q?: string
  section?: string
  scope?: SettingScope | 'process'
  limit?: number
}

type Problem = { reason?: string; detail?: string; title?: string }

export interface SettingsCataloguePaths {
  '/api/v1/print/settings-catalogue': {
    get: {
      parameters: { query: SettingsCatalogueQuery; header?: never; path?: never; cookie?: never }
      requestBody?: never
      responses: {
        200: { headers: Record<string, unknown>; content: { 'application/json': SettingsCatalogueAnswer } }
        default: { headers: Record<string, unknown>; content: { 'application/problem+json': Problem } }
      }
    }
  }
}

/** The backend client typed for this route: the same client, as `librarySearchClient` is. */
export const settingsCatalogueClient = (backend: BackendClient): Client<SettingsCataloguePaths> =>
  backend as unknown as Client<SettingsCataloguePaths>
