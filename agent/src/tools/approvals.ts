import { z } from 'zod'
import { hasTier } from '../auth/principal.js'
import { defineTool, effectiveTool, errorResult, json, type Tool, ToolError } from './registry.js'
import { page, PAGED, pageInput } from './pagination.js'

// The `confirm` half of spec §8.2's prepare/confirm flow for external MCP
// clients. An outward tool call (the `prepare`, registry.ts runTool) records
// a pending approval in `ai_approvals` and returns its id; `confirm_action`
// runs the call once a human has approved it in the ScadBuddy UI. The rules
// (same principal, same input hash, approved, unused, unexpired, used once
// unless the action answered that it may still run, #9994) are the store's: approvals/mcp.ts `claim`. Without a database the store is
// pending.ts's in-memory one, which never confirms.

/**
 * The problem codes whose answer says the action may still run and the same request with the
 * same Idempotency-Key joins it (#9994): a confirm that gets one gives its use of the approval
 * back, so the agent can confirm again.
 */
export const MAY_STILL_RUN = new Set(['preset_write_pending'])

/** The call key of every run of one approval, so each sends the same Idempotency-Key (#9994). */
export const confirmKey = (approvalId: string) => `confirm:${approvalId}`

export const approvalTools: Tool[] = [
  defineTool({
    name: 'list_pending_actions',
    label: 'List actions waiting for approval',
    description: 'Outward actions this caller has prepared and that are waiting for a human approval.' + PAGED,
    input: z.object({ ...pageInput }),
    risk: 'read',
    routes: [],
    handler: async (args, { pending, principal }) =>
      json(
        page(
          (await pending.list(principal)).map((a) => ({
            pending_action_id: a.id,
            tool: a.tool,
            summary: a.summary,
            expires_at: a.expiresAt.toISOString(),
          })),
          args,
          (a) => a.pending_action_id,
          'list_pending_actions',
        ),
      ),
  }),

  defineTool({
    name: 'confirm_action',
    label: 'Confirm an approved action',
    description:
      'Complete an outward action prepared earlier (an outward tool answered pending_approval), once a human ' +
      'has approved it in the ScadBuddy UI. Pass the pending_action_id and exactly the same arguments the tool ' +
      'was called with: the approval covers that input only. Answers pending_approval until the human decides; ' +
      'runs the action once when approved. When the action answers that it may still run (such as ' +
      '`preset_write_pending`), the approval is kept: call confirm_action again with the same arguments, and the ' +
      'action is sent again with the same Idempotency-Key, so it runs at most once.',
    input: z.object({
      pending_action_id: z.string().min(1),
      // `catchall`, not `z.record`: see `params` in common.ts.
      arguments: z
        .object({})
        .catchall(z.unknown())
        .default({})
        .describe('The same arguments the outward tool was called with when it was prepared.'),
    }),
    risk: 'outward',
    // This is the approval path itself; gating it would only prepare another pending action.
    approval: 'none',
    routes: [],
    handler: async ({ pending_action_id, arguments: args }, ctx) => {
      const { pending, principal } = ctx
      // The audit row (#258, registry.ts RunReport): a confirm that ran nothing
      // is `refused`, never `ok`; one that ran names the approval and the tool.
      const refused = (reason: string) => {
        ctx.report?.({ outcome: 'refused', detail: reason })
        return errorResult(reason)
      }
      const action = await pending.find(pending_action_id, principal)
      if (!action) return refused(`no pending action ${pending_action_id} for this caller (it may have expired)`)
      const tool = ctx.lookup?.(action.tool)
      // As it runs now (#1953): raised to outward since the prepare still runs here; disabled since, never.
      // With the arguments, so a call its input pins outward (pinnedOutward.ts) is judged as it was prepared.
      const effective = tool ? await effectiveTool(tool, ctx, args) : undefined
      if (!tool || !effective) return errorResult(`pending action ${pending_action_id} is for ${action.tool}, which this server cannot run`)
      if (effective.disabled) return refused(`${tool.name} is disabled in Settings › Tools & plugins; nothing was sent`)
      // Lowered since (#2171): the call no longer asks, so there is nothing to confirm.
      if (!effective.gated) {
        return errorResult(
          `${tool.name} no longer needs approval: it is "${effective.risk}" in Settings › Tools & plugins now. ` +
            `Nothing was sent; call ${tool.name} directly with the same arguments.`,
        )
      }
      if (!hasTier(principal, effective.risk)) return refused(`${tool.name} needs the "${effective.risk}" tier`)
      // Parsed as the prepare parsed them, so the hash compares like with like.
      // The tool's own schema, as the prepare parsed it (runTool: `tool.parse`),
      // so the hash compares like with like and no top-level refinement is lost.
      let input: Record<string, unknown>
      try {
        input = tool.parse(args)
      } catch (err) {
        if (!(err instanceof z.ZodError)) throw err
        return refused(
          `Not confirmed: these arguments are not valid for ${tool.name} (${z.prettifyError(err)}). ` +
            'Pass exactly the arguments the action was prepared with. Nothing was sent.',
        )
      }
      const claim = await pending.claim(pending_action_id, principal, input)
      if (claim.status === 'refused') return refused(claim.reason)
      if (claim.status === 'pending') {
        ctx.report?.({
          outcome: 'refused',
          detail: `waiting for approval (pending action ${claim.action.id}); nothing was sent`,
        })
        return json({
          status: 'pending_approval',
          pending_action_id: claim.action.id,
          summary: claim.action.summary,
          expires_at: claim.action.expiresAt.toISOString(),
          next: 'Not approved yet: nothing was sent. Ask the user to approve it in the ScadBuddy UI, then call confirm_action again.',
        })
      }
      // Approved and now used: it runs again only when this run gives the use back (below).
      // The report also names the tool, so runToolWithOutcome's untrusted-data
      // envelope (and its error attribution) says the content is that tool's, not confirm_action's.
      ctx.report?.({ approvalId: claim.action.id, ran: { tool: tool.name, input } })
      try {
        // Who approved it, for what must reach a person (fetch_asset's one-off host, #959); never the caller's say.
        // One key per approval, so a confirm sent again joins the first run's write.
        return await tool.execute(input, { ...ctx, callKey: confirmKey(claim.action.id), approvedByPerson: claim.byPerson === true, approvalId: claim.action.id })
      } catch (err) {
        if (!(err instanceof ToolError && err.problem !== undefined && MAY_STILL_RUN.has(err.problem) && claim.usedAt !== undefined)) throw err
        const failure = err.untrusted === undefined ? err.summary : `${err.summary}: ${err.untrusted}`
        let released = false
        try {
          released = (await pending.release?.(pending_action_id, principal, input, claim.usedAt)) === true
          // The store found no used row to give back (a concurrent release, an expired approval) or has no release:
          // the approval stays used, and the audit row says so.
          if (!released) ctx.report?.({ detail: `the approval's use was not given back, so it stays used: ${failure}` })
        } catch (releaseErr) {
          // The API is down or does not serve the release route yet (a rolling deploy): the approval stays used,
          // and the audit row says why.
          ctx.report?.({
            detail: `the approval's use could not be given back (${
              releaseErr instanceof Error ? releaseErr.message : String(releaseErr)
            }), so it stays used: ${failure}`,
          })
        }
        if (released) {
          // The audit row says the use was given back, so the next confirm's row on this approval reads as the same action sent again.
          ctx.report?.({
            detail: `the approval's use was given back, so a confirm sends it again under the same Idempotency-Key: ${failure}`,
          })
          throw new ToolError(
            `${err.summary} The approval of pending action ${pending_action_id} is kept: call confirm_action again ` +
              'with the same arguments. It sends the same Idempotency-Key, so the action runs at most once.',
            err.status,
            err.untrusted,
            err.problem,
          )
        }
        throw err
      }
    },
  }),
]
