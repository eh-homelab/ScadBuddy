import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

// A local Anthropic-format endpoint (Messages API) for tests, so CI never calls
// Anthropic (spec §4.4, §13). The SDK is pointed at it the way a gateway is:
// ANTHROPIC_BASE_URL + a credential ("the same seam the gateway docs describe",
// issue #255). Per https://code.claude.com/docs/en/llm-gateway-protocol, an
// Anthropic Messages gateway serves `/v1/messages` (inference posts to
// `/v1/messages?beta=true`), optionally `/v1/messages/count_tokens`, and may be
// asked for `GET /v1/models` at start-up (model discovery).
//
// Replies are scripted: `reply(request)` picks (or resolves to) what the "model" says for each
// /v1/messages call, as text or as tool_use blocks. Streaming requests get
// the Messages streaming SSE event sequence (message_start, content_block_*,
// message_delta, message_stop); others get a JSON message.

export type Reply =
  | { text: string }
  | { toolUse: { name: string; input: Record<string, unknown> } }
  /** Several tool_use blocks in one assistant message: parallel calls. */
  | { toolUses: { name: string; input: Record<string, unknown> }[] }
  /** An API error response, e.g. 401 authentication_error. */
  | { error: { status: number; type: string; message: string; headers?: Record<string, string> } }
  /** Never answer (until the server closes): a model that is still thinking. */
  | { hang: true }
  /**
   * Start a streamed text reply, send `text`, then never finish it: a model cut
   * off mid-reply (#991). `usage` is message_start's usage (10 input tokens by
   * default); no message_delta, so the output's usage is never reported.
   */
  | { stall: string; usage?: { input_tokens: number; output_tokens?: number } }
  /**
   * Start a streamed text reply like `stall`, then end the stream with an SSE
   * `error` event (e.g. `overloaded_error`) instead of message_stop: a request
   * the endpoint cut off itself (#1661).
   */
  | { stall: string; usage?: { input_tokens: number; output_tokens?: number }; streamError: { type: string; message: string } }

/** Every finished reply's usage: message_start's input, message_delta's output. */
export const REPLY_TOKENS = { input: 10, output: 5 }

// What the manager prices this fake's usage at: claude-sonnet-4-5's $3 input /
// $15 output per MTok. Tests compare against these, so the expected costs move
// with the fake's token counts instead of drifting from them.
const INPUT_USD_PER_MTOK = 3
const OUTPUT_USD_PER_MTOK = 15

/** The cost of one finished reply. */
export const REPLY_COST_USD = (REPLY_TOKENS.input * INPUT_USD_PER_MTOK + REPLY_TOKENS.output * OUTPUT_USD_PER_MTOK) / 1_000_000

/** A reply cut off mid-stream (#991): 100k input tokens, then a few words. */
export const STALL = { stall: 'Once upon a time', usage: { input_tokens: 100_000 } } satisfies Reply

/**
 * The cost of the request `STALL` cuts off: what Claude Code prices it at once
 * it closed it after an interrupt (SDK 0.3.327, sessions/unpricedSpend.ts), and
 * what the manager prices it at from the stream when nothing closed it: the
 * input, and "Once upon a time" estimated at 4 output tokens.
 */
export const STALL_COST_USD = (STALL.usage.input_tokens * INPUT_USD_PER_MTOK + 4 * OUTPUT_USD_PER_MTOK) / 1_000_000

type ContentReply = Exclude<Reply, { error: unknown } | { hang: true } | { stall: string }>

export type RecordedRequest = {
  method: string
  path: string
  headers: IncomingHttpHeaders
  body: MessagesBody | undefined
}

export type MessagesBody = {
  model?: string
  stream?: boolean
  tools?: { name: string }[]
  messages?: { role: string; content: unknown }[]
  system?: unknown
  max_tokens?: number
}

function betas(request: RecordedRequest): string[] {
  return String(request.headers['anthropic-beta'] ?? '').split(',')
}

/**
 * Whether a request carried the `thinking-display-updates` beta. Claude Code
 * 2.1.352 re-sends a request a gateway refused with a 400 once as it was, then
 * with its optional betas off, this one among them
 * (src/harness/credentialErrors.ts), which is how the last re-send is told apart.
 */
export function displayUpdates(request: RecordedRequest): boolean {
  return betas(request).includes('thinking-display-updates-2026-08-18')
}

/** Whether a request carried the `thinking-token-count` beta, which Claude Code 2.1.352's last re-send of a 400 drops with the other optional betas. */
export function tokenCount(request: RecordedRequest): boolean {
  return betas(request).includes('thinking-token-count-2026-05-13')
}

export type FakeAnthropic = {
  url: string
  requests: RecordedRequest[]
  /** /v1/messages calls only. */
  messageCalls(): RecordedRequest[]
  close(): Promise<void>
}

let ids = 0
const nextId = (prefix: string) => `${prefix}_${(++ids).toString().padStart(6, '0')}`

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function contentOf(reply: ContentReply): { blocks: Record<string, unknown>[]; stopReason: string } {
  if ('text' in reply) return { blocks: [{ type: 'text', text: reply.text }], stopReason: 'end_turn' }
  const uses = 'toolUses' in reply ? reply.toolUses : [reply.toolUse]
  return {
    blocks: uses.map((use) => ({ type: 'tool_use', id: nextId('toolu'), name: use.name, input: use.input })),
    stopReason: 'tool_use',
  }
}

function stalledStart(model: string, reply: Extract<Reply, { stall: string }>): string {
  return [
    sse('message_start', {
      type: 'message_start',
      message: {
        id: nextId('msg'),
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, input_tokens: 10, ...reply.usage },
      },
    }),
    sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.stall } }),
  ].join('')
}

function streamEvents(model: string, reply: ContentReply): string {
  const { blocks, stopReason } = contentOf(reply)
  const usage = { input_tokens: REPLY_TOKENS.input, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
  const content = blocks.flatMap((block, index) => {
    const start =
      block.type === 'text' ? { type: 'text', text: '' } : { type: 'tool_use', id: block.id, name: block.name, input: {} }
    const delta =
      block.type === 'text'
        ? { type: 'text_delta', text: block.text }
        : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
    return [
      sse('content_block_start', { type: 'content_block_start', index, content_block: start }),
      sse('content_block_delta', { type: 'content_block_delta', index, delta }),
      sse('content_block_stop', { type: 'content_block_stop', index }),
    ]
  })
  return [
    sse('message_start', {
      type: 'message_start',
      message: {
        id: nextId('msg'),
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    }),
    ...content,
    sse('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: REPLY_TOKENS.output },
    }),
    sse('message_stop', { type: 'message_stop' }),
  ].join('')
}

export async function startFakeAnthropic(reply: (request: RecordedRequest) => Reply | Promise<Reply>, listenOn = 0): Promise<FakeAnthropic> {
  const requests: RecordedRequest[] = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', async () => {
      const path = (req.url ?? '/').split('?')[0] ?? '/'
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: MessagesBody | undefined
      try {
        body = raw ? (JSON.parse(raw) as MessagesBody) : undefined
      } catch {
        body = undefined
      }
      const recorded: RecordedRequest = { method: req.method ?? 'GET', path, headers: req.headers, body }
      requests.push(recorded)

      if (req.method === 'GET' && path === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [], has_more: false, first_id: null, last_id: null }))
        return
      }
      if (req.method === 'POST' && path === '/v1/messages/count_tokens') {
        res.writeHead(200, { 'content-type': 'application/json' })
        // About four bytes a token, so a count is as large as the request: Claude Code's tool
        // search `auto` defers once the tools it counts this way reach 10% of the context (#5221).
        res.end(JSON.stringify({ input_tokens: Math.ceil(raw.length / 4) }))
        return
      }
      if (req.method === 'POST' && path === '/v1/messages') {
        const model = body?.model ?? 'claude-fake'
        const answer = await reply(recorded)
        if ('hang' in answer) return
        if ('stall' in answer) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          res.write(stalledStart(model, answer))
          if ('streamError' in answer) res.end(sse('error', { type: 'error', error: answer.streamError }))
          return
        }
        if ('error' in answer) {
          res.writeHead(answer.error.status, { ...answer.error.headers, 'content-type': 'application/json' })
          res.end(JSON.stringify({ type: 'error', error: { type: answer.error.type, message: answer.error.message } }))
          return
        }
        if (body?.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          res.end(streamEvents(model, answer))
        } else {
          const { blocks, stopReason } = contentOf(answer)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              id: nextId('msg'),
              type: 'message',
              role: 'assistant',
              model,
              content: blocks,
              stop_reason: stopReason,
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 5 },
            }),
          )
        }
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: path } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(listenOn, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    messageCalls: () => requests.filter((r) => r.method === 'POST' && r.path === '/v1/messages'),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
