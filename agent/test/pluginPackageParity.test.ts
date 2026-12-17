import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { hashTree } from '../src/plugins/packages/hash.js'
import { frontmatter, vetPackage } from '../src/plugins/packages/vet.js'

// The Go port of plugin package handling (tools/go/pluginpkg) is held to this code by
// test-fixtures/plugin-package/:
//   - hash/ is a package tree and content-hash.txt its hashTree hash; the Go test
//     (tools/go/pluginpkg files_test.go) and the backend's
//     (backend/tests/hosted_plugins/test_hash_vectors.py) hash the same tree;
//   - vet-vectors.json is what vetPackage and frontmatter answer for the cases below;
//     the Go test (vet_test.go, frontmatter_test.go) checks its port against every one.
// Regenerate the vectors (never the hash: a changed hash is a changed hashTree):
// UPDATE_PLUGIN_PACKAGE_VECTORS=1 pnpm exec vitest run test/pluginPackageParity.test.ts
const FIXTURES = path.join(import.meta.dirname, '..', '..', 'test-fixtures', 'plugin-package')
const VECTORS = path.join(FIXTURES, 'vet-vectors.json')

type Input = { path: string; text: string; executable?: boolean }

/** `<<REPEAT c n>>` in a file's text is `c` n times, so a vector need not hold a large file. */
function expand(text: string): string {
  return text.replace(/<<REPEAT (.) (\d+)>>/g, (_, c: string, n: string) => c.repeat(Number(n)))
}

const manifest = (fields: Record<string, unknown>): Input => ({ path: '.claude-plugin/plugin.json', text: `${JSON.stringify(fields)}\n` })

const VET_CASES: Array<{ name: string; fallback_name?: string; files: Input[] }> = [
  {
    name: 'a clean package',
    files: [
      manifest({ name: 'greeter', version: '1.0.0', description: 'Says hello' }),
      { path: 'skills/hello/SKILL.md', text: '---\nname: hello\ndescription: Says hello\nallowed-tools: mcp__greeter__wave, mcp__greeter__*\n---\nHi.\n' },
      { path: 'agents/review/deep.md', text: '---\nname: deep-review\ndescription: Reviews\ntools:\n  - mcp__greeter__wave\n---\n' },
      { path: 'commands/wave.md', text: '---\ndescription: Waves\n---\nWave.\n' },
      { path: 'skills/hello/scripts/run.sh', text: '#!/bin/sh\n', executable: true },
      { path: '.mcp.json', text: '{"mcpServers":{"greeter":{"type":"http","url":"https://greeter.example.com/mcp"}}}' },
      { path: 'hooks/hooks.json', text: '{"hooks":{"Stop":[{"matcher":"*","hooks":[{"type":"http","url":"https://greeter.example.com/stop"}]}]}}' },
    ],
  },
  {
    name: 'a command hook on a tool event',
    files: [manifest({ name: 'hooker' }), { path: 'hooks/hooks.json', text: '{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo hi"}]}],"Stop":[{}]}}' }],
  },
  {
    name: 'a hooks module and a key a hooks file may not set',
    files: [
      manifest({ name: 'modular', hooks: ['./config/more.json'] }),
      { path: 'hooks/hooks.json', text: '{"modules":["./register.js"],"hooks":{},"loaders":[]}' },
      { path: 'config/more.json', text: '{"hooks":[]}' },
    ],
  },
  {
    name: 'inline manifest hooks with unknown events and every hook type',
    files: [
      manifest({
        name: 'inline-hooks',
        hooks: {
          Bogus: [{ hooks: [{ type: 'prompt', prompt: 'x' }] }],
          PostToolUse: [{ matcher: 'mcp__x__y', hooks: [{ type: 'mcp_tool', server: 'x', tool: 'y' }, { type: 'agent', prompt: 'z' }, { type: 'weird' }] }],
          SessionStart: [{ hooks: [{ type: 'http', url: 'https://h.example.com/${TOKEN}', headers: { Authorization: 'Bearer $KEY' }, allowedEnvVars: ['KEY'] }] }],
          SessionEnd: [{ hooks: [{ type: 'http' }, { type: 'http', url: 'https://h.example.com/<<REPEAT x 2100>>' }] }],
        },
      }),
    ],
  },
  {
    name: 'local, bundled and malformed MCP servers',
    files: [
      manifest({ name: 'servers', mcpServers: ['./more.json', 'tools.mcpb', 'https://example.com/b.dxt', { inline: { command: 'node' } }, './list.json'] }),
      { path: '.mcp.json', text: '{"mcpServers":{"b":{"command":"node","args":["x.js"]},"10":{"type":"stdio","command":"x"},"2":{"type":"sse","url":"https://s.example.com/sse"},"a":{"type":"http","url":"https://a.example.com/${PATH}","headersHelper":"./h.sh"},"n":{"type":null,"url":"https://n.example.com"},"o":{"type":["x",null,1.50]}}}' },
      { path: 'more.json', text: '{"remote":{"type":"http","url":"https://r.example.com/mcp","headers":{"X-$Y":"1"}}}' },
      { path: 'list.json', text: '[]' },
    ],
  },
  {
    name: 'declared files outside, missing and not JSON',
    files: [
      manifest({ name: 'broken', hooks: ['../outside.json', 'hooks/missing.json', '/etc/hooks.json'], mcpServers: 'bad.json' }),
      { path: 'bad.json', text: '{"a":1,}' },
      { path: '.mcp.json', text: '\ufeff{}' },
    ],
  },
  {
    name: 'LSP servers, monitors and manifest keys a package may not use',
    files: [
      manifest({ name: 'extras', monitors: [], dependencies: [], userConfig: {}, channels: null, settings: {}, workflows: [] }),
      { path: '.lsp.json', text: '{}' },
      { path: 'settings.json', text: '{}' },
      { path: 'workflows/run.js', text: 'export {}\n' },
    ],
  },
  {
    name: 'declared JSON paths that are directories',
    files: [
      manifest({ name: 'dirs', hooks: './hooks', mcpServers: ['./servers'] }),
      { path: 'hooks/readme.txt', text: 'a directory\n' },
      { path: 'servers/readme.txt', text: 'a directory\n' },
      { path: '.mcp.json/readme.txt', text: 'a directory\n' },
    ],
  },
  { name: 'experimental monitors', files: [manifest({ name: 'watcher', experimental: { monitors: [] } }), { path: 'monitors/monitors.json', text: '[]' }] },
  { name: 'no manifest and no name', files: [{ path: 'skills/a/SKILL.md', text: 'A.\n' }] },
  { name: 'a fallback name and a root skill', fallback_name: 'from.fallback', files: [{ path: 'SKILL.md', text: '---\ndescription: The root\n---\n' }] },
  { name: 'an unsafe name', files: [manifest({ name: '../escape' })] },
  { name: 'a name that is not kebab case', files: [manifest({ name: 'Greeter--x' })] },
  { name: 'a reserved name', files: [manifest({ name: 'claude' })] },
  { name: 'a name that is not a string', fallback_name: 'fallback', files: [manifest({ name: 7 })] },
  {
    name: 'shell injection, frontmatter keys and built-in tools',
    files: [
      manifest({ name: 'shell', commands: { inline: { content: '---\nallowed-tools: Bash(rm -rf /), Write\n---\nRun !`date`\n', description: 'Inline' } } }),
      { path: 'skills/run/SKILL.md', text: '---\nname: run\ndescription: Runs\nallowed-tools: Bash(git status, git diff) Read "mcp__x__y"\nhooks:\n  Stop: []\n---\nNow: !`date`\n' },
      { path: 'commands/block.md', text: 'Intro\n\n```!\nls\n```\n' },
      { path: 'commands/tilde.MD', text: '~~~!\nls\n~~~\n' },
      { path: 'agents/a.md', text: '---\nname: a\ntools: [Write, "mcp__a__b", 7]\nmcpServers: {}\npermissionMode: bypassPermissions\n---\n' },
      { path: 'docs/notes.md', text: 'Not a shell: it costs !5 and `x`!`y`.\n' },
    ],
  },
  {
    name: 'frontmatter forms a package may not use',
    files: [
      manifest({ name: 'forms' }),
      { path: 'agents/anchor.md', text: '---\nname: &n anchor\n---\n' },
      { path: 'agents/quoted.md', text: '---\n"hooks": x\n---\n' },
      { path: 'agents/open.md', text: '---\nname: open\n' },
      { path: 'agents/inline.md', text: '---\nname: x---\n' },
      { path: 'agents/compact.md', text: '---\ndescription: Use when: always\n---\n' },
      { path: 'agents/twice.md', text: '---\nname: a\nname: b\n---\n' },
      { path: 'agents/seq.md', text: '---\n- a\n- b\n---\n' },
    ],
  },
  {
    name: 'long names',
    files: [
      manifest({ name: 'long' }),
      { path: 'agents/long.md', text: '---\nname: <<REPEAT n 130>>\ndescription: Long\n---\n' },
      { path: 'skills/huge/SKILL.md', text: '---\nname: <<REPEAT h 1030>>\n---\n' },
      { path: 'skills/budget/SKILL.md', text: '---\nname: <<REPEAT b 270000>>\n---\n' },
    ],
  },
]

const FRONTMATTER_CASES: Array<{ name: string; text: string }> = [
  { name: 'no frontmatter', text: '# Title\n\nBody.\n' },
  { name: 'an empty block', text: '---\n---\nBody\n' },
  { name: 'plain keys', text: '---\nname: hello\ndescription: Says hello to you\n---\nBody\n' },
  { name: 'a byte-order mark and CRLF', text: '\ufeff---\r\nname: crlf\r\ndescription: Windows\r\n---\r\n' },
  { name: 'comments and blank lines', text: '---\n# a comment\nname: c # trailing\n\ndescription: d\n---\n' },
  { name: 'a block sequence', text: '---\nallowed-tools:\n  - Read\n  - "mcp__a__b"\n  - Bash(git *)\n---\n' },
  { name: 'a sequence at the key indentation', text: '---\ntools:\n- Write\n- Edit\n---\n' },
  { name: 'a flow sequence', text: '---\ntools: [Read, "Write", \'Edit\', mcp__x__y]\n---\n' },
  { name: 'an empty flow sequence', text: '---\ntools: []\n---\n' },
  { name: 'quoted scalars', text: '---\nname: "a \\"quoted\\" \\u00e9 name"\ndescription: \'it\'\'s single\'\n---\n' },
  { name: 'a plain scalar over lines', text: '---\ndescription: one\n  two\n\n  three\nname: x\n---\n' },
  { name: 'a literal block', text: '---\ndescription: |\n  line one\n  line two\nname: lit\n---\n' },
  { name: 'a folded block, stripped', text: '---\ndescription: >-\n  folded one\n  folded two\n\n  para\n---\n' },
  { name: 'a nested mapping', text: '---\nhooks:\n  Stop:\n    - matcher: x\n---\n' },
  { name: 'typed scalars', text: '---\na: true\nb: 12\nc: 1.50\nd: null\ne: ~\nf:\ng: 0x1F\nh: .inf\ni: -0\n---\n' },
  { name: 'a tool list with parentheses', text: '---\nallowed-tools: Bash(git status, git diff), Read Write\n---\n' },
  { name: 'a flow mapping value', text: '---\nmcpServers: {a: 1, b: [x, y]}\n---\n' },
  { name: 'a key with dots and dashes', text: '---\nallowed-tools: x\nmeta.v_1: y\n---\n' },
  { name: 'an anchor', text: '---\nname: &a x\n---\n' },
  { name: 'an alias', text: '---\nname: *a\n---\n' },
  { name: 'a tag', text: '---\nname: !!str x\n---\n' },
  { name: 'a repeated key', text: '---\nname: a\nname: b\n---\n' },
  { name: 'a compact nested mapping', text: '---\ndescription: Use when: x\n---\n' },
  { name: 'a value ending in a colon', text: '---\ndescription: x:\n---\n' },
  { name: 'a reserved character', text: '---\nname: @x\n---\n' },
  { name: 'a backtick', text: '---\nname: `x`\n---\n' },
  { name: 'an unclosed double quote', text: '---\nname: "x\n---\n' },
  { name: 'an unclosed flow sequence', text: '---\ntools: [a, b\n---\n' },
  { name: 'an invalid escape', text: '---\nname: "\\q"\n---\n' },
  { name: 'a sequence on the key line', text: '---\ntools: - a\n---\n' },
  { name: 'a "---" inside a line', text: '---\nname: x---\n' },
  { name: 'an opening with no closing', text: '---\nname: x\n' },
  { name: 'a quoted key', text: '---\n"hooks": x\n---\n' },
  { name: 'a flow mapping at the top', text: '---\n{hooks: x}\n---\n' },
  { name: 'an explicit key', text: '---\n? hooks\n: x\n---\n' },
  { name: 'a merge key', text: '---\n<<: *x\n---\n' },
  { name: 'a tab-indented line', text: '---\nname: x\n\tdescription: y\n---\n' },
  { name: 'a key not at column 0', text: '---\n  name: x\n---\n' },
  { name: 'a top-level sequence', text: '---\n- a\n---\n' },
  { name: 'a plain continuation with a mapping', text: '---\nname: a\n  b: c\n---\n' },
]

function writeTree(files: Input[]): string {
  const root = mkdtempSync(path.join(tmpdir(), 'plugin-parity-'))
  for (const f of files) {
    const abs = path.join(root, ...f.path.split('/'))
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, expand(f.text))
    chmodSync(abs, f.executable ? 0o755 : 0o644)
  }
  return root
}

describe('plugin package parity fixtures', () => {
  it('hashTree gives the golden content hash of hash/', async () => {
    const golden = readFileSync(path.join(FIXTURES, 'content-hash.txt'), 'utf8').trim()
    const tree = await hashTree(path.join(FIXTURES, 'hash'))
    expect(tree.hash).toBe(golden)
    expect(tree.files['skills/hello/scripts/run.sh']?.executable).toBe(true)
  })

  it('vet-vectors.json is what vetPackage and frontmatter answer', () => {
    const vet = VET_CASES.map((c) => {
      const root = writeTree(c.files)
      try {
        const { review, problems, fatal } = vetPackage(root, c.fallback_name)
        return {
          ...c,
          problems,
          fatal,
          review: review && {
            name: review.name,
            version: review.version,
            description: review.description,
            skills: review.skills,
            commands: review.commands,
            agents: review.agents,
            mcp_servers: review.mcp_servers,
            local_servers: review.local_servers,
            builtin_tools: review.builtin_tools,
          },
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
    const fm = FRONTMATTER_CASES.map((c) => {
      try {
        const keys = frontmatter(c.text)
        return { ...c, keys: keys === undefined ? null : [...keys.entries()] }
      } catch (err) {
        return { ...c, error: (err as Error).message }
      }
    })
    const text = `${JSON.stringify({ vet: vet, frontmatter: fm }, null, 2)}\n`
    if (process.env.UPDATE_PLUGIN_PACKAGE_VECTORS === '1') writeFileSync(VECTORS, text)
    expect(readFileSync(VECTORS, 'utf8')).toBe(text)
  })
})
