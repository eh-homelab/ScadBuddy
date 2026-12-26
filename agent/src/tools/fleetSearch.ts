import { z } from 'zod'
import { fleetSearchClient, TEXT_KINDS } from '../api/fleetSearch.js'
import { ok } from './call.js'
import { notGranted, readerOf } from './fleetReader.js'
import { defineTool, json, ToolError } from './registry.js'

// #8632: keyword search over the fleet's transcripts, for a caller that a person let (fleetReader.ts).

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
      const asker = readerOf(ctx, "search the fleet's sessions")
      const answer = fleetSearchClient(ctx.backend).GET('/api/v1/fleet/transcripts/search', {
        params: { query: { q: query, on_behalf_of: asker, ...rest } },
        signal: ctx.signal,
      })
      await notGranted(answer, asker)
      const { response, error } = await answer
      if (response.status === 404 && (error as { reason?: unknown } | undefined)?.reason === undefined) {
        throw new ToolError('this server does not serve the search (core area fleet-files)', 404)
      }
      return json(await ok(answer, "search the fleet's transcripts"))
    },
  }),
]
