import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import type { SessionPresence } from '../sessions/presence.js'
import { toolOffReason } from '../access/items.js'
import { BUILTIN_SOURCES, packageServerSource } from '../access/model.js'
import { DEFAULT_ACCESS } from '../access/resolve.js'
import type { AccessResolver } from '../access/resolver.js'
import type { AuditSink } from '../audit/log.js'
import {
  dirBodies,
  HTTP_READ_TOOL_NAME,
  HTTP_SERVER,
  HTTP_TOOL,
  HTTP_TOOL_NAME,
  httpAccessTierOf,
  httpRequestServer,
  httpTierOf,
  type SavedBodies,
} from '../harness/httpRequest.js'
import type { HttpBodiesFor } from '../sessions/httpBodies.js'
import type { HttpLimits } from '../harness/httpRequest.js'
import type { Resolver } from '../http/egress.js'
import type { PluginsForRun } from '../plugins/forwarder.js'
import type { SessionBrowser } from '../sessions/rows.js'
import type { LoadedPackage, PackagesForRun } from '../plugins/packages/install.js'
import { type PackageServers, serverAccess } from '../plugins/packages/mcp.js'
import { pluginTierResolver } from '../plugins/registry.js'
import { browserGuard, type BrowserOriginsAccess } from '../browser/guard.js'
import { httpOriginGuard } from '../harness/httpOrigins.js'
import type { WorkspaceFiles } from '../workspace/store.js'
import { localPackageServers, switchedOffServer } from './packageServers.js'
import { connectHttp, connectInProcess, type TurnContext, type TurnServer, type TurnServers } from './turnTools.js'

// What a turn's other tools are built from (#2320), for a flow run's `tool(…)` and a session
// turn's calls as activities (plan 2026-10-13 Step 9.3): the same pieces a turn hands Claude
// Code (sessions/turnRunner.ts), built again for each listing and each call, so a plugin
// disabled, removed or failing its egress check since is gone at once, as it would be from a
// turn's next query.

/**
 * Under the state dir: a flow run's saved http bodies, `flow-<id>/http` (#2496). A durable
 * session's bodies are in Postgres since #2374; a bare `<id>` directory is one a pod left
 * before that, cleared by the sweep and by forget.
 */
export const DURABLE_TURNS_DIR = 'durable-turns'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** How long a flow run's saved bodies are kept: its run has no row here to outlive. */
export const FLOW_BODIES_KEPT_MS = 7 * 24 * 3600_000

/**
 * Removes one subject's saved bodies on this pod (`session-<id>` or `flow-<id>`, forget.ts).
 * A session's is only a directory left by a pod that ran before #2374.
 */
export async function removeTurnDir(root: string, subject: string): Promise<void> {
  const name = subject.startsWith('session-') ? subject.slice('session-'.length) : subject
  if (!UUID.test(name) && !(name.startsWith('flow-') && UUID.test(name.slice('flow-'.length)))) return
  await rm(path.join(root, name), { recursive: true, force: true })
}

/**
 * The saved bodies of flow runs older than FLOW_BODIES_KEPT_MS on this pod (#2496), and
 * the directories of durable sessions that no longer exist, which only a pod that ran
 * before #2374 wrote: each replica keeps its own (the server is pinned), so each sweeps
 * its own, whichever pod the session was forgotten on.
 */
export async function sweepTurnDirs(root: string, presence: SessionPresence, now = Date.now()): Promise<string[]> {
  const names = await readdir(root).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return [] as string[]
    throw err
  })
  const sessions = names.filter((n) => UUID.test(n))
  const live = await presence.live(sessions)
  const removed: string[] = []
  for (const name of names) {
    const dir = path.join(root, name)
    let stale = false
    if (UUID.test(name)) stale = !live.has(name)
    else if (name.startsWith('flow-') && UUID.test(name.slice('flow-'.length))) {
      stale = now - (await stat(dir)).mtimeMs >= FLOW_BODIES_KEPT_MS
    }
    if (!stale) continue
    await rm(dir, { recursive: true, force: true })
    removed.push(name)
  }
  return removed
}

export type TurnServerDeps = {
  /** The enabled remote plugins through the loopback forwarder (main.ts `remotePlugins`), with a session's browser options (#7027). */
  remotePlugins?: ((browser?: SessionBrowser) => Promise<PluginsForRun>) | undefined
  /**
   * Tool access (#2171, ai_access): http_request's switch and tier, each package server's
   * switch, and what each package has off (#4757). Defaults without it.
   */
  access?: Pick<AccessResolver, 'entry' | 'enabled' | 'pluginSources' | 'packageAccess'> | undefined
  /**
   * The headless browser's lists and the sessions' approved origins (#982,
   * browser/store.ts): the remote plugins' browser_* calls are judged by them, as a
   * session turn's are (browser/guard.ts). Without it they run at their tiers.
   */
  browserOrigins?: BrowserOriginsAccess | undefined
  /** Every usable credential's secret (fallback.ts candidates): never in a request, never in a result. */
  credentialSecrets?: (() => Promise<readonly string[]>) | undefined
  /**
   * http_request, as a session turn has it. A session's saved bodies are the API's
   * (`bodies`, #2374), as a session turn's are; a flow's, which has no session, under
   * `saveRoot/flow-<run>/http` on this pod's own disk (never the shared payload volume).
   */
  httpRequest?:
    | {
        saveRoot: string
        audit?: AuditSink | undefined
        resolve?: Resolver
        limits?: Partial<HttpLimits>
        /** Tests only: a GET may reach a private or loopback host unapproved (#8178). */
        allowPrivate?: boolean
        /** The sessions' workspaces, where `save_to_workspace` stores a body (#2496), as a session turn's. */
        files?: WorkspaceFiles | undefined
        /** A session's saved bodies. */
        bodies: HttpBodiesFor
      }
    | undefined
  /** The enabled plugin packages (`loadPackagesForRun`, as a turn's): their MCP servers offered as turn tools. */
  packages?:
    | {
        load: () => Promise<PackagesForRun>
        /** Their http MCP servers through the loopback forwarder (plugins/packages/mcp.ts). */
        forward: (loaded: readonly LoadedPackage[]) => Promise<PackageServers>
      }
    | undefined
}

/** A plugin's MCP session kept for the durable session, on a forwarder route of its own (#2581). */
function keptRoute(keep: ReturnType<NonNullable<PluginsForRun['keep']>>): Pick<TurnServer, 'keep'> {
  if (!keep) return {}
  return {
    keep: {
      fingerprint: keep.fingerprint,
      connect: async () => {
        const route = keep.register()
        try {
          return { client: await connectHttp(route.url), release: route.release }
        } catch (err) {
          route.release()
          throw err
        }
      },
    },
  }
}

export function turnServers(deps: TurnServerDeps): (context: TurnContext) => Promise<TurnServers> {
  return async (context) => {
    const servers: TurnServer[] = []
    // The session's browser options (#7027) come with its context, read from the row its owner
    // came from: no second read here. A flow has none.
    const forwarded = deps.remotePlugins ? await deps.remotePlugins(context.flow ? undefined : context.browser) : undefined
    // The forwarder URLs carry the registration's token: as secret as the header it adds.
    const secrets: string[] = [
      ...(forwarded?.secrets ?? []),
      ...(forwarded?.plugins ?? []).map((p) => p.url),
      ...(deps.credentialSecrets ? await deps.credentialSecrets() : []),
    ]
    // A flow run has no session to remember an approval in.
    const browserPlugins = (forwarded?.plugins ?? []).map((p) => p.name)
    const browser = deps.browserOrigins
      ? browserGuard({ store: deps.browserOrigins, sessionId: context.flow ? undefined : context.session, plugins: browserPlugins })
      : undefined
    const browserParts = browser
      ? {
          guard: (name: string, input: unknown) => browser.check(name, input),
          screen: (name: string, input: unknown, text: string) => browser.screen(name, input, text),
        }
      : {}
    for (const plugin of forwarded?.plugins ?? []) {
      const tiers = pluginTierResolver([plugin])
      // An unlisted plugin tool is outward (registry.ts), as in a session turn. One
      // function for the label, the park and the call, so they cannot disagree (#2838).
      const tierOf = (name: string) => tiers(name) ?? 'outward'
      const keep = forwarded?.keep?.(plugin.name)
      servers.push({
        name: plugin.name,
        connect: () => connectHttp(plugin.url),
        // Its forwarder URL is new each run; its tools change with what Settings disabled.
        listingKey: JSON.stringify(plugin.disabledTools),
        tierOf,
        // Any may park (#4757): a tier raised to outward later in the turn is asked about, and
        // a browser call's tier depends on the page it opens (#982). `turn_tool_tier` decides
        // each call; the listed tier is the transcript's label only.
        mayPark: () => true,
        fixedTier: (name) => (browser?.covers(name) && name.endsWith('__browser_navigate') ? undefined : tierOf(name)),
        // Refused at the tier check in the one sentence, though its forwarder no longer lists them (#4757 final re-review 1).
        ...(plugin.disabledTools.length ? { offTools: new Set(plugin.disabledTools) } : {}),
        ...browserParts,
        ...keptRoute(keep),
      })
    }
    const http = deps.httpRequest
    // On unless `builtin:http` is switched off or its item is `off` (#2171); an item set to a tier is its tier.
    const httpAccess = http ? await (deps.access ?? DEFAULT_ACCESS).entry(BUILTIN_SOURCES.http, HTTP_TOOL) : undefined
    if (http && httpAccess?.enabled && httpAccess.access !== 'off') {
      const httpTier = httpAccessTierOf(httpAccess.access)
      const fixedHttpTier = httpAccess.access
      // The allow list judges a GET or HEAD only while its access is the default, its method's tier (#1682).
      const httpOrigins = fixedHttpTier === undefined && deps.browserOrigins ? httpOriginGuard(deps.browserOrigins) : undefined
      let saved: SavedBodies
      if (context.flow) {
        const saveDir = path.join(http.saveRoot, context.session, 'http')
        await mkdir(saveDir, { recursive: true })
        saved = dirBodies(saveDir)
      } else saved = http.bodies(context.session)
      servers.push({
        name: HTTP_SERVER,
        connect: () =>
          connectInProcess(
            () =>
              httpRequestServer({
                saved,
                secrets: () => secrets,
                audit: http.audit,
                actor: context.owner,
                // A flow's call has no session to audit it under (its saved bodies are under `flow-<run>`).
                sessionId: context.flow ? undefined : context.session,
                ...(context.turnId ? { turnId: context.turnId } : {}),
                // A flow's workspace is its starter's own, the one its `tool('workspace_read', …)` reads
                // (workspaceOf, a call in no session), so a binary body it fetched is readable (#2511).
                ...(http.files
                  ? {
                      workspace: {
                        files: http.files,
                        ref: context.flow
                          ? { kind: 'principal' as const, principalKind: context.owner.kind, principalId: context.owner.id }
                          : { kind: 'session' as const, sessionId: context.session },
                      },
                    }
                  : {}),
                signal: context.signal,
                ...(http.resolve ? { resolve: http.resolve } : {}),
                ...(http.limits ? { limits: http.limits } : {}),
                ...(http.allowPrivate ? { allowPrivate: true } : {}),
                ...(httpOrigins ? { onList: httpOrigins.onList } : {}),
              }).instance,
          ),
        tierOf: (name, input) => httpTier(name, input) ?? 'outward',
        // Its method's tier, whatever its access: a POST lowered to read is still a POST.
        declaredTierOf: (name, input) => httpTierOf(name, input) ?? 'outward',
        // http_request may park whatever its access at the listing: a raise to outward later in
        // the turn is asked about, as in a session turn. Reading a saved body never parks.
        mayPark: (name) => name !== HTTP_READ_TOOL_NAME,
        // http_request's tier is its method's, unless its access is a tier; reading a saved body is always read.
        fixedTier: (name) => (name === HTTP_READ_TOOL_NAME ? 'read' : name === HTTP_TOOL_NAME ? fixedHttpTier : undefined),
        pinned: true,
        ...(httpOrigins ? { guard: (name: string, input: unknown) => httpOrigins.check(name, input) } : {}),
      })
    }
    const problems = [...(forwarded?.problems ?? [])]
    const loaded = deps.packages ? await deps.packages.load() : undefined
    let forwardedPackages: PackageServers | undefined
    if (loaded) {
      problems.push(...loaded.problems)
      const offered = loaded.loaded
      // Each server's switch and stored tools, in one read per listing or call (#4757), as a turn reads them.
      const switches = await serverAccess(loaded.loaded, deps.access)
      servers.push(...localPackageServers(offered, problems, switches))
      // As a remote plugin's: the forwarder URL, which carries its token, is a secret too.
      forwardedPackages = await deps.packages!.forward(offered)
      problems.push(...forwardedPackages.problems)
      secrets.push(...forwardedPackages.secrets)
      const access = deps.access ?? DEFAULT_ACCESS
      for (const plugin of forwardedPackages.plugins) {
        browserPlugins.push(plugin.name)
        // Its tiers from ai_access (#2171), an unlisted tool outward, as a remote plugin's above.
        const tiers = pluginTierResolver([plugin])
        const tierOf = (name: string) => tiers(name) ?? 'outward'
        const at = forwardedPackages.servers.find((s) => s.name === plugin.name)
        servers.push({
          name: plugin.name,
          connect: () => connectHttp(plugin.url),
          listingKey: JSON.stringify(plugin.disabledTools),
          tierOf,
          // As a remote plugin's: any may park, the listed tier is the transcript's label only.
          mayPark: () => true,
          fixedTier: (name) => (browser?.covers(name) && name.endsWith('__browser_navigate') ? undefined : tierOf(name)),
          ...keptRoute(forwardedPackages.keep?.(plugin.name)),
          // Its `*` switch at each tier check and call (#4757); a server not found is refused.
          refusal: async (harnessName) => {
            if (!at) return `${plugin.name} is not a known package server`
            return (await access.enabled(packageServerSource(at.pkg, at.server))) ? undefined : toolOffReason(harnessName)
          },
          // Refused at the tier check, though its forwarder no longer lists them (#4757 final review I1).
          ...(plugin.disabledTools.length ? { offTools: new Set(plugin.disabledTools) } : {}),
          ...browserParts,
        })
      }
      // Known and switched off (#4757 final review M2): refused in a session turn's words, never connected to.
      for (const off of forwardedPackages.off ?? []) servers.push(switchedOffServer(off.name))
    }
    return {
      servers,
      problems,
      secrets,
      release: () => {
        forwardedPackages?.release()
        loaded?.release()
        return forwarded?.release()
      },
    }
  }
}
