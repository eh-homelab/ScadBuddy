import { BUILTIN_SOURCES, type StoredOverrides } from '../access/model.js'
import { itemOverrides, registryOverrides } from '../access/resolve.js'
import { AccessResolver, withAliases } from '../access/resolver.js'
import type { AccessReader, AccessWriter } from '../access/store.js'
import type { RiskTier } from '../harness/permissions.js'
import { ALL_TOOLS } from '../tools/index.js'
import { SERVER_NAME } from '../tools/projections.js'
import type { Tool, ToolOverrides } from '../tools/registry.js'
import { BUILT_INS, builtInEnabled, builtInNamed } from './packages/builtins.js'
import { OWN_PLUGIN_NAME } from './packages/vet.js'

// ScadBuddy's own tool sets as plugins (#1953): listed in /api/v1/ai/plugins
// beside the remote MCP plugins, with the same per-tool controls (a tier, and
// disabled), but never added, removed or pointed elsewhere.
//
//   - `scadbuddy`: every registry tool (tools/index.ts ALL_TOOLS), served
//     in-process to the harness as `mcp__scadbuddy__<name>`, over /mcp, and to
//     a durable session's `agent-tools` activities.
//
// Which sets exist is builtins.ts BUILT_INS; their tools come from the code
// that serves them, never from a list here.
//
// EITHER DIRECTION (#2171). A tool's tier in code is its default: an override may
// raise it, lower it, or disable the tool. Overrides live in `ai_access`, one row
// per changed tool (source `builtin:scadbuddy`, or `builtin:browser` for the
// browser_* tools), and are resolved on every read (access/resolve.ts): a row that
// names a tool that is gone is ignored, and a row the migration copied counts only
// where it still raises, since the old overrides could only raise.

/** `aliasOf`: the tool this one is an old name of (#9006 K3, R-K3-8); the gates treat the two as one tool. */
export type BuiltInTool = { name: string; harness_name: string; risk: RiskTier; aliasOf?: string }

export type BuiltInToolSet = {
  name: string
  tool_prefix: string
  tools: readonly BuiltInTool[]
  /** Whether the set as a whole has a switch: its builtins.ts source's switch in ai_access. */
  switchable: boolean
}

export type { StoredOverrides }

/** Where the registry tools' rows live. */
const REGISTRY_SOURCES = [BUILTIN_SOURCES.scadbuddy, BUILTIN_SOURCES.browser] as const

/**
 * The tools of each built-in, from the code that serves them. ScadBuddy's own
 * are always served (its built-in's switch is its skills').
 */
const SOURCES: Readonly<Record<string, (tools: readonly Tool[]) => Omit<BuiltInToolSet, 'name'>>> = {
  [OWN_PLUGIN_NAME]: (tools) => {
    const prefix = `mcp__${SERVER_NAME}__`
    return {
      tool_prefix: prefix,
      tools: tools.map((t) => ({ name: t.name, harness_name: `${prefix}${t.name}`, risk: t.risk, ...(t.aliasOf === undefined ? {} : { aliasOf: t.aliasOf }) })),
      switchable: false,
    }
  },
}

export function builtInToolSets(tools: readonly Tool[] = ALL_TOOLS): BuiltInToolSet[] {
  return BUILT_INS.flatMap((b) => {
    const source = SOURCES[b.name]
    return source ? [{ name: b.name, ...source(tools) }] : []
  })
}

/**
 * Every built-in's overrides for one harness turn, by the names Claude Code
 * gives the tools. Read once per turn, as the remote plugins are.
 */
export type BuiltInPolicy = {
  /** The stored tier for `harnessName` where there is one (raised or lowered), else `tier` (what the seam resolved). */
  tierOf(harnessName: string, tier: RiskTier): RiskTier
  /** The disabled tools' harness names, for `disallowedTools`. */
  disallowed: readonly string[]
  /** Whether `set`'s tool `tool` (bare name) is disabled. */
  isDisabled(set: string, tool: string): boolean
  /** Every changed tier, raised or lowered, as `<harness name>=<tier>`, sorted: what a warm process's fingerprint covers (sessions/turnRunner.ts). */
  raised: readonly string[]
}

export function builtInPolicy(entries: readonly { set: BuiltInToolSet; overrides: StoredOverrides }[]): BuiltInPolicy {
  const raised = new Map<string, RiskTier>()
  const disabled = new Set<string>()
  const disallowed: string[] = []
  for (const { set, overrides } of entries) {
    for (const [tool, tier] of Object.entries(overrides.tool_tiers)) raised.set(`${set.tool_prefix}${tool}`, tier)
    for (const tool of overrides.disabled_tools) {
      disabled.add(`${set.name}\u0000${tool}`)
      disallowed.push(`${set.tool_prefix}${tool}`)
    }
  }
  return {
    tierOf: (harnessName, tier) => raised.get(harnessName) ?? tier,
    disallowed,
    isDisabled: (set, tool) => disabled.has(`${set}\u0000${tool}`),
    raised: [...raised].map(([name, tier]) => `${name}=${tier}`).sort(),
  }
}

/** A built-in tool set as /api/v1/ai/plugins lists it (routes/plugins.ts). */
export type BuiltInPluginView = {
  name: string
  kind: 'built_in'
  built_in: true
  /** The set's switch (builtins.ts); always true for a set without one. */
  enabled: boolean
  /** Whether `enabled` can be changed here: the set has a switch. */
  switchable: boolean
  tool_prefix: string
  /** Every tool, with the tier its code gives it: its default. */
  tools: readonly BuiltInTool[]
  /** Changed tiers only, raised or lowered. */
  tool_tiers: Record<string, RiskTier>
  disabled_tools: string[]
}

export class BuiltInTools {
  readonly sets: readonly BuiltInToolSet[]
  readonly #access: (AccessReader & Partial<AccessWriter>) | undefined

  constructor(access: (AccessReader & Partial<AccessWriter>) | undefined, sets: readonly BuiltInToolSet[] = builtInToolSets()) {
    this.#access = access
    this.sets = sets
  }

  named(name: string): BuiltInToolSet | undefined {
    return this.sets.find((s) => s.name === name)
  }

  /** The set's overrides as the gates apply them now (`builtin:browser`'s switch and each alias's tool folded in); none without a database. */
  async overrides(set: BuiltInToolSet): Promise<StoredOverrides> {
    const rows = this.#access ? await this.#access.rows(REGISTRY_SOURCES) : []
    return withAliases(registryOverrides(set.tools, rows), rows, set.tools)
  }

  /** Each tool's own stored access, no switch or alias folded in: what `update` patches (the view shows `shown`). */
  async stored(set: BuiltInToolSet): Promise<StoredOverrides> {
    return itemOverrides(set.tools, this.#access ? await this.#access.rows(REGISTRY_SOURCES) : [])
  }

  /** What Settings shows: each tool's own stored access, with each alias group at the tier the gates apply to all its names (R-K3-19). */
  async shown(set: BuiltInToolSet): Promise<StoredOverrides> {
    const rows = this.#access ? await this.#access.rows(REGISTRY_SOURCES) : []
    return withAliases(itemOverrides(set.tools, rows), rows, set.tools)
  }

  async view(set: BuiltInToolSet): Promise<BuiltInPluginView> {
    const builtIn = builtInNamed(set.name)
    const [overrides, enabled] = await Promise.all([
      this.shown(set),
      set.switchable && builtIn ? builtInEnabled(this.#access, builtIn) : Promise.resolve(true),
    ])
    return {
      name: set.name,
      kind: 'built_in',
      built_in: true,
      enabled,
      switchable: set.switchable,
      tool_prefix: set.tool_prefix,
      tools: set.tools,
      tool_tiers: overrides.tool_tiers,
      disabled_tools: overrides.disabled_tools,
    }
  }

  list(): Promise<BuiltInPluginView[]> {
    return Promise.all(this.sets.map((s) => this.view(s)))
  }

  /** Every set's overrides, for one harness turn. */
  async policy(): Promise<BuiltInPolicy> {
    return builtInPolicy(await Promise.all(this.sets.map(async (set) => ({ set, overrides: await this.overrides(set) }))))
  }

  /**
   * The registry's overrides (ToolServices `toolOverrides`): ScadBuddy's own
   * set, read at each call, so a change applies to the next call on every
   * path (the harness's server, /mcp, the durable activities).
   */
  registryOverrides(): ToolOverrides {
    return new AccessResolver(this.#access, this.named(OWN_PLUGIN_NAME)?.tools ?? []).registryOverrides()
  }
}
