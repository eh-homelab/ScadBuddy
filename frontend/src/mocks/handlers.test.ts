import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api } from '../api/client'
import type { ModelPatch, ModelSummary, PrintRunRequest, Settings } from '../api/types'
import { DEFAULT_NOZZLES } from '../lib/printChoices'
import { MAX_TAG_FILTER_CHARS, MAX_TAG_FILTERS, MAX_TAGS } from '../lib/catalogueQuery'
import { verifiedFixDiagnostic } from './analyzers'
import { setMockAnalyzerDiagnostics } from './features/analyzers'
import { COPY, UPSTREAM, duplicateWithUpdate, ours, theirs } from '../test/upstream'
import {
  BUILTIN_PREVIEW_ID,
  BUILTIN_SLUG,
  GALLERY_SLUG,
  MAZE_SLUG,
  MEDIA_MP4_BASE64,
  keychainSource,
  outputs,
  versionIds,
} from './fixtures'
import {
  MAX_PRESET_DESCRIPTION,
  MAX_PRESET_ID,
  MAX_PRESET_TAG,
  MAX_PRESET_TAGS,
  MAX_PRESET_NAME,
  MAX_PRESETS,
  MOCK_FILAMENT_PRINT_WIDE,
  MOCK_FILAMENT_PROCESS_VALUES,
  resetMockState,
  setMockMedia,
  setMockPlateSlots,
  setMockPresets,
  setMockUploadLimit,
} from './handlers'
import { UI_MODULES } from './templateUi'

/**
 * The mock's multipart `POST /models` has to resolve a model's name, description
 * and tags exactly as the backend's `create_model` does (#179), or the UI's tests
 * and the mocked e2e run pass against behaviour the real server does not have.
 *
 * The body is written by hand: jsdom's `File` and Node's fetch cannot agree on a
 * `FormData` body (see CataloguePage.test), but a multipart string is just text.
 *
 * Parsing it back has the same disagreement, the other way round. Node 24's undici
 * builds each file part with whatever `File` is global -- jsdom's, in this
 * environment -- and then asserts it is an instance of the `File` it captured when
 * it loaded, which is Node's own. Every request with a file part then dies in the
 * parser and the handler answers 500 (Node 22's undici does not check). So for
 * these requests the global `File` is Node's, which is what the browser worker and
 * the real server see anyway.
 */
const BOUNDARY = 'scadbuddy-test-boundary'

interface Part {
  name: string
  /** Bytes for a part that must not be re-encoded as UTF-8, such as a PNG. */
  value: string | Uint8Array
  filename?: string
}

function multipart(parts: Part[]): Uint8Array<ArrayBuffer> {
  const encoder = new TextEncoder()
  const chunks = parts.flatMap(({ name, value, filename }) => [
    encoder.encode(
      [
        `--${BOUNDARY}`,
        `Content-Disposition: form-data; name="${name}"${filename ? `; filename="${filename}"` : ''}`,
        ...(filename ? ['Content-Type: application/octet-stream'] : []),
        '',
        '',
      ].join('\r\n'),
    ),
    typeof value === 'string' ? encoder.encode(value) : value,
    encoder.encode('\r\n'),
  ])
  chunks.push(encoder.encode(`--${BOUNDARY}--\r\n`))
  const body = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0))
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.length
  }
  return body
}

/** Node's own `File` as the global for a block's requests with a file part (see above). */
function withNodeFile(): void {
  // Imported by a computed name because the app's tsconfig (which covers these
  // tests) deliberately carries no Node types.
  let NodeFile: typeof File
  beforeAll(async () => {
    const builtin = 'node:buffer'
    ;({ File: NodeFile } = (await import(/* @vite-ignore */ builtin)) as { File: typeof File })
  })
  beforeEach(() => {
    vi.stubGlobal('File', NodeFile)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/** A body that passes `_require_png`: the PNG signature, padded to `size` bytes. */
function png(size = 16): Uint8Array {
  const bytes = new Uint8Array(size)
  bytes.set(PNG_MAGIC)
  return bytes
}

const TOO_LARGE =
  'the thumbnail is too large: 10485761 bytes, and a thumbnail is at most 10485760 bytes (10 MiB)'

async function upload(
  fields: Record<string, string> = {},
  meta?: Record<string, unknown>,
): Promise<{ status: number; body: ModelSummary & { detail?: string } }> {
  const parts: Part[] = [{ name: 'file', value: 'cube(10);\n', filename: 'widget.scad' }]
  if (meta) parts.push({ name: 'meta', value: JSON.stringify(meta), filename: 'model.json' })
  for (const [name, value] of Object.entries(fields)) parts.push({ name, value })
  const response = await fetch('/api/v1/models', {
    method: 'POST',
    headers: { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}` },
    body: multipart(parts),
  })
  return { status: response.status, body: (await response.json()) as ModelSummary & { detail?: string } }
}

describe('mock POST /models (multipart), as the backend resolves details', () => {
  withNodeFile()

  it('names a model after its slug when nothing else names it', async () => {
    const { status, body } = await upload()
    expect(status).toBe(201)
    expect(body).toMatchObject({ slug: 'widget', name: 'widget', description: '', tags: [] })
  })

  it.each(['', '   ', '\t\n'])('treats a blank model.json name %j as absent', async (blank) => {
    const { body } = await upload({}, { name: blank })
    expect(body.name).toBe('widget')
  })

  it('treats null model.json fields as absent, as the backend does', async () => {
    const { body } = await upload({}, { name: null, description: null, tags: null })
    expect(body).toMatchObject({ name: 'widget', description: '', tags: [] })
  })

  it('takes the model.json name, stripped', async () => {
    const { body } = await upload({}, { name: '  Widget Deluxe  ' })
    expect(body.name).toBe('Widget Deluxe')
  })

  it('lets a form-field name win over the model.json name, stripped', async () => {
    const { body } = await upload({ name: '  From Form  ' }, { name: 'From JSON' })
    expect(body.name).toBe('From Form')
  })

  it('falls through a blank form-field name to the model.json name', async () => {
    const { body } = await upload({ name: '   ' }, { name: 'From JSON' })
    expect(body.name).toBe('From JSON')
  })

  it('lets form description and tags win over the model.json ones', async () => {
    const { body } = await upload(
      { description: 'From form', tags: 'a, b ,, c' },
      { description: 'From JSON', tags: ['json'] },
    )
    expect(body.description).toBe('From form')
    expect(body.tags).toEqual(['a', 'b', 'c'])
  })

  it('reads tags given as a JSON array', async () => {
    const { body } = await upload({ tags: '["x", "y"]' }, { tags: ['json'] })
    expect(body.tags).toEqual(['x', 'y'])
  })

  it('treats an empty description or tags field as absent, as FastAPI does', async () => {
    const { body } = await upload(
      { description: '', tags: '' },
      { description: 'From JSON', tags: ['json'] },
    )
    expect(body.description).toBe('From JSON')
    expect(body.tags).toEqual(['json'])
  })

  it('treats a whitespace-only description or tags field as absent too', async () => {
    const { body } = await upload(
      { description: '  ', tags: ' \t ' },
      { description: 'From JSON', tags: ['json'] },
    )
    expect(body.description).toBe('From JSON')
    expect(body.tags).toEqual(['json'])
  })

  it('keeps a non-blank form description exactly as given', async () => {
    const { body } = await upload({ description: '  From form  ' }, { description: 'From JSON' })
    expect(body.description).toBe('  From form  ')
  })

  it('lets an explicit empty tag list clear the model.json tags', async () => {
    const { body } = await upload({ tags: '[]' }, { tags: ['json'] })
    expect(body.tags).toEqual([])
  })

  it('gives the defaults for blank fields without a model.json', async () => {
    const { body } = await upload({ description: '   ', tags: '   ' })
    expect(body).toMatchObject({ description: '', tags: [] })
  })

  it.each([
    ['{not json', 'the model.json is not valid JSON'],
    ['[1, 2]', 'the model.json is not an object'],
    ['null', 'the model.json is not an object'],
  ])('refuses a model.json of %s as the backend does', async (meta, detail) => {
    const parts: Part[] = [
      { name: 'file', value: 'cube(10);\n', filename: 'widget.scad' },
      { name: 'meta', value: meta, filename: 'model.json' },
    ]
    const response = await fetch('/api/v1/models', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}` },
      body: multipart(parts),
    })
    expect(response.status).toBe(422)
    expect(((await response.json()) as { detail: string }).detail).toBe(detail)
  })

  it('refuses tags that start as a JSON array but are not valid JSON', async () => {
    const { status, body } = await upload({ tags: '[not json' })
    expect(status).toBe(422)
    expect(body.detail).toBe('tags is not valid JSON')
  })

  async function uploadSource(source: string) {
    const response = await fetch('/api/v1/models', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}` },
      body: multipart([{ name: 'file', value: source, filename: 'widget.scad' }]),
    })
    return { status: response.status, body: (await response.json()) as ModelSummary & { detail?: string } }
  }

  it('takes an uploaded source of exactly MAX_SOURCE_CHARS characters', async () => {
    const { status } = await uploadSource('\u{1F600}'.repeat(1_000_000))
    expect(status).toBe(201)
  })

  it('refuses an uploaded source one character over the cap, and creates nothing', async () => {
    const { status, body } = await uploadSource('x'.repeat(1_000_001))
    expect(status).toBe(422)
    expect(body.detail).toBe(
      'the source is too large: 1000001 characters, and this route reads at most 1000000',
    )
    expect((await api.listModels()).some((model) => model.slug === 'widget')).toBe(false)
  })

  /** A readable model.json of exactly `size` bytes; JSON allows trailing spaces. */
  function metaOf(size: number): string {
    const body = JSON.stringify({ name: 'Widget' })
    return body + ' '.repeat(size - body.length)
  }

  async function uploadMeta(meta: string) {
    const response = await fetch('/api/v1/models', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}` },
      body: multipart([
        { name: 'file', value: 'cube(10);\n', filename: 'widget.scad' },
        { name: 'meta', value: meta, filename: 'model.json' },
      ]),
    })
    return { status: response.status, body: (await response.json()) as ModelSummary & { detail?: string } }
  }

  it('takes a model.json of exactly MAX_META_BYTES', async () => {
    const { status, body } = await uploadMeta(metaOf(64 * 1024))
    expect(status).toBe(201)
    expect(body.name).toBe('Widget')
  })

  it('refuses a model.json one byte over the cap, as _read_meta_part does, and creates nothing', async () => {
    const { status, body } = await uploadMeta(metaOf(64 * 1024 + 1))
    expect(status).toBe(422)
    expect(body.detail).toBe(
      'the model.json is too large: 65537 bytes, and a model.json is at most 65536 bytes (64 KiB)',
    )
    expect((await api.listModels()).some((model) => model.slug === 'widget')).toBe(false)
  })

  async function uploadThumbnail(thumbnail: Uint8Array) {
    const response = await fetch('/api/v1/models', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}` },
      body: multipart([
        { name: 'file', value: 'cube(10);\n', filename: 'widget.scad' },
        { name: 'thumbnail', value: thumbnail, filename: 'thumbnail.png' },
      ]),
    })
    return { status: response.status, body: (await response.json()) as ModelSummary & { detail?: string } }
  }

  it('takes a thumbnail that is a PNG by its bytes', async () => {
    const { status, body } = await uploadThumbnail(png())
    expect(status).toBe(201)
    expect(body).toMatchObject({ has_thumbnail: true, thumbnail_source: 'model' })
  })

  it.each([
    ['is not a PNG by its bytes', new TextEncoder().encode('GIF89a'), 'the thumbnail is not a PNG'],
    ['is over the limit', png(10 * 1024 * 1024 + 1), TOO_LARGE],
  ])('refuses a thumbnail that %s, as _require_png does, and creates nothing', async (_, bytes, detail) => {
    const { status, body } = await uploadThumbnail(bytes)
    expect(status).toBe(422)
    expect(body.detail).toBe(detail)
    expect((await api.listModels()).some((model) => model.slug === 'widget')).toBe(false)
  })
})

describe('mock PUT /models/:slug/thumbnail, as _require_png holds it', () => {
  withNodeFile()

  async function put(bytes: Uint8Array) {
    const response = await fetch('/api/v1/models/name-keychain/thumbnail', {
      method: 'PUT',
      headers: { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}` },
      body: multipart([{ name: 'file', value: bytes, filename: 'cover.png' }]),
    })
    return { status: response.status, body: (await response.json()) as ModelSummary & { detail?: string } }
  }

  it('sets a PNG within the limit', async () => {
    const { status, body } = await put(png())
    expect(status).toBe(200)
    expect(body).toMatchObject({
      has_thumbnail: true,
      thumbnail_source: 'model',
      thumbnail_preview_id: null,
    })
  })

  it.each([
    ['is not a PNG by its bytes', new TextEncoder().encode('GIF89a'), 'the thumbnail is not a PNG'],
    ['is over the limit', png(10 * 1024 * 1024 + 1), TOO_LARGE],
  ])('refuses one that %s with the backend\'s 422, and changes nothing', async (_, bytes, detail) => {
    const before = await api.getModel('name-keychain')
    const { status, body } = await put(bytes)
    expect(status).toBe(422)
    expect(body.detail).toBe(detail)
    expect(await api.getModel('name-keychain')).toEqual(before)
  })
})

const refusal = `'${BUILTIN_SLUG}' is a built-in template and is read-only`

describe('mock API: a built-in template (#192)', () => {
  it.each([
    ['delete', () => api.deleteModel(BUILTIN_SLUG)],
    ['replace the source of', () => api.replaceSource(BUILTIN_SLUG, 'cube(1);\n')],
    ['restore a revision of', () => api.restoreVersion(BUILTIN_SLUG, versionIds.builtinFirst)],
  ])('refuses to %s one with the 403 require_mine answers', async (_, write) => {
    const error: unknown = await write().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 403, detail: refusal })
  })

  it('refuses a metadata edit the same way', async () => {
    const response = await fetch(`/api/v1/models/${encodeURIComponent(BUILTIN_SLUG)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Mine now' }),
    })
    expect(response.status).toBe(403)
    expect(response.headers.get('Content-Type')).toBe('application/problem+json')
    expect(await response.json()).toMatchObject({ status: 403, detail: refusal })
  })

  // #179's details writes, refused the same way, before anything is read or written.
  it.each([
    ['remove the thumbnail of', () => api.removeThumbnail(BUILTIN_SLUG)],
    ['set the README of', () => api.setReadme(BUILTIN_SLUG, '# Mine now\n')],
    ['remove the README of', () => api.removeReadme(BUILTIN_SLUG)],
  ])('refuses to %s one with the same 403', async (_, write) => {
    const error: unknown = await write().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 403, detail: refusal })
  })

  it('refuses a new thumbnail the same way', async () => {
    // A bare body: the refusal comes before the upload is read.
    const response = await fetch(`/api/v1/models/${encodeURIComponent(BUILTIN_SLUG)}/thumbnail`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: 'png',
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ status: 403, detail: refusal })
  })

  it('gives a new model with no thumbnail its preview on a later read, as the backend does', async () => {
    const created = await api.createModelFromSource({
      name: 'Fresh Widget',
      source: 'cube(1);\n',
      description: '',
      force: false,
    })
    // The render runs in the background: the create answers before it.
    expect(created).toMatchObject({ has_thumbnail: false })
    expect(created.thumbnail_source ?? null).toBeNull()

    const read = await api.getModel(created.slug)
    expect(read).toMatchObject({ has_thumbnail: true, thumbnail_source: 'preview' })
    expect(read.thumbnail_preview_id).toMatch(/^[0-9a-f]{16}$/)
    const listed = (await api.listModels()).find((model) => model.slug === created.slug)
    expect(listed?.thumbnail_preview_id).toBe(read.thumbnail_preview_id)

    // Each model's render is its own.
    const other = await api.createModelFromSource({
      name: 'Other Widget',
      source: 'cube(2);\n',
      description: '',
      force: false,
    })
    expect((await api.getModel(other.slug)).thumbnail_preview_id).not.toBe(read.thumbnail_preview_id)
  })

  it('lists its default-render preview, having no thumbnail of its own', async () => {
    const builtin = await api.getModel(BUILTIN_SLUG)
    expect(builtin).toMatchObject({
      has_thumbnail: true,
      thumbnail_source: 'preview',
      thumbnail_output_id: null,
      thumbnail_preview_id: BUILTIN_PREVIEW_ID,
    })
    expect(api.modelThumbnailUrl(builtin)).toContain(BUILTIN_PREVIEW_ID)
  })

  it('does not hand its preview to a duplicate, which is rendered afresh', async () => {
    const copy = await api.duplicateModel(BUILTIN_SLUG, 'My Keychain')
    expect(copy).toMatchObject({
      has_thumbnail: false,
      thumbnail_source: null,
      thumbnail_preview_id: null,
    })
  })

  it('still serves every read', async () => {
    expect((await api.getModel(BUILTIN_SLUG)).origin).toBe('builtin')
    expect(await api.listVersions(BUILTIN_SLUG)).toHaveLength(2)
    expect((await api.getSchema(BUILTIN_SLUG)).title).toBe('Keychain Template')
    expect(await api.getSource(BUILTIN_SLUG)).toContain('/* [Text] */')
  })
})

describe('mock API: duplicate (#156)', () => {
  it('answers 201 with a template of mine recording its upstream', async () => {
    const response = await fetch(`/api/v1/models/${encodeURIComponent(BUILTIN_SLUG)}/duplicate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'My Keychain' }),
    })
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({
      slug: 'my-keychain',
      name: 'My Keychain',
      origin: 'mine',
      upstream: { id: BUILTIN_SLUG, path: '_builtin/keychain-template', base: versionIds.synced },
    })
    expect(await api.getSource('my-keychain')).toContain('/* [Text] */')
    expect((await api.listVersions('my-keychain'))[0]?.message).toBe(
      `Duplicate ${BUILTIN_SLUG} as my-keychain`,
    )
  })

  it('answers a re-send with the same Idempotency-Key as it answered the first', async () => {
    const send = () =>
      fetch(`/api/v1/models/${BUILTIN_SLUG}/duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'one-press' },
        body: JSON.stringify({ name: 'Twice Sent' }),
      })
    expect((await send()).status).toBe(201)
    const again = await send()
    expect(again.status).toBe(201)
    expect(await again.json()).toMatchObject({ slug: 'twice-sent' })
    expect((await api.listModels()).filter((model) => model.slug === 'twice-sent')).toHaveLength(1)
  })

  it('refuses a slug that is taken with a 409', async () => {
    const error: unknown = await api
      .duplicateModel(BUILTIN_SLUG, 'Name Keychain')
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      status: 409,
      detail: "a model named 'name-keychain' already exists",
    })
  })

  it('answers 404 for a template that is not there', async () => {
    const error: unknown = await api
      .duplicateModel('gone', 'Copy')
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({ status: 404 })
  })
})

describe('mock API: a duplicate takes its upstream\'s thumbnail and README (#179)', () => {
  it('copies them as its own, but not the plate fallback, which is derived', async () => {
    const copy = await fetch('/api/v1/models/name-keychain/duplicate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Keychain copy' }),
    }).then((response) => response.json() as Promise<ModelSummary>)

    expect(copy).toMatchObject({
      origin: 'mine',
      has_thumbnail: true,
      thumbnail_source: 'model',
      thumbnail_output_id: null,
      has_readme: true,
    })
    expect(await api.getReadme(copy.slug)).toBe(await api.getReadme('name-keychain'))
  })
})

describe('mock API: upstream updates (#157)', () => {
  it('reports a duplicate current, then an update once its upstream moves', async () => {
    await api.duplicateModel(UPSTREAM, 'Keychain for Nova')
    expect((await api.getUpstream(COPY)).state).toBe('current')
    expect((await api.getModel(COPY)).upstream_state).toBe('current')

    await api.replaceSource(UPSTREAM, theirs)
    expect(await api.getUpstream(COPY)).toMatchObject({
      state: 'update',
      revision: (await api.listVersions(UPSTREAM))[0]?.commit,
      preview: { ours: keychainSource, base: keychainSource, theirs, merged: theirs, clean: true },
    })
    expect((await api.listModels()).find((m) => m.slug === COPY)?.upstream_state).toBe('update')
  })

  it('serves upstream_state on a metadata edit, as on every other write', async () => {
    await duplicateWithUpdate()
    expect((await api.updateModel(COPY, { description: 'Mine' })).upstream_state).toBe('update')
  })

  it('answers 404 for a template that is not a duplicate', async () => {
    const error: unknown = await api.getUpstream(UPSTREAM).catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      status: 404,
      detail: `'${UPSTREAM}' is not a duplicate, so it has no upstream`,
    })
  })

  it('answers a conflicted merge with 409, the marked-up source and merge_base', async () => {
    await duplicateWithUpdate({ conflict: true })
    const revision = (await api.listVersions(UPSTREAM))[0]?.commit
    const error: unknown = await api.mergeUpstream(COPY).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ApiError)
    const { problem } = error as ApiError
    expect(problem).toMatchObject({ status: 409, merge_base: revision, conflicts: 1 })
    expect(problem['merged']).toContain('<<<<<<< ')
    expect(await api.getSource(COPY)).toBe(ours)
  })

  it('refuses a resolution that still has markers, or names no upstream revision', async () => {
    await duplicateWithUpdate({ conflict: true })
    const revision = (await api.listVersions(UPSTREAM))[0]?.commit ?? ''
    const marked: unknown = await api
      .resolveUpstreamMerge(COPY, '<<<<<<< ours\ncube(1);\n', revision)
      .catch((caught: unknown) => caught)
    expect(marked).toMatchObject({ status: 422 })
    const stranger: unknown = await api
      .resolveUpstreamMerge(COPY, 'cube(1);\n', versionIds.synced)
      .catch((caught: unknown) => caught)
    expect(stranger).toMatchObject({ status: 422 })

    await api.resolveUpstreamMerge(COPY, 'cube(1);\n', revision)
    expect((await api.getModel(COPY)).upstream_state).toBe('current')
  })

  it('clears dismissed when a conflicted merge is resolved, as a clean one does', async () => {
    await duplicateWithUpdate({ conflict: true })
    await api.dismissUpstream(COPY)
    await api.replaceSource(UPSTREAM, `${theirs}// again\n`)
    const revision = (await api.listVersions(UPSTREAM))[0]?.commit ?? ''

    const resolved = await api.resolveUpstreamMerge(COPY, 'cube(1);\n', revision)
    expect(resolved.upstream).toEqual({
      id: UPSTREAM,
      path: UPSTREAM,
      base: revision,
      dismissed: null,
    })
    expect(resolved.upstream_state).toBe('current')
  })

  it('clears dismissed on a clean merge of a dismissed update', async () => {
    await duplicateWithUpdate()
    await api.dismissUpstream(COPY)
    const revision = (await api.listVersions(UPSTREAM))[0]?.commit
    const merged = await api.mergeUpstream(COPY)
    expect(merged.model.upstream).toMatchObject({ base: revision, dismissed: null })
    expect(merged.model.upstream_state).toBe('current')
  })

  it('dismisses an update until the upstream moves again', async () => {
    await duplicateWithUpdate()
    expect((await api.dismissUpstream(COPY)).upstream_state).toBe('dismissed')
    // #235: still previewed, as the merge it would still make.
    const status = await api.getUpstream(COPY)
    expect(status.state).toBe('dismissed')
    expect(status.preview?.merged).toBe(theirs)
    await api.replaceSource(UPSTREAM, `${theirs}// again\n`)
    expect((await api.getModel(COPY)).upstream_state).toBe('update')
  })

  it('refuses to dismiss with no update, and to detach while the upstream exists', async () => {
    await api.duplicateModel(UPSTREAM, 'Keychain for Nova')
    for (const action of [() => api.dismissUpstream(COPY), () => api.detachUpstream(COPY)]) {
      const error: unknown = await action().catch((caught: unknown) => caught)
      expect(error).toMatchObject({ status: 409 })
    }
  })

  it('reports a deleted upstream gone, and detaches from it', async () => {
    await api.duplicateModel(UPSTREAM, 'Keychain for Nova')
    await api.deleteModel(UPSTREAM, true)
    expect((await api.getUpstream(COPY)).state).toBe('gone')
    expect((await api.detachUpstream(COPY)).upstream).toBeNull()
  })
})

describe('mock API: delete a template duplicates track (#223)', () => {
  it('answers 409 naming them, and deletes with force', async () => {
    await api.duplicateModel('name-keychain', 'My Keychain')

    const error: unknown = await api.deleteModel('name-keychain').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 409, problem: { duplicates: 1, slugs: ['my-keychain'] } })
    expect((await api.getModel('name-keychain')).slug).toBe('name-keychain')

    await api.deleteModel('name-keychain', true)
    const gone: unknown = await api.getModel('name-keychain').catch((caught: unknown) => caught)
    expect(gone).toMatchObject({ status: 404 })
  })
})

describe('mock API: a model delete\'s library copies (#5371)', () => {
  beforeEach(() => resetMockState())

  const rootFiles = async () =>
    ((await api.listLibrary({ folderId: null, all: true })).files ?? [])
      .filter((file) => file.id === 89 || file.id === 91)
      .map((file) => ({ id: file.id, output_id: file.output_id }))

  it('leaves its outputs\' copies naming no output', async () => {
    await api.deleteModel('name-keychain')
    expect(await rootFiles()).toEqual([
      { id: 89, output_id: null },
      { id: 91, output_id: null },
    ])
  })

  it('trashes them with delete_inbox_copies', async () => {
    await api.deleteModel('name-keychain', false, true)
    expect(await rootFiles()).toEqual([])
  })

  it('keeps a copy moved out of the folder, naming no output (#5422)', async () => {
    await api.moveLibraryFiles([91], null)
    await api.deleteModel('name-keychain', false, true)
    expect(await rootFiles()).toEqual([{ id: 91, output_id: null }])
  })
})

describe('mock API: a preset\'s description and tags (#327)', () => {
  beforeEach(() => resetMockState())

  it('cleans tags and trims the description as the server does', async () => {
    const created = await api.createPreset('name-keychain', {
      name: 'Bag tag',
      params: {},
      description: '  For bags. ',
      tags: [' big ', 'Big', '', 'kids  size'],
    })
    expect(created.description).toBe('For bags.')
    expect(created.tags).toEqual(['big', 'kids size'])
  })

  it('refuses details past their bounds as a body shape (422), before the route', async () => {
    const refused = (body: object) =>
      expect(
        api.createPreset('no-such-model', { name: 'X', params: {}, ...body }),
      ).rejects.toMatchObject({
        status: 422,
        detail: 'the request did not match the expected shape',
      })
    await refused({ description: 'd'.repeat(MAX_PRESET_DESCRIPTION + 1) })
    await refused({ tags: Array.from({ length: MAX_PRESET_TAGS + 1 }, (_, n) => `t${n}`) })
    await refused({ tags: ['t'.repeat(MAX_PRESET_TAG + 1)] })
    // A comma would split the tag in two in the Edit details dialog.
    await refused({ tags: ['M3, M4'] })
    // Lengths are code points, as Python counts them, and case folds as `casefold`.
    const wide = await api.createPreset('name-keychain', {
      name: 'Emoji',
      params: {},
      description: '\u{1F600}'.repeat(MAX_PRESET_DESCRIPTION),
      tags: ['\u{1F600}'.repeat(MAX_PRESET_TAG), 'Straße', 'STRASSE'],
    })
    expect(wide.description).toBe('\u{1F600}'.repeat(MAX_PRESET_DESCRIPTION))
    expect(wide.tags).toEqual(['\u{1F600}'.repeat(MAX_PRESET_TAG), 'Straße'])
    // Repeats are dropped before the bound: this many copies of one tag is one tag.
    const created = await api.createPreset('name-keychain', {
      name: 'Many',
      params: {},
      tags: Array.from({ length: MAX_PRESET_TAGS * 2 }, () => 'same'),
    })
    expect(created.tags).toEqual(['same'])
  })

  it('edits and clears a saved preset\'s details, keeping what is left out', async () => {
    const saved = await api.createPreset('name-keychain', { name: 'P', params: {}, tags: ['a'] })
    const edited = await api.updatePreset('name-keychain', saved.id, { description: 'D' })
    expect([edited.description, edited.tags]).toEqual(['D', ['a']])
    const cleared = await api.updatePreset('name-keychain', saved.id, { description: '', tags: [] })
    expect([cleared.description, cleared.tags]).toEqual(['', []])
  })

  it('copies the description and tags to a duplicate', async () => {
    const copy = await api.duplicatePreset('name-keychain', 'template-tiny', { name: 'Tiny 2' })
    expect(copy.description).toContain('zip pull')
    expect(copy.tags).toEqual(['small', 'zip pull'])
  })

  it('keeps a template\'s own details from its metadata', async () => {
    await api.updateModel('name-keychain', {
      presets: [{ id: 'wide', name: 'Wide', description: ' Wide. ', tags: ['w', 'W', ' x '] }],
    })
    const [wide] = await api.listPresets('name-keychain')
    expect([wide?.description, wide?.tags]).toEqual(['Wide.', ['w', 'x']])
  })
})

describe('mock API: presets keep the server limits', () => {
  beforeEach(() => resetMockState())

  it('refuses a name longer than the server takes', async () => {
    const long = 'x'.repeat(MAX_PRESET_NAME + 1)
    await expect(api.createPreset('name-keychain', { name: long, params: {} })).rejects.toMatchObject(
      { status: 422 },
    )
    const saved = await api.createPreset('name-keychain', {
      name: 'x'.repeat(MAX_PRESET_NAME),
      params: {},
    })
    await expect(
      api.updatePreset('name-keychain', saved.id, { name: long }),
    ).rejects.toMatchObject({ status: 422 })
  })

  it("cleans every preset name with the server's whitespace rule, a rename too (#6459)", async () => {
    const created = await api.createPreset('name-keychain', { name: ' a\u001cb ', params: {} })
    expect(created.name).toBe('a b')
    const renamed = await api.updatePreset('name-keychain', created.id, { name: 'c\u0085\u001fd' })
    expect(renamed.name).toBe('c d')
    const tagged = await api.updatePreset('name-keychain', created.id, { tags: ['x\u001cy', ' z\u0085 '] })
    expect(tagged.tags).toEqual(['x y', 'z'])
  })

  it('refuses a new preset once a template keeps as many as the server allows', async () => {
    const existing = Array.from({ length: MAX_PRESETS }, (_, index) => ({
      id: `${index}`.padStart(32, '0'),
      name: `Preset ${index}`,
      origin: 'mine' as const,
      params: {},
      description: '',
      tags: [],
    }))
    setMockPresets('name-keychain', existing)
    const refused = api.createPreset('name-keychain', { name: 'One too many', params: {} })
    await expect(refused).rejects.toBeInstanceOf(ApiError)
    await expect(refused).rejects.toMatchObject({ status: 409 })
    // A bad value is refused first, as the server validates it before counting.
    await expect(
      api.createPreset('name-keychain', { name: 'Bad', params: { nope: 1 } }),
    ).rejects.toMatchObject({ status: 422 })
    // Editing one that is already there is still fine.
    const first = existing[0]!
    await expect(
      api.updatePreset('name-keychain', first.id, { name: 'Renamed' }),
    ).resolves.toMatchObject({ name: 'Renamed' })
  })
})

describe('mock API: preset values are checked as the server checks them', () => {
  beforeEach(() => resetMockState())

  it('refuses a value of the wrong type for a known parameter', async () => {
    await expect(
      api.createPreset('name-keychain', { name: 'Bad', params: { text_size: 'big' } }),
    ).rejects.toMatchObject({ status: 422 })
    await expect(
      api.createPreset('name-keychain', { name: 'Bad', params: { keyring_hole: 'yes' } }),
    ).rejects.toMatchObject({ status: 422 })
  })

  it('refuses a dropdown value that is not one of its options', async () => {
    await expect(
      api.createPreset('name-keychain', { name: 'Bad', params: { hole_side: 'bottom' } }),
    ).rejects.toMatchObject({ status: 422 })
    await expect(
      api.createPreset('name-keychain', { name: 'Good', params: { hole_side: 'top' } }),
    ).resolves.toMatchObject({ params: { hole_side: 'top' } })
  })
})

describe('mock API: duplicating a preset', () => {
  beforeEach(() => resetMockState())

  it('copies a shipped preset to a saved one with its values', async () => {
    const copy = await api.duplicatePreset('name-keychain', 'template-tiny', { name: 'Tiny copy' })
    expect(copy).toMatchObject({ origin: 'mine', params: { text_size: 10, keyring_hole: false } })
  })

  it('refuses a taken name, and a preset whose values the template no longer takes', async () => {
    await expect(
      api.duplicatePreset('name-keychain', 'template-tiny', { name: 'mum' }),
    ).rejects.toMatchObject({ status: 409 })
    // "Old engraving" names engrave_depth, which the schema has dropped.
    await expect(
      api.duplicatePreset('name-keychain', 'b1b2c3d4e5f60718293a4b5c6d7e8f90', { name: 'Copy' }),
    ).rejects.toMatchObject({ status: 422 })
  })
})

describe('mock media routes, as api/media.py holds them (#274)', () => {
  withNodeFile()
  beforeEach(() => resetMockState())

  const PNG = png()
  const MP4 = Uint8Array.from(atob(MEDIA_MP4_BASE64), (c) => c.charCodeAt(0))

  async function post(slug: string, parts: Part[]) {
    const response = await fetch(`/api/v1/models/${encodeURIComponent(slug)}/media`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${BOUNDARY}` },
      body: multipart(parts),
    })
    return { status: response.status, body: (await response.json()) as ModelSummary & { detail?: string } }
  }

  it('lists a legacy thumbnail as one image, several items, and none', async () => {
    const models = await api.listModels()
    const of = (slug: string) => models.find((model) => model.slug === slug)?.media
    expect(of('name-keychain')).toEqual([expect.objectContaining({ id: 'thumbnail', kind: 'image' })])
    expect(of(GALLERY_SLUG)?.map((item) => item.kind)).toEqual(['image', 'image', 'image', 'video'])
    expect(of('gridfinity-bin')).toEqual([])
    expect(of(BUILTIN_SLUG)).toEqual([])
  })

  it('adds an image last, converting a legacy thumbnail into an ordinary item', async () => {
    const { status, body } = await post('name-keychain', [
      { name: 'file', value: PNG, filename: 'side.png' },
      { name: 'caption', value: 'The side' },
    ])
    expect(status).toBe(200)
    expect(body.media).toHaveLength(2)
    expect(body.media?.[0]?.id).toMatch(/^[0-9a-f]{12}$/)
    expect(body.media?.[1]).toMatchObject({ kind: 'image', caption: 'The side', content_type: 'image/png' })
    expect(body).toMatchObject({ has_thumbnail: true, thumbnail_source: 'model' })
  })

  it('adds a video with its poster, typed by its bytes', async () => {
    const { status, body } = await post('gridfinity-bin', [
      { name: 'file', value: MP4, filename: 'clip.bin' },
      { name: 'poster', value: PNG, filename: 'poster.png' },
    ])
    expect(status).toBe(200)
    const [item] = body.media ?? []
    expect(item).toMatchObject({ kind: 'video', content_type: 'video/mp4', poster: `${item?.id}-poster.png` })
    // A video with a poster is a cover.
    expect(body).toMatchObject({ has_thumbnail: true, thumbnail_source: 'model' })
  })

  it('refuses what is not media with a 415', async () => {
    const { status, body } = await post('gridfinity-bin', [
      { name: 'file', value: 'hello', filename: 'notes.png' },
    ])
    expect(status).toBe(415)
    expect(body.detail).toBe('the upload is not a PNG, JPEG or WebP image, or an MP4 or WebM video')
  })

  it("adds to a built-in after what it ships, which stays read-only (#722)", async () => {
    const shipped = (await api.getModel(GALLERY_SLUG)).media![0]!
    setMockMedia(BUILTIN_SLUG, [{ ...shipped, id: 'front', readonly: true }])
    const versions = (await api.listVersions(BUILTIN_SLUG)).length

    const { status, body } = await post(BUILTIN_SLUG, [{ name: 'file', value: PNG, filename: 'a.png' }])

    expect(status).toBe(200)
    const [front, added] = body.media ?? []
    expect(front).toMatchObject({ id: 'front', readonly: true })
    expect(added).toMatchObject({ readonly: false, kind: 'image' })
    // Kept outside the built-in's history: no revision.
    expect((await api.listVersions(BUILTIN_SLUG)).length).toBe(versions)
    await expect(api.patchMedia(BUILTIN_SLUG, 'front', 'x')).rejects.toMatchObject({ status: 403 })
    await expect(api.deleteMedia(BUILTIN_SLUG, 'front')).rejects.toMatchObject({ status: 403 })
    await expect(api.patchMedia(BUILTIN_SLUG, added!.id, 'Mine')).resolves.toMatchObject({
      media: [front, { id: added!.id, caption: 'Mine' }],
    })

    const covered = await api.setMediaCover(BUILTIN_SLUG, added!.id)
    expect(covered.media_cover).toBe(added!.id)
    expect(covered.media?.map((item) => item.id)).toEqual([added!.id, 'front'])
    const reset = await api.setMediaCover(BUILTIN_SLUG, null)
    expect(reset.media?.map((item) => item.id)).toEqual(['front', added!.id])
    const gone = await api.deleteMedia(BUILTIN_SLUG, added!.id)
    expect(gone.media?.map((item) => item.id)).toEqual(['front'])
  })

  it('refuses an order that is not a permutation with a 422', async () => {
    const copy = await api.duplicateModel(GALLERY_SLUG, 'Gallery')
    const ids = (copy.media ?? []).map((item) => item.id)
    for (const order of [ids.slice(1), [...ids, ids[0]!], [...ids.slice(1), 'ffffffffffff']]) {
      await expect(api.reorderMedia(copy.slug, order)).rejects.toMatchObject({ status: 422 })
    }
  })

  it('answers 404 for an item the template does not have', async () => {
    await expect(api.deleteMedia('gridfinity-bin', 'ffffffffffff')).rejects.toMatchObject({ status: 404 })
    expect((await fetch('/api/v1/models/gridfinity-bin/media/ffffffffffff')).status).toBe(404)
  })

  it('serves an item and a poster with their types', async () => {
    const video = (await api.getModel(GALLERY_SLUG)).media?.find((item) => item.kind === 'video')
    const slug = encodeURIComponent(GALLERY_SLUG)
    const file = await fetch(`/api/v1/models/${slug}/media/${video!.id}`)
    expect(file.headers.get('Content-Type')).toBe('video/mp4')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(MP4)
    const poster = await fetch(`/api/v1/models/${slug}/media/${video!.id}/poster`)
    expect(poster.headers.get('Content-Type')).toBe('image/png')
  })

  it('serves a thumbnail of an image and of a video poster (#624)', async () => {
    const items = (await api.getModel(GALLERY_SLUG)).media ?? []
    const slug = encodeURIComponent(GALLERY_SLUG)
    for (const item of items) {
      const response = await fetch(`/api/v1/models/${slug}/media/${item.id}/thumbnail`)
      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe('image/webp')
    }
  })

  it('drops the cover with the last image', async () => {
    const removed = await api.deleteMedia('name-keychain', 'thumbnail')
    expect(removed.media).toEqual([])
    expect(removed.thumbnail_source).not.toBe('model')
  })

  it('stores an upload limit a settings PUT sets, as a value set here (#322)', async () => {
    const saved = await fetch('/api/v1/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ media_upload_max_bytes: 1024 }),
    }).then((response) => response.json() as Promise<Settings>)
    expect(saved.media_upload_max_bytes).toBe(1024)
    expect(saved.sources?.media_upload_max_bytes).toBe('stored')
    const reset = await api.putSettings({ reset: ['media_upload_max_bytes'] })
    expect(reset.media_upload_max_bytes).toBe(1024 * 1024 * 1024)
    expect(reset.sources?.media_upload_max_bytes).toBe('default')
  })

  it.each([
    [0, 'Input should be greater than or equal to 1'],
    [17, 'Input should be less than or equal to 16'],
  ])('refuses %s uploads at once as the backend does, and stores nothing (#10882)', async (value, msg) => {
    const response = await fetch('/api/v1/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ media_uploads_at_once: value }),
    })
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ errors: [{ loc: ['body', 'media_uploads_at_once'], msg }] })
    expect((await api.getSettings()).media_uploads_at_once).toBe(4)
  })

  it('echoes the caller\'s normalised inputs on a submit, as RenderAccepted does (#904)', async () => {
    const accepted = await api.render('name-keychain', { params: { name: 'Echo' }, tab: 'a' })
    expect(accepted.inputs).toEqual({ params: { name: 'Echo' }, tab: 'a', v: 0 })
  })

  it('refuses the Bambuddy store with the reason the backend gives (#7257)', async () => {
    const put = (body: Record<string, unknown>) =>
      fetch('/api/v1/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    const refused = await put({ store_backend: 'bambuddy' })
    expect(refused.status).toBe(422)
    expect(await refused.json()).toMatchObject({
      reason: 'outputs-need-a-blob-store',
      detail:
        'the outputs are kept only in the blob store (#7257), and the bambuddy store holds none (spec 6.4): use the s3 store (or local)',
    })
    // Nothing of a refused save is kept.
    expect((await api.getSettings()).store_backend).toBe('local')
  })

  it('refuses drying hours out of range with the side they are out on, as the backend does (#7156)', async () => {
    const refusal = async (hours: string) => {
      const answer = await fetch('/api/v1/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filament_drying_hours: hours }),
      })
      expect(answer.status).toBe(422)
      return ((await answer.json()) as { errors: { msg: string }[] }).errors[0]?.msg
    }
    expect(await refusal('0')).toBe('Input should be greater than or equal to 0.1')
    expect(await refusal('1000')).toBe('Input should be less than or equal to 999.9')
    expect((await api.getSettings()).filament_drying_hours).toBeNull()
  })

  it('refuses the S3 store without its endpoint, bucket and keys, as the backend does', async () => {
    const put = (body: Record<string, unknown>) =>
      fetch('/api/v1/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    const bare = await put({ store_backend: 's3' })
    expect(bare.status).toBe(422)
    expect(((await bare.json()) as { detail: string }).detail).toBe(
      'the S3 store needs its endpoint, bucket, access key id and secret access key saved first',
    )
    const fields = {
      store_s3_endpoint: 'https://s3.example.test',
      store_s3_bucket: 'renders',
      store_s3_access_key_id: 'AKIA',
    }
    expect((await put({ store_backend: 's3', ...fields })).status).toBe(422)
    expect((await api.getSettings()).store_backend).toBe('local')
    const saved = await put({ store_backend: 's3', ...fields, store_s3_secret_access_key: 'shh' })
    expect(saved.status).toBe(200)
    const settings = (await saved.json()) as Record<string, unknown>
    expect(settings.has_store_s3_secret_access_key).toBe(true)
    expect(settings).not.toHaveProperty('store_s3_secret_access_key')
    // With the store on S3, clearing the secret alone is refused too.
    expect((await put({ store_s3_secret_access_key: '' })).status).toBe(422)
  })

  it('refuses a native print library on the local store with the backend\u2019s wording', async () => {
    const put = (body: Record<string, unknown>) =>
      fetch('/api/v1/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await api.getSettings()).library_backend).toBe('bambuddy')
    const refused = await put({ library_backend: 'native' })
    expect(refused.status).toBe(422)
    expect(((await refused.json()) as { detail: string }).detail).toBe(
      'ScadBuddy\'s own library keeps its files in the blob store: set store_backend to s3 first',
    )
    expect((await api.getSettings()).library_backend).toBe('bambuddy')
    // Both ways: native first, then the store going back to local.
    const fields = {
      store_s3_endpoint: 'https://s3.example.test',
      store_s3_bucket: 'renders',
      store_s3_access_key_id: 'AKIA',
      store_s3_secret_access_key: 'shh',
    }
    expect((await put({ store_backend: 's3', library_backend: 'native', ...fields })).status).toBe(200)
    expect((await put({ store_backend: 'local' })).status).toBe(422)
  })

  it('refuses an upload over the limit with a 413 naming it', async () => {
    const saved = (await api.getSettings()).media_upload_max_bytes
    try {
      setMockUploadLimit(1024 * 1024)
      const { status, body } = await post('gridfinity-bin', [
        { name: 'file', value: new Uint8Array([...MP4, ...new Uint8Array(1024 * 1024)]), filename: 'v.mp4' },
      ])
      expect(status).toBe(413)
      expect(body.detail).toBe(
        'a media upload is at most 1 MB (SCADBUDDY_MEDIA_UPLOAD_MAX_BYTES), and this one is larger',
      )
    } finally {
      setMockUploadLimit(saved)
    }
  })

  it('copies the media with a duplicate', async () => {
    const copy = await api.duplicateModel(GALLERY_SLUG, 'Gallery')
    expect(copy.media).toEqual((await api.getModel(GALLERY_SLUG)).media)
  })
})

describe('mock API: a template of mine defines its presets in its metadata (#326)', () => {
  beforeEach(() => resetMockState())

  it('replaces the template presets and keeps the saved ones', async () => {
    await api.updateModel('name-keychain', {
      presets: [{ id: 'wide', name: 'Wide', params: { text_size: 20 } }, { name: 'Bag tag' }],
    })
    const presets = await api.listPresets('name-keychain')
    expect(presets.filter((p) => p.origin === 'template').map((p) => p.id)).toEqual([
      'template-wide',
      'template-bag-tag',
    ])
    expect(presets.filter((p) => p.origin === 'mine').map((p) => p.name)).toEqual([
      'Mum',
      'Old engraving',
    ])
  })

  it('refuses an unknown parameter and a repeated name', async () => {
    await expect(
      api.updateModel('name-keychain', { presets: [{ name: 'X', params: { nope: 1 } }] }),
    ).rejects.toMatchObject({ status: 422 })
    await expect(
      api.updateModel('name-keychain', { presets: [{ name: 'X' }, { name: 'x' }] }),
    ).rejects.toMatchObject({ status: 422 })
  })

  it('refuses a name a saved preset already has (409), and writes nothing', async () => {
    const before = await api.listPresets('name-keychain')
    await expect(
      api.updateModel('name-keychain', { presets: [{ name: 'mum' }] }),
    ).rejects.toMatchObject({ status: 409 })
    expect(await api.listPresets('name-keychain')).toEqual(before)
  })

  it('keys presets without an id as the server does: suffixed on a clash, by position without a slug', async () => {
    await api.updateModel('name-keychain', {
      presets: [
        { name: 'Bag tag' },
        { id: 'bag-tag-2', name: 'Other' },
        { name: 'Bag  Tag!' },
        { name: '🎄' },
      ],
    })
    const presets = await api.listPresets('name-keychain')
    expect(presets.filter((p) => p.origin === 'template').map((p) => p.id)).toEqual([
      'template-bag-tag',
      'template-bag-tag-2',
      'template-bag-tag-3',
      'template-preset-4',
    ])
  })

  it('refuses what the server refuses: a stale dropdown value, a wrong type, a repeated id, too many', async () => {
    const refused = (presets: ModelPatch['presets']) =>
      expect(api.updateModel('name-keychain', { presets })).rejects.toMatchObject({ status: 422 })
    await refused([{ name: 'X', params: { hole_side: 'bottom' } }])
    await refused([{ name: 'X', params: { text_size: 'big' } }])
    await refused([
      { id: 'same', name: 'One' },
      { id: 'same', name: 'Two' },
    ])
    await refused(Array.from({ length: MAX_PRESETS + 1 }, (_, n) => ({ name: `Preset ${n}` })))
    await refused([{ id: 'Not A Slug', name: 'X' }])
    await refused([{ id: 'a'.repeat(MAX_PRESET_ID + 1), name: 'X' }])
    await refused([{ name: 'X', description: 'd'.repeat(MAX_PRESET_DESCRIPTION + 1) }])
    await refused([{ name: 'X', tags: Array.from({ length: MAX_PRESET_TAGS + 1 }, (_, n) => `t${n}`) }])
    await refused([{ name: 'X', tags: ['t'.repeat(MAX_PRESET_TAG + 1)] }])
    await refused([{ name: '   ' }])
    await refused([{ name: 'x'.repeat(MAX_PRESET_NAME + 1) }])
    // Over-long before blank, as the server checks them: 81 spaces is a length problem.
    await expect(
      api.updateModel('name-keychain', { presets: [{ name: ' '.repeat(MAX_PRESET_NAME + 1) }] }),
    ).rejects.toMatchObject({
      detail: 'the request did not match the expected shape',
      problem: { errors: [expect.objectContaining({ msg: expect.stringContaining('at most') })] },
    })
    // The list's shape before any value: a repeated name after an unknown parameter is
    // still the name the server reports.
    await expect(
      api.updateModel('name-keychain', {
        presets: [{ name: 'A', params: { nope: 1 } }, { name: 'B' }, { name: 'b' }],
      }),
    ).rejects.toMatchObject({
      detail: 'the request did not match the expected shape',
      problem: { errors: [expect.objectContaining({ msg: expect.stringContaining('two presets are named') })] },
    })
    // Nothing was written by any of them.
    const presets = await api.listPresets('name-keychain')
    expect(presets.filter((p) => p.origin === 'template').map((p) => p.id)).toEqual([
      'template-tiny',
    ])
  })
})

describe('mock API: metadata PATCH on a model that is not there', () => {
  beforeEach(() => resetMockState())

  it('is a 404 before the presets\u2019 values are looked at, and writes nothing', async () => {
    await expect(
      api.updateModel('no-such-model', { presets: [{ name: 'X', params: { nope: 1 } }] }),
    ).rejects.toMatchObject({ status: 404 })
    await expect(api.listPresets('no-such-model')).rejects.toMatchObject({ status: 404 })
  })

  it('refuses a malformed list (422) before the route can answer 404 or 403', async () => {
    const twice = { presets: [{ name: 'X' }, { name: 'x' }] }
    await expect(api.updateModel('no-such-model', twice)).rejects.toMatchObject({ status: 422 })
    await expect(api.updateModel(BUILTIN_SLUG, twice)).rejects.toMatchObject({ status: 422 })
  })
})


/** #308 — the prints API mock that #310's history and #311's detail are built on. */
describe('the prints mock', () => {
  beforeEach(() => resetMockState())

  async function ids(query = ''): Promise<{ ids: number[]; next: string | null }> {
    const body = (await (await fetch(`/api/v1/prints${query}`)).json()) as {
      items: { archive_id: number }[]
      next_cursor: string | null
    }
    return { ids: body.items.map((item) => item.archive_id), next: body.next_cursor }
  }

  it('lists succeeded, failed, in-progress and deleted prints, newest archive first', async () => {
    expect(await ids()).toEqual({ ids: [38, 37, 36, 35], next: null })
  })

  it("names each print's printer, and none for a deleted archive", async () => {
    const body = (await (await fetch('/api/v1/prints')).json()) as {
      items: { archive_id: number; printer_name: string | null }[]
    }
    expect(Object.fromEntries(body.items.map((item) => [item.archive_id, item.printer_name]))).toEqual({
      38: null,
      37: '3DP-H2C-042',
      36: '3DP-31B-598',
      35: '3DP-31B-598',
    })
    const detail = (await (await fetch('/api/v1/prints/37')).json()) as {
      printer_name: string
      outcome: { printer_name: string }
    }
    expect(detail.outcome.printer_name).toBe(detail.printer_name)
  })

  it('filters and pages as the backend does', async () => {
    expect((await ids('?status=failed')).ids).toEqual([36])
    expect((await ids('?printer_id=2')).ids).toEqual([37])
    expect((await ids('?from=2026-09-27')).ids).toEqual([37, 35])
    expect((await ids('?q=nova')).ids).toEqual([37])
    const first = await ids('?limit=2')
    expect(first).toEqual({ ids: [38, 37], next: '37' })
    expect(await ids(`?limit=2&cursor=${first.next}`)).toEqual({ ids: [36, 35], next: null })
  })

  it("matches q against Bambuddy's print name too, as the backend does", async () => {
    expect((await ids('?q=gift')).ids).toEqual([36])
  })

  it('dates a deleted print by when ScadBuddy first saw it, as the backend does', async () => {
    expect((await ids('?from=2026-09-25&to=2026-09-25')).ids).toEqual([38])
  })

  it('serves a detail with and without a timelapse, and 404s an unlinked archive', async () => {
    const done = (await (await fetch('/api/v1/prints/35')).json()) as {
      media: { timelapse: unknown; finish_photo: { name: string } | null }
    }
    const failed = (await (await fetch('/api/v1/prints/36')).json()) as {
      media: { timelapse: unknown }
      outcome: { failure_reason: string }
    }
    expect(done.media.timelapse).not.toBeNull()
    expect(done.media.finish_photo?.name).toMatch(/^finish_/)
    expect(failed.media.timelapse).toBeNull()
    expect(failed.outcome.failure_reason).toBe('Spaghetti detected')
    expect((await fetch('/api/v1/prints/99')).status).toBe(404)
  })
})

/** #3762 review — the filament read answers for the plates' own slots, not their numbers. */
describe("the filament mock reads each plate's own slots", () => {
  beforeEach(() => resetMockState())

  const outputId = outputs[0]!.id

  async function slots(query: string): Promise<number[]> {
    const response = await fetch(`/api/v1/print/outputs/${outputId}/filaments?${query}`)
    const body = (await response.json()) as { slots: { slot_id: number }[] }
    return body.slots.map((slot) => slot.slot_id)
  }

  it('maps plate N to slot N when the output names no slots', async () => {
    expect(await slots('plate_id=2')).toEqual([2])
    expect(await slots('plate_ids=1&plate_ids=2')).toEqual([1, 2])
  })

  it("answers with the chosen plates' own slots when the numbering differs", async () => {
    // Plate 1 prints slot 2 only, plate 2 slot 1 only, plate 3 both.
    setMockPlateSlots(outputId, { 1: [2], 2: [1], 3: [1, 2] })
    expect(await slots('plate_id=1')).toEqual([2])
    expect(await slots('plate_ids=2')).toEqual([1])
    expect(await slots('plate_ids=1&plate_ids=2')).toEqual([1, 2])
    expect(await slots('plate_ids=1')).toEqual([2])
    expect(await slots('all_plates=true')).toEqual([1, 2])
  })
})

/** #311 — the print detail page's writes and the Range-capable timelapse. */
describe('the print detail mock', () => {
  beforeEach(() => resetMockState())

  it('pulls only a timelapse the printer has, and the print then has it', async () => {
    const pull = (filename: string) =>
      fetch('/api/v1/prints/36/timelapse/pull', { method: 'POST', body: JSON.stringify({ filename }) })
    expect((await pull('nope.mp4')).status).toBe(404)
    expect((await pull('video_2026-09-26_20-01-00.MP4')).status).toBe(204)
    const detail = (await (await fetch('/api/v1/prints/36')).json()) as { media: { timelapse: { url: string } } }
    expect(detail.media.timelapse.url).toBe('/api/v1/prints/36/timelapse')
  })

  it('refuses to pull a timelapse onto a print deleted in Bambuddy', async () => {
    const pulled = await fetch('/api/v1/prints/38/timelapse/pull', { method: 'POST', body: JSON.stringify({ filename: 'x.mp4' }) })
    expect(pulled.status).toBe(409)
  })

  it('answers a timelapse Range with a 206', async () => {
    const part = await fetch('/api/v1/prints/35/timelapse', { headers: { Range: 'bytes=4-7' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('Content-Range')).toMatch(/^bytes 4-7\/\d+$/)
    expect((await part.arrayBuffer()).byteLength).toBe(4)
  })
})

describe('mock API: analyzer fixes', () => {
  beforeEach(() => resetMockState())

  it('lists what an apply still needs verified once each, as the preview does', async () => {
    const fix = verifiedFixDiagnostic.fixes![0]!
    const change = fix.changes[0]!
    const unverified = { ...change, verified: false, to_verify: 'Whether the queue item takes it' }
    setMockAnalyzerDiagnostics([
      {
        ...verifiedFixDiagnostic,
        fixes: [{ ...fix, changes: [unverified, { ...unverified, setting: 'timelapse_type' }] }],
      },
    ])
    const body = {
      target: { output_id: outputs[0]!.id },
      request: { plate_id: 1, all_plates: false },
      diagnostic_key: verifiedFixDiagnostic.key,
      fix_id: fix.id,
      scope: null,
    }
    const preview = await api.previewFix(body)
    expect(preview.blockers).toEqual(['Whether the queue item takes it'])
    expect(preview.applicable).toBe(false)
    await expect(
      api.applyFix({ ...body, scope: preview.scope, fingerprint: preview.fingerprint, confirm: true }),
    ).rejects.toMatchObject({
      status: 409,
      problem: {
        type: 'https://scadbuddy.dev/problems/analyzer-fix-unverified',
        to_verify: ['Whether the queue item takes it'],
      },
    })
  })
})

describe('mock API: analyzer decisions', () => {
  beforeEach(() => resetMockState())

  it('refuses a suppression without a reason as FastAPI refuses a body it cannot parse', async () => {
    // `DecisionCreate._well_formed` is a model validator: `_validation_error` answers with
    // one detail for every such refusal and the message under `errors`, never in `detail`.
    const blank = {
      diagnostic_id: 'SB1002',
      kind: 'suppress' as const,
      scope: { kind: 'global' as const, key: '' },
      enforced: false,
      confirm: false,
    }
    await expect(api.createDecision({ ...blank, reason: '  ' })).rejects.toMatchObject({
      status: 422,
      detail: 'the request did not match the expected shape',
      problem: {
        errors: [{ loc: ['body'], msg: expect.stringContaining('a suppression needs a reason') }],
      },
    })
    const report = await api.runAnalyzers({
      target: { output_id: outputs[0]!.id },
      request: { plate_id: 1, all_plates: false },
      detail: 'advanced',
    })
    expect(report.diagnostics.map((row) => row.status)).not.toContain('suppressed')
  })
})

describe('library print', () => {
  beforeEach(() => resetMockState())

  const runBody: PrintRunRequest = {
    printer_id: 1,
    filament_plan: { slots: [], force_colour_match: false, ids: 'sb' },
    choices: {
      nozzles: DEFAULT_NOZZLES,
      tier: 'standard',
      process_name: null,
      bed_type: 'Textured PEI Plate',
      filament_overrides: {},
    },
    plate_id: 1,
    all_plates: false,
  }

  it('lists the root 3MFs, and every file under all', async () => {
    const plain = await api.listLibrary({ folderId: null, all: false })
    const every = await api.listLibrary({ folderId: null, all: true })
    expect(plain.files?.map((file) => file.id)).toEqual([89, 91])
    expect(every.files?.find((file) => file.id === 104)).toMatchObject({ printable: true, sliced: true })
    expect(plain.hidden).toBe(1)
  })

  it('remembers the choices per file', async () => {
    await api.putLibraryChoices(89, {
      printer_id: 1,
      filament_plan: [],
      nozzles: [
        { size: '0.2', flow: 'standard' },
        { size: '0.2', flow: 'standard' },
      ],
    })
    expect((await api.getLibraryChoices(89)).model_choices?.nozzles?.[0]?.size).toBe('0.2')
    expect((await api.getLibraryChoices(67)).model_choices?.nozzles ?? []).toEqual([])
  })

  it('forgets the choices with every other remembered choice', async () => {
    await api.putLibraryChoices(89, { printer_id: 1, filament_plan: [] })
    await api.forgetAllRemembered()
    expect((await api.getLibraryChoices(89)).model_choices?.printer_id ?? null).toBeNull()
  })

  it('runs a sliced file and refuses a missing one', async () => {
    await expect(api.runLibraryPrint(104, runBody)).resolves.toMatchObject({ library_file_id: 104 })
    await expect(api.runLibraryPrint(999, runBody)).rejects.toMatchObject({ status: 404 })
  })
})

describe("the output check mock's filament values (#9992)", () => {
  beforeEach(() => resetMockState())

  const body = {
    printer_id: 1,
    filament_plan: { slots: [], force_colour_match: false, ids: 'sb' },
    choices: { nozzles: DEFAULT_NOZZLES, tier: 'standard', process_name: null, bed_type: 'Textured PEI Plate', filament_overrides: {} },
    plate_id: 1,
    all_plates: false,
  } as PrintRunRequest
  const id = outputs[0]!.id

  it('answers them with the baselines while the switch is on', async () => {
    const checked = await api.checkPrint(id, body, true)
    expect(checked.filament_process_values).toEqual(MOCK_FILAMENT_PROCESS_VALUES)
    expect(checked.filament_print_wide).toEqual(MOCK_FILAMENT_PRINT_WIDE)
  })

  it('answers none without the baselines, or with the switch off', async () => {
    const unasked = await api.checkPrint(id, body, false)
    expect(unasked.filament_process_values ?? null).toBeNull()
    const off = await api.checkPrint(id, { ...body, filament_process_values: false }, true)
    expect(off.filament_process_values ?? null).toBeNull()
    expect(off.filament_print_wide ?? null).toBeNull()
  })
})

describe('mock inputs, as the backend keeps them (spec 2026-09-27 §4.3)', () => {
  beforeEach(() => resetMockState())

  it('keeps a preset’s UI keys on a params-only update', async () => {
    const created = await api.createPreset('name-keychain', {
      name: 'Lid',
      inputs: { params: { name: 'Kai' }, tab: 'lid' },
    })
    const updated = await api.updatePreset('name-keychain', created.id, { params: { name: 'Ada' } })
    expect(updated.inputs).toEqual({ params: { name: 'Ada' }, tab: 'lid', v: 0 })
  })

  it('refuses a preset whose params and inputs.params disagree', async () => {
    const clash = { name: 'Clash', params: { name: 'Kai' }, inputs: { params: { name: 'Ada' } } }
    await expect(api.createPreset('name-keychain', clash)).rejects.toMatchObject({ status: 422 })
    const created = await api.createPreset('name-keychain', { name: 'Ok', params: { name: 'Kai' } })
    await expect(
      api.updatePreset('name-keychain', created.id, {
        params: { name: 'Kai' },
        inputs: { params: { name: 'Ada' } },
      }),
    ).rejects.toMatchObject({ status: 422 })
  })

  it('keeps a given v on a render and on the output made from it', async () => {
    const accepted = await api.render('name-keychain', { params: { name: 'Kai' }, tab: 'a', v: 3 })
    const job = await vi.waitFor(
      async () => {
        const current = await api.getJob(accepted.job_id)
        if (current.status !== 'done') throw new Error(current.status)
        return current
      },
      { timeout: 5000 },
    )
    expect(job.inputs).toEqual({ params: { name: 'Kai' }, tab: 'a', v: 3 })
    const fromJob = await api.createOutput('name-keychain', job.id)
    expect(fromJob.inputs).toEqual({ params: { name: 'Kai' }, tab: 'a', v: 3 })
    const given = await api.createOutput('name-keychain', job.id, undefined, {
      params: { name: 'Kai' },
      tab: 'b',
      v: 2,
    })
    expect(given.inputs).toEqual({ params: { name: 'Kai' }, tab: 'b', v: 2 })
  })
})

describe('mock template UI files and outputs, as the backend holds them (#425)', () => {
  beforeEach(() => resetMockState())
  afterEach(() => {
    delete UI_MODULES['ui-demo']?.['notes.txt']
    delete UI_MODULES['ui-demo']?.['.hidden.js']
    delete UI_MODULES['ui-demo']?.['theme.css']
  })

  it('gives the maze puzzle a version, as every record with history has', async () => {
    expect((await api.getModel(MAZE_SLUG)).version).toMatch(/^[0-9a-f]{40}$/)
  })

  it('serves only UI_MEDIA_TYPES extensions, each with its type, and 404s dot segments', async () => {
    const demo = UI_MODULES['ui-demo']!
    demo['notes.txt'] = 'not servable'
    demo['.hidden.js'] = 'export {}'
    demo['theme.css'] = ':host { color: red }'
    const get = (path: string) => fetch(`/api/v1/models/ui-demo/ui/${path}`)
    expect((await get('notes.txt')).status).toBe(404)
    expect((await get('.hidden.js')).status).toBe(404)
    // Encoded, so the URL parser leaves the `..` for the route to see.
    expect((await get('..%2Fui%2Findex.js')).status).toBe(404)
    const css = await get('theme.css')
    expect(css.status).toBe(200)
    expect(css.headers.get('Content-Type')).toBe('text/css; charset=utf-8')
    expect((await get('index.js')).headers.get('Content-Type')).toBe('text/javascript; charset=utf-8')
  })

  it('refuses an output whose inputs.params are not what the job rendered', async () => {
    const accepted = await api.render('name-keychain', { params: { name: 'Kai' }, v: 0 })
    const job = await vi.waitFor(
      async () => {
        const current = await api.getJob(accepted.job_id)
        if (current.status !== 'done') throw new Error(current.status)
        return current
      },
      { timeout: 5000 },
    )
    await expect(
      api.createOutput('name-keychain', job.id, undefined, { params: { name: 'Ada' }, v: 0 }),
    ).rejects.toMatchObject({ status: 422 })
  })
})

describe('mock GET /models and /model-facets search, filter and page as the backend does (#2290)', () => {
  const filters = { q: '', tags: [] as string[], origin: 'all' as const, sort: 'name' as const }

  it('pages a sorted selection with limit and after, and calls a gone after a conflict', async () => {
    const every = await api.listModelsPage(filters)
    expect(every.total).toBe(every.items.length)
    const names = every.items.map((m) => m.name)
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })))
    const first = await api.listModelsPage(filters, { limit: 2 })
    expect(first.items.map((m) => m.slug)).toEqual(every.items.slice(0, 2).map((m) => m.slug))
    expect(first.total).toBe(every.total)
    const next = await api.listModelsPage(filters, { limit: 2, after: first.items[1]?.slug })
    expect(next.items.map((m) => m.slug)).toEqual(every.items.slice(2, 4).map((m) => m.slug))
    const gone = await api.listModelsPage(filters, { after: 'no-such-model' }).catch((cause: unknown) => cause)
    expect(gone).toBeInstanceOf(ApiError)
    expect((gone as ApiError).status).toBe(409)
  })

  it('counts what the filters select, of every model, with their tags', async () => {
    const all = await api.listModels()
    const keychains = await api.listModelsPage({ ...filters, tags: ['keychain'] })
    const facets = await api.modelFacets({ q: '', tags: ['keychain'], origin: 'all' })
    expect(facets.total).toBe(all.length)
    expect(facets.matched).toBe(keychains.total)
    expect(facets.tags).toContainEqual({ tag: 'keychain', count: keychains.total })
  })
})

describe('mock GET /models/{slug}/outputs pages as the backend does (#2290)', () => {
  it('answers newest first, a window after an id, and the whole count', async () => {
    const all = await api.listOutputsPage('name-keychain')
    expect(all.total).toBe(all.items.length)
    const created = all.items.map((o) => Date.parse(o.created_at))
    expect(created).toEqual([...created].sort((a, b) => b - a))
    const first = await api.listOutputsPage('name-keychain', { limit: 1 })
    expect(first).toEqual({ items: [all.items[0]], total: all.total })
    const second = await api.listOutputsPage('name-keychain', { limit: 1, after: all.items[0]!.id })
    expect(second.items).toEqual(all.items.slice(1, 2))
  })

  it('refuses to page after an output that is not listed', async () => {
    const caught = await api.listOutputsPage('name-keychain', { after: 'f'.repeat(32) }).catch((cause: unknown) => cause)
    expect(caught).toBeInstanceOf(ApiError)
    expect((caught as ApiError).status).toBe(409)
  })
})

describe('mock GET /models refuses a page past the backend cap (#5289 review)', () => {
  it('answers 422 for limit over 500', async () => {
    const filters = { q: '', tags: [] as string[], origin: 'all' as const, sort: 'name' as const }
    const refused = await api.listModelsPage(filters, { limit: 501 }).catch((cause: unknown) => cause)
    expect((refused as ApiError).status).toBe(422)
  })

  it('answers 422 for limit under 1, as the backend does', async () => {
    const filters = { q: '', tags: [] as string[], origin: 'all' as const, sort: 'name' as const }
    const refused = await api.listModelsPage(filters, { limit: 0 }).catch((cause: unknown) => cause)
    expect((refused as ApiError).status).toBe(422)
  })
})

describe("the mock refuses the tags TagFilter refuses, as sent (#5309, #5310 reviews)", () => {
  it('refuses an empty tag, as the route does (#5309 review)', async () => {
    const query = new URLSearchParams([['tag', ''], ['sort', 'name']])
    expect((await fetch(`/api/v1/models?${query}`)).status).toBe(422)
    expect((await fetch(`/api/v1/model-facets?${query}`)).status).toBe(422)
  })

  it('refuses a tag longer than the route takes, as the backend does (#5305 review)', async () => {
    const query = new URLSearchParams([['tag', 'x'.repeat(MAX_TAG_FILTER_CHARS + 1)], ['sort', 'name']])
    expect((await fetch(`/api/v1/models?${query}`)).status).toBe(422)
    expect((await fetch(`/api/v1/model-facets?${query}`)).status).toBe(422)
  })

  it('refuses more tags than the route takes, as sent', async () => {
    const filters = { q: '', tags: [] as string[], origin: 'all' as const, sort: 'name' as const }
    const query = new URLSearchParams([...Array.from({ length: MAX_TAG_FILTERS + 1 }, (_, n) => ['tag', `t${n}`]), ['sort', filters.sort]])
    expect((await fetch(`/api/v1/models?${query}`)).status).toBe(422)
  })
})

describe('a URL with more tags than MAX_TAGS that fold to MAX_TAGS (#5292 review)', () => {
  // 51 tags as typed, 50 once folded: the backend counts the list as sent.
  const tags = [...Array.from({ length: MAX_TAGS }, (_, n) => `t${n}`), 'T0']

  it('reads the models and the facets without a 422', async () => {
    const filters = { q: '', tags, origin: 'all' as const, sort: 'name' as const }
    await expect(api.listModelsPage(filters, { limit: 24 })).resolves.toEqual({ items: [], total: 0 })
    const facets = await api.modelFacets({ q: '', tags, origin: 'all' })
    expect(facets.matched).toBe(0)
  })
})

describe('mock PUT /print/printers/:id/bed-type, as the backend keys it (#5153)', () => {
  beforeEach(() => resetMockState())

  it('keeps the plate on the registry printer that links a Bambuddy id', async () => {
    await expect(api.putPrinterBedType(1, 'Cool Plate')).resolves.toEqual({
      printer_id: 1,
      printer: '00000000-0000-4000-8000-000000000001',
      bed_type: 'Cool Plate',
    })
  })

  it('refuses a Bambuddy id no registry printer links, and forgets nothing for it', async () => {
    await expect(api.putPrinterBedType(2, 'Cool Plate')).rejects.toMatchObject({ status: 404 })
    await expect(api.putPrinterBedType(2, null)).resolves.toEqual({ printer_id: 2, printer: null, bed_type: null })
  })

  it('refuses a Bambuddy id past the backend\u2019s integer column, forget or not', async () => {
    for (const id of ['2147483648', '99999999999999999999']) {
      await expect(api.putPrinterBedType(id, 'Cool Plate')).rejects.toMatchObject({ status: 404 })
      await expect(api.putPrinterBedType(id, null)).rejects.toMatchObject({ status: 404 })
    }
  })

  it('reads a Bambuddy id with leading zeros as the backend\u2019s int() does', async () => {
    await expect(api.putPrinterBedType('000000000001', 'Cool Plate')).resolves.toMatchObject({
      printer_id: 1,
      printer: '00000000-0000-4000-8000-000000000001',
    })
  })

  it('refuses a zero-padded id past the integer column, and reads all zeros as printer 0', async () => {
    await expect(api.putPrinterBedType('0002147483648', 'Cool Plate')).rejects.toMatchObject({ status: 404 })
    await expect(api.putPrinterBedType('0002147483648', null)).rejects.toMatchObject({ status: 404 })
    await expect(api.putPrinterBedType('00000000000', 'Cool Plate')).rejects.toMatchObject({ status: 404 })
    await expect(api.putPrinterBedType('00000000000', null)).resolves.toEqual({ printer_id: 0, printer: null, bed_type: null })
  })

  it('strips leading zeros before the length test: 15 digits can still be the largest id', async () => {
    await expect(api.putPrinterBedType('000002147483647', null)).resolves.toEqual({
      printer_id: 2147483647,
      printer: null,
      bed_type: null,
    })
  })

  it('refuses a registry id the registry does not hold, forget or not', async () => {
    await expect(api.putPrinterBedType('no-such-printer', 'Cool Plate')).rejects.toMatchObject({ status: 404 })
    await expect(api.putPrinterBedType('no-such-printer', null)).rejects.toMatchObject({ status: 404 })
  })

  it('keeps a LAN-only printer’s plate under its registry id', async () => {
    await expect(api.putPrinterBedType('00000000-0000-4000-8000-0000000000aa', 'Cool Plate')).resolves.toEqual({
      printer_id: null,
      printer: '00000000-0000-4000-8000-0000000000aa',
      bed_type: 'Cool Plate',
    })
  })
})
