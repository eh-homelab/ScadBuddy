import { z } from 'zod'
import { settingsCatalogueClient } from '../api/settingsCatalogue.js'
import { ok } from './call.js'
import { defineTool, json, ToolError } from './registry.js'

// #6273: Bambu Studio's slicer settings, read from its source at the pinned release. Go core serves
// the route (`tools/go/core/internal/settingscatalogue`); Python does not, so the types are
// hand-written (`api/settingsCatalogue.ts`) and the tool has `routes: []`.

// A `wiki` path joins Bambu Studio's wiki as OptionsGroup::get_url does:
// https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/slic3r/GUI/OptionsGroup.cpp#L1413-L1429

/** core `settingscatalogue.QueryMax`. */
const QUERY_MAX = 200
/** The most settings one call answers: each carries its tooltip. */
export const LIMIT_MAX = 100

export const slicerSettingsTools = [
  defineTool({
    name: 'search_slicer_settings',
    label: 'Search the slicer settings',
    description:
      "Bambu Studio's slicer settings, from its source at the release ScadBuddy's slicer runs: each key's label, " +
      'tooltip, type, `unit`, `min`/`max`, `enum_values` with `enum_labels`, `mode` (`simple`, `advanced`, ' +
      "`develop`: Bambu Studio's Develop mode), its place in the process tab (`page`, `group`, `order`), `wiki` (a " +
      'path of https://wiki.bambulab.com/en/software/bambu-studio/) and `scope`: `print` (the whole plate), `object` ' +
      'or `region` (settable per object, and per part for `region`), `filament` or `machine`. `query` matches the key, ' +
      'label, page, group and tooltip (every word must match; an exact key comes first); `section` is a page or group ' +
      'name; `scope` filters, with `process` for print, object and region together. These keys are what ' +
      "print_output's `process_overrides` takes; a key not listed still goes to the slicer, which judges it. " +
      '`total` counts every match; at most `limit` are answered. Values in effect: get_process_values.',
    input: z.object({
      query: z.string().max(QUERY_MAX).optional().describe('Words of a key, label, section or tooltip; omit for every setting'),
      section: z.string().max(QUERY_MAX).optional().describe("A page or group of the process tab, such as 'Prime tower'"),
      scope: z.enum(['print', 'object', 'region', 'filament', 'machine', 'process']).optional(),
      limit: z.number().int().min(1).max(LIMIT_MAX).optional().describe(`At most this many settings (20 by default, at most ${LIMIT_MAX})`),
    }),
    risk: 'read',
    source: "Bambu Studio's option definitions, from its source at the pinned release",
    routes: [],
    handler: async ({ query, section, scope, limit }, { backend }) => {
      const answer = settingsCatalogueClient(backend).GET('/api/v1/print/settings-catalogue', {
        params: { query: { q: query, section, scope, limit: limit ?? 20 } },
      })
      const { response, error } = await answer
      const reason = typeof error === 'object' && error !== null ? (error as { reason?: unknown }).reason : undefined
      if (response.status === 404 && reason === undefined) {
        throw new ToolError(
          'search the slicer settings failed (HTTP 404): this server does not serve the settings catalogue (core area settings-catalogue)',
          404,
        )
      }
      return json(await ok(answer, 'search the slicer settings'))
    },
  }),
]
