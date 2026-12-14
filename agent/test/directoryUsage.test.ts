import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionDirectory } from '../src/workspace/directory.js'
import { DEFAULT_WORKSPACE_MAX_BYTES, type WorkspaceLimits } from '../src/workspace/store.js'

// A session directory's check reads the workspace cap from the API: a read the API refuses or answers late
// (a 401 while the credential renews, a refused connection while it restarts) is no reason
// to stop the turn, so the last cap read is used.
function directory(limits: () => Promise<WorkspaceLimits>): SessionDirectory {
  const files = { limits, maxFiles: 5000 } as unknown as ConstructorParameters<typeof SessionDirectory>[0]
  return new SessionDirectory(files, os.tmpdir(), { capReadTimeoutMs: 50 })
}

async function placement() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'usage-'))
  await writeFile(path.join(dir, 'a.txt'), Buffer.alloc(300))
  return { sessionId: 'c0ffee00-0000-4000-8000-000000000000', dir, base: new Map<string, string>() }
}

describe('SessionDirectory.usage', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('uses the last cap read when the API refuses the setting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let answer: () => Promise<WorkspaceLimits> = async () => ({ fileMaxBytes: 100, workspaceMaxBytes: 1000 })
    const dirs = directory(() => answer())
    const at = await placement()
    expect(await dirs.usage(at)).toMatchObject({ bytes: 300, cap: 1000 })
    answer = () => Promise.reject(new Error('the backend refused settings (HTTP 401: This route needs a service credential.)'))
    expect(await dirs.usage(at)).toMatchObject({ bytes: 300, cap: 1000 })
    expect(warn.mock.calls.flat().join('\n')).toContain('the workspace cap could not be read')
    // Logged once per outage, not at every check.
    await dirs.usage(at)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('uses the last cap read when the read hangs, and takes a late answer as the next cap', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let answer: () => Promise<WorkspaceLimits> = async () => ({ fileMaxBytes: 100, workspaceMaxBytes: 1000 })
    const dirs = directory(() => answer())
    const at = await placement()
    await dirs.usage(at)
    let late: (limits: WorkspaceLimits) => void = () => {}
    answer = () => new Promise((resolve) => (late = resolve))
    expect(await dirs.usage(at)).toMatchObject({ bytes: 300, cap: 1000 })
    expect(warn.mock.calls.flat().join('\n')).toContain('no answer within 50 ms')
    late({ fileMaxBytes: 100, workspaceMaxBytes: 2000 })
    answer = () => new Promise(() => {})
    expect(await dirs.usage(at)).toMatchObject({ cap: 2000 })
  })

  it("keeps a newer read's cap when an older read answers after it", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let older: (limits: WorkspaceLimits) => void = () => {}
    let answer: () => Promise<WorkspaceLimits> = () => new Promise((resolve) => (older = resolve))
    const dirs = directory(() => answer())
    const at = await placement()
    await dirs.usage(at)
    answer = async () => ({ fileMaxBytes: 100, workspaceMaxBytes: 2000 })
    expect(await dirs.usage(at)).toMatchObject({ cap: 2000 })
    older({ fileMaxBytes: 100, workspaceMaxBytes: 1000 })
    answer = () => new Promise(() => {})
    expect(await dirs.usage(at)).toMatchObject({ cap: 2000 })
  })

  it("gives an older read's caller the newer cap when the older answers second, within its time (#10443)", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    let older: (limits: WorkspaceLimits) => void = () => {}
    let answer: () => Promise<WorkspaceLimits> = () => new Promise((resolve) => (older = resolve))
    const dirs = directory(() => answer())
    const at = await placement()
    const first = dirs.usage(at)
    answer = async () => ({ fileMaxBytes: 100, workspaceMaxBytes: 2000 })
    expect(await dirs.usage(at)).toMatchObject({ cap: 2000 })
    older({ fileMaxBytes: 100, workspaceMaxBytes: 1000 })
    expect(await first).toMatchObject({ cap: 2000 })
  })

  it('uses the default cap when no read has been answered yet', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const dirs = directory(() => Promise.reject(new Error('the backend is not up yet (settings: ECONNREFUSED)')))
    expect(await dirs.usage(await placement())).toMatchObject({ bytes: 300, cap: DEFAULT_WORKSPACE_MAX_BYTES })
  })
})
