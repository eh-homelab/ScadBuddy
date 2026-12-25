import { hasTier } from '../auth/principal.js'
import { ToolError, type ToolContext } from './registry.js'

// #8632, #11773: the fleet's transcripts are its person's. The agent serves many principals with one
// credential, so each read names the one that asks (`on_behalf_of`), and core answers only for the
// persons who let that principal search and read their sessions (`fleet_search_readers`, none by
// default). The tools also take only a caller of the outward tier. A call from an assistant session is refused: it runs as the
// session's owner, but `sameOwner` (sessions/protocol.ts) lets another browser caller, signed in or
// not, write the turn, so the owner's id does not say who asks.

/** The principal a read of the fleet's sessions names, or a refusal. `what` is what it would do. */
export function readerOf(ctx: ToolContext, what: string): string {
  if (ctx.gate !== undefined || ctx.session !== undefined) {
    throw new ToolError(
      `an assistant session cannot ${what}: its calls do not say who wrote the turn. Use an MCP client with a token of its own`,
    )
  }
  if (!hasTier(ctx.principal, 'outward')) {
    throw new ToolError(`to ${what} needs the outward tier: they hold everything its person's sessions said`)
  }
  // `browser` and `anonymous:…` are whoever is not signed in: core lets no person name them.
  if (!/^(user|token|oidc):/.test(ctx.principal.id)) {
    throw new ToolError(`to ${what} needs a caller of its own: sign in to ScadBuddy, or use an MCP token`)
  }
  return ctx.principal.id
}

/** Refuses with what a person has to do, when no person let `asker` read their sessions. */
export async function notGranted(answer: Promise<{ response: Response; error?: unknown }>, asker: string): Promise<void> {
  const { response, error } = await answer
  if (response.status === 403 && (error as { reason?: unknown } | undefined)?.reason === 'not_granted') {
    throw new ToolError(
      `no person lets ${asker} search and read their fleet sessions: the person allows it, signed in, with ` +
        `PUT /api/v1/fleet/search-readers {"reader": ${JSON.stringify(asker)}}`,
      403,
    )
  }
}
