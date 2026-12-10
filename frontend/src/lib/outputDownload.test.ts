/// <reference types="node" />
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as embed from './embed'
import { DownloadBlockedError, DownloadWindowClosedError, downloadBlob } from './embed'
import { OUTPUT_DOWNLOADS, OutputDownloadError, downloadOutput } from './outputDownload'

vi.mock('./embed', async (original) => ({
  ...(await original<typeof embed>()),
  downloadBlob: vi.fn(),
}))

const output = { id: 'a'.repeat(32), slug: 'name-keychain' }

/** `downloadBlob` as it runs outside a frame: load the file, then ask for its name. */
function saving(): { saved: string[] } {
  const saved: string[] = []
  vi.mocked(downloadBlob).mockImplementation(async (load, filename) => {
    await load()
    saved.push(typeof filename === 'function' ? filename() : filename)
  })
  return { saved }
}

afterEach(() => {
  vi.mocked(downloadBlob).mockReset()
  vi.restoreAllMocks()
})

describe('downloadOutput (#10192)', () => {
  it.each([
    ['file', `/api/v1/outputs/${output.id}/model.3mf`, `name-keychain-${output.id}.3mf`],
    ['printer', `/api/v1/print/outputs/${output.id}/printer.3mf`, `name-keychain-${output.id}-printer.3mf`],
  ] as const)('reads the %s from its own route and names it when the server does not', async (kind, url, name) => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Blob(['3mf'])))
    const { saved } = saving()

    await expect(downloadOutput(output, kind)).resolves.toBe(name)

    expect(fetched).toHaveBeenCalledWith(url)
    expect(saved).toEqual([name])
  })

  it('saves under the name the server gives', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new Blob(['3mf']), {
        headers: { 'content-disposition': `attachment; filename*=utf-8''r%C3%A9agan-printer.3mf` },
      }),
    )
    saving()

    await expect(downloadOutput(output, 'printer')).resolves.toBe('réagan-printer.3mf')
  })

  it.each(OUTPUT_DOWNLOADS.map((way) => [way.kind, way.label] as const))(
    "says the server's reason when the %s is refused",
    async (kind, label) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        Response.json({ title: 'Unprocessable', status: 422, detail: 'Slot 2 has no spool.' }, { status: 422 }),
      )
      saving()

      const failure = await downloadOutput(output, kind).catch((cause: unknown) => cause)

      expect(failure).toBeInstanceOf(OutputDownloadError)
      expect((failure as Error).message).toBe(`${label} failed: Slot 2 has no spool.`)
    },
  )

  it('says the download failed when the server gives no reason, or does not answer', async () => {
    saving()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('gateway timeout', { status: 504 }))
    await expect(downloadOutput(output, 'printer')).rejects.toThrow('Download for printer failed.')
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(downloadOutput(output, 'file')).rejects.toThrow('Download failed.')
  })

  it("says a blocked or closed popup's own sentence", async () => {
    vi.mocked(downloadBlob).mockRejectedValueOnce(new DownloadBlockedError())
    await expect(downloadOutput(output, 'printer')).rejects.toThrow(new DownloadBlockedError().message)
    vi.mocked(downloadBlob).mockRejectedValueOnce(new DownloadWindowClosedError())
    await expect(downloadOutput(output, 'file')).rejects.toThrow(new DownloadWindowClosedError().message)
  })
})

// Read from disk: these are checks on the source.
const src = join(import.meta.dirname, '..')

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? files(path) : [path]
  })
}

/** The app's own source: no test, no mock, no generated file. */
const sources = files(src)
  .map((path) => relative(src, path).replaceAll('\\', '/'))
  .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) && !/^(?:mocks|test)\//.test(path))
  .filter((path) => !path.endsWith('.d.ts'))

function naming(pattern: RegExp): string[] {
  return sources.filter((path) => pattern.test(readFileSync(join(src, path), 'utf8'))).sort()
}

describe('one place downloads an output (#10192)', () => {
  it('only this module names the routes', () => {
    // `api/client.ts` builds the two addresses; nothing else may ask for them, or a new
    // place could offer the saved 3MF without the project for the printer.
    expect(naming(/\bapi\s*\.\s*(?:downloadUrl|printerDownloadUrl)\b/)).toEqual(['lib/outputDownload.ts'])
    expect(naming(/\/(?:model|printer)\.3mf\b/)).toEqual(['api/client.ts'])
  })

  it('only the shared buttons draw the list, and only they and the action bar hold its state', () => {
    expect(naming(/\b(?:OUTPUT_DOWNLOADS|downloadOutput)\b/)).toEqual([
      'components/OutputDownloads.tsx',
      'lib/outputDownload.ts',
    ])
    expect(naming(/\buseOutputDownloads\b/)).toEqual([
      'components/ActionBar.tsx',
      'components/OutputDownloads.tsx',
      'lib/outputDownload.ts',
    ])
  })
})
