import { HttpResponse, delay, http } from 'msw'
import type { MakerWorldImported, MakerWorldImportRequest, MakerWorldResolved, MakerWorldStatus } from '../../api/types'
import { addMockLibraryFile } from './library'

// #8585 — ScadBuddy's MakerWorld routes over Bambuddy's (backend/scadbuddy/api/makerworld.py).
// The mocked library is Bambuddy's (`library_backend` bambuddy in the mock settings), so a
// resolve answers `library: 'bambuddy'` and an import refuses `folder_id` as the route does.

const base = '/api/v1'

const READY: MakerWorldStatus = { has_cloud_token: true, can_download: true, sign_in_expired: false }

/** The mock's one design: two print profiles, the second a single-colour one. */
export const MOCK_DESIGN = {
  model_id: 1400373,
  design: { title: 'Cable clip set', designCreator: { name: 'Printworks' } },
  instances: [
    { id: 876010, profileId: 186541616, title: '0.2mm layer, 4 colours', materialCnt: 4, needAms: true, compatibility: { devProductName: 'H2C' } },
    { id: 876011, profileId: 186541617, title: 'Single colour', materialCnt: 1, needAms: false, compatibility: { devProductName: 'P1S' } },
  ],
}

let status: MakerWorldStatus | 'no_bambuddy' = READY
/** Profile id to the library file an earlier import made. */
const imported = new Map<number, { id: number; filename: string; folder_id: number | null }>()
let importDelayMs = 0

export function setMakerWorldStatus(next: MakerWorldStatus | 'no_bambuddy'): void {
  status = next
}

/** How long the import's answer takes, so a test sees the dialog while it downloads. */
export function setMakerWorldImportDelay(ms: number): void {
  importDelayMs = ms
}

export function reset(): void {
  status = READY
  imported.clear()
  importDelayMs = 0
}

function problem(statusCode: number, detail: string) {
  return HttpResponse.json({ title: detail, status: statusCode, detail }, { status: statusCode })
}

export const handlers = [
  http.get(`${base}/makerworld/status`, () => {
    if (status === 'no_bambuddy') return problem(409, 'Bambuddy is not configured: set its URL and API key in Settings.')
    return HttpResponse.json(status)
  }),

  http.post(`${base}/makerworld/resolve`, async ({ request }) => {
    const { url } = (await request.json()) as { url: string }
    const match = /^https:\/\/(?:www\.)?makerworld\.com\/(?:[a-z-]+\/)?models\/(\d+)(?:[^#]*)(?:#profileId-(\d+))?/.exec(url.trim())
    if (!match) return problem(422, 'Bambuddy does not take this link: paste a makerworld.com model link.')
    const linked = match[2] === undefined ? null : Number(match[2])
    // A link names an instance's `id`; the answer is its `profileId` (#9461).
    const instance = MOCK_DESIGN.instances.find((row) => row.id === linked || row.profileId === linked)
    const earlier = [...imported.values()].map((file) => file.id)
    return HttpResponse.json({
      model_id: Number(match[1]),
      profile_id: instance?.profileId ?? linked,
      design: MOCK_DESIGN.design,
      instances: MOCK_DESIGN.instances,
      already_imported_bambuddy_ids: earlier,
      already_imported_library_ids: earlier,
      library: 'bambuddy',
    } satisfies MakerWorldResolved)
  }),

  http.post(`${base}/makerworld/import`, async ({ request }) => {
    const body = (await request.json()) as MakerWorldImportRequest
    if (body.folder_id != null) return problem(422, 'folder_id names a folder of the native library; this library is Bambuddy\'s, so use bambuddy_folder_id.')
    if (importDelayMs > 0) await delay(importDelayMs)
    const profile = body.profile_id ?? MOCK_DESIGN.instances[0]!.profileId
    const earlier = imported.get(profile)
    const file =
      earlier ??
      (() => {
        const title = MOCK_DESIGN.instances.find((row) => row.profileId === profile)?.title ?? `Profile ${profile}`
        const added = addMockLibraryFile(`${MOCK_DESIGN.design.title} - ${title}.3mf`, body.bambuddy_folder_id ?? null)
        const made = { id: added.id, filename: added.filename, folder_id: added.folder_id ?? null }
        imported.set(profile, made)
        return made
      })()
    return HttpResponse.json({
      library: 'bambuddy',
      library_file_id: file.id,
      folder_id: file.folder_id,
      filename: file.filename,
      profile_id: profile,
      bambuddy_library_file_id: file.id,
      bambuddy_folder_id: file.folder_id,
      was_existing: earlier !== undefined,
      bambuddy_was_existing: earlier !== undefined,
      copied: false,
    } satisfies MakerWorldImported)
  }),
]
