import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BUILTINS } from '../src/builtins/server.js'
import { CONFLICT_REASON, OUTPUT_MAX_CHARS, runShell, sandboxStarter, type ShellContext } from '../src/builtins/sandboxShell.js'
import { runInSandbox, type Sandboxes } from '../src/sandbox/client.js'
import { UNTRUSTED_KEY } from '../src/safety/untrusted.js'
import { LocalSandboxes } from './support/sandbox.js'
import { flushTracing, resetTracing, testTracing } from './support/tracing.js'

const SESSION = '00000000-0000-4000-8000-000000000001'
const limits = { fileMaxBytes: 1024 * 1024, workspaceMaxBytes: 4 * 1024 * 1024 }

describe('Bash in the session sandbox', () => {
  let dir: string
  let sandboxes: LocalSandboxes
  let ctx: ShellContext
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'session-'))
    sandboxes = new LocalSandboxes()
    ctx = { sandboxes, sessionId: SESSION, dir, limits: async () => limits, signal: AbortSignal.timeout(60_000) }
  })
  afterEach(async () => {
    await sandboxes.close()
    await rm(dir, { recursive: true, force: true })
  })

  const content = (text: string) => JSON.parse(text)[UNTRUSTED_KEY].content as Record<string, unknown>

  it("syncs the session's files in, runs the command, and brings its changes back", async () => {
    await writeFile(path.join(dir, 'keep.txt'), 'kept')
    await writeFile(path.join(dir, 'change.txt'), 'old')
    await writeFile(path.join(dir, 'gone.txt'), 'bye')
    const result = await runShell(ctx, 'bash', {
      command:
        'cat keep.txt; echo new > change.txt; rm gone.txt; mkdir -p out && echo made > out/made.txt; ' +
        'mkdir -p node_modules/x && echo s > node_modules/x/i.js; mkdir .cache && echo c > .cache/c',
    })
    expect(result.isError).toBeUndefined()
    const body = content(result.text)
    expect(body).toMatchObject({ exit_code: 0, stdout: 'kept', stderr: '' })
    expect((body.files_changed as string[]).sort()).toEqual(['change.txt', 'out/made.txt'])
    expect(body.files_removed).toEqual(['gone.txt'])
    expect(await readFile(path.join(dir, 'change.txt'), 'utf8')).toBe('new\n')
    expect(await readFile(path.join(dir, 'out/made.txt'), 'utf8')).toBe('made\n')
    await expect(readFile(path.join(dir, 'gone.txt'))).rejects.toThrow()
    await expect(readFile(path.join(dir, 'node_modules/x/i.js'))).rejects.toThrow()
    await expect(readFile(path.join(dir, '.cache/c'))).rejects.toThrow()
    // The scratch tree stays in the sandbox for the next call.
    const again = content((await runShell(ctx, 'bash', { command: 'cat node_modules/x/i.js' })).text)
    expect(again.stdout).toBe('s\n')
  })

  it('records the sync in and the sync back as spans, with their counts (#8360)', async () => {
    const spans = testTracing()
    await resetTracing()
    await writeFile(path.join(dir, 'a.txt'), 'a')
    await writeFile(path.join(dir, 'b.txt'), 'b')
    await runShell(ctx, 'bash', { command: 'echo new > c.txt; rm a.txt' })
    await flushTracing()
    const named = (name: string) => spans.getFinishedSpans().filter((span) => span.name === name)
    expect(named('agent.sandbox.sync_in').map((span) => span.attributes)).toEqual([
      { 'scadbuddy.sandbox.sent': 2, 'scadbuddy.sandbox.deleted': 0, 'scadbuddy.sandbox.not_sent': 0, 'scadbuddy.sandbox.pulled': 0 },
    ])
    expect(named('agent.sandbox.sync_back').map((span) => span.attributes)).toEqual([
      { 'scadbuddy.sandbox.brought_back': 1, 'scadbuddy.sandbox.removed': 1, 'scadbuddy.sandbox.left': 0 },
    ])
  })

  it('makes the sandbox match the session directory before each command', async () => {
    await runShell(ctx, 'bash', { command: 'echo one > a.txt' })
    // Written by Claude Code's own Write between two Bash calls; a.txt removed by the session.
    await writeFile(path.join(dir, 'b.txt'), 'two')
    await rm(path.join(dir, 'a.txt'))
    const body = content((await runShell(ctx, 'bash', { command: 'ls' })).text)
    expect(body.stdout).toBe('b.txt\n')
  })

  it("pulls the turn's workspace into the session directory before each command and slot start, and names its conflicts (#8360)", async () => {
    let pulls = 0
    const pulling: ShellContext = {
      ...ctx,
      // What the turn host's pull does: a workspace write made during the turn lands in the directory.
      pull: async () => {
        pulls += 1
        await mkdir(path.join(dir, 'uploads'), { recursive: true })
        await writeFile(path.join(dir, 'uploads', 'photo.txt'), `upload ${pulls}`)
        return { written: ['uploads/photo.txt'], removed: [], conflicts: ['mine.txt'] }
      },
    }
    const body = content((await runShell(pulling, 'bash', { command: 'cat uploads/photo.txt' })).text)
    expect(body.stdout).toBe('upload 1')
    expect(body.workspace_conflicts).toEqual([{ path: 'mine.txt', reason: CONFLICT_REASON }])
    const started = await sandboxStarter(pulling).start('bash', 'cat uploads/photo.txt', 5_000)
    expect(pulls).toBe(2)
    expect(started.conflicts).toEqual(['mine.txt'])
    await sandboxStarter(pulling).stop(started.slot.id)
  })

  it('never writes a file back through a link in the session directory', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'outside-'))
    try {
      await symlink(outside, path.join(dir, 'out'))
      await runShell(ctx, 'bash', { command: 'mkdir -p out && echo x > out/f.txt' })
      await expect(readFile(path.join(outside, 'f.txt'))).rejects.toThrow()
      expect(await readFile(path.join(dir, 'out/f.txt'), 'utf8')).toBe('x\n')
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('leaves a file past the per-file cap in the sandbox and says so', async () => {
    ctx.limits = async () => ({ fileMaxBytes: 10, workspaceMaxBytes: 1000 })
    const body = content((await runShell(ctx, 'bash', { command: 'head -c 100 /dev/zero > big.bin' })).text)
    expect(body.files_left_in_sandbox).toEqual([{ path: 'big.bin', reason: expect.stringContaining('per-file cap') }])
    await expect(readFile(path.join(dir, 'big.bin'))).rejects.toThrow()
  })

  it('keeps a file it left in the sandbox for the next commands, until the session changes its copy', async () => {
    ctx.limits = async () => ({ fileMaxBytes: 10, workspaceMaxBytes: 1000 })
    await writeFile(path.join(dir, 'grown.txt'), 'small')
    const first = content((await runShell(ctx, 'bash', { command: 'head -c 100 /dev/zero > big.bin; head -c 100 /dev/zero > grown.txt' })).text)
    const left = first.files_left_in_sandbox as { path: string; reason: string }[]
    expect(left.map((l) => l.path).sort()).toEqual(['big.bin', 'grown.txt'])
    expect(left[0]!.reason).toContain('stays in the sandbox')
    // Neither deleted nor reverted by the next command's sync in.
    const next = content((await runShell(ctx, 'bash', { command: 'wc -c < big.bin; wc -c < grown.txt' })).text)
    expect(next.stdout).toBe('100\n100\n')
    expect(next.files_removed).toBeUndefined()
    expect(await readFile(path.join(dir, 'grown.txt'), 'utf8')).toBe('small')
    // Another worker (nothing of this one's memory): the pod's own record keeps the files all the same.
    const elsewhere = await runInSandbox({ sandboxes, sessionId: SESSION, dir, limits: { fileMaxBytes: 10, workspaceMaxBytes: 1000 }, signal: AbortSignal.timeout(30_000) }, 'bash', 'wc -c < big.bin', 5_000)
    expect(elsewhere.result.stdout).toBe('100\n')
    // A new pod starts from the session's files alone.
    const fresh = new LocalSandboxes()
    try {
      const run = await runInSandbox({ sandboxes: fresh, sessionId: SESSION, dir, limits: { fileMaxBytes: 10, workspaceMaxBytes: 1000 }, signal: AbortSignal.timeout(30_000) }, 'bash', 'ls; cat grown.txt', 5_000)
      expect(run.result.stdout).toBe('grown.txt\nsmall')
    } finally {
      await fresh.close()
    }
    // Once the session writes its own copy, that copy counts again.
    await writeFile(path.join(dir, 'grown.txt'), 'mine')
    const after = content((await runShell(ctx, 'bash', { command: 'cat grown.txt' })).text)
    expect(after.stdout).toBe('mine')
  })

  it("deletes the sandbox's older copy of a session file past the per-file cap, and says the command did not see it", async () => {
    ctx.limits = async () => ({ fileMaxBytes: 10, workspaceMaxBytes: 1000 })
    await writeFile(path.join(dir, 'grown.txt'), 'old')
    expect(content((await runShell(ctx, 'bash', { command: 'cat grown.txt' })).text).stdout).toBe('old')
    // The session's copy grows past the cap (Claude Code's own Write, say): the pod's older copy must not stand in for it.
    await writeFile(path.join(dir, 'grown.txt'), 'x'.repeat(100))
    const body = content((await runShell(ctx, 'bash', { command: 'cat grown.txt' })).text)
    expect(body.stdout).toBe('')
    expect(body.stderr).toContain('No such file')
    expect(body.files_not_in_sandbox).toEqual([{ path: 'grown.txt', reason: expect.stringContaining('per-file cap of 10 bytes') }])
    expect(body.files_removed).toBeUndefined()
    expect(await readFile(path.join(dir, 'grown.txt'), 'utf8')).toBe('x'.repeat(100))
  })

  it("keeps the sandbox's own copy of a file past the cap that it left there, over the session's copy past the cap", async () => {
    ctx.limits = async () => ({ fileMaxBytes: 10, workspaceMaxBytes: 1000 })
    await writeFile(path.join(dir, 'big.txt'), 'x'.repeat(100))
    // The command makes its own copy past the cap: it stays in the pod, kept while the session's copy is unchanged.
    const first = content((await runShell(ctx, 'bash', { command: 'head -c 50 /dev/zero > big.txt' })).text)
    expect(first.files_not_in_sandbox).toEqual([{ path: 'big.txt', reason: expect.stringContaining('per-file cap') }])
    expect(first.files_left_in_sandbox).toEqual([{ path: 'big.txt', reason: expect.stringContaining('stays in the sandbox') }])
    // The kept copy is neither deleted nor named as missing by the next sync in.
    const next = content((await runShell(ctx, 'bash', { command: 'wc -c < big.txt' })).text)
    expect(next.stdout).toBe('50\n')
    expect(next.files_not_in_sandbox).toBeUndefined()
    expect(await readFile(path.join(dir, 'big.txt'), 'utf8')).toBe('x'.repeat(100))
    // The session's copy changes while still past the cap (Claude Code's own Write): the kept copy no longer stands in for it.
    await writeFile(path.join(dir, 'big.txt'), 'y'.repeat(200))
    const changed = content((await runShell(ctx, 'bash', { command: 'cat big.txt' })).text)
    expect(changed.stderr).toContain('No such file')
    expect(changed.files_not_in_sandbox).toEqual([{ path: 'big.txt', reason: expect.stringContaining('per-file cap') }])
    expect(await readFile(path.join(dir, 'big.txt'), 'utf8')).toBe('y'.repeat(200))
  })

  it('names the paths a command made that never come back', async () => {
    const body = content(
      (await runShell(ctx, 'bash', { command: "echo x > 'my notes.txt'; mkdir -p a/b/c/d && echo y > a/b/c/d/e.txt; echo z > .hidden" })).text,
    )
    const left = body.files_left_in_sandbox as { path: string; reason: string }[]
    expect(left.map((l) => l.path).sort()).toEqual(['.hidden', 'a/b/c/d/', 'my notes.txt'])
    expect(left[0]!.reason).toContain('never comes back')
    // Named once: the next command's result does not repeat them.
    const again = content((await runShell(ctx, 'bash', { command: 'true' })).text)
    expect(again.files_left_in_sandbox).toBeUndefined()
  })

  it('reports a failing command as an error with its exit code and cuts long output', async () => {
    const failed = await runShell(ctx, 'bash', { command: 'echo no >&2; exit 2' })
    expect(failed.isError).toBe(true)
    expect(content(failed.text)).toMatchObject({ exit_code: 2, stderr: 'no\n' })
    const long = content((await runShell(ctx, 'bash', { command: `head -c ${OUTPUT_MAX_CHARS + 50} /dev/zero | tr '\\0' a` })).text)
    expect((long.stdout as string).length).toBe(OUTPUT_MAX_CHARS)
    expect(long.stdout_cut).toContain(`${OUTPUT_MAX_CHARS + 50} bytes`)
  })

  it('says a command that ran out of time was killed', async () => {
    const body = content((await runShell(ctx, 'bash', { command: 'sleep 20', timeout: 300 })).text)
    expect(body.timed_out).toContain('300 ms')
  })

  it("answers an error when the session's sandbox cannot be had", async () => {
    const broken: Sandboxes = { acquire: async () => Promise.reject(new Error('no pod')) }
    const result = await runShell({ ...ctx, sandboxes: broken }, 'bash', { command: 'true' })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('no pod') })
  })

  it('looks for the pod again once when a known one stopped answering', async () => {
    let calls = 0
    const live = await sandboxes.acquire(SESSION)
    const released: string[] = []
    const flaky: Sandboxes = {
      acquire: async () => (++calls === 1 ? { url: 'http://127.0.0.1:1', token: live.token } : live),
      release: (_s, e) => released.push(e.url),
    }
    const run = await runInSandbox({ sandboxes: flaky, sessionId: SESSION, dir, limits, signal: AbortSignal.timeout(30_000) }, 'bash', 'echo hi', 5_000)
    expect(run.result.stdout).toBe('hi\n')
    expect(released).toEqual(['http://127.0.0.1:1'])
  })

  it('runs one call at a time per session', async () => {
    const a = runShell(ctx, 'bash', { command: 'echo a >> log.txt; sleep 0.5; echo a2 >> log.txt' })
    const b = runShell(ctx, 'bash', { command: 'echo b >> log.txt' })
    await Promise.all([a, b])
    expect(await readFile(path.join(dir, 'log.txt'), 'utf8')).toBe('a\na2\nb\n')
  })

  it('is served as Bash and PowerShell, and says so when no sandbox is set up', async () => {
    expect(BUILTINS.Bash).toBeDefined()
    expect(BUILTINS.PowerShell).toBeDefined()
    const result = await BUILTINS.Bash!.run({ web: undefined as never }, { command: 'true' } as never)
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('no sandbox') })
  })

  // pwsh's first start on a busy hosted runner can pass the 20 s default (#6066); the
  // run's own signal allows 60 s.
  it.skipIf(!process.env.PATH?.split(':').some((p) => p && existsSync(path.join(p, 'pwsh'))))('runs PowerShell', async () => {
    await mkdir(dir, { recursive: true })
    const body = content((await runShell(ctx, 'pwsh', { command: 'Write-Output (1 + 2)' })).text)
    expect(body).toMatchObject({ exit_code: 0, stdout: '3\n' })
  }, 60_000)
})
