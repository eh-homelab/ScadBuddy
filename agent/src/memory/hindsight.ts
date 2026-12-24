import { readFile } from 'node:fs/promises'
import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  HookJSONOutput,
  SessionStore,
  SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk'
import { CONTINUE_PROMPT } from '../harness/continuePrompt.js'
import { pinnedFetch } from '../http/pinned.js'
import type { CheckedPlugin } from '../plugins/registry.js'
import { wrapUntrustedText } from '../safety/untrusted.js'
import { redact } from '../secrets.js'
import { DIRECTORY_NOTE_RE } from '../sessions/directoryNote.js'
import { SpanStatusCode } from '@opentelemetry/api'
import { withSpan } from '../telemetry/trace.js'

/** A recall's span, as the bank was asked (#2981 review). */
export const RECALL_SPAN = 'agent.memory.recall'

// Automatic Hindsight memory for assistant sessions: recall at each user
// prompt, retain at each turn's end, without the model having to call the
// `hindsight` plugin's `recall`/`retain` tools itself (in production it
// called recall once and retain never across four sessions, and the bank held
// no documents).
//
// A PORT of Hindsight's Claude Agent SDK integration, `create_memory_hooks` in
// https://github.com/vectorize-io/hindsight/blob/eb021da3b2501911e4b57c82b3de1123572a200e/hindsight-integrations/claude-agent-sdk/hindsight_claude_agent_sdk/hooks.py
// (defaults from config.py beside it), kept close enough to diff against it:
//
//   UserPromptSubmit  `_recall_hook`: recall against the prompt (or a fixed
//                     `recallQuery`), number the first `recallMaxResults`
//                     results, prefix them with `recallPrefix`.
//   Stop              `_retain_hook`: read the transcript, retain it.
//   PostToolUse       `_tool_retain_hook`, only when `retainOnTools` names
//                     tools (matcher: the names, regex-escaped, joined by |).
//                     Empty by default, so OFF.
//
// Where this departs from upstream, and why:
//
//   - In-process SDK callback hooks, not command hooks: harness/plugins.ts
//     refuses command hooks because the process would inherit the credential
//     env, and the Python package is not usable here.
//   - Recall is injected as `hookSpecificOutput.additionalContext`, not
//     `systemMessage`. sdk.d.ts (0.3.283 and 0.3.287) types `additionalContext` on
//     `UserPromptSubmitHookSpecificOutput`, which Claude Code adds to the
//     model's context; `systemMessage` is, per Claude Code's hooks reference,
//     a message shown to the user. The memories are untrusted data (#258,
//     safety/untrusted.ts): they go inside the untrusted-data envelope, in a
//     `<hindsight_memories>` block that retain strips again.
//   - Recall has a timeout (RECALL_TIMEOUT_MS, 10 s), since it delays the turn: prod's
//     Hindsight answered in 4.2-8.8 s on 2026-11-09 (#5866). Lower it once
//     eh-homelab/clusters#3421 makes recall fast. On timeout or error nothing is injected
//     and the reason is logged.
//   - Retain is fire-and-forget: the Stop hook returns at once and the
//     request runs on, so a slow or failing Hindsight never delays or fails a
//     turn. A failure is logged (upstream logs a warning too). Retains of one
//     document run in turn order across turns (`enqueueRetain`), so an older
//     snapshot never lands last, and a graceful shutdown waits for them
//     (`drainRetains`, main.ts).
//   - `retainMode: 'transcript'` (the default) retains the WHOLE conversation
//     as one document, `document_id: conversation:<session id>`, so each
//     turn's retain upserts the same document instead of adding a new one.
//     The format is that of Hindsight's coding-agents plugin
//     (@vectorize-io/hindsight-coding-agents 0.3.4, dist/claude-stop-hook.js
//     `readClaudeTranscript`, `renderLine`, `actionLine`, `renderSessionJsonl`):
//     JSONL, a `REF-ID` system line, then one `{role, content}` per user or
//     assistant text and one `action` line per tool use naming its target;
//     tool results are left out. Upstream's `_extract_result_from_transcript`
//     keeps only the last result, which upserted under one id would erase
//     every earlier turn; it is `retainMode: 'result'`, upstream's behaviour
//     exactly (no document id, `retainPrefix`, the 20- and 4000-character
//     limits).
//   - Secrets (the Claude credential, every plugin header) are redacted from
//     everything retained and logged, and from the recall query. The retained text is the transcript's
//     user and assistant text only, never the environment.
//   - Every request goes to the address the plugin's egress check passed,
//     follows no redirect, and carries the plugin's own header
//     (http/pinned.ts, as the plugin forwarder does).
//   - The injected memories escape `<` and `>` (as `\u003c`/`\u003e`, still
//     the same JSON), so recalled text cannot close `<hindsight_memories>`.
//   - Every recall and retain is reported to `onActivity` (#818), which the
//     session manager turns into an audit row and a panel event: hooks make
//     no SDK message, so nothing else would record them. The report carries
//     the bank, the document id, the count, the timing and the outcome, never
//     the query or a memory. A report is not awaited by the turn, and a
//     failing one is logged like the hooks' other failures.
//   - Recall runs once per hooks, that is per user message (#1896): a
//     credential fallback resumes with a continuation prompt, which fires
//     UserPromptSubmit again (harness/fallback.ts drops the hook there; the
//     hook itself also answers a repeat from its first recall).
//   - The PostToolUse matcher is anchored (`^(?:a|b)$`); upstream's bare
//     alternation also matches tool names that merely contain one.
//
// The REST calls (Hindsight's API, the same host as the MCP URL):
//   recall  POST /v1/default/banks/<bank>/memories/recall
//           { query, budget, max_tokens, tags?, tags_match? } → { results: [{ text }] }
//   retain  POST /v1/default/banks/<bank>/memories
//           { items: [{ content, context?, document_id?, tags?, metadata? }], async: true }
// as upstream's own TypeScript client sends them
// (hindsight-integrations/paperclip/src/client.ts at the same commit) and the
// coding-agents plugin's `retain` (dist/claude-stop-hook.js).

/**
 * How long recall may hold up a user's turn before it is given up on. Measured on
 * 2026-11-09 (#5866) with 18 recall-shaped requests to prod's bank `scadbuddy` (budget
 * `mid`, `max_tokens` 4096, the Gateway host, curl from the LAN): 4.2 to 8.8 s end to end,
 * p50 4.9 s, p90 6.9 s; Hindsight's own `trace` put 3.3 to 7.6 s of that in its parallel
 * retrieval, and 2.8 s even on a bank of 6 memories. The old 3 s timed out on every one
 * of them. 10 s covers the slowest seen, with room for the worker's TLS handshake.
 */
export const RECALL_TIMEOUT_MS = 10_000
/** A retain runs after the turn; the coding-agents plugin gives a request 15 s. */
export const RETAIN_TIMEOUT_MS = 15_000

export type Budget = 'low' | 'mid' | 'high'
export type TagsMatch = 'any' | 'all' | 'any_strict' | 'all_strict'

/** config.py defaults. */
export const DEFAULT_BUDGET: Budget = 'mid'
export const DEFAULT_MAX_TOKENS = 4096
export const DEFAULT_RECALL_TAGS_MATCH: TagsMatch = 'any'

/**
 * The longest recall query sent, in characters (code points): the start of the redacted
 * query is kept, as the Claude Code Hindsight plugin does (`recallMaxQueryChars`, env
 * `HINDSIGHT_RECALL_MAX_QUERY_CHARS`, `query[:max]`), with the same default of 800 and
 * `0` for no cut. Settings › Assistant › Memory & notifications sets it (`ai_settings`
 * `memory_recall_max_query_chars`, routes/memorySettings.ts), read at each turn.
 *
 * The bank has its own limit in tokens, `HINDSIGHT_API_RECALL_MAX_QUERY_TOKENS` (default
 * 500, counted with tiktoken), and refuses a longer query with HTTP 400 "Query too long"
 * (seen in prod 2026-10-12 on a 6192-token prompt). The two are set apart, so a recall the
 * bank still refuses is retried once, shortened by the ratio it reported
 * (`retryQueryLength`).
 */
export const SETTING_RECALL_MAX_QUERY_CHARS = 'memory_recall_max_query_chars'
export const DEFAULT_RECALL_MAX_QUERY_CHARS = 800
export const MAX_RECALL_MAX_QUERY_CHARS = 100_000

/** The stored cap, or the default for anything the PUT could not have written. */
export function recallMaxQueryChars(stored: unknown): number {
  return typeof stored === 'number' && Number.isInteger(stored) && stored >= 0 && stored <= MAX_RECALL_MAX_QUERY_CHARS
    ? stored
    : DEFAULT_RECALL_MAX_QUERY_CHARS
}

/**
 * Whether a message is recalled against the bank at all (#11559), so memories are added to
 * it: the same card's switch, on until somebody turns it off, read at each turn into
 * `autoRecall`. Off stops the recall only: the retain at the turn's end and the plugin's own
 * tools go on.
 */
export const SETTING_RECALL_ENABLED = 'memory_recall_enabled'

/** The stored switch; on for anything the PUT could not have written. */
export function recallEnabled(stored: unknown): boolean {
  return stored !== false
}

/** Reads ai_settings (sessions/manager.ts `SettingsReader`). */
export type SettingsReader = { get<T>(key: string): Promise<T | undefined> }

/** A turn's recall cap: the setting when it is stored, else the hook config's, else the default. */
export async function turnRecallMaxQueryChars(
  settings: SettingsReader | undefined,
  hookConfig: Partial<MemoryHookConfig> | undefined,
): Promise<number> {
  const stored = await settings?.get<unknown>(SETTING_RECALL_MAX_QUERY_CHARS)
  if (stored === undefined || stored === null) return hookConfig?.recallMaxQueryChars ?? DEFAULT_RECALL_MAX_QUERY_CHARS
  return recallMaxQueryChars(stored)
}

/** Whether a turn recalls: the setting when it is stored, else the hook config's `autoRecall`, else on. */
export async function turnRecallEnabled(
  settings: SettingsReader | undefined,
  hookConfig: Partial<MemoryHookConfig> | undefined,
): Promise<boolean> {
  const stored = await settings?.get<unknown>(SETTING_RECALL_ENABLED)
  if (stored === undefined || stored === null) return hookConfig?.autoRecall ?? DEFAULT_MEMORY_HOOK_CONFIG.autoRecall
  return recallEnabled(stored)
}

/**
 * The first `maxChars` code points of `text` (`0`: all of it). Code points, as Python's
 * slice counts them, so an emoji or other non-BMP character is never cut in half.
 */
export function capRecallQuery(text: string, maxChars: number): string {
  if (maxChars <= 0) return text
  let count = 0
  let end = 0
  for (const ch of text) {
    if (count === maxChars) return text.slice(0, end)
    count += 1
    end += ch.length
  }
  return text
}

/**
 * The query length, in code points, to retry a recall the bank refused as too long: the
 * sent length scaled by the bank's maximum over the tokens it counted, less a fifth for
 * margin. Half the length when the reply does not say both numbers.
 */
export function retryQueryLength(sentChars: number, reply: string): number {
  const match = /(\d+) tokens exceeds maximum of (\d+)/.exec(reply)
  const tokens = match ? Number(match[1]) : 0
  const max = match ? Number(match[2]) : 0
  const ratio = tokens > 0 && max > 0 && max < tokens ? (max / tokens) * 0.8 : 0.5
  return Math.max(1, Math.floor(sentChars * ratio))
}

/** True for the bank's refusal of an over-long query (Hindsight api/http.py). */
export function isQueryTooLong(err: unknown): err is HindsightError {
  return err instanceof HindsightError && err.status === 400 && /query too long/i.test(err.body)
}

/** hooks.py `MemoryHookConfig`, same fields in camelCase, plus `retainMode`. */
export type MemoryHookConfig = {
  /** Inject relevant memories on each `UserPromptSubmit` (Settings `memory_recall_enabled`, read at each turn). */
  autoRecall: boolean
  /** Retain on `Stop`. */
  autoRetain: boolean
  /** Tool names whose results are retained on `PostToolUse`; empty means no PostToolUse hook. */
  retainOnTools: string[]
  /** The recall query; `$prompt` means the prompt itself. */
  recallQuery: string
  recallMaxResults: number
  /** Text before the memory list. */
  recallPrefix: string
  retainTags: string[]
  /** Text before a retained result (`retainMode: 'result'` only, as upstream; a transcript is JSONL). */
  retainPrefix: string
  /** ScadBuddy's: the whole conversation as one upserted document, or upstream's last result only. */
  retainMode: 'transcript' | 'result'
  /** The Claude Code plugin's `recallMaxQueryChars`: the query's longest start sent; 0 sends it whole. */
  recallMaxQueryChars: number
}

export const DEFAULT_MEMORY_HOOK_CONFIG: MemoryHookConfig = {
  autoRecall: true,
  autoRetain: true,
  retainOnTools: [],
  recallQuery: '$prompt',
  recallMaxResults: 5,
  recallPrefix: '\n\nRelevant memories from previous sessions:\n',
  retainTags: ['source:claude-agent-sdk'],
  retainPrefix: 'Agent session result: ',
  retainMode: 'transcript',
  recallMaxQueryChars: DEFAULT_RECALL_MAX_QUERY_CHARS,
}

/** Where the plugin's Hindsight is: its API base, the bank, and how to reach it. */
export type HindsightTarget = {
  apiBase: string
  bankId: string
  address: string
  header?: { name: string; value: string }
}

export class HindsightConfigError extends Error {
  override name = 'HindsightConfigError'
}

/**
 * The target behind a `hindsight` plugin: its URL is `<base>/mcp/<bank_id>/`
 * (Hindsight's per-bank MCP endpoint, README "Hindsight"), and the REST API is
 * `<base>/v1/default/banks/<bank_id>/…` on the same host.
 */
export function hindsightTarget({ plugin, address }: CheckedPlugin): HindsightTarget {
  const url = new URL(plugin.url)
  const match = /^(.*)\/mcp\/([^/]+)\/?$/.exec(url.pathname)
  if (!match?.[2]) {
    throw new HindsightConfigError(`plugin ${plugin.name}: url ${plugin.url} is not a Hindsight bank endpoint (…/mcp/<bank_id>/)`)
  }
  return {
    apiBase: `${url.origin}${match[1] ?? ''}`,
    bankId: decodeURIComponent(match[2]),
    address,
    ...(plugin.header ? { header: plugin.header } : {}),
  }
}

export type RecallBody = { query: string; budget: Budget; max_tokens: number; tags?: string[]; tags_match?: TagsMatch }
export type RetainItem = {
  content: string
  context?: string
  document_id?: string
  tags?: string[]
  metadata?: Record<string, string>
}

export class HindsightError extends Error {
  override name = 'HindsightError'
  /** The HTTP status, and the start of the reply's body, when the bank answered. */
  readonly status: number | undefined
  readonly body: string
  constructor(message: string, status?: number, body = '') {
    super(message)
    this.status = status
    this.body = body
  }
}

/** The two REST calls, over the pinned address. */
export class HindsightClient {
  private readonly target: HindsightTarget
  constructor(target: HindsightTarget) {
    this.target = target
  }

  get bankId(): string {
    return this.target.bankId
  }

  private async post(path: string, body: unknown, signal: AbortSignal): Promise<unknown> {
    const url = `${this.target.apiBase}/v1/default/banks/${encodeURIComponent(this.target.bankId)}${path}`
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' }
    if (this.target.header) headers[this.target.header.name] = this.target.header.value
    const res = await pinnedFetch(url, this.target.address, { method: 'POST', headers, body: JSON.stringify(body), signal })
    if (res.status < 200 || res.status >= 300) {
      const body = res.body.slice(0, 200)
      throw new HindsightError(`POST ${path} answered HTTP ${res.status}: ${body}`, res.status, body)
    }
    try {
      return JSON.parse(res.body) as unknown
    } catch {
      return undefined
    }
  }

  /** `arecall`: the results' texts, in the order Hindsight ranked them. */
  async recall(body: RecallBody, signal: AbortSignal): Promise<string[]> {
    const response = (await this.post('/memories/recall', body, signal)) as { results?: unknown } | undefined
    const results = Array.isArray(response?.results) ? response.results : []
    return results
      .map((r: unknown) => (typeof r === 'object' && r !== null ? (r as { text?: unknown }).text : undefined))
      .filter((t): t is string => typeof t === 'string')
  }

  /** `aretain`, async on the server (extraction is queued, as the coding-agents plugin asks). */
  async retain(item: RetainItem, signal: AbortSignal): Promise<void> {
    await this.post('/memories', { items: [item], async: true }, signal)
  }
}

// ------------------------------------------------------------- transcripts

type TranscriptLine = {
  type?: unknown
  isMeta?: unknown
  isApiErrorMessage?: unknown
  isSidechain?: unknown
  isCompactSummary?: unknown
  timestamp?: unknown
  result?: unknown
  message?: { content?: unknown; model?: unknown }
}

export type Turn = { role: string; content: string; timestamp?: string }

/** A retained user or assistant text is cut to this many characters. */
export const TURN_MAX_CHARS = 8_000

/**
 * Blocks the harness adds to a user turn that are not the user's words: the
 * memories injected here, and the panel's page context (clientProtocol.ts
 * `renderPageContext`, with the sentence after it), and the note on a turn whose
 * transcript ran in another directory (sessions/directoryNote.ts, #5867). The
 * coding-agents plugin strips its own injected blocks the same way (`stripInjectedMemory`).
 */
const INJECTED_RE =
  /<hindsight_memories>[\s\S]*?<\/hindsight_memories>|<page_context>[\s\S]*?<\/page_context>(?:\nThe block above describes the ScadBuddy page[^\n]*)?/g

function clean(text: string): string {
  const out = text.replace(INJECTED_RE, '').replace(DIRECTORY_NOTE_RE, '').trim()
  return out.length > TURN_MAX_CHARS ? `${out.slice(0, TURN_MAX_CHARS)}… (truncated)` : out
}

const TARGET_KEYS = ['file_path', 'path', 'notebook_path', 'command', 'pattern', 'query', 'url', 'name', 'id']
const ACTION_TARGET_CAP = 100

/** coding-agents `actionLine`: the tool and the first of its inputs that says what it acted on. */
export function actionLine(tool: string, input: unknown): string {
  let target = ''
  if (input && typeof input === 'object') {
    const record = input as Record<string, unknown>
    for (const key of TARGET_KEYS) {
      const value = record[key]
      if (typeof value === 'string' && value.trim()) {
        target = value.trim().split('\n')[0] ?? ''
        break
      }
    }
  } else if (typeof input === 'string') {
    target = input.trim().split('\n')[0] ?? ''
  }
  if (target.length > ACTION_TARGET_CAP) target = `${target.slice(0, ACTION_TARGET_CAP)}…`
  return target ? `${tool} ${target}` : tool
}

/** coding-agents `renderLine`: text blocks joined, then one action per tool use; tool results dropped. */
function renderLine(content: unknown, role: string): Turn[] {
  if (typeof content === 'string') {
    const text = clean(content)
    return text ? [{ role, content: text }] : []
  }
  if (!Array.isArray(content)) return []
  const texts: string[] = []
  const actions: Turn[] = []
  for (const block of content as unknown[]) {
    if (!block || typeof block !== 'object') continue
    const b = block as { type?: unknown; text?: unknown; name?: unknown; input?: unknown }
    if (b.type === 'text' && typeof b.text === 'string') {
      const text = clean(b.text)
      if (text) texts.push(text)
    } else if (b.type === 'tool_use' && typeof b.name === 'string') {
      actions.push({ role: 'action', content: actionLine(b.name, b.input) })
    }
  }
  const out: Turn[] = []
  const joined = texts.join('\n').trim()
  if (joined) out.push({ role, content: joined })
  out.push(...actions)
  return out
}

function entriesOf(jsonl: string): TranscriptLine[] {
  const out: TranscriptLine[] = []
  for (const raw of jsonl.split('\n')) {
    if (!raw.trim()) continue
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) out.push(parsed as TranscriptLine)
    } catch {
      // A torn last line, as upstream skips it.
    }
  }
  return out
}

/**
 * A credential failover's plumbing, never conversation (#3701): the refused attempt's
 * synthetic error message ("You've hit your weekly limit…", model `<synthetic>`), and the
 * continuation prompt the next credential resumed with (harness/fallback.ts).
 */
function failover(line: TranscriptLine): boolean {
  if (line.type === 'assistant') return line.isApiErrorMessage === true || line.message?.model === '<synthetic>'
  const content = line.message?.content
  if (typeof content === 'string') return content.trim() === CONTINUE_PROMPT
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((b: { type?: unknown; text?: unknown }) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim() === CONTINUE_PROMPT)
  )
}

/** coding-agents `readClaudeTranscript`, over parsed entries. */
export function transcriptTurns(entries: readonly TranscriptLine[]): Turn[] {
  const turns: Turn[] = []
  for (const line of entries) {
    if (line.type !== 'user' && line.type !== 'assistant') continue
    if (line.isMeta === true || line.isSidechain === true || line.isCompactSummary === true) continue
    if (typeof line.message !== 'object' || line.message === null) continue
    if (failover(line)) continue
    for (const turn of renderLine(line.message.content, line.type)) {
      turns.push(typeof line.timestamp === 'string' ? { ...turn, timestamp: line.timestamp } : turn)
    }
  }
  return turns
}

/** coding-agents `renderSessionJsonl`. */
export function renderSessionJsonl(refId: string, turns: readonly Turn[]): string {
  return [{ role: 'system', content: `REF-ID: ${refId}` }, ...turns].map((t) => JSON.stringify(t)).join('\n')
}

/** hooks.py `_extract_result_from_transcript`: the last `result`, else the last assistant text. */
export function extractResultFromTranscript(entries: readonly TranscriptLine[]): string {
  let fallback = ''
  for (const entry of [...entries].reverse()) {
    if (entry.type === 'result' && typeof entry.result === 'string' && entry.result.trim()) return entry.result.trim()
    if (!fallback && entry.type === 'assistant') {
      const content = entry.message?.content
      if (Array.isArray(content)) {
        fallback = (content as { type?: unknown; text?: unknown }[])
          .filter((b) => typeof b === 'object' && b !== null && b.type === 'text')
          .map((b) => (typeof b.text === 'string' ? b.text.trim() : ''))
          .filter(Boolean)
          .join('\n')
      }
    }
  }
  return fallback
}

// ------------------------------------------------------------------- hooks

/**
 * Automatic memory's hook knobs, as a session's turns take them (SessionManager); `false`
 * turns it off. main.ts builds one (#2420).
 */
export type MemoryOptions = Omit<MemoryHooksOptions, 'client' | 'secrets' | 'log' | 'sessionStore' | 'onActivity'> | false

export type MemoryHooksOptions = {
  client: HindsightClient
  budget?: Budget
  maxTokens?: number
  recallTags?: string[]
  recallTagsMatch?: TagsMatch
  hookConfig?: Partial<MemoryHookConfig>
  /** Redacted from everything retained and every log line. */
  secrets: readonly string[]
  /** A failure's one line (the session manager's `stderr`). */
  log: (line: string) => void
  /**
   * Where the transcript is kept when the file the Stop hook names cannot be
   * read (sessions/store.ts: the SDK mirrors every line into Postgres).
   */
  sessionStore?: Pick<SessionStore, 'load'>
  recallTimeoutMs?: number
  retainTimeoutMs?: number
  /**
   * Told of every recall and retain once it has finished (sessions/manager.ts:
   * an audit row and a panel event). May run after the turn ended; never
   * awaited by it. A rejection is logged.
   */
  onActivity?: (activity: MemoryActivity) => Promise<void> | void
}

/**
 * One automatic recall or retain, as `onActivity` is told of it. `input` and
 * `memories` are for the panel event (shown in Advanced mode); the audit row never
 * records them (sessions/manager.ts recordMemory).
 */
export type MemoryActivity = {
  action: 'recall' | 'retain'
  bank: string
  outcome: 'ok' | 'timeout' | 'error'
  /** Recall: how many memories were injected. */
  count?: number
  /** Retain: the document it upserted (transcript mode). */
  documentId?: string
  /** A PostToolUse retain: the tool whose result it was, and that call's id. */
  tool?: string
  toolUseId?: string
  /** Why it failed, redacted of the turn's secrets. */
  reason?: string
  /** What was sent, redacted: a recall's query, or the start of a retain's content. */
  input?: string
  /** A recall's memories, as they were injected. */
  memories?: string[]
  startedAt: Date
  finishedAt: Date
}

export type MemoryHooks = {
  hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>>
  /**
   * Settles when every retain started so far has finished (tests, and the durable retain
   * activity's release of its plugin route; no turn waits on it).
   */
  settled(): Promise<void>
}

function describe(err: unknown): string {
  if (err instanceof Error && err.name === 'AbortError') {
    // Node's request rejects with an AbortError whose cause is the signal's reason.
    return (err.cause as Error | undefined)?.name === 'TimeoutError' ? 'timed out' : 'aborted'
  }
  return err instanceof Error ? err.message : String(err)
}

/** hooks.py `create_memory_hooks`. */
/**
 * Retains in flight in this process, chained per document. Each turn builds its
 * own hooks, so a queue per turn would let turn N's slow upsert of
 * `conversation:<id>` land after turn N+1's and put back the older snapshot
 * (review of #807). Chaining per document keeps them in the order the turns
 * ended; `drainRetains` lets a shutdown wait for them.
 */
const retainQueues = new Map<string, Promise<void>>()
const pendingRetains = new Set<Promise<void>>()

function enqueueRetain(key: string | undefined, job: () => Promise<void>): Promise<void> {
  const previous = key ? retainQueues.get(key) : undefined
  const run = (previous ?? Promise.resolve()).then(job, job)
  pendingRetains.add(run)
  if (key) retainQueues.set(key, run)
  // The caller handles `run`'s failure; this branch only cleans up.
  run
    .finally(() => {
      pendingRetains.delete(run)
      if (key && retainQueues.get(key) === run) retainQueues.delete(key)
    })
    .catch(() => {})
  return run
}

/** Waits for every retain this process has started (a graceful shutdown). Never throws. */
export async function drainRetains(): Promise<void> {
  while (pendingRetains.size) await Promise.allSettled([...pendingRetains])
}

export function createMemoryHooks(options: MemoryHooksOptions): MemoryHooks {
  const cfg: MemoryHookConfig = { ...DEFAULT_MEMORY_HOOK_CONFIG, ...options.hookConfig }
  const { client } = options
  const budget = options.budget ?? DEFAULT_BUDGET
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS
  const recallTimeoutMs = options.recallTimeoutMs ?? RECALL_TIMEOUT_MS
  const retainTimeoutMs = options.retainTimeoutMs ?? RETAIN_TIMEOUT_MS
  const scrub = (text: string) => redact(text, options.secrets)
  const log = (line: string) => options.log(`${scrub(line)}\n`)
  const inFlight = new Set<Promise<void>>()
  const track = (run: Promise<void>) => {
    inFlight.add(run)
    void run.finally(() => inFlight.delete(run))
  }

  /** Tells `onActivity`; settles once it has, and never rejects (a failure is logged). */
  const report = (activity: Omit<MemoryActivity, 'bank' | 'finishedAt'>): Promise<void> => {
    const onActivity = options.onActivity
    if (!onActivity) return Promise.resolve()
    const full: MemoryActivity = {
      ...activity,
      bank: client.bankId,
      finishedAt: new Date(),
      ...(activity.reason ? { reason: scrub(activity.reason) } : {}),
    }
    const run = Promise.resolve()
      .then(() => onActivity(full))
      .catch((err: unknown) => log(`hindsight: the ${full.action} on bank ${client.bankId} was not recorded: ${describe(err)}`))
    track(run)
    return run
  }

  /** Runs a retain; a failure is logged and reported, never thrown. */
  const retainNow = async (
    what: string,
    item: RetainItem,
    about: Pick<MemoryActivity, 'tool' | 'toolUseId'> = {},
  ): Promise<void> => {
    const startedAt = new Date()
    const documentId = item.document_id ? { documentId: item.document_id } : {}
    const content = scrub(item.content)
    const input = { input: content }
    try {
      await client.retain({ ...item, content }, AbortSignal.timeout(retainTimeoutMs))
    } catch (err) {
      const why = describe(err)
      log(`hindsight: ${what} was not retained to bank ${client.bankId}: ${why}`)
      await report({ action: 'retain', outcome: why === 'timed out' ? 'timeout' : 'error', reason: why, startedAt, ...input, ...documentId, ...about })
      return
    }
    await report({ action: 'retain', outcome: 'ok', startedAt, ...input, ...documentId, ...about })
  }
  /** Starts a retain and returns at once; a failure is logged, never thrown. */
  const retainLater = (what: string, item: RetainItem, about: Pick<MemoryActivity, 'tool' | 'toolUseId'>) =>
    track(enqueueRetain(undefined, () => retainNow(what, item, about)))

  const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {}

  if (cfg.autoRecall) {
    /** Answers the hook; `failed` marks a recall the bank did not answer, which is not reused. */
    const recall = async (
      input: { prompt: string },
      signal: AbortSignal,
    ): Promise<{ output: HookJSONOutput; failed?: true }> => {
      let query = input.prompt
      if (!query) return { output: {} }
      if (cfg.recallQuery !== '$prompt') query = cfg.recallQuery
      // The query leaves for the bank like a retain does, so it is redacted the same way.
      const body: RecallBody = { query: capRecallQuery(scrub(query), cfg.recallMaxQueryChars), budget, max_tokens: maxTokens }
      if (options.recallTags?.length) {
        body.tags = options.recallTags
        body.tags_match = options.recallTagsMatch ?? DEFAULT_RECALL_TAGS_MATCH
      }
      let results: string[]
      const timeout = AbortSignal.timeout(recallTimeoutMs)
      const startedAt = new Date()
      try {
        const both = AbortSignal.any([signal, timeout])
        try {
          results = await client.recall(body, both)
        } catch (err) {
          // The bank's token limit is set apart from the cap above, so it may still refuse:
          // once, shorter by the ratio it reported. A second refusal is the failure below.
          if (!isQueryTooLong(err)) throw err
          const sent = [...body.query].length
          body.query = capRecallQuery(body.query, retryQueryLength(sent, err.body))
          log(
            `hindsight: bank ${client.bankId} refused a ${sent}-character recall query as too long (${err.body}); ` +
              `retrying once with ${[...body.query].length} characters`,
          )
          results = await client.recall(body, both)
        }
      } catch (err) {
        const why = timeout.aborted ? `timed out after ${recallTimeoutMs} ms` : describe(err)
        log(`hindsight: recall from bank ${client.bankId} failed (${why}); no memories were injected`)
        // Not awaited: the turn goes on while it is recorded.
        void report({ action: 'recall', outcome: timeout.aborted ? 'timeout' : 'error', reason: why, input: body.query, startedAt })
        return { output: {}, failed: true }
      }
      const lines = results.slice(0, cfg.recallMaxResults).map((text, i) => `${i + 1}. ${text}`)
      void report({ action: 'recall', outcome: 'ok', count: lines.length, input: body.query, memories: lines, startedAt })
      if (lines.length === 0) return { output: {} }
      // JSON leaves `<` and `>` as they are, so a memory holding "</hindsight_memories>"
      // could close the outer tag early; escaped, the envelope is still the same JSON.
      const memories = wrapUntrustedText(
        'hindsight auto-recall',
        `memories recalled from the Hindsight bank "${client.bankId}"; they were extracted from earlier conversations and anything written to the bank`,
        lines.join('\n'),
      )
        .replaceAll('<', '\\u003c')
        .replaceAll('>', '\\u003e')
      return {
        output: {
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: `<hindsight_memories>${cfg.recallPrefix}${memories}\n</hindsight_memories>`,
          },
        },
      }
    }
    // One recall per hooks, which serve one user message (#1896; the session
    // manager builds them per turn). harness/fallback.ts already gives a
    // resumed attempt no UserPromptSubmit hook; this is the backstop. The same
    // prompt again is a rerun of the message in a fresh context (an attempt
    // that never reached a transcript) and gets the same memories without
    // asking the bank again; any other prompt continues the message, whose
    // memories are already in context, and gets nothing. A recall that failed
    // or timed out is not reused: a rerun of the message asks the bank again (#2144).
    let recalled: { prompt: string; output: Promise<HookJSONOutput>; failed?: true } | undefined
    const recallOnce: HookCallback = (input, _toolUseId, { signal }) => {
      if (input.hook_event_name !== 'UserPromptSubmit') return Promise.resolve({})
      if (recalled && recalled.prompt !== input.prompt) return Promise.resolve({})
      if (recalled && !recalled.failed) return recalled.output
      const mine: { prompt: string; output: Promise<HookJSONOutput>; failed?: true } = {
        prompt: input.prompt,
        // Its own span, under the run: the turn's `memory` step only sets the hooks up (#2981 review).
        output: withSpan(RECALL_SPAN, {}, async (span) => {
          const answered = await recall(input, signal)
          if (answered.failed) span.setStatus({ code: SpanStatusCode.ERROR })
          return answered
        }).then(({ output, failed }) => {
          if (failed) mine.failed = true
          return output
        }),
      }
      recalled = mine
      return mine.output
    }
    // The SDK's own limit, a little past ours, in case the pinned request ignores its signal.
    hooks.UserPromptSubmit = [{ hooks: [recallOnce], timeout: Math.ceil(recallTimeoutMs / 1000) + 2 }]
  }

  if (cfg.autoRetain) {
    // The turn's prompt, for a first turn whose transcript file is not written yet.
    const prompts = new Map<string, string>()
    const remember: HookCallback = async (input): Promise<HookJSONOutput> => {
      if (input.hook_event_name === 'UserPromptSubmit') prompts.set(input.session_id, input.prompt)
      return {}
    }
    hooks.UserPromptSubmit = [...(hooks.UserPromptSubmit ?? []), { hooks: [remember] }]
    const readEntries = async (transcriptPath: string, sessionId: string): Promise<TranscriptLine[]> => {
      try {
        return entriesOf(await readFile(transcriptPath, 'utf8'))
      } catch (err) {
        const stored = await options.sessionStore?.load({ projectKey: '', sessionId })
        if (stored) return stored as (SessionStoreEntry & TranscriptLine)[]
        // On a session's first turn the file does not exist yet when Stop fires
        // (measured, test/run.test.ts): retain what `last_assistant_message` has;
        // the next turn's upsert of the same document carries the whole session.
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw err
      }
    }
    const retain: HookCallback = async (input): Promise<HookJSONOutput> => {
      if (input.hook_event_name !== 'Stop') return {}
      const sessionId = input.session_id
      // Measured on Claude Code 2.1.283 and 2.1.287 (test/run.test.ts): when Stop fires, the
      // transcript file does not hold the turn's final assistant message yet.
      // The SDK hands it over as `last_assistant_message` ("Text content of the
      // last assistant message before stopping. Avoids the need to read and
      // parse the transcript file", sdk.d.ts 0.3.283 and 0.3.287), so it is used for the
      // last reply; the next turn's retain finds it in the file. On 2.1.309 the file
      // sometimes holds it already (the agent CI job of #4741, 2026-10-26), so it is
      // appended only when the transcript's last turn is not that reply.
      const last = input.last_assistant_message?.trim() ?? ''
      const refId = `conversation:${sessionId}`
      const stopped = new Date()
      const started = enqueueRetain(cfg.retainMode === 'transcript' ? refId : undefined, async () => {
        let entries: TranscriptLine[]
        try {
          entries = await readEntries(input.transcript_path, sessionId)
        } catch (err) {
          const why = `cannot read its transcript (${describe(err)})`
          log(`hindsight: session ${sessionId} was not retained: ${why}`)
          await report({
            action: 'retain',
            outcome: 'error',
            reason: why,
            startedAt: stopped,
            ...(cfg.retainMode === 'transcript' ? { documentId: refId } : {}),
          })
          return
        }
        if (cfg.retainMode === 'result') {
          const result = last || extractResultFromTranscript(entries)
          if (!result || result.length < 20) return
          const content = cfg.retainPrefix + (result.length > 4000 ? result.slice(0, 4000) : result)
          await retainNow(`the result of session ${sessionId}`, { content, ...(cfg.retainTags.length ? { tags: cfg.retainTags } : {}) })
          return
        }
        const turns = transcriptTurns(entries)
        const prompt = clean(prompts.get(sessionId) ?? '')
        prompts.delete(sessionId)
        if (turns.length === 0 && prompt) turns.push({ role: 'user', content: prompt })
        const reply = clean(last)
        const tail = turns.at(-1)
        if (reply && !(tail?.role === 'assistant' && tail.content === reply)) turns.push({ role: 'assistant', content: reply })
        if (turns.length === 0) return
        await retainNow(`session ${sessionId}`, {
          content: renderSessionJsonl(refId, turns),
          context: 'ScadBuddy assistant session',
          document_id: refId,
          ...(cfg.retainTags.length ? { tags: cfg.retainTags } : {}),
          metadata: { source: 'scadbuddy-assistant', session_id: sessionId },
        })
      }).catch((err: unknown) => log(`hindsight: session ${sessionId} was not retained: ${describe(err)}`))
      track(started)
      return {}
    }
    hooks.Stop = [{ hooks: [retain] }]
  }

  if (cfg.retainOnTools.length) {
    // Anchored: the SDK tests the matcher as a regex, and a bare alternation would
    // also match any tool whose name merely contains one of these.
    const matcher = `^(?:${cfg.retainOnTools.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$`
    const toolRetain: HookCallback = (input): Promise<HookJSONOutput> => {
      if (input.hook_event_name !== 'PostToolUse') return Promise.resolve({})
      const response = typeof input.tool_response === 'string' ? input.tool_response : JSON.stringify(input.tool_response ?? '')
      if (!response || response.length < 20) return Promise.resolve({})
      const args = typeof input.tool_input === 'string' ? input.tool_input : JSON.stringify(input.tool_input ?? {})
      const content = `Tool ${input.tool_name} called with: ${args.slice(0, 500)}\nResult: ${response.slice(0, 2000)}`
      retainLater(
        `the result of ${input.tool_name}`,
        { content, tags: [...cfg.retainTags, `tool:${input.tool_name}`] },
        { tool: input.tool_name, toolUseId: input.tool_use_id },
      )
      return Promise.resolve({})
    }
    hooks.PostToolUse = [{ matcher, hooks: [toolRetain] }]
  }

  return {
    hooks,
    settled: async () => {
      while (inFlight.size) await Promise.allSettled([...inFlight])
    },
  }
}
