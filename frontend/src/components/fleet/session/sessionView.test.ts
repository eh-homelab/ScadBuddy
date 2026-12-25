import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '../../../api/fleetSession'
import { githubRepo, groupTouches, isTextFile, lineDiff, madeAgain, threadOf } from './sessionView'

describe('githubRepo', () => {
  it('reads owner/repo from each form of a GitHub remote', () => {
    expect(githubRepo('https://github.com/eh-homelab/ScadBuddy')).toBe('eh-homelab/ScadBuddy')
    expect(githubRepo('https://github.com/eh-homelab/ScadBuddy.git')).toBe('eh-homelab/ScadBuddy')
    expect(githubRepo('git@github.com:eh-homelab/clusters.git')).toBe('eh-homelab/clusters')
    expect(githubRepo('ssh://git@github.com/eh-homelab/ScadBuddy.git')).toBe('eh-homelab/ScadBuddy')
  })

  it('has no repo for another host or no remote', () => {
    expect(githubRepo('https://gitlab.com/a/b.git')).toBeNull()
    expect(githubRepo('https://github.com.evil.example/a/b')).toBeNull()
    expect(githubRepo(null)).toBeNull()
  })
})

const ev = (over: Partial<SessionEvent>): SessionEvent => ({ cursor: '0:1', kind: 'person', at: null, ...over })

describe('threadOf', () => {
  it('puts each result under its call and keeps the rest in order', () => {
    const items = threadOf([
      ev({ kind: 'person', text: 'hi' }),
      ev({ kind: 'tool_call', tool_use_id: 'a', name: 'Read' }),
      ev({ kind: 'tool_call', tool_use_id: 'b', name: 'Agent' }),
      ev({ kind: 'tool_result', tool_use_id: 'a', text: 'body' }),
      ev({ kind: 'tool_result', tool_use_id: 'b', subagent: { agent_id: 'x', path: 'subagents/agent-x.jsonl' } }),
      ev({ kind: 'tool_result', tool_use_id: 'gone', text: 'orphan' }),
    ])
    expect(items.map((item) => item.event.kind)).toEqual(['person', 'tool_call', 'tool_call', 'tool_result'])
    expect(items[1]!.result?.text).toBe('body')
    expect(items[2]!.result?.subagent?.agent_id).toBe('x')
    // A result whose call is on an earlier page stands alone.
    expect(items[3]!.event.text).toBe('orphan')
  })
})

describe('lineDiff', () => {
  it('keeps the shared lines and marks the removed and added ones', () => {
    expect(lineDiff('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual([
      { op: ' ', text: 'a' },
      { op: '-', text: 'b' },
      { op: '+', text: 'B' },
      { op: ' ', text: 'c' },
      { op: '+', text: 'd' },
    ])
  })

  it('shows a write as every line added', () => {
    expect(lineDiff('', 'x\ny')).toEqual([
      { op: '+', text: 'x' },
      { op: '+', text: 'y' },
    ])
  })
})

describe('groupTouches', () => {
  it('groups a path’s tools, the latest path first, and says whether it was edited', () => {
    const groups = groupTouches([
      { path: '/a', tool: 'Read', count: 2, first_at: '2026-12-01T00:00:00Z', last_at: '2026-12-01T00:05:00Z' },
      { path: '/b', tool: 'Bash', count: 1, first_at: '2026-12-01T00:00:00Z', last_at: '2026-12-01T00:01:00Z' },
      { path: '/a', tool: 'Edit', count: 1, first_at: '2026-12-01T00:02:00Z', last_at: '2026-12-01T00:09:00Z' },
    ])
    expect(groups.map((g) => [g.path, g.tools.map((t) => `${t.tool}×${t.count}`), g.edited])).toEqual([
      ['/a', ['Edit×1', 'Read×2'], true],
      ['/b', ['Bash×1'], false],
    ])
  })
})

describe('isTextFile', () => {
  it('reads text types and text names as text', () => {
    expect(isTextFile({ path: 'scratchpad/notes.md', media_type: 'application/octet-stream' })).toBe(true)
    expect(isTextFile({ path: 'tasks/x.output', media_type: 'text/plain' })).toBe(true)
    expect(isTextFile({ path: 'paste-cache/abc', media_type: 'application/json' })).toBe(true)
    expect(isTextFile({ path: 'uploads/a.png', media_type: 'image/png' })).toBe(false)
  })
})

describe('madeAgain', () => {
  const kept = (...paths: string[]) => {
    const left = madeAgain(paths.map((path) => ({ path })))
    return paths.filter((path) => !left.has(path))
  }

  it('is a file under a package dir at any depth', () => {
    expect(
      kept(
        'scratchpad/node_modules/left-pad/index.js',
        'scratchpad/venv/lib/site-packages/x.py',
        'scratchpad/__pycache__/x.pyc',
        'scratchpad/node_modules',
        'scratchpad/my_node_modules/x.js',
      ),
    ).toEqual(['scratchpad/node_modules', 'scratchpad/my_node_modules/x.js'])
  })

  it('is a file in a cache or a cargo target, but never the whole scratchpad', () => {
    expect(
      kept(
        'scratchpad/CACHEDIR.TAG',
        'scratchpad/out/CACHEDIR.TAG',
        'scratchpad/out/debug/app',
        'scratchpad/rs/target/.rustc_info.json',
        'scratchpad/rs/target/debug/app',
        'scratchpad/rs/main.rs',
      ),
    ).toEqual(['scratchpad/CACHEDIR.TAG', 'scratchpad/rs/main.rs'])
  })

  it('is a file in an unpacked Zig release, but not in a checkout of its repo', () => {
    expect(kept('scratchpad/zig-0.17.1/lib/std/std.zig', 'scratchpad/zig-0.17.1/LICENSE', 'scratchpad/src/.git/HEAD', 'scratchpad/src/lib/std/std.zig')).toEqual([
      'scratchpad/src/.git/HEAD',
      'scratchpad/src/lib/std/std.zig',
    ])
  })

  it('is a file in a Go vendor dir outside a git checkout', () => {
    expect(
      kept(
        'scratchpad/check/modules.txt',
        'scratchpad/check/github.com/a/b/b.go',
        'scratchpad/notes/modules.txt',
        'scratchpad/mine/modules.txt',
        'scratchpad/mine/my.project/a.txt',
        'scratchpad/mine/todo.txt',
        'scratchpad/repo/.git/HEAD',
        'scratchpad/repo/vendor/modules.txt',
        'scratchpad/repo/vendor/github.com/a/b/patched.go',
      ),
    ).toEqual([
      'scratchpad/notes/modules.txt',
      'scratchpad/mine/modules.txt',
      'scratchpad/mine/my.project/a.txt',
      'scratchpad/mine/todo.txt',
      'scratchpad/repo/.git/HEAD',
      'scratchpad/repo/vendor/modules.txt',
      'scratchpad/repo/vendor/github.com/a/b/patched.go',
    ])
  })

  it("keeps a person's uploads, but for node_modules", () => {
    expect(kept('uploads/c/CACHEDIR.TAG', 'uploads/c/x', 'uploads/c/node_modules/x.js')).toEqual(['uploads/c/CACHEDIR.TAG', 'uploads/c/x'])
  })
})
