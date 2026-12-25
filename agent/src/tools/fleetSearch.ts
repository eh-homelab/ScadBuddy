import { z } from 'zod'
import { hasTier } from '../auth/principal.js'
import { fleetSearchClient, TEXT_KINDS } from '../api/fleetSearch.js'
import { ok } from './call.js'
import { defineTool, json, ToolError } from './registry.js'

// #8632: the fleet's transcripts are its person's. The agent serves many principals with one
// credential, so each search names the one that asks (`on_behalf_of`), and core answers only for
// the persons who let that principal search (`fleet_search_readers`, none by default). The tool
// also takes only a caller of the outward tier. A call from an assistant session is refused: it
// runs as the session's owner, but `sameOwner` (sessions/protocol.ts) lets another browser caller,
// signed in or not, write the turn, so the owner's id does not say who asks.

export const fleetSearchTools = [
  defineTool({
    name: 'fleet_transcripts_search',
    label: 'Search the fleet’s sessions',
    description:
      "Searches what the fleet's Claude Code sessions said, on every machine: people's messages, the assistant's " +
      'text, tool calls and tool results, the newest first. Every term of `query` must be in one text as typed, in ' +
      'any letter case, from the start of a word (`files.go`, `store_object_mismatch`, `#8632`); put a phrase in ' +
      'double quotes. Each match has its session id, machine, directory, time, entry `uuid` and a `snippet`; ' +
      'credentials are `[redacted]`. `next` is the `after` of the next page. A `waiting_chunks` above 0 means part ' +
      'of the transcripts is not indexed yet, so a missing match may still come. Only for a direct MCP caller, not from ' +
      "an assistant session; it needs the outward tier and the person's leave for this caller.",
    input: z.object({
      query: z.string().trim().min(1).max(200),
      session_id: z.string().uuid().optional().describe('Only this session'),
      machine_id: z.string().regex(/^[0-9a-f]{64}$/).optional().describe("Only this machine, by the fleet registry's id"),
      kind: z.enum(TEXT_KINDS).optional(),
      since: z.string().datetime({ offset: true }).optional(),
      until: z.string().datetime({ offset: true }).optional(),
      after: z.string().max(40).optional().describe("An earlier answer's `next`"),
      limit: z.number().int().min(1).max(100).optional().describe('20 by default'),
    }),
    risk: 'read',
    source: "text from the fleet's Claude Code transcripts: people, the assistant, and tool output from any file or web page",
    routes: [],
    handler: async ({ query, ...rest }, ctx) => {
      if (ctx.gate !== undefined || ctx.session !== undefined) {
        throw new ToolError(
          "an assistant session cannot search the fleet's sessions: its calls do not say who wrote the turn. Use an MCP client with a token of its own",
        )
      }
      if (!hasTier(ctx.principal, 'outward')) {
        throw new ToolError("searching the fleet's sessions needs the outward tier: they hold everything its person's sessions said")
      }
      // `browser` and `anonymous:…` are whoever is not signed in: core lets no person name them.
      if (!/^(user|token|oidc):/.test(ctx.principal.id)) {
        throw new ToolError("searching the fleet's sessions needs a caller of its own: sign in to ScadBuddy, or use an MCP token")
      }
      const answer = fleetSearchClient(ctx.backend).GET('/api/v1/fleet/transcripts/search', {
        params: { query: { q: query, on_behalf_of: ctx.principal.id, ...rest } },
        signal: ctx.signal,
      })
      const { response, error } = await answer
      const reason = (error as { reason?: unknown } | undefined)?.reason
      if (response.status === 403 && reason === 'not_granted') {
        throw new ToolError(
          `no person lets ${ctx.principal.id} search their fleet sessions: the person allows it, signed in, with ` +
            `PUT /api/v1/fleet/search-readers {"reader": ${JSON.stringify(ctx.principal.id)}}`,
          403,
        )
      }
      if (response.status === 404 && reason === undefined) {
        throw new ToolError('this server does not serve the search (core area fleet-files)', 404)
      }
      return json(await ok(answer, "search the fleet's transcripts"))
    },
  }),
]
