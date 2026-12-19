import type { AuditContext } from '../audit/log.js'
import { HTTP_TOOL, HTTP_TOOL_DESCRIPTION, HTTP_TOOL_NAME } from '../harness/httpRequest.js'
import { BROWSER_ORIGINS_PATH } from '../routes/browserOrigins.js'
import { ALL_TOOLS } from '../tools/index.js'
import { listExternal } from '../tools/manifest.js'
import type { Tool } from '../tools/registry.js'
import { BUILT_INS, reviewOf } from '../plugins/packages/builtins.js'
import { OWN_PLUGIN_NAME, type PackageReview } from '../plugins/packages/vet.js'
import { harnessToolName, PluginError, type PluginRepo, type PluginSummary, toolPrefix } from '../plugins/registry.js'
import { describeTools, type PluginTest, type PluginToolView } from '../plugins/testConnection.js'
import { type Access, CapabilityError, type CapabilityProvider, type ItemDetails, type ItemView, type SourceView } from './capabilities.js'
import { skillItem, subagentItem } from './items.js'
import { BUILTIN_ITEMS, MONITOR, type NativeBuiltin, SERVED_PREFIX, SESSION_NAMES } from './nativeBuiltins.js'
import type { ListedTool, ToolListings } from './listings.js'
import { type AccessRow, BUILTIN_SOURCES, isToolAccess, registrySource, remoteSource, type StoredOverrides, type ToolAccess } from './model.js'
import { isRegistrySource, itemOverrides, sourceEnabled, toolAccess } from './resolve.js'
import { withAliases } from './resolver.js'
import { AccessError, type AccessReader, type AccessWriter } from './store.js'

// The four built-in sources of the capabilities tree (#2171, Task 3), over ai_access through
// AccessStore. The registry's tools are their sources' items; http_request is builtin:http's
// one item; the own plugin's skills and subagents are its review's (#4757).

type Spec = { id: string; title: string; switchable: boolean; options_route: string | null }

const SPECS: readonly Spec[] = [
  { id: BUILTIN_SOURCES.scadbuddy, title: 'ScadBuddy tools', switchable: false, options_route: null },
  { id: BUILTIN_SOURCES.browser, title: 'Your browser tab', switchable: true, options_route: BROWSER_ORIGINS_PATH },
  { id: BUILTIN_SOURCES.http, title: 'HTTP requests', switchable: true, options_route: null },
  { id: BUILTIN_SOURCES.ownPlugin, title: 'ScadBuddy skills and subagents', switchable: true, options_route: null },
  { id: BUILTIN_SOURCES.claudeCode, title: "Claude Code's built-in tools", switchable: true, options_route: null },
]

const SOURCE_IDS: readonly string[] = SPECS.map((s) => s.id)

export const HTTP_DEFAULT_NOTE = 'read for GET and HEAD to a site on the headless browser\'s allow list ("Opens without asking"), outward (asks first) for anything else'

const rowOf = (rows: readonly AccessRow[], source: string, item: string): AccessRow | undefined =>
  rows.find((r) => r.source === source && r.item === item)

function registryItem(tool: Tool, rows: readonly AccessRow[], grouped: StoredOverrides): ItemView {
  // The item's access, no source `*` switch (builtin:browser's, #4757) folded in. An alias and its
  // tool show the group's (`withAliases`), as the gates apply it; `own_access` and `overridden`
  // stay the name's own row, so Reset removes the row this name holds.
  const row = rowOf(rows, registrySource(tool.name), tool.name)
  const own = toolAccess(tool.risk, row, true)
  const access: ToolAccess = grouped.disabled_tools.includes(tool.name) ? 'off' : (grouped.tool_tiers[tool.name] ?? tool.risk)
  return {
    id: tool.name,
    kind: 'tool',
    name: tool.name,
    harness_name: `mcp__scadbuddy__${tool.name}`,
    label: tool.label,
    description: tool.description,
    default: tool.risk,
    default_note: null,
    suggested: null,
    access,
    own_access: own,
    // Any stored row, so Reset can remove it (#4994): a migrated row at or below the tier is
    // inert now (resolve.ts `toolAccess`), but takes effect if the tool's tier drops below it.
    overridden: row !== undefined,
    missing: false,
    allowed: null,
    fixed: null,
    reason: null,
  }
}

function httpItem(rows: readonly AccessRow[]): ItemView {
  const row = rowOf(rows, BUILTIN_SOURCES.http, HTTP_TOOL)
  const access = row !== undefined && isToolAccess(row.access) ? row.access : null
  return {
    id: HTTP_TOOL,
    kind: 'tool',
    name: HTTP_TOOL,
    harness_name: HTTP_TOOL_NAME,
    label: 'Make an HTTP request',
    description: HTTP_TOOL_DESCRIPTION,
    default: null,
    default_note: HTTP_DEFAULT_NOTE,
    suggested: null,
    access,
    own_access: access,
    overridden: access !== null,
    missing: false,
    allowed: null,
    fixed: null,
    reason: null,
  }
}

/** One of `builtin:claude-code`'s built-ins (nativeBuiltins.ts): its row, else its default; Bash and PowerShell say why they are off, Monitor how its source raises it. */
function nativeItem(builtin: NativeBuiltin, rows: readonly AccessRow[]): ItemView {
  const row = rowOf(rows, BUILTIN_SOURCES.claudeCode, builtin.name)
  const access = row !== undefined && isToolAccess(row.access) ? row.access : builtin.access
  return {
    id: builtin.name,
    kind: 'tool',
    name: builtin.name,
    // The session's own are served as `mcp__builtin__<Name>` (builtins/server.ts).
    harness_name: SESSION_NAMES.has(builtin.name) ? `${SERVED_PREFIX}${builtin.name}` : builtin.name,
    label: builtin.label,
    description: builtin.description,
    default: builtin.access,
    default_note: builtin.access === 'off' ? NATIVE_OFF_NOTE : builtin.name === MONITOR ? MONITOR_NOTE : null,
    suggested: null,
    access,
    own_access: access,
    overridden: row !== undefined,
    missing: false,
    allowed: null,
    fixed: null,
    reason: null,
  }
}

export const NATIVE_OFF_NOTE = 'off: it would run unsandboxed in the worker pod (#779); a plugin package that names it switches it on, asking first'
export const MONITOR_NOTE = 'write; a WebSocket asks first, and a command runs only while Bash is on, at its tier'

const OWN_PLUGIN = BUILT_INS.find((b) => b.name === OWN_PLUGIN_NAME)!

/**
 * A plugin's items (#4757): one per skill, command and subagent its review lists (as the
 * harness names them, `<plugin>:<name>`), on by default, `off` with its row under `source`.
 * A command is a skill item, as the call rule judges it (vet.ts `itemsOf`): one item per name
 * with a skill.
 */
export function pluginItems(review: PackageReview, rows: readonly AccessRow[], source: string, plugin: string): ItemView[] {
  const prefix = `${plugin}:`
  const of = (kind: 'skill' | 'subagent', harnessName: string): ItemView => {
    const name = harnessName.startsWith(prefix) ? harnessName.slice(prefix.length) : harnessName
    const id = kind === 'skill' ? skillItem(name) : subagentItem(name)
    const row = rowOf(rows, source, id)
    const access: Access = row?.access === 'off' ? 'off' : 'on'
    return {
      id,
      kind,
      name,
      harness_name: harnessName,
      label: name,
      description: review.described?.[id] ?? null,
      default: 'on',
      default_note: null,
      suggested: null,
      access,
      own_access: access,
      overridden: row !== undefined,
      missing: false,
      allowed: null,
      fixed: null,
      reason: null,
    }
  }
  const skills = [...new Set([...review.skills, ...review.commands])]
  return [...skills.map((s) => of('skill', s)), ...review.agents.map((a) => of('subagent', a))]
}

/** The own plugin's items (`pluginItems` under `builtin:own-plugin`, harness names `scadbuddy:<name>`). */
export function ownPluginItems(review: PackageReview, rows: readonly AccessRow[]): ItemView[] {
  return pluginItems(review, rows, BUILTIN_SOURCES.ownPlugin, OWN_PLUGIN_NAME)
}

/** AccessError (the store refused the write) as a 400. */
async function stored(write: Promise<void>): Promise<void> {
  try {
    await write
  } catch (err) {
    if (err instanceof AccessError) throw new CapabilityError(err.message, 400)
    throw err
  }
}

export function builtInProviders(deps: { access: AccessReader & AccessWriter; tools?: readonly Tool[] }): CapabilityProvider {
  const tools = deps.tools ?? ALL_TOOLS
  const access = deps.access

  const view = (spec: Spec, rows: readonly AccessRow[]): SourceView => {
    let items: ItemView[] = []
    if (isRegistrySource(spec.id)) {
      const grouped = withAliases(itemOverrides(tools, rows), rows, tools)
      items = tools.filter((t) => registrySource(t.name) === spec.id).map((t) => registryItem(t, rows, grouped))
    }
    else if (spec.id === BUILTIN_SOURCES.http) items = [httpItem(rows)]
    else if (spec.id === BUILTIN_SOURCES.ownPlugin) items = ownPluginItems(reviewOf(OWN_PLUGIN), rows)
    else if (spec.id === BUILTIN_SOURCES.claudeCode) items = BUILTIN_ITEMS.map((b) => nativeItem(b, rows))
    return {
      id: spec.id,
      kind: 'builtin',
      title: spec.title,
      // A source with no switch is on: the gates read no `*` row for it, and the store refuses one.
      enabled: !spec.switchable || sourceEnabled(spec.id, rows),
      switchable: spec.switchable,
      options_route: spec.options_route,
      listed_at: null,
      truncated: false,
      problem: null,
      checking: false,
      items,
      children: [],
    }
  }

  const get = async (source: string): Promise<SourceView | undefined> => {
    const spec = SPECS.find((s) => s.id === source)
    return spec && view(spec, await access.rows([source]))
  }

  return {
    owns: (source) => SOURCE_IDS.includes(source),
    async list() {
      const rows = await access.rows(SOURCE_IDS)
      return SPECS.map((spec) => view(spec, rows))
    },
    get,
    async setEnabled(source, enabled, context: AuditContext) {
      await stored(access.setEnabled(source, enabled, context))
    },
    async setItem(source, item, value, context) {
      // The store checks the access against the item's kind (Task 1 `checkItem`).
      await stored(access.setItem(source, item, value, context))
    },
    async resetItem(source, item, context) {
      await stored(access.resetItem(source, item, context))
    },
    async details(source, item): Promise<ItemDetails | undefined> {
      const found = (await get(source))?.items.find((i) => i.id === item)
      if (found === undefined) return undefined
      const tool = isRegistrySource(source) ? tools.find((t) => t.name === item) : undefined
      if (tool === undefined) {
        return { item: found, input_schema: null, output_schema: null, annotations: null, raw: null, omitted: [] }
      }
      const entry = (await listExternal(deps.tools)).get(tool.name)
      const raw = entry === undefined ? null : structuredClone(entry)
      const schema = (key: string): Record<string, unknown> | null => (raw?.[key] as Record<string, unknown> | undefined) ?? null
      return {
        item: found,
        input_schema: schema('inputSchema'),
        output_schema: schema('outputSchema'),
        annotations: { ...tool.annotations },
        raw,
        omitted: [],
      }
    },
  }
}

// ------------------------------------------------------------------ remote plugins

const REMOTE_PREFIX = remoteSource('')

export const RENAMED_REASON = 'Claude Code renames this tool, so it cannot take a tier: it asks first, or is off'

export type Listing = Awaited<ReturnType<ToolListings['get']>>

/** A refusal of the registry's, as the tree answers it; a status the tree has no word for is 400. */
async function registry<T>(write: Promise<T>): Promise<T> {
  try {
    return await write
  } catch (err) {
    if (err instanceof PluginError) throw new CapabilityError(err.message, err.status === 422 ? 400 : err.status)
    throw err
  }
}

/** A stored tool's own access: off when disabled, else its tier; `undefined` without a row. */
function storedAccess(plugin: ToolRows, tool: string): Exclude<Access, 'on'> | undefined {
  if (plugin.disabled_tools.includes(tool)) return 'off'
  return Object.hasOwn(plugin.tool_tiers, tool) ? plugin.tool_tiers[tool] : undefined
}

/** A stored disabled entry under another name that disables `tool` by its harness name (`a.b` for `a_b`). */
function disabledAs(plugin: ToolRows, tool: string): string | undefined {
  if (plugin.disabled_tools.includes(tool)) return undefined
  return plugin.disabled_tools.find((d) => harnessToolName(d) === harnessToolName(tool))
}

/** Why a colliding tool is hidden: the other tools by name (never itself), "both" only for a pair. */
function collisionReason(view: Pick<PluginToolView, 'name' | 'collides_with'>): string {
  const others = [...new Set(view.collides_with)].filter((n) => n !== view.name)
  if (others.length === 0) return 'Listed more than once under this name, so it is hidden'
  const all = view.collides_with.length + 1 > 2 ? 'all of them are' : 'both are'
  return `Shares its name with ${others.join(', ')}, so ${all} hidden`
}

function remoteItem(plugin: ToolRows, view: PluginToolView, listed: ListedTool): ItemView {
  const collision = view.tier_source === 'collision'
  const renamed = view.tier_source === 'renamed'
  const other = collision || !view.disabled ? undefined : disabledAs(plugin, view.name)
  // The row takes effect unless the pair is hidden anyway; a renamed tool's tier never does.
  const row = collision ? undefined : view.disabled ? 'off' : view.tier_source === 'explicit' ? view.tier : undefined
  return {
    id: view.name,
    kind: 'tool',
    name: view.name,
    harness_name: view.harness_name,
    label: listed.title ?? view.name,
    description: view.description,
    default: 'outward',
    default_note: null,
    suggested: view.suggested_tier,
    access: collision ? 'off' : (row ?? 'outward'),
    own_access: collision ? 'off' : (row ?? 'outward'),
    overridden: row !== undefined,
    missing: false,
    allowed: renamed ? ['off', 'outward'] : null,
    fixed: collision ? { access: 'off', reason: collisionReason(view) } : null,
    reason:
      other !== undefined
        ? `Off because "${other}" is off, which Claude Code names the same: reset "${other}" to change it`
        : renamed
          ? RENAMED_REASON
          : null,
  }
}

/** A tool with stored access the listing does not name (or no listing at all). */
function missingItem(plugin: ToolRows, tool: string): ItemView {
  const renamed = harnessToolName(tool) !== tool
  const access = storedAccess(plugin, tool) ?? 'outward'
  return {
    id: tool,
    kind: 'tool',
    name: tool,
    harness_name: `${toolPrefix(plugin.name)}${harnessToolName(tool)}`,
    label: tool,
    description: null,
    default: 'outward',
    default_note: null,
    suggested: null,
    access,
    own_access: access,
    overridden: true,
    missing: true,
    allowed: renamed ? ['off', 'outward'] : null,
    fixed: null,
    reason: renamed ? RENAMED_REASON : null,
  }
}

/** What a source's listed items are read from: its name (the harness names' prefix) and its stored tool rows. */
export type ToolRows = Pick<PluginSummary, 'name' | 'tool_tiers' | 'disabled_tools'>

/**
 * A listed source's tool items (a remote plugin's, a package server's, #4757): one per name
 * its stored listing has, then one per stored row the listing does not name (`missing`).
 */
export function listedItems(plugin: ToolRows, listing: Listing): ItemView[] {
  const tools = listing?.tools ?? []
  const views = describeTools({ name: plugin.name, toolTiers: plugin.tool_tiers, disabledTools: plugin.disabled_tools }, tools)
  // One row per name: a name listed twice is one item (its id is the write's key).
  const listed = new Set<string>()
  const items: ItemView[] = []
  views.forEach((view, i) => {
    if (listed.has(view.name)) return
    listed.add(view.name)
    items.push(remoteItem(plugin, view, tools[i]!))
  })
  const stored = [...new Set([...Object.keys(plugin.tool_tiers), ...plugin.disabled_tools])].filter((t) => !listed.has(t)).sort()
  return [...items, ...stored.map((tool) => missingItem(plugin, tool))]
}

function remoteView(plugin: PluginSummary, listing: Listing): SourceView {
  return {
    id: remoteSource(plugin.name),
    kind: 'remote',
    title: plugin.name,
    enabled: plugin.enabled,
    switchable: true,
    options_route: null,
    listed_at: listing?.listed_at ?? null,
    truncated: listing?.truncated ?? false,
    problem: null,
    checking: false,
    items: listedItems(plugin, listing),
    children: [],
  }
}

const REFRESH_STATUSES: readonly number[] = [400, 404, 409, 429, 503]

/** Every remote MCP plugin as a source `remote:<name>` (#2171, #778), over PluginRepo and the stored listings. */
export function remoteProvider(deps: {
  plugins: PluginRepo
  listings: Pick<ToolListings, 'get' | 'getMany'>
  refresh: (name: string) => Promise<{ status: number; body: PluginTest | { detail: string }; retryAfter?: number }>
}): CapabilityProvider {
  const nameOf = (source: string): string => source.slice(REMOTE_PREFIX.length)

  const get = async (source: string): Promise<SourceView | undefined> => {
    const [plugin, listing] = await Promise.all([deps.plugins.get(nameOf(source)), deps.listings.get(source)])
    return plugin && remoteView(plugin, listing)
  }

  return {
    owns: (source) => source.startsWith(REMOTE_PREFIX),
    async list() {
      const plugins = await deps.plugins.list()
      const listings = await deps.listings.getMany(plugins.map((p) => remoteSource(p.name)))
      return plugins.map((p) => remoteView(p, listings.get(remoteSource(p.name))))
    },
    get,
    async setEnabled(source, enabled, context) {
      await registry(deps.plugins.update(nameOf(source), { enabled }, context))
    },
    async setItem(source, item, access, context) {
      // Every item here is a tool: Capabilities refused `on` (ITEM_ACCESS).
      await registry(deps.plugins.setToolAccess(nameOf(source), item, access as ToolAccess, context))
    },
    async resetItem(source, item, context) {
      await registry(deps.plugins.setToolAccess(nameOf(source), item, null, context))
    },
    async details(source, item): Promise<ItemDetails | undefined> {
      const [plugin, listing] = await Promise.all([deps.plugins.get(nameOf(source)), deps.listings.get(source)])
      const found = plugin && remoteView(plugin, listing).items.find((i) => i.id === item)
      if (found === undefined) return undefined
      const listed = listing?.tools.find((t) => t.name === item)
      return {
        item: found,
        input_schema: listed?.input_schema ?? null,
        output_schema: listed?.output_schema ?? null,
        annotations: listed?.annotations ?? null,
        raw: listed?.raw ?? null,
        omitted: listed?.omitted ?? [],
      }
    },
    async refresh(source) {
      const { status, body, retryAfter } = await deps.refresh(nameOf(source))
      if (status !== 200 || !('ok' in body)) {
        const code = REFRESH_STATUSES.includes(status) ? (status as 400 | 404 | 409 | 429 | 503) : 502
        throw new CapabilityError(body.detail, code, retryAfter)
      }
      const view = await get(source)
      if (view === undefined) throw new CapabilityError(`no source "${source}"`, 404)
      return { test: body, source: view }
    },
  }
}
