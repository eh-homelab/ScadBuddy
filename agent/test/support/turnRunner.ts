import { randomUUID } from 'node:crypto'
import { createSdkMcpServer } from '@anthropic-ai/claude-agent-sdk'
import { ROOT_CONTEXT } from '@opentelemetry/api'
import { type AccessRow, BUILTIN_SOURCES, SOURCE_ITEM } from '../../src/access/model.js'
import { AccessResolver } from '../../src/access/resolver.js'
import type { AccessReader } from '../../src/access/store.js'
import { SETTING_RECALL_ENABLED, SETTING_RECALL_MAX_QUERY_CHARS } from '../../src/memory/hindsight.js'
import type { ApprovalRequest, RiskTier } from '../../src/harness/permissions.js'
import { TOOL_LOADING_KEY, type ToolLoading } from '../../src/harness/toolSearch.js'
import { builtInPolicy } from '../../src/plugins/builtInTools.js'
import { forwardForRun, type PluginForwarder } from '../../src/plugins/forwarder.js'
import type { PackagesForRun } from '../../src/plugins/packages/install.js'
import type { ClaimedSession, TurnPrincipal } from '../../src/sessions/manager.js'
import { TurnRunner, type TurnRunnerDeps } from '../../src/sessions/turnRunner.js'
import type { TurnContext } from '../../src/sessions/turnSlot.js'
import type { SessionFiles } from './sql/sessionFiles.js'
import type { BackgroundTasks } from '../../src/background/service.js'
import { TurnTrace } from '../../src/telemetry/turn.js'
import { BrowserOrigins } from '../../src/browser/store.js'
import type { SavedBodies } from '../../src/harness/httpRequest.js'
import { fixedCredentials } from './fixedCredentials.js'
import { MemorySessionOrigins } from './memoryOrigins.js'
import { memoryAccess } from './memoryAccess.js'
import { browser, tempPaths } from './sessions.js'

/**
 * A TurnRunner over the session tests' fakes (sessions.ts), with every option a
 * turn can be assembled with switched on: a browser-owned session (so a question
 * gate), the in-process registry and http servers, a remote plugin that is a
 * Hindsight bank (so memory hooks), plugin packages, an own plugin and a model.
 * `options` change one input each (TurnRunnerTestOptions).
 */
export type TurnRunnerTestOptions = {
  resume?: boolean
  /** The Hindsight plugin's configured endpoint. */
  pluginUrl?: string
  /** The Hindsight plugin's tool tiers and disabled tools. */
  pluginToolTiers?: Record<string, RiskTier>
  pluginDisabledTools?: string[]
  /** Settings › Tools & plugins' raised tiers for ScadBuddy's own tools (#1953), by bare name. */
  raisedTiers?: Record<string, RiskTier>
  /** The http_request switch (#827), `builtin:http`'s `*` row in ai_access (#2171); on when undefined. */
  httpRequest?: boolean
  /** Further ai_access rows (#2171). */
  access?: AccessRow[]
  /** Whether the loaded package was approved with `allow_refused`. */
  allowRefused?: boolean
  /** The stored Hindsight recall query cap (#2655); the default when undefined. */
  recallMaxQueryChars?: number
  /** The stored Hindsight recall switch (#11559); on when undefined. */
  recallEnabled?: boolean
  /** The preparer each assembly binds (#4442); none resolves when undefined. */
  prepareApproval?: TurnRunnerDeps['prepareApproval']
  /** The own plugin's directory; `/plugins/own`, never read, when undefined. */
  ownPlugin?: string
  /** The turn's packages; three that are never read when undefined. */
  packages?: Omit<PackagesForRun, 'release'>
  /** Wraps the access store's reader (a read that fails, #4757). */
  reader?: (base: AccessReader) => AccessReader
  /** Settings › Tools & plugins' stored loadings (#838), by bare name; none when undefined. */
  toolLoadings?: Record<string, ToolLoading>
  /** The sessions' sandbox pods (#5864); none when undefined. */
  sandbox?: TurnRunnerDeps['sandbox']
  /** Whether the agent keeps background tasks (`deps.background`: Temporal and a database); none when undefined. */
  background?: boolean
  /** The session's `backgroundTools` (false: flow-started, or a Workflow agent's chat); true when undefined. */
  backgroundTools?: boolean
  /** The registry's tiers; every tool `read` when undefined. */
  tierOf?: TurnRunnerDeps['tierOf']
  /** The turn's calls as activities, with these tools listed as its turn tools (`<server>__<tool>`): its plugins are then proxied. */
  turnTools?: string[]
}

/** A session's saved bodies, which only http_request would use: these tests save none. */
export const unusedBodies: SavedBodies = new Proxy(
  {},
  {
    get() {
      throw new Error('turnRunnerForTest saves no http_request body')
    },
  },
) as unknown as SavedBodies

export async function turnRunnerForTest(options: TurnRunnerTestOptions = {}) {
  const paths = await tempPaths()
  const now = new Date().toISOString()
  const session: ClaimedSession = {
    id: randomUUID(),
    origin: 'chat',
    owner: browser,
    creator: browser,
    offer: null,
    status: 'running',
    title: 'test',
    tags: [],
    scope: {},
    browser: null,
    parentId: null,
    runtime: 'unified',
    maxTurns: 5,
    budgetUsd: 1,
    costUsd: 0,
    ownCostUsd: 0,
    turns: 0,
    turnActive: true,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    unpricedCostUsd: 0,
    agentModel: null,
    agentEffort: null,
    agentType: null,
    backgroundTools: options.backgroundTools ?? true,
    claimedAt: now,
  }
  const principal: TurnPrincipal = {}
  const rows: AccessRow[] = [...(options.access ?? [])]
  if (options.httpRequest !== undefined) {
    rows.push({ source: BUILTIN_SOURCES.http, item: SOURCE_ITEM, access: options.httpRequest ? 'on' : 'off', updated_by: 'test' })
  }
  const store = memoryAccess(rows)
  /** Every event the turn appended to the session's log. */
  const appended: unknown[] = []
  /** What each assembly gave the in-process servers. */
  const serverExtras: unknown[] = []
  /** The browser options each assembly gave `remotePlugins`. */
  const remoteBrowsers: unknown[] = []
  /** The browser options each turn tools' listing was given in its context. */
  const listedBrowsers: unknown[] = []
  const runner = new TurnRunner({
    httpBodies: () => unusedBodies,
    browserOrigins: new BrowserOrigins(undefined, new MemorySessionOrigins()),
    rows: { get: () => Promise.resolve(undefined) },
    paths,
    credentials: fixedCredentials({ kind: 'anthropic_api_key', secret: 'sk-ant-test' }),
    settings: {
      get: <T>(key: string) => {
        const stored: Record<string, unknown> = {
          model: 'claude-test',
          [SETTING_RECALL_MAX_QUERY_CHARS]: options.recallMaxQueryChars,
          [SETTING_RECALL_ENABLED]: options.recallEnabled,
          [TOOL_LOADING_KEY]: options.toolLoadings,
        }
        return Promise.resolve(stored[key] as T | undefined)
      },
    },
    access: new AccessResolver(options.reader ? options.reader(store.access) : store.access),
    tierOf: options.tierOf ?? (() => 'read'),
    mcpServers: (_session, _turn, extras) => {
      serverExtras.push(extras)
      return { scadbuddy: createSdkMcpServer({ name: 'scadbuddy', tools: [] }) }
    },
    prepareApproval: options.prepareApproval ?? (() => async () => undefined),
    builtInTools: () =>
      Promise.resolve(
        builtInPolicy([
          {
            set: { name: 'scadbuddy', tool_prefix: 'mcp__scadbuddy__', tools: [], switchable: false },
            overrides: { tool_tiers: options.raisedTiers ?? {}, disabled_tools: [] },
          },
        ]),
      ),
    pluginPaths: [],
    ownPlugin: options.ownPlugin ?? '/plugins/own',
    // The real forwardForRun over a forwarder that, like the real one, gives
    // every registration a loopback URL of its own.
    remotePlugins: (browser) => {
      remoteBrowsers.push(browser)
      return Promise.resolve(
        forwardForRun(
          {
            plugins: [
              {
                plugin: {
                  name: 'hindsight',
                  url: options.pluginUrl ?? 'https://hindsight.example/mcp/bank/',
                  header: { name: 'Authorization', value: 'Bearer plugin-token' },
                  toolTiers: options.pluginToolTiers ?? { recall: 'read' },
                  disabledTools: options.pluginDisabledTools ?? [],
                },
                address: '192.0.2.1',
              },
            ],
            problems: [],
          },
          { register: () => ({ url: `http://127.0.0.1:1/p/${randomUUID()}`, release: () => {} }) } as unknown as PluginForwarder,
        ),
      )
    },
    packagePlugins: () =>
      Promise.resolve(options.packages ? { ...options.packages, release: () => {} } : {
        paths: ['/plugins/a'],
        allowedPaths: ['/plugins/b'],
        builtinTools: ['Bash'],
        // Not one of `paths`, so nothing is copied to strip its servers.
        loaded: [{ name: 'c', contentHash: 'hash-c', dir: '/plugins/c', allowed: options.allowRefused ?? false, builtinTools: [] }],
        problems: [],
        release: () => {},
      }),
    httpRequest: {},
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
    // Never called: the tests only assemble.
    ...(options.background ? { background: { tasks: {} as BackgroundTasks, tz: 'UTC', commandQueue: 'agent-sessions.test' } } : {}),
    ...(options.turnTools
      ? {
          toolCalls: () => () => Promise.reject(new Error('turnRunnerForTest runs no tool call')),
          turnTools: (context: { browser?: unknown }) =>
            Promise.resolve({
              ...(void listedBrowsers.push(context.browser), {}),
              tools: options.turnTools!.map((name) => ({ name, description: name, input_schema: { type: 'object' }, may_park: true })),
            }),
        }
      : {}),
    stderr: () => {},
    store: {
      exists: () => Promise.resolve(options.resume ?? false),
      lastCwd: () => Promise.resolve(undefined),
      append: () => Promise.resolve(),
      load: () => Promise.resolve(null),
    },
    events: {
      append: (_id: string, events: readonly unknown[]) => {
        appended.push(...events)
        return Promise.resolve([] as number[])
      },
    },
    // A sandboxed command reads the caps before it asks for the pod; the rig answers no other SessionFiles call.
    files: { limits: () => Promise.resolve({ fileMaxBytes: 1024 * 1024, workspaceMaxBytes: 4 * 1024 * 1024 }) } as unknown as SessionFiles,
  })
  const seen: { turnId: string; toolUseId: string }[] = []
  const gateCalls = {
    seen,
    /** A turn whose approval gate records which turn it was asked in. */
    context(turnId: string): TurnContext {
      return {
        turnId,
        principal,
        approvalGate: (request: ApprovalRequest) => {
          seen.push({ turnId, toolUseId: request.toolUseId })
          return Promise.resolve({ approved: false, message: 'denied by the test' })
        },
        trace: new TurnTrace({
          sessionId: session.id,
          turnId,
          parent: ROOT_CONTEXT,
          tierOf: () => 'read',
          before: { costUsd: 0, turns: 0 },
        }),
        signalInterrupt: () => {},
      }
    },
  }
  return { runner, session, principal, gateCalls, paths, access: store.access, appended, serverExtras, remoteBrowsers, listedBrowsers }
}
