import { readFileSync } from 'node:fs'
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

  // fleetd's own test runs the same vectors (`tools/go/fleetd/internal/discover/made_again_vectors_test.go`).
  const { cases } = JSON.parse(readFileSync(`${import.meta.dirname}/../../../../../tools/go/fleetd/testdata/made-again-vectors.json`, 'utf8')) as {
    cases: { name: string; files: Record<string, string>; uploaded: string[]; listed: string[] }[]
  }

  it.each(cases)('hides what fleetd leaves out, where the paths say it, and nothing it uploads: $name', ({ files, uploaded, listed }) => {
    const all = Object.keys(files)
    expect(kept(...all)).toEqual(all.filter((path) => uploaded.includes(path) || listed.includes(path)))
    expect(kept(...uploaded)).toEqual(uploaded)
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
})
