import { describe, expect, it } from 'vitest'
import { ancestorsOf, dirTree, isWorktree, type DirNode } from './dirTree'

const shape = (nodes: DirNode[]): unknown => nodes.map((node) => [node.label, node.known, shape(node.children)])

describe('isWorktree (#10866)', () => {
  it.each([
    ['/home/elan/repos/ScadBuddy/.claude/worktrees/agent-a1b2', true],
    ['/home/elan/repos/ScadBuddy/.worktrees/fix-x', true],
    ['/home/elan/repos/ScadBuddy/worktrees/fix-x', true],
    ['/home/elan/repos/ScadBuddy', false],
    ['/home/elan/worktrees', false],
    ['/home/elan/repos/ScadBuddy-wt/fleet', false],
  ])('%s is %s', (path, worktree) => expect(isWorktree(path)).toBe(worktree))
})

describe('dirTree (#10866)', () => {
  it('folds a chain with no known folder into one row and sorts each level', () => {
    const tree = dirTree(['/home/elan/repos/eh-homelab/ScadBuddy', '/home/elan/repos/eh-homelab/clusters', '/srv/ci/ScadBuddy'])
    expect(shape(tree)).toEqual([
      [
        '/home/elan/repos/eh-homelab',
        false,
        [
          ['clusters', true, []],
          ['ScadBuddy', true, []],
        ],
      ],
      ['/srv/ci/ScadBuddy', true, []],
    ])
    expect(tree[0]!.children[1]!.path).toBe('/home/elan/repos/eh-homelab/ScadBuddy')
  })

  it('keeps a known folder as its own row above the folders inside it', () => {
    const tree = dirTree(['/r/ScadBuddy', '/r/ScadBuddy/frontend/src'])
    expect(shape(tree)).toEqual([['/r/ScadBuddy', true, [['frontend/src', true, []]]]])
    expect(tree[0]!.children[0]!.path).toBe('/r/ScadBuddy/frontend/src')
  })

  it('lists no row for no folder', () => {
    expect(dirTree([])).toEqual([])
  })
})

describe('ancestorsOf (#10866)', () => {
  it('names the rows above a folder', () => {
    const tree = dirTree(['/a/b/c', '/a/b/d/e', '/x'])
    expect(ancestorsOf(tree, '/a/b/d/e')).toEqual(['/a/b'])
    expect(ancestorsOf(tree, '/x')).toEqual([])
    expect(ancestorsOf(tree, '/nowhere')).toEqual([])
  })
})
