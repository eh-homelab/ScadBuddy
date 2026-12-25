import { z } from 'zod'
import { hasTier } from '../auth/principal.js'
import { fleetSearchClient, TEXT_KINDS } from '../api/fleetSearch.js'
import { ok } from './call.js'
import { defineTool, json, ToolError } from './registry.js'

// #8632: the fleet's transcripts are its person's. Core answers the agent only for the persons
// who granted the caller `agent` (`fleet_transcript_grants`, none by default), and the tool takes
// only a caller of the outward tier: a read token does not read what every session said.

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
      'of the transcripts is not indexed yet, so a missing match may still come. Needs the outward tier and the ' +
      "person's grant to the assistant.",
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
    routes: [],
    handler: async ({ query, ...rest }, ctx) => {
      if (!hasTier(ctx.principal, 'outward')) {
        throw new ToolError("searching the fleet's sessions needs the outward tier: they hold everything its person's sessions said")
      }
      const answer = fleetSearchClient(ctx.backend).GET('/api/v1/fleet/transcripts/search', {
        params: { query: { q: query, ...rest } },
        signal: ctx.signal,
      })
      const { response, error } = await answer
      const reason = (error as { reason?: unknown } | undefined)?.reason
      if (response.status === 403 && reason === 'not_granted') {
        throw new ToolError(
          'no one has let the assistant read their fleet transcripts: the person grants it, signed in, with ' +
            'PUT /api/v1/fleet/transcript-grants/agent',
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
