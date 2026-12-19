import { ApiError, request } from './client'

/**
 * #6281 — Bambu Studio's slicer settings at the release the image pins, from Go core's
 * `GET /print/settings-catalogue` (`tools/go/core/internal/settingscatalogue`, area
 * `settings-catalogue`, #6273). `pnpm gen:api` exports Python's OpenAPI only, so these types
 * are written by hand from the route's JSON.
 */

/** `print`, `object` and `region` are process keys; `print` applies to the whole print only. */
export type SettingScope = 'print' | 'object' | 'region' | 'filament' | 'machine'

export interface CatalogueSetting {
  key: string
  label: string
  tooltip: string
  type: string
  /** Bambu Studio's `sidetext`. */
  unit: string | null
  min: number | null
  max: number | null
  enum_values: string[]
  enum_labels: string[]
  mode: 'simple' | 'advanced' | 'develop'
  /** The key's first place in Bambu Studio's process tab; null where that tab does not show it. */
  page: string | null
  group: string | null
  order: number | null
  /** The wiki path the tab passes with the key (`wikiUrl`). */
  wiki: string | null
  /** Null for a key no preset lists. */
  scope: SettingScope | null
}

interface CatalogueAnswer {
  version: string
  source: string
  total: number
  items: CatalogueSetting[]
}

/** The most settings one answer holds (`internal/settingscatalogue` `LimitMax`). */
export const CATALOGUE_LIMIT_MAX = 2000

export interface SettingsCatalogue {
  /** Bambu Studio's release. */
  version: string
  byKey: ReadonlyMap<string, CatalogueSetting>
}

let loading: Promise<SettingsCatalogue | null> | null = null

/**
 * Every setting of the catalogue, read once per page. Null when core does not serve the area
 * (a 404 with no reason). A failed read is read again on the next call.
 */
export function loadSettingsCatalogue(): Promise<SettingsCatalogue | null> {
  loading ??= readCatalogue().catch((cause: unknown) => {
    loading = null
    throw cause
  })
  return loading
}

async function readCatalogue(): Promise<SettingsCatalogue | null> {
  try {
    const answer = await request<CatalogueAnswer>(`/print/settings-catalogue?limit=${CATALOGUE_LIMIT_MAX}`)
    return { version: answer.version, byKey: new Map(answer.items.map((setting) => [setting.key, setting])) }
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 404 && cause.problem.reason === undefined) return null
    throw cause
  }
}

export function resetSettingsCatalogueForTests(): void {
  loading = null
}

/**
 * The English wiki page of a wiki path, as Bambu Studio's `OptionsGroup::get_url` builds it
 * ([v02.09.02.62](https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/slic3r/GUI/OptionsGroup.cpp#L1413-L1429)):
 * the anchor after `#` in lower case, with each space a hyphen.
 */
export function wikiUrl(path: string): string {
  const hash = path.indexOf('#')
  const page = hash === -1 ? path : path.slice(0, hash + 1) + path.slice(hash + 1).toLowerCase().replaceAll(' ', '-')
  return `https://wiki.bambulab.com/en/software/bambu-studio/${page}`
}
