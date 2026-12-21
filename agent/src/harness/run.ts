import path from 'node:path'
import {
  type AgentDefinition,
  type CanUseTool,
  type EffortLevel,
  type HookCallbackMatcher,
  type HookEvent,
  type McpHttpServerConfig,
  type McpSdkServerConfigWithInstance,
  type Options,
  type Query,
  query,
  type SDKUserMessage,
  type SessionStore,
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
} from '@anthropic-ai/claude-agent-sdk'
import type { Credential } from '../credentials.js'
import { credentialGateway, type GatewayLease } from '../gateway/server.js'
import type { Resolver } from '../http/egress.js'
import { buildQueryOptions, claudeConfigDir, type HarnessPaths } from './options.js'
import {
  type ApprovalGate,
  type ApprovalPreparer,
  type DecisionListener,
  type InputGuard,
  type LiveSeam,
  makeCanUseTool,
  makePreToolUseHook,
  makeResultScreenHook,
  type RiskTier,
  type TierResolver,
} from './permissions.js'
import { CONFINED_TOOLS, confineGuard } from './confine.js'
import { OWN_PLUGIN_TOOLS, ownPluginTierOf } from './ownPlugin.js'
import { webFetchEgressHook } from './webFetchEgress.js'
import { ASK_USER_QUESTION, askThroughGate, isQuestionTool, QUESTION_SERVER, type QuestionGate, questionServer } from './questions.js'
import { assertPluginAllowed, PluginRefusedError } from './plugins.js'
import { declaresRemoteServers } from '../plugins/packages/mcp.js'
import { type LineRedactor, lineRedactor } from './redactLines.js'
import { TOOL_SEARCH, type ToolSearchMode, toolSearchEnv } from './toolSearch.js'
import type { SystemPromptBase } from '../sessions/turnSettings.js'
import type { BrowserGuard } from '../browser/guard.js'
import type { HttpOriginGuard } from './httpOrigins.js'
import type { BuiltInPolicy } from '../plugins/builtInTools.js'
import type { HarnessPlugin } from '../plugins/forwarder.js'
import { harnessToolName, pluginTierResolver, toolPrefix } from '../plugins/registry.js'

// The harness loop (issue #255): one `query()` of the Claude Agent SDK per turn,
// built on buildQueryOptions() so every query keeps `tools: []` (or only
// Skill and Agent, with ScadBuddy's own plugin: ownPlugin.ts, #896; ToolSearch with
// tool search on: toolSearch.ts, #5221),
// `settingSources: []`, `strictMcpConfig` and the service-owned
// CLAUDE_CONFIG_DIR (spec §4.4). This module adds, per query:
//
//   - a token for the credential, never the credential (plan 2026-10-13 Step
//     9.4, spec 2026-10-13 §14.7 R4): the run leases a token from the
//     process's loopback credential gateway (gateway/server.ts), which holds
//     the credential, adds its real header upstream and meters each request,
//     and releases it when the query ends. Through the SDK's `env` option only:
//     `env` "REPLACES the subprocess environment entirely" (sdk.d.ts, 0.3.283
//     and 0.3.287). Claude Code gets ANTHROPIC_BASE_URL (the gateway, the token
//     as its path) and the token in the variable the credential's kind is read
//     from, so it presents the token in the header it would have presented the
//     credential in. Variable names, from
//     https://code.claude.com/docs/en/llm-gateway-connect ("Each variable sends
//     the credential in a different HTTP header: `ANTHROPIC_AUTH_TOKEN` in
//     `Authorization: Bearer`, `ANTHROPIC_API_KEY` in `x-api-key`"):
//       anthropic_api_key  → ANTHROPIC_API_KEY
//       claude_oauth_token → CLAUDE_CODE_OAUTH_TOKEN, the token `claude setup-token`
//                            prints (an sk-ant-oat01- token in x-api-key is a 401)
//       gateway            → ANTHROPIC_AUTH_TOKEN (its own base URL is the gateway's upstream)
//   - CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1: without it Claude Code "also
//     sends nonessential background traffic outside the gateway path, to
//     Anthropic and to third-party services such as GitHub: version checks,
//     telemetry, release notes" (same page, "Turn off traffic outside the
//     gateway path"). The service has no use for any of it.
//   - CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 (#946): an `Agent` call asked to
//     `run_in_background` then runs inside the turn, as a foreground one does.
//     Backgrounded, it outlived its parent's turn: SDK 0.3.283 closed Claude
//     Code's input at a string prompt's first result, and after that Claude Code
//     refused every permission request itself, with "The user doesn't want to
//     take this action right now", asking neither canUseTool nor the user. Its
//     calls, and those of the turn Claude Code starts when it reports back,
//     were refused that way, read tools included (measured on Claude Code
//     2.1.283, test/harnessWiring.test.ts). SDK 0.3.287 keeps the input open
//     until the session reports idle (its sdk.mjs, #1540); the variable stays,
//     and the same tests check, on 2.1.287 too, that in the turn every call goes
//     through the permission seam below, and an outward one parks at the gate.
//   - CLAUDE_CODE_MAX_RETRIES, only with `maxRetries`: fallback.ts bounds
//     Claude Code's retries on one credential when there is another to fall
//     back to (#1093);
//   - limits: `maxTurns`, `maxBudgetUsd` ("The query will stop if this budget is
//     exceeded, returning an `error_max_budget_usd` result", sdk.d.ts) and an
//     abort signal for the panel's stop button;
//   - the permission seam (permissions.ts) as both `canUseTool` and a
//     `PreToolUse` hook, with the session's approval gate when it has one
//     (#258: outward calls park until a human decides);
//   - in-process MCP servers (#251's registry plugs in here) and local plugin
//     paths (#297, #299), each vetted by plugins.ts: a plugin that would start
//     a process of its own (command hook, stdio MCP server, LSP server,
//     monitor) is refused, since that process would inherit the credential env;
//   - registered remote MCP plugins (#297, `remotePlugins`, via the loopback
//     forwarder in src/plugins/forwarder.ts), as Streamable
//     HTTP servers with their own tier maps (remotePluginOptions below);
//   - in-process memory hooks (memory/hindsight.ts): `UserPromptSubmit`,
//     `Stop` and optionally `PostToolUse` callbacks that recall from and
//     retain to the enabled `hindsight` plugin's bank. SDK callbacks, run in
//     this process, so they are not the command hooks plugins.ts refuses;
//     they sit beside the permission seam's `PreToolUse` hook;
//   - the AskUserQuestion built-in (#940, questions.ts) when the run has a
//     question gate: the call is answered in `canUseTool`, where it parks
//     until the user answers in the panel; and, for subagents, which Claude
//     Code refuses AskUserQuestion, the `scadbuddy_questions` server's ask_user tool on
//     the same gate;
//   - Claude Code's stderr, buffered to whole lines and redacted of the
//     credential (redactLines.ts), so a secret split across chunks is caught.

/** Placeholders until Settings stores per-session caps in `ai_settings` (#256). */
export const DEFAULT_MAX_TURNS = 25
export const DEFAULT_MAX_BUDGET_USD = 1

export type HarnessRun = {
  paths: HarnessPaths
  credential: Credential
  prompt: string | AsyncIterable<SDKUserMessage>
  /** Claude model id or alias; the SDK's default when omitted. */
  model?: string
  /** How much effort the model puts into its responses (a Workflow agent's chat); the SDK's default when omitted. */
  effort?: EffortLevel
  /** A subagent definition the turn's main thread runs as (a Workflow agent's chat, harness/agentDefinitions.ts). */
  agent?: { name: string; definition: AgentDefinition }
  maxTurns?: number
  maxBudgetUsd?: number
  /**
   * How many times Claude Code retries a failed model request on this
   * credential (CLAUDE_CODE_MAX_RETRIES); its own default when omitted. Set
   * when there is another credential to fall back to (fallback.ts, #1093).
   */
  maxRetries?: number
  /** Aborting stops the query and its Claude Code process. */
  signal?: AbortSignal
  /**
   * In-process SDK MCP servers only (`createSdkMcpServer`), keyed by server
   * name; their tools are `mcp__{name}__{tool}`. Remote or stdio servers are
   * not accepted here (spec D5, D9).
   */
  mcpServers?: Record<string, McpSdkServerConfigWithInstance>
  /**
   * Local plugin directories (the SDK accepts `type: "local"` only). Each is
   * vetted first (plugins.ts): one that would start a process of its own, which
   * would inherit the credential env, throws PluginRefusedError.
   */
  pluginPaths?: string[]
  /**
   * Plugin packages an admin approved with `allow_refused`
   * (src/plugins/packages/store.ts): loaded WITHOUT that check, so their
   * command hooks, hooks modules and local MCP servers run, with the
   * credential env. With any, `strictMcpConfig` is off so a plugin's MCP
   * servers start; their tools are not ScadBuddy's, so `outward`.
   */
  allowedPluginPaths?: string[]
  /**
   * Claude Code built-ins the allowed packages' skills and subagents name
   * (vet.ts `builtin_tools`), offered beside the run's own; ignored without
   * `allowedPluginPaths`. They are not ScadBuddy's, so a model's call to one
   * is `outward`: in a session it parks for a human. With an allowed package,
   * skill shell injection is on too (`disableSkillShellExecution` off): only
   * an allowed package can carry one, since the vetting refuses it everywhere
   * else. Measured on Claude Code 2.1.287 (test/pluginPackages.e2e.test.ts):
   * with Bash offered, the CLI runs an injection as it expands the skill and
   * asks neither canUseTool nor the PreToolUse hook, so the admin's approval
   * of the pin is its only check; without Bash it refuses the command.
   */
  builtinTools?: string[]
  /**
   * Claude Code's own built-ins the session offers (plan 2026-10-13 Step 9.6,
   * access/nativeBuiltins.ts), each at its tier. Their path inputs are confined to
   * `cwd` (harness/confine.ts), as both canUseTool and the PreToolUse hook.
   */
  nativeTools?: readonly { name: string; tier: RiskTier }[]
  /**
   * Built-ins a nested one-shot query gets on its own, without a package
   * (builtins/nested.ts: a durable turn's WebSearch runs Claude Code's). Tiered by
   * `tierOf` like any other tool, so one it does not allow is refused.
   */
  nestedTools?: string[]
  /**
   * ScadBuddy's own plugin (ownPlugin.ts `OWN_PLUGIN_DIR`, #896), vetted like
   * `pluginPaths`. Loading it gives the run the Skill and Agent tools, at
   * `read`, so its skills and subagents can be used; a run without it has no
   * built-in tool at all.
   */
  ownPlugin?: string
  /**
   * Registered remote MCP plugins (#297), each already registered with the
   * loopback forwarder (src/plugins/forwarder.ts `forwardForRun`), so `url` is
   * the forwarder's and carries no secret. Each is loaded as an SDK
   * `{ type: 'http' }` server named after the plugin. Their tiers come from the
   * plugin's own `tool_tiers` (unlisted: outward), ahead of `tierOf`; their
   * disabled tools go in `disallowedTools`.
   */
  remotePlugins?: HarnessPlugin[]
  /**
   * Further tools removed from the model's context (`disallowedTools`): a local package
   * server's tools set off in Settings › Tools & plugins (#4757), by harness name.
   */
  disallowedTools?: string[]
  /** Maps each tool to its risk tier; tools it does not know are `outward`. */
  tierOf?: TierResolver
  /**
   * The headless browser's navigation lists (#982, browser/guard.ts): the input guard
   * on the remote plugins' `browser_*` calls, and a PostToolUse hook that withholds a
   * page the browser reached that the lists do not let the model read.
   */
  browser?: BrowserGuard
  /**
   * The allow list's input guard on http_request (#1682, httpOrigins.ts): a GET or HEAD to a
   * URL off the list is outward. Unset while http_request's access is a tier.
   */
  httpOrigins?: HttpOriginGuard
  /**
   * Settings › Tools & plugins' overrides of the built-in tools (#1953,
   * plugins/builtInTools.ts): raised tiers, applied over every other tier
   * here, and disabled tools, put in `disallowedTools`.
   */
  builtInPolicy?: BuiltInPolicy
  /**
   * Each call's access as it is now (#2171, spec §4.4, permissions.ts `LiveSeam`): read by
   * the seam before it decides, over every tier above, so a change applies mid-turn.
   */
  live?: LiveSeam
  onDecision?: DecisionListener
  /**
   * Parks outward calls until a human decides (#258, src/approvals/). Without
   * one, outward calls are denied as needing approval.
   */
  approvalGate?: ApprovalGate
  /** What an outward call of a tool that resolves its arguments parks (#4442, permissions.ts ApprovalPreparer). */
  prepareApproval?: ApprovalPreparer
  /**
   * Parks AskUserQuestion calls until the user answers (#940, questions.ts).
   * Only with one is the run given the tool.
   */
  questionGate?: QuestionGate
  /** Appended to the SDK's default system prompt: route, model, diagnostics (#256). */
  systemPromptAppend?: string
  /**
   * Tool search (#5221, harness/toolSearch.ts): `auto` or `always` offers the ToolSearch
   * built-in, at `read`, and defers the MCP tools not marked `alwaysLoad`; `off` loads every
   * one upfront. Omitted, a run has no ToolSearch, as before: only a session turn sets it.
   */
  toolSearch?: ToolSearchMode
  /**
   * What `systemPromptAppend` goes on (#5222): Claude Code's `claude_code` preset (the
   * default), or `minimal`, the SDK's own one-line prompt with the text after it.
   */
  systemPromptBase?: SystemPromptBase
  /** Session id to resume (#300). */
  resume?: string
  /**
   * The id a NEW session gets (#300). sdk.d.ts: "Use a specific session ID for
   * the conversation instead of an auto-generated one. Must be a valid UUID.
   * Cannot be used with `continue` or `resume` unless `forkSession` is also set".
   */
  sessionId?: string
  /**
   * Transcript mirror (#300, sessions/store.ts). sdk.d.ts: "the subprocess
   * still writes to CLAUDE_CONFIG_DIR ... AND emits entries to this adapter";
   * resume `load()`s from it "before subprocess spawn".
   */
  sessionStore?: SessionStore
  /** The query's working directory; the service-wide scratch dir when omitted. */
  cwd?: string
  /** Yield `stream_event` messages (text deltas) as well as complete messages. */
  includePartialMessages?: boolean
  /**
   * SDK callback hooks for automatic memory (memory/hindsight.ts
   * `createMemoryHooks`), added beside the permission seam's `PreToolUse`.
   */
  memoryHooks?: Partial<Record<HookEvent, HookCallbackMatcher[]>>
  /**
   * SDK callback hooks for the turn's trace (telemetry/turn.ts
   * `TurnTrace.hooks`): every tool's start and end, after the permission
   * seam's `PreToolUse` and the memory hooks. In-process callbacks, like the
   * memory hooks, so not the command hooks plugins.ts refuses.
   */
  traceHooks?: Partial<Record<HookEvent, HookCallbackMatcher[]>>
  /** Claude Code's stderr, whole lines, already redacted of the credential. */
  stderr?: (line: string) => void
  /**
   * What each of the process's model requests cost, priced by the credential gateway as its
   * response ends (gateway/server.ts): Claude Code's own, its subagents', and any that a
   * command it runs makes with the token (sessions/turnHost.ts counts what Claude Code did not price).
   */
  onSpend?: (usd: number) => void
  /**
   * Runs before each native file tool (`CONFINED_TOOLS`) as a PreToolUse hook: the session's
   * pull of its workspace into `cwd` (#8360). Each path it names in `conflicts` is told to the
   * model with the call.
   */
  beforeFileTool?: () => Promise<{ conflicts: readonly string[] } | undefined>
  /** Tests only: the SDK's own process hook, to count and inspect spawns (test/warm.sdk.test.ts). */
  spawnClaudeCodeProcess?: Options['spawnClaudeCodeProcess']
  /** The resolver WebFetch's egress check uses (webFetchEgress.ts); the system's when omitted. */
  resolve?: Resolver
}

/** How long a file tool waits for the pull before it (`beforeFileTool`), in seconds: a pull may fetch many files. */
const PULL_HOOK_TIMEOUT_S = 120

/** The PreToolUse hook that runs `before` for a native file tool, naming its conflicts to the model (#8360). */
function beforeFileToolHook(before: () => Promise<{ conflicts: readonly string[] } | undefined>): HookCallbackMatcher {
  return {
    timeout: PULL_HOOK_TIMEOUT_S,
    hooks: [
      async (input) => {
        if (input.hook_event_name !== 'PreToolUse' || !CONFINED_TOOLS.has(input.tool_name)) return {}
        const pulled = await before()
        if (!pulled?.conflicts.length) return {}
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse' as const,
            additionalContext:
              `These files changed in the session's workspace and in the session directory since this turn last synced: ${pulled.conflicts.join(', ')}. ` +
              "The session directory keeps this turn's copy; the workspace's copy wins when the turn's changes are written back.",
          },
        }
      },
    ],
  }
}

/** The permission seam's PreToolUse hook first, then the memory hooks, then the trace hooks, by event. */
function mergeHooks(
  base: Partial<Record<HookEvent, HookCallbackMatcher[]>>,
  extra: Partial<Record<HookEvent, HookCallbackMatcher[]>> | undefined,
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const out = { ...base }
  for (const [event, matchers] of Object.entries(extra ?? {}) as [HookEvent, HookCallbackMatcher[]][]) {
    out[event] = [...(out[event] ?? []), ...matchers]
  }
  return out
}

/** The variables that point Claude Code at a gateway lease for `credential`, and nothing else: never its secret. */
export function credentialEnv(credential: Credential, lease: Pick<GatewayLease, 'baseUrl' | 'token'>): Record<string, string> {
  switch (credential.kind) {
    case 'anthropic_api_key':
      return { ANTHROPIC_BASE_URL: lease.baseUrl, ANTHROPIC_API_KEY: lease.token }
    case 'claude_oauth_token':
      return { ANTHROPIC_BASE_URL: lease.baseUrl, CLAUDE_CODE_OAUTH_TOKEN: lease.token }
    case 'gateway':
      return { ANTHROPIC_BASE_URL: lease.baseUrl, ANTHROPIC_AUTH_TOKEN: lease.token }
  }
}

export class PluginConfigError extends Error {
  override name = 'PluginConfigError'
}

/**
 * The SDK options for the remote plugins: `mcpServers` entries and
 * `disallowedTools`.
 *
 * - `{ type: 'http', url }` is the SDK's `McpHttpServerConfig` (sdk.d.ts
 *   0.3.283 and 0.3.287), the Streamable HTTP transport (spec D5); `'sse'` is
 *   the legacy transport D5 rejects and is never produced. The URL is the
 *   loopback forwarder's, and no header is configured: the forwarder adds the
 *   plugin's own. The SDK passes this config to Claude Code in its
 *   `initialize` control request on stdin, not on argv (SDK 0.3.340,
 *   `test/plugins.e2e.test.ts`), where the forwarder token is all there is to
 *   see.
 * - `alwaysLoad: true`: "all tools from this server are always included in
 *   the prompt and never deferred behind tool search, except a tool the server
 *   itself lists with _meta anthropic/alwaysLoad set to false ... true also
 *   blocks startup until the server is connected (capped at the standard 5s
 *   connect timeout)" (sdk.d.ts 0.3.287; the exception is new since 0.3.283).
 *   Without it MCP startup is non-blocking and the first turn may not see the
 *   plugin's tools.
 * - disabled tools: `disallowedTools` "will be removed from the model's
 *   context and cannot be used" (sdk.d.ts), by the name Claude Code gives the
 *   tool (`harnessToolName`); the forwarder also hides them from tools/list.
 */
export function remotePluginOptions(
  plugins: readonly HarnessPlugin[],
  taken: ReadonlySet<string>,
): { mcpServers: Record<string, McpHttpServerConfig>; disallowedTools: string[] } {
  const mcpServers: Record<string, McpHttpServerConfig> = {}
  const disallowedTools: string[] = []
  for (const plugin of plugins) {
    if (taken.has(plugin.name) || Object.hasOwn(mcpServers, plugin.name)) {
      throw new PluginConfigError(`MCP server name "${plugin.name}" is used twice`)
    }
    // The forwarder marks each listed tool `_meta['anthropic/alwaysLoad']: false`
    // (forwarder.ts `filterToolList`, #5221), so with tool search on its tools are
    // still deferred: the server's `true` keeps only the blocking start.
    mcpServers[plugin.name] = { type: 'http', url: plugin.url, alwaysLoad: true }
    for (const tool of plugin.disabledTools) {
      const name = `${toolPrefix(plugin.name)}${harnessToolName(tool)}`
      if (!disallowedTools.includes(name)) disallowedTools.push(name)
    }
  }
  return { mcpServers, disallowedTools }
}

/**
 * The SDK's `systemPrompt` for a run's text on `base` (#5222). Only a session turn passes a
 * text (sessions/turnRunner.ts); a run without one keeps the SDK's own minimal prompt. Both keep the prompt static, so
 * its cached prefix is shared across sessions
 * (https://code.claude.com/docs/en/agent-sdk/modifying-system-prompts.md):
 *
 * - `claude_code`: the preset with `excludeDynamicSections`, which moves "per-user dynamic
 *   sections (working directory, auto-memory, git status)" into the first user message
 *   (sdk.d.ts 0.3.310). So on this base the text is what it was before #5222, but the
 *   working directory now reaches the model in that message, not in the system prompt;
 * - `minimal`: the text as a custom prompt. Claude Code still puts the SDK's own line, "You
 *   are a Claude agent, built on Anthropic's Claude Agent SDK.", first (measured on 2.1.310,
 *   test/systemPrompt.sdk.test.ts), and the text is all static, so it all goes before
 *   SYSTEM_PROMPT_DYNAMIC_BOUNDARY: "Blocks before the marker are eligible for cross-session
 *   prompt caching".
 *
 * `snapshot: false`: a recorded prompt would be "reused verbatim on every later request and
 * `resume`", and "a different `append` ... passed on a later launch of the same session is
 * ignored until compaction" (sdk.d.ts). The base and the text are Settings a user changes for
 * the sessions they have, so each process renders them again; the bytes are the same while
 * the settings are, which keeps the cache.
 */
export function systemPromptOf(text: string, base: SystemPromptBase): NonNullable<Options['systemPrompt']> {
  return base === 'minimal'
    ? { type: 'custom', prompt: [text, SYSTEM_PROMPT_DYNAMIC_BOUNDARY], snapshot: false }
    : { type: 'preset', preset: 'claude_code', append: text, excludeDynamicSections: true, snapshot: false }
}

/** Whether the run offers ToolSearch (#5221). */
function searches(run: Pick<HarnessRun, 'toolSearch'>): boolean {
  return run.toolSearch !== undefined && run.toolSearch !== 'off'
}

/** Whether the run loads any plugin with skills or agents: the own plugin or a package. */
function loadsPlugins(run: Pick<HarnessRun, 'ownPlugin' | 'pluginPaths' | 'allowedPluginPaths'>): boolean {
  return run.ownPlugin !== undefined || !!run.pluginPaths?.length || !!run.allowedPluginPaths?.length
}

/**
 * The tier resolver a run uses: Skill and Agent when any plugin is loaded,
 * then its plugins' tiers, then `run.tierOf`.
 */
export function harnessTierOf(
  run: Pick<HarnessRun, 'remotePlugins' | 'tierOf' | 'ownPlugin' | 'pluginPaths' | 'allowedPluginPaths' | 'nativeTools' | 'toolSearch'>,
): TierResolver {
  const native = new Map((run.nativeTools ?? []).map((t) => [t.name, t.tier]))
  if (searches(run)) native.set(TOOL_SEARCH, 'read')
  const tiers = run.tierOf ?? (() => undefined)
  const given: TierResolver = native.size ? (toolName, input) => native.get(toolName) ?? tiers(toolName, input) : tiers
  const remote = run.remotePlugins?.length ? pluginTierResolver(run.remotePlugins) : undefined
  const base: TierResolver = remote ? (toolName, input) => remote(toolName) ?? given(toolName, input) : given
  if (!loadsPlugins(run)) return base
  return (toolName, input) => ownPluginTierOf(toolName) ?? base(toolName, input)
}

/** canUseTool with AskUserQuestion answered through the question gate (#940). */
function answeringQuestions(questions: QuestionGate, inner: CanUseTool): CanUseTool {
  return (toolName, input, options) =>
    toolName === ASK_USER_QUESTION ? askThroughGate(questions, input, options.toolUseID, options.signal) : inner(toolName, input, options)
}

/**
 * Forces the permission prompt for AskUserQuestion, so the call always
 * reaches canUseTool (where it is answered) and no allow rule can skip it.
 */
const QUESTION_PROMPT_HOOK: HookCallbackMatcher = {
  // Anchored: the SDK tests the matcher as a regex (memory/hindsight.ts).
  matcher: `^${ASK_USER_QUESTION}$`,
  hooks: [
    (input) =>
      Promise.resolve(
        input.hook_event_name === 'PreToolUse' && input.tool_name === ASK_USER_QUESTION
          ? {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse' as const,
                permissionDecision: 'ask' as const,
                permissionDecisionReason: 'A question for the user, answered in the ScadBuddy panel.',
              },
            }
          : {},
      ),
  ],
}

/**
 * The full SDK options for one run. Pure apart from the AbortController,
 * which `run.signal` aborts directly; tests read it. runHarness interrupts
 * first instead (`stopFirst`).
 */
export function buildHarnessOptions(run: HarnessRun): Options {
  // The options name a gateway token, live until `abortController` aborts: a caller that
  // never aborts them leaves it in the process's gateway (runHarness releases its own).
  const { options, abort, lease } = buildHarness(run)
  abort.signal.addEventListener('abort', () => lease.release(), { once: true })
  if (run.signal) {
    if (run.signal.aborted) abort.abort(run.signal.reason)
    else run.signal.addEventListener('abort', () => abort.abort(run.signal?.reason), { once: true })
  }
  return options
}

/** How long an interrupted query may take to end on its own before it is aborted. */
export const INTERRUPT_GRACE_MS = 5_000

function buildHarness(run: HarnessRun): { options: Options; stderr: LineRedactor | undefined; abort: AbortController; lease: GatewayLease } {
  const base = buildQueryOptions(run.paths)
  const lease = credentialGateway().lease(run.credential, run.onSpend ? { onSpend: run.onSpend } : {})
  const harnessTiers = harnessTierOf(run)
  const questions = run.questionGate
  // AskUserQuestion and ask_user only ask the user; the first is answered in
  // canUseTool below, the second by its own handler.
  const ownTiers: TierResolver = questions
    ? (name, input) => (isQuestionTool(name) ? 'read' : harnessTiers(name, input))
    : harnessTiers
  const local = { ...(run.mcpServers ?? {}), ...(questions ? { [QUESTION_SERVER]: questionServer(questions) } : {}) }
  if (questions && Object.hasOwn(run.mcpServers ?? {}, QUESTION_SERVER)) {
    throw new PluginConfigError(`MCP server name "${QUESTION_SERVER}" is used twice`)
  }
  const remote = remotePluginOptions(run.remotePlugins ?? [], new Set(Object.keys(local)))
  let tierOf: TierResolver = ownTiers
  const gate = run.approvalGate
  const policy = run.builtInPolicy
  if (policy) {
    // Last, so an override raises whatever tier the steps above resolved.
    const resolved = tierOf
    tierOf = (name, input) => {
      const tier = resolved(name, input)
      return tier === undefined ? undefined : policy.tierOf(name, tier)
    }
  }
  const browser = run.browser
  // The native file tools' paths first: a call outside the session directory is refused whatever else says.
  // With no working directory the file tools are not offered (`builtins` below), and refused if called.
  // Read and Grep may also reach this session's tool-results directory, where Claude Code saves
  // a tool result too large to return inline (#5542); the session id is the one Claude Code gets.
  const sdkSessionId = run.sessionId ?? run.resume
  const confine = run.nativeTools?.length
    ? confineGuard(run.cwd, sdkSessionId === undefined ? undefined : { configDir: claudeConfigDir(run.paths), sessionId: sdkSessionId })
    : undefined
  const httpOrigins = run.httpOrigins
  const guard: InputGuard | undefined =
    confine || browser || httpOrigins
      ? async (name, input) =>
          (await confine?.(name, input)) ?? (browser ? await browser.check(name, input) : undefined) ?? (httpOrigins ? httpOrigins.check(name, input) : undefined)
      : undefined
  const permission = makeCanUseTool(tierOf, run.onDecision, gate, guard, run.prepareApproval, run.live)
  const abort = new AbortController()
  const options: Options = {
    ...base,
    env: {
      ...base.env,
      ...credentialEnv(run.credential, lease),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      ...(run.maxRetries === undefined ? {} : { CLAUDE_CODE_MAX_RETRIES: String(run.maxRetries) }),
      ...(run.toolSearch === undefined ? {} : { ENABLE_TOOL_SEARCH: toolSearchEnv(run.toolSearch) }),
    },
    mcpServers: { ...local, ...remote.mcpServers },
    maxTurns: run.maxTurns ?? DEFAULT_MAX_TURNS,
    maxBudgetUsd: run.maxBudgetUsd ?? DEFAULT_MAX_BUDGET_USD,
    abortController: abort,
    canUseTool: questions ? answeringQuestions(questions, permission) : permission,
    hooks: mergeHooks(
      mergeHooks(
        {
          PreToolUse: [
            makePreToolUseHook(tierOf, run.onDecision, gate, guard, run.live),
            // Claude Code's own WebFetch fetches where the agent's egress check does not reach;
            // a session turn is given the agent's instead (builtins/server.ts), so this is a second line.
            webFetchEgressHook(run.resolve),
            ...(questions ? [QUESTION_PROMPT_HOOK] : []),
            ...(run.beforeFileTool ? [beforeFileToolHook(run.beforeFileTool)] : []),
          ],
          ...(browser
            ? { PostToolUse: [makeResultScreenHook((name, input, text) => browser.screen(name, input, text), browser.covers)] }
            : {}),
        },
        run.memoryHooks,
      ),
      run.traceHooks,
    ),
    permissionMode: 'default',
  }
  const disallowed = [...new Set([...remote.disallowedTools, ...(policy?.disallowed ?? []), ...(run.disallowedTools ?? [])])]
  if (disallowed.length) options.disallowedTools = disallowed
  if (run.model !== undefined) options.model = run.model
  if (run.effort !== undefined) options.effort = run.effort
  if (run.agent !== undefined) {
    // Claude Code takes the main thread's agent from `agents`, not from a plugin (measured on 2.1.296).
    options.agents = { ...options.agents, [run.agent.name]: run.agent.definition }
    options.agent = run.agent.name
  }
  if (run.resume !== undefined) options.resume = run.resume
  if (run.sessionId !== undefined) options.sessionId = run.sessionId
  if (run.sessionStore !== undefined) {
    options.sessionStore = run.sessionStore
    // 'eager': every transcript frame is appended as it is written, not at the
    // turn's end ('batched', the default: "flush at end-of-turn or when pending
    // thresholds are exceeded", sdk.d.ts 0.3.283 and 0.3.287 SessionStoreFlush). An aborted
    // query still flushes its batch as it ends, if the process lives that long
    // (SessionManager.stopTurns waits for it; test/sessions.e2e.test.ts). One
    // that dies first (a SIGKILL, an OOM, the grace period running out) would
    // otherwise leave nothing of its turn in Postgres, not even the user's
    // message, and the next turn would resume without it, as on 2026-09-30.
    options.sessionStoreFlush = 'eager'
  }
  if (run.cwd !== undefined) options.cwd = run.cwd
  if (run.spawnClaudeCodeProcess !== undefined) options.spawnClaudeCodeProcess = run.spawnClaudeCodeProcess
  if (run.includePartialMessages) options.includePartialMessages = true
  const plugins = [...(run.ownPlugin !== undefined ? [run.ownPlugin] : []), ...(run.pluginPaths ?? [])].map((p) => {
    assertPluginAllowed(p)
    return { type: 'local' as const, path: path.resolve(p) }
  })
  for (const p of run.allowedPluginPaths ?? []) plugins.push({ type: 'local', path: path.resolve(p) })
  const builtins = [
    ...new Set([
      // Every loaded plugin's skills and agents need these, not only the own plugin's:
      // a package's stayed dark with the own plugin switched off (#2320).
      ...(loadsPlugins(run) ? OWN_PLUGIN_TOOLS : []),
      ...(questions ? [ASK_USER_QUESTION] : []),
      ...(run.allowedPluginPaths?.length ? (run.builtinTools ?? []) : []),
      ...(run.nativeTools ?? []).map((t) => t.name).filter((name) => run.cwd !== undefined || !CONFINED_TOOLS.has(name)),
      ...(run.nestedTools ?? []),
      ...(searches(run) ? [TOOL_SEARCH] : []),
    ]),
  ]
  if (builtins.length) options.tools = builtins
  if (plugins.length) options.plugins = plugins
  // Measured on Claude Code 2.1.283 and 2.1.287: with `strictMcpConfig` a
  // plugin's MCP servers are not started at all (the init message lists the
  // plugin but no server). The option exists to ignore MCP configs from
  // settings files, and `settingSources: []` already loads none. So it is off
  // for an allowed package, whose MCP servers (local ones too) must start; and
  // its skills' shell injection runs then (see `builtinTools`).
  if (run.allowedPluginPaths?.length) {
    options.strictMcpConfig = false
    options.settings = { ...(typeof options.settings === 'object' ? options.settings : {}), disableSkillShellExecution: false }
  }
  // With `strictMcpConfig` off, Claude Code starts the MCP servers a plugin declares
  // and connects to an http one itself: around the forwarder (redirects, OAuth discovery,
  // the name resolved again; plugins/forwarder.ts "WHY"). So no plugin loaded then may
  // declare one: a package's are stripped from the copy it loads and forwarded instead
  // (plugins/packages/derived.ts `derivedPackage`, #2320).
  if (options.strictMcpConfig === false) {
    for (const p of [...(run.ownPlugin !== undefined ? [run.ownPlugin] : []), ...(run.pluginPaths ?? []), ...(run.allowedPluginPaths ?? [])]) {
      if (declaresRemoteServers(p)) {
        throw new PluginRefusedError(p, ['declares an http MCP server, which Claude Code would reach without the forwarder'])
      }
    }
  }
  if (run.systemPromptAppend !== undefined) options.systemPrompt = systemPromptOf(run.systemPromptAppend, run.systemPromptBase ?? 'claude_code')
  let stderr: LineRedactor | undefined
  if (run.stderr) {
    // Line-buffered: a secret split across two chunks is still one line here. The process
    // never holds the credential now; its token is redacted beside it all the same.
    const redactor = lineRedactor([run.credential.secret, lease.token], run.stderr)
    stderr = redactor
    options.stderr = (data) => redactor.write(data)
  }
  return { options, stderr, abort, lease }
}

/**
 * Starts one query. Iterate the returned Query for the SDK message stream.
 * When the stream ends (done, thrown, or returned early) the last partial
 * stderr line is flushed, redacted.
 */
export function runHarness(run: HarnessRun): Query {
  const { options, stderr, abort, lease } = buildHarness(run)
  let q: Query
  try {
    q = query({ prompt: run.prompt, options })
  } catch (err) {
    lease.release()
    throw err
  }
  const ended = stopFirst(q, run.signal, abort)
  const next = q.next.bind(q)
  const ret = q.return.bind(q)
  const thr = q.throw.bind(q)
  const end = () => {
    ended()
    // The token dies with the process: nothing it started can use it afterwards.
    lease.release()
    stderr?.flush()
  }
  q.next = async (...args) => {
    try {
      const result = await next(...args)
      if (result.done) end()
      return result
    } catch (err) {
      end()
      throw err
    }
  }
  q.return = async (value) => {
    try {
      return await ret(value)
    } finally {
      end()
    }
  }
  q.throw = async (err) => {
    try {
      return await thr(err)
    } finally {
      end()
    }
  }
  // The SDK's Query hands for-await its inner message stream, which bypasses
  // the wrappers above (#1009). Iterate the Query itself.
  q[Symbol.asyncIterator] = () => q
  return q
}

/**
 * Stops the query when `signal` aborts (#1168): by interrupting it first, as
 * Claude Code's own Esc does, and aborting it only if it has not ended within
 * INTERRUPT_GRACE_MS. An abort alone closes the control stream, and a call
 * parked in canUseTool (an approval, a question) then fails with "Tool
 * permission request failed: AbortError: Tool permission stream closed
 * before response received", which Claude Code hands the model as the tool's
 * error and calls it again: a reply nobody asked for, and spend. Interrupted,
 * it refuses the pending call and ends the turn with an
 * `error_during_execution` result, and the model is not called. Measured on
 * SDK 0.3.283 and 0.3.287 (test/questions.e2e.test.ts, test/approvals.e2e.test.ts).
 * Returns what the caller calls once the stream has ended.
 */
function stopFirst(q: Query, signal: AbortSignal | undefined, abort: AbortController): () => void {
  let done = false
  let grace: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    if (done) {
      abort.abort(signal?.reason)
      return
    }
    grace = setTimeout(() => abort.abort(signal?.reason), INTERRUPT_GRACE_MS)
    grace.unref()
    q.interrupt().catch(() => abort.abort(signal?.reason))
  }
  if (signal?.aborted) abort.abort(signal.reason)
  else signal?.addEventListener('abort', stop, { once: true })
  return () => {
    done = true
    clearTimeout(grace)
    signal?.removeEventListener('abort', stop)
    // Whatever stopped it, the process goes with the stream.
    if (signal?.aborted) abort.abort(signal.reason)
  }
}
