import type { RiskTier } from '../harness/permissions.js'
import { ALL_TOOLS } from '../tools/index.js'
import type { Tool, ToolOverride, ToolOverrides } from '../tools/registry.js'
import { builtinItem, itemKindIn, strictest } from './items.js'
import { type AccessRow, BUILTIN_SOURCES, isToolAccess, packageSource, registrySource, type StoredOverrides, type ToolAccess } from './model.js'
import { isRegistrySource, pluginOverrides, registryOverrides, sourceEnabled, toolAccess } from './resolve.js'
import type { AccessReader } from './store.js'

/** One package's (or the own plugin's) items as stored: what is switched off, and each built-in's tier. */
export type PackageAccess = {
  off: { skills: Set<string>; subagents: Set<string>; hooks: Set<string>; builtins: Set<string> }
  builtinTiers: Map<string, ToolAccess>
}

const OFF_SET = { skill: 'skills', subagent: 'subagents', hook: 'hooks' } as const

type AliasedTool = Pick<Tool, 'name' | 'risk'> & { readonly aliasOf?: string | undefined }

/** Each tool that has aliases (Tool.aliasOf), with every name of it: the tool first, then its aliases. */
function aliasGroups(tools: readonly AliasedTool[]): Map<string, string[]> {
  const names = new Set(tools.map((t) => t.name))
  const groups = new Map<string, string[]>()
  for (const t of tools) {
    if (t.aliasOf === undefined || !names.has(t.aliasOf)) continue
    groups.set(t.aliasOf, [...(groups.get(t.aliasOf) ?? [t.aliasOf]), t.name])
  }
  const byName = new Map<string, string[]>()
  for (const group of groups.values()) for (const name of group) byName.set(name, group)
  return byName
}

/**
 * The access of one tool of a group whose names are one tool (#9006 K3, R-K3-8, R-K3-19): the
 * strictest access any of its names holds a row for (`off` above every tier), so an alias never
 * weakens a switch or a tier a person set on either name. A row counts even when it sets its
 * name's own default, so setting the tool back to its tier raises an alias's lower one.
 * `undefined` when no name holds a row or a switch.
 */
function groupAccess(group: readonly string[], accessOf: (name: string) => ToolAccess | undefined): ToolAccess | undefined {
  return strictest(group.flatMap((name): ToolAccess[] => {
    const access = accessOf(name)
    return access === undefined ? [] : [access]
  }))
}

/** A name's access for its group: `off` when `base` switches it off, else its row's access, else none. */
function heldAccess(name: string, declared: RiskTier | undefined, base: StoredOverrides, rows: readonly AccessRow[]): ToolAccess | undefined {
  if (base.disabled_tools.includes(name)) return 'off'
  if (declared === undefined) return undefined
  const row = rows.find((r) => r.source === registrySource(name) && r.item === name)
  return row === undefined || !isToolAccess(row.access) ? undefined : toolAccess(declared, row, true)
}

/**
 * `base` (the overrides of `rows`: the gates' `registryOverrides`, or the view's `itemOverrides`)
 * with each alias and its tool resolved as one tool (`groupAccess`): what the gates apply, and
 * what Settings shows on each name. A tool with no alias keeps its own override. `tools` names
 * each alias's tool (`aliasOf`); a name outside it is left as it is.
 */
export function withAliases(base: StoredOverrides, rows: readonly AccessRow[], tools: readonly AliasedTool[] = ALL_TOOLS): StoredOverrides {
  const groups = aliasGroups(tools)
  if (groups.size === 0) return base
  const risk = new Map(tools.map((t) => [t.name, t.risk]))
  const disabled = new Set(base.disabled_tools)
  const tool_tiers = Object.assign(Object.create(null) as Record<string, RiskTier>, base.tool_tiers)
  for (const group of new Set(groups.values())) {
    const access = groupAccess(group, (name) => heldAccess(name, risk.get(name), base, rows))
    if (access === undefined) continue
    for (const name of group) {
      if (access === 'off') {
        disabled.add(name)
        delete tool_tiers[name]
        continue
      }
      disabled.delete(name)
      if (access === risk.get(name)) delete tool_tiers[name]
      else tool_tiers[name] = access
    }
  }
  return { tool_tiers, disabled_tools: [...disabled].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) }
}

/**
 * Every item's effective access (#2171, spec §4.4), read from `ai_access` at each call.
 * Without a reader everything is at its default. A read that fails rejects: the gates fail closed.
 */
export class AccessResolver {
  private readonly reader: AccessReader | undefined
  private readonly tools: readonly AliasedTool[]
  private readonly risk: ReadonlyMap<string, RiskTier>
  private readonly groups: ReadonlyMap<string, readonly string[]>
  constructor(reader: AccessReader | undefined, tools: readonly AliasedTool[] = ALL_TOOLS) {
    this.reader = reader
    this.tools = tools
    this.risk = new Map(tools.map((t) => [t.name, t.risk]))
    this.groups = aliasGroups(tools)
  }

  /** The registry tools' overrides, in one read of `builtin:scadbuddy` and `builtin:browser`. */
  async registry(): Promise<StoredOverrides> {
    const rows = this.reader ? await this.reader.rows([BUILTIN_SOURCES.scadbuddy, BUILTIN_SOURCES.browser]) : []
    return withAliases(registryOverrides(this.tools, rows), rows, this.tools)
  }

  /**
   * The registry's overrides as a tool sees them: each call reads its tool's one row (`rowOf`;
   * a browser tool's with `builtin:browser`'s rows, for its switch) and applies `overrideFrom`,
   * the rule `snapshot` uses too; `disabled` reads the whole registry.
   */
  registryOverrides(): ToolOverrides {
    return {
      of: async (tool) => {
        if (this.risk.get(tool) === undefined || !this.reader) return { disabled: false }
        const reader = this.reader
        const source = registrySource(tool)
        // One read: a browser tool's source rows (its switch with them), else the row of each of
        // the tool's names (one name unless it has an alias, #9006 K3).
        const rows =
          source === BUILTIN_SOURCES.browser
            ? await reader.rows([source])
            : (await Promise.all(this.namesOf(tool).map((name) => this.rowOf(reader, registrySource(name), name)))).filter((r) => r !== undefined)
        return this.overrideFrom(tool, rows)
      },
      disabled: async () => new Set((await this.registry()).disabled_tools),
      snapshot: async () => {
        const rows = this.reader ? await this.reader.rows([BUILTIN_SOURCES.scadbuddy, BUILTIN_SOURCES.browser]) : []
        // Each tool from the one read's rows: no read per tool (#7731).
        const disabled = new Set(withAliases(registryOverrides(this.tools, rows), rows, this.tools).disabled_tools)
        return { of: async (tool) => (this.reader ? this.overrideFrom(tool, rows) : { disabled: false }), disabled: async () => disabled }
      },
    }
  }

  /**
   * A registry tool's override from rows read for it (#7750, one rule for `of` and `snapshot`):
   * `off` when its source is `builtin:browser` and that is switched off, else its row's access
   * (or its own tier) by the registry rule; none for a tool outside the set. Its callers answer
   * a resolver with no reader themselves.
   */
  private overrideFrom(tool: string, rows: readonly AccessRow[]): ToolOverride {
    const group = this.groups.get(tool)
    if (group === undefined) return this.ownOverride(tool, rows)
    const access = groupAccess(group, (name) => {
      if (this.ownOverride(name, rows).disabled) return 'off'
      const declared = this.risk.get(name)
      const row = rows.find((r) => r.source === registrySource(name) && r.item === name)
      return declared === undefined || row === undefined || !isToolAccess(row.access) ? undefined : toolAccess(declared, row, true)
    })
    if (access === undefined) return { disabled: false }
    if (access === 'off') return { disabled: true }
    return { ...(access === this.risk.get(tool) ? {} : { tier: access }), disabled: false }
  }

  /** The names a tool's access is read from: itself and, for an alias or a tool with aliases, every other name of it. */
  private namesOf(tool: string): readonly string[] {
    return this.groups.get(tool) ?? [tool]
  }

  /** One name's override from its own row alone (`overrideFrom` folds a group's names together). */
  private ownOverride(tool: string, rows: readonly AccessRow[]): ToolOverride {
    const own = this.risk.get(tool)
    if (own === undefined) return { disabled: false }
    const source = registrySource(tool)
    const row = rows.find((r) => r.source === source && r.item === tool)
    const access = source === BUILTIN_SOURCES.browser && !sourceEnabled(source, rows) ? 'off' : toolAccess(own, row, isRegistrySource(source))
    if (access === 'off') return { disabled: true }
    return { ...(access === own ? {} : { tier: access }), disabled: false }
  }

  async plugin(source: string): Promise<{ toolTiers: Record<string, RiskTier>; disabledTools: string[] }> {
    return pluginOverrides(source, this.reader ? await this.reader.rows([source]) : [])
  }

  /** Each source's switch, tool tiers and disabled tools, in one read (a turn's package servers). */
  async pluginSources(
    sources: readonly string[],
  ): Promise<Map<string, { enabled: boolean; toolTiers: Record<string, RiskTier>; disabledTools: string[] }>> {
    const rows = this.reader && sources.length > 0 ? await this.reader.rows(sources) : []
    return new Map(sources.map((s) => [s, { enabled: sourceEnabled(s, rows), ...pluginOverrides(s, rows) }]))
  }

  async enabled(source: string): Promise<boolean> {
    return sourceEnabled(source, this.reader ? await this.reader.rows([source]) : [])
  }

  /**
   * A source's switch and one item's stored access (undefined: none stored, so its default
   * applies), in one read. For a tool whose default depends on its input (http_request's
   * method); not for the registry sources, whose migrated rows only raise (`item`).
   */
  async entry(source: string, item: string): Promise<{ enabled: boolean; access: ToolAccess | undefined }> {
    const rows = this.reader ? await this.reader.rows([source]) : []
    const row = rows.find((r) => r.source === source && r.item === item)
    return { enabled: sourceEnabled(source, rows), access: row && isToolAccess(row.access) ? row.access : undefined }
  }

  /**
   * One item's access with its source's switch, in one read: `off` when the source is
   * switched off as a whole, else as `item`.
   */
  async switchedItem(source: string, item: string, declared: RiskTier): Promise<ToolAccess> {
    if (!this.reader) return declared
    const rows = await this.reader.rows([source])
    if (!sourceEnabled(source, rows)) return 'off'
    return toolAccess(declared, rows.find((r) => r.source === source && r.item === item), isRegistrySource(source))
  }

  /** One item's access: its row, else `declared`. */
  async item(source: string, item: string, declared: RiskTier): Promise<ToolAccess> {
    if (!this.reader) return declared
    return toolAccess(declared, await this.rowOf(this.reader, source, item), isRegistrySource(source))
  }

  /** An on/off item (a skill, subagent or hook): `false` only for an `off` row. */
  async switchOn(source: string, item: string): Promise<boolean> {
    if (!this.reader) return true
    return (await this.rowOf(this.reader, source, item))?.access !== 'off'
  }

  /**
   * A built-in's access across `packages`, the packages that name it: each one's
   * `builtin:<name>` row, `outward` where it has none, and the strictest of those wins
   * (`outward` for none).
   */
  async builtin(name: string, packages: readonly string[]): Promise<ToolAccess> {
    if (packages.length === 0 || !this.reader) return 'outward'
    const sources = packages.map(packageSource)
    const item = builtinItem(name)
    const rows = await this.reader.rows(sources)
    const each = sources.map((source) => {
      const access = rows.find((r) => r.source === source && r.item === item)?.access
      return isToolAccess(access) ? access : 'outward'
    })
    return strictest(each) ?? 'outward'
  }

  /**
   * One of Claude Code's own built-ins, or the session's (access/nativeBuiltins.ts): its item under
   * `builtin:claude-code`. With the source switched off it is `off`; else its row, if one is
   * stored. With no row it is `declared`, and a package can switch one `off` by default on:
   * then `builtin` over the `packages` that name it. A source or row a person switched off
   * stays off whatever a package names. `preloaded` is the source's rows when the caller read
   * them once for every built-in (nativeBuiltins.ts `turnBuiltins`).
   */
  async native(name: string, declared: ToolAccess, packages: readonly string[], preloaded?: readonly AccessRow[]): Promise<ToolAccess> {
    const rows = preloaded ?? (this.reader ? await this.reader.rows([BUILTIN_SOURCES.claudeCode]) : [])
    if (!sourceEnabled(BUILTIN_SOURCES.claudeCode, rows)) return 'off'
    const row = rows.find((r) => r.source === BUILTIN_SOURCES.claudeCode && r.item === name)
    if (row && isToolAccess(row.access)) return row.access
    if (declared !== 'off' || packages.length === 0) return declared
    return this.builtin(name, packages)
  }

  /** Every row of the given sources, in one read (the call rule's, items.ts `offCallItem`); none without a reader. */
  async rows(sources: readonly string[]): Promise<AccessRow[]> {
    return this.reader && sources.length > 0 ? this.reader.rows(sources) : []
  }

  /** Every given source's switched-off items and built-in tiers, in one read. */
  async packageAccess(sources: readonly string[]): Promise<Map<string, PackageAccess>> {
    const rows = this.reader && sources.length > 0 ? await this.reader.rows(sources) : []
    const out = new Map<string, PackageAccess>(
      sources.map((s) => [s, { off: { skills: new Set(), subagents: new Set(), hooks: new Set(), builtins: new Set() }, builtinTiers: new Map() }]),
    )
    for (const row of rows) {
      const into = out.get(row.source)
      if (!into) continue
      const kind = itemKindIn(row.source, row.item)
      if (kind === 'tool') continue
      const name = row.item.slice(row.item.indexOf(':') + 1)
      if (kind === 'builtin') {
        if (row.access === 'off') into.off.builtins.add(name)
        else if (isToolAccess(row.access)) into.builtinTiers.set(name, row.access)
      } else if (row.access === 'off') {
        into.off[OFF_SET[kind]].add(name)
      }
    }
    return out
  }

  /** One indexed read where the reader has one, else its source's rows. */
  private async rowOf(reader: AccessReader, source: string, item: string): Promise<AccessRow | undefined> {
    if (reader.row) return reader.row(source, item)
    return (await reader.rows([source])).find((r) => r.source === source && r.item === item)
  }
}
