/// <reference types="node" />
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { printRunPoll } from '../api/client'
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

const START = `/api/v1/print/outputs/${output.id}/printer-export`
const FILE = `/api/v1/print/outputs/${output.id}/printer-exports/${'e'.repeat(64)}/printer.3mf`
/** A finished export, as the start or its operation answers it. */
const made = { name: 'réagan-printer.3mf', url: FILE, size: 3, sha256: 'e'.repeat(64) }
const operation = {
  id: 'op1',
  kind: 'printer_export',
  subject: `printer_export:${output.id}`,
  status: 'running',
  result: null,
  error: null,
  created_at: '2026-12-10T12:00:00Z',
  finished_at: null,
}

/** `fetch` answering each address from its own list, in order; the last answer of a list repeats. */
function serving(answers: Record<string, (() => Response)[]>) {
  const asked: { url: string; method: string; key: string | null }[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = String(input)
    asked.push({ url, method: init?.method ?? 'GET', key: new Headers(init?.headers).get('Idempotency-Key') })
    const list = answers[url]
    if (!list?.length) return Promise.reject(new TypeError(`no answer for ${url}`))
    const answer = list.length > 1 ? list.shift()! : list[0]!
    return Promise.resolve(answer())
  })
  return asked
}

const interval = printRunPoll.intervalMs

beforeEach(() => {
  printRunPoll.intervalMs = 1
})

afterEach(() => {
  printRunPoll.intervalMs = interval
  vi.mocked(downloadBlob).mockReset()
  vi.restoreAllMocks()
})

describe('downloadOutput (#10192)', () => {
  it('reads the saved file from its own route and names it when the server does not', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Blob(['3mf'])))
    const { saved } = saving()

    await expect(downloadOutput(output, 'file')).resolves.toBe(`name-keychain-${output.id}.3mf`)

    expect(fetched).toHaveBeenCalledWith(`/api/v1/outputs/${output.id}/model.3mf`)
    expect(saved).toEqual([`name-keychain-${output.id}.3mf`])
  })

  it('starts the export for the printer, follows it, then reads the file it names (#10194)', async () => {
    const asked = serving({
      [START]: [() => Response.json(operation, { status: 202 })],
      '/api/v1/operations/op1': [
        () => Response.json(operation),
        () => Response.json({ ...operation, status: 'succeeded', result: made }),
      ],
      [FILE]: [() => new Response(new Blob(['3mf']))],
    })
    const { saved } = saving()
    const making = vi.fn(() => {
      // Told once the start was accepted, before the file is read.
      expect(asked.map((request) => request.url)).toEqual([START])
    })

    await expect(downloadOutput(output, 'printer', making)).resolves.toBe('réagan-printer.3mf')

    expect(making).toHaveBeenCalledTimes(1)
    expect(asked.map((request) => `${request.method} ${request.url}`)).toEqual([
      `POST ${START}`,
      'GET /api/v1/operations/op1',
      'GET /api/v1/operations/op1',
      `GET ${FILE}`,
    ])
    expect(asked[0]!.key).toMatch(/^[0-9a-f]{32}$/)
    expect(saved).toEqual(['réagan-printer.3mf'])
  })

  it('reads the file at once when the start answers the finished export, and tells no wait', async () => {
    serving({ [START]: [() => Response.json(made)], [FILE]: [() => new Response(new Blob(['3mf']))] })
    saving()
    const making = vi.fn()

    await expect(downloadOutput(output, 'printer', making)).resolves.toBe('réagan-printer.3mf')

    expect(making).not.toHaveBeenCalled()
  })

  it('sends the start again with the same key when its answer never came', async () => {
    const asked = serving({
      [START]: [() => new Response('bad gateway', { status: 502 }), () => Response.json(made)],
      [FILE]: [() => new Response(new Blob(['3mf']))],
    })
    saving()

    await expect(downloadOutput(output, 'printer')).resolves.toBe('réagan-printer.3mf')

    const starts = asked.filter((request) => request.url === START)
    expect(starts).toHaveLength(2)
    expect(starts[1]!.key).toBe(starts[0]!.key)
  })

  it('saves under the name the file is sent with', async () => {
    serving({
      [START]: [() => Response.json(made)],
      [FILE]: [
        () =>
          new Response(new Blob(['3mf']), {
            headers: { 'content-disposition': `attachment; filename*=utf-8''sent-printer.3mf` },
          }),
      ],
    })
    saving()

    await expect(downloadOutput(output, 'printer')).resolves.toBe('sent-printer.3mf')
  })

  it.each(OUTPUT_DOWNLOADS.map((way) => [way.kind, way.label] as const))(
    "says the server's reason when the %s is refused",
    async (kind, label) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(() =>
        Promise.resolve(
          Response.json({ title: 'Unprocessable', status: 422, detail: 'Slot 2 has no spool.' }, { status: 422 }),
        ),
      )
      saving()

      const failure = await downloadOutput(output, kind).catch((cause: unknown) => cause)

      expect(failure).toBeInstanceOf(OutputDownloadError)
      expect((failure as Error).message).toBe(`${label} failed: Slot 2 has no spool.`)
    },
  )

  it("says the reason of an export that failed after it started, and of a file that is gone", async () => {
    saving()
    const error = { title: 'Unprocessable', status: 422, detail: 'Slot 2 has no spool.' }
    serving({
      [START]: [() => Response.json(operation, { status: 202 })],
      '/api/v1/operations/op1': [() => Response.json({ ...operation, status: 'failed', error })],
    })
    await expect(downloadOutput(output, 'printer')).rejects.toThrow(
      'Download for printer failed: Slot 2 has no spool.',
    )
    vi.restoreAllMocks()
    serving({
      [START]: [() => Response.json(made)],
      [FILE]: [() => Response.json({ title: 'Not Found', status: 404, detail: 'Start it again.' }, { status: 404 })],
    })
    await expect(downloadOutput(output, 'printer')).rejects.toThrow('Download for printer failed: Start it again.')
  })

  it('says the download failed when the server gives no reason, or does not answer', async () => {
    saving()
    serving({ [START]: [() => new Response('gateway timeout', { status: 504 })] })
    await expect(downloadOutput(output, 'printer')).rejects.toThrow('Download for printer failed.')
    vi.restoreAllMocks()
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
    // `api/client.ts` builds the saved file's address and starts the export for the
    // printer; nothing else may ask for them, or a new place could offer the saved 3MF
    // without the project for the printer.
    expect(naming(/\bapi\s*\.\s*(?:downloadUrl|startPrinterExport)\b/)).toEqual(['lib/outputDownload.ts'])
    expect(naming(/\/model\.3mf\b|\/printer-export\b/)).toEqual(['api/client.ts'])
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
