import type { Client } from 'openapi-fetch'
import { z } from 'zod'
import type { BackendClient } from '../api/backend.js'
import { ok } from './call.js'
import { notGranted, readerOf, UNREDACTED, unredactedQuery } from './fleetReader.js'
import { defineTool, json, type Tool, ToolError } from './registry.js'

// #11773: what the Fleet page shows of a session, for a caller that a person let search and read their sessions
// (fleetReader.ts). Go core serves the reads (`tools/go/core/internal/fleet/assistant_reads.go`, area
// `fleet-files`): it leaves out the logins, redacts credentials and withholds a text that could hide one.

type Json<T> = { headers: Record<string, unknown>; content: { 'application/json': T } }
type Query = Record<string, string | number | boolean | undefined>
type Read<P> = {
  get: {
    parameters: { path: P; query: Query }
    responses: { 200: Json<unknown>; default: Json<unknown> }
  }
}
type Reads = {
  '/api/v1/internal/crud/agent/fleet/sessions/{session_id}/{what}': Read<{ session_id: string; what: string }>
  '/api/v1/internal/crud/agent/fleet/ended-sessions': Read<Record<string, never>>
}
const client = (backend: BackendClient): Client<Reads> => backend as unknown as Client<Reads>

const SOURCE = "text from the fleet's Claude Code sessions: people, the assistant, and tool output from any file or web page"
const WHO =
  "Credentials are `[redacted]`, unless `unredacted` asks to show them, which a person approves. Only for a direct MCP caller, not from an assistant session; it needs the outward tier and the person's leave for this caller."
const SESSION = { session_id: z.string().uuid().describe('The session (fleet_ended_sessions, fleet_transcripts_search)') }

type ReadSpec<S extends z.ZodRawShape> = {
  name: string
  label: string
  description: string
  input: S
  /** core's last path segment under the session; none for a list of sessions. */
  what?: string
}

function read<S extends z.ZodRawShape>({ name, label, description, input, what }: ReadSpec<S>): Tool {
  return defineTool({
    name,
    label,
    description: `${description} ${WHO}`,
    input: z.object({ ...input, unredacted: UNREDACTED }),
    risk: 'read',
    source: SOURCE,
    routes: [],
    summarize: (args) => {
      const { unredacted, ...rest } = args as Query & { unredacted?: boolean }
      return `${label}${unredacted === true ? ', with its credentials shown to the client that asks' : ''}: ${JSON.stringify(rest)}`
    },
    handler: async (args, ctx) => {
      const asker = readerOf(ctx, "read the fleet's sessions")
      const { session_id, unredacted, ...rest } = args as Query & { session_id?: string; unredacted?: boolean }
      const query = { ...rest, ...unredactedQuery(unredacted, ctx), on_behalf_of: asker }
      const answer =
        what === undefined
          ? client(ctx.backend).GET('/api/v1/internal/crud/agent/fleet/ended-sessions', { params: { path: {}, query }, signal: ctx.signal })
          : client(ctx.backend).GET('/api/v1/internal/crud/agent/fleet/sessions/{session_id}/{what}', {
              params: { path: { session_id: session_id!, what }, query },
              signal: ctx.signal,
            })
      await notGranted(answer, asker)
      const { response, error } = await answer
      if (response.status === 404 && (error as { reason?: unknown } | undefined)?.reason === undefined) {
        throw new ToolError('this server does not serve the read (core area fleet-files)', 404)
      }
      return json(await ok(answer, "read the fleet's session"))
    },
  })
}

const limit = (max: number, usual: number) => z.number().int().min(1).max(max).default(usual).describe('At most this many')

export const fleetReadTools = [
  read({
    name: 'fleet_ended_sessions',
    label: "List the fleet's ended sessions",
    description:
      "The ended Claude Code sessions on the fleet's machines, the last seen first: id, name, summary, machine, directory, branch, when it " +
      'was last seen, and how many of its files ScadBuddy still waits for. `archived` reads the archived ones, the last archived first. It has no word filter, which could ' +
      'tell what is redacted; search what was said with fleet_transcripts_search.',
    input: {
      machine_id: z.string().regex(/^[0-9a-f]{64}$/).optional(),
      archived: z.boolean().optional(),
      limit: limit(100, 20),
    },
  }),
  read({
    name: 'fleet_session_events',
    label: "Read a fleet session's transcript",
    description:
      "A page of a session's transcript: people's messages, the assistant's text, tool calls and results, oldest first. With " +
      "`before: 'end'` the last ones; then `prev` is the `before` of the page before it. With `after` those that follow a cursor, and " +
      "`next` goes on. A match of fleet_transcripts_search has a `cursor` to read around. `path` reads a subagent's " +
      '(fleet_session_files).',
    input: {
      ...SESSION,
      path: z.string().max(1024).optional().describe('`transcript.jsonl` by default, or `subagents/agent-<id>.jsonl`'),
      after: z.string().max(40).optional(),
      before: z.string().max(40).optional().describe('A cursor, or `end`; not with `after`'),
      limit: limit(200, 20),
    },
    what: 'events',
  }),
  read({
    name: 'fleet_session_touches',
    label: 'See what a fleet session touched',
    description:
      'The files a session read and changed, the latest first, the issues and pull requests it named, and the machines and directories ' +
      'it ran in.',
    input: SESSION,
    what: 'touches',
  }),
  read({
    name: 'fleet_session_edits',
    label: "Read a fleet session's edits of a file",
    description: 'Each change a session asked for of one file, oldest first: the old and the new text. `complete` is false when there were more.',
    input: { ...SESSION, file: z.string().min(1).max(1024).describe('A path from fleet_session_touches, exactly') },
    what: 'edits',
  }),
  read({
    name: 'fleet_session_files',
    label: "List a fleet session's files",
    description: "The transcripts and other files of a session that ScadBuddy holds (uploads, pastes, scratchpad, task and tool outputs, pictures, plans, task lists, memory): each file's path, kind, type and size.",
    input: SESSION,
    what: 'files',
  }),
  read({
    name: 'fleet_session_file_read',
    label: "Read a fleet session's file",
    description:
      'A text file of a session (fleet_session_files), a page of it from the character `offset`; `next` is the offset of the next page. ' +
      'An image, another binary file and a file with control characters are refused. Read a transcript with fleet_session_events. ' +
      'With `unredacted` every file is read, a transcript too, and `offset` and `next` count bytes.',
    input: {
      ...SESSION,
      path: z.string().min(1).max(1024).describe('The `path` from fleet_session_files'),
      offset: z.number().int().min(0).optional(),
    },
    what: 'file',
  }),
  read({
    name: 'fleet_session_chats',
    label: "List a fleet session's chat channels",
    description: 'The fleet chat channels a session joined, and how many direct messages it sent and got (`direct`).',
    input: SESSION,
    what: 'chats',
  }),
  read({
    name: 'fleet_session_chat',
    label: "Read a fleet session's chat",
    description:
      'What a session sent in fleet chat, the direct messages to it and the posts that name it, the newest first; `direct` reads the ' +
      'direct messages alone. `before` is the `seq` of the last message of the page before. It has no word filter, which could tell what is redacted.',
    input: {
      ...SESSION,
      direct: z.boolean().optional(),
      before: z.number().int().min(1).optional(),
      limit: limit(100, 20),
    },
    what: 'chat',
  }),
]
