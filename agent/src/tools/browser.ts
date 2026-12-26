import { z } from 'zod'
import { PairingError } from '../bridge/pairings.js'
import { type BrowserStatus, type BrowserTarget, CALL_TIMEOUT_MS, type HubErrorCode } from '../bridge/hub.js'
import { TAB_WAIT_S } from '../sessions/manager.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import {
  type BambuddyScope,
  defineTool,
  image,
  json,
  type Risk,
  type Tool,
  type ToolContext,
  ToolError,
} from './registry.js'
import { errorName } from '../telemetry/scrub.js'

// The browser_* tools (#254, spec §5.2 and §8.5): the user's own open
// ScadBuddy tab, driven through the same handlers user input goes through
// (frontend/src/agent/, PR #339). Each tool here is one tool of the tab's
// catalogue (frontend/src/agent/catalog.ts `TOOLS`), named `browser_<name>`;
// its handler forwards the call over the paired tab's socket
// (bridge/hub.ts) and returns what the tab answered, or an error that says
// why it could not ("no browser attached", a timeout). The catalogue is the
// same on every route; a tool whose page is not open answers `unavailable`
// from the tab, so the list an agent sees never changes mid-session.
// test/browserTools.test.ts checks this list against the tab's catalogue:
// same tools, same arguments, and a tier no lower than the tab's.
//
// Tiers (spec §8.1). Reading the screen is `read`. Acting in the user's tab,
// which includes moving it to another page, is at least `write`, whatever
// the tab's own tier says: navigate and open_model are `read` in the tab's
// catalogue because they change no data, but here they change what the user
// is looking at. `open_print_dialog` is `outward` in both, so it goes through
// the approval gate of spec §8.2 like every other outward tool, and even then
// it only opens the dialog: the Print and Send confirmations are user-only
// (frontend dom.ts `USER_ONLY`), so a human presses them, exactly as in the UI.
//
// `browser_screenshot` is the fallback of #254 for what a snapshot cannot say: the
// tab draws its own viewport (frontend agent/screenshot.ts) and sends the bytes as
// binary frames on its socket, which the replica holding it names and stores (bridge/tabImages.ts)
// before the answer, which names the image only (#2479), comes back; the tool reads the
// bytes by that name and returns them as MCP image content.
//
// Not here: a browser plugin's tools (Playwright MCP, added in Settings › Tools &
// plugins), a separate browser that never sees the user's tab.

/** Where a tab's answer comes from, for the untrusted-data envelope (#258). */
const SOURCE =
  "the user's open ScadBuddy tab: what the page shows, including model names, READMEs, parameters, " +
  'OpenSCAD source and Bambuddy data that others wrote'

/** Added to a tool's own wait (`timeout_ms`) for the round trip to the tab. */
export const ROUND_TRIP_MARGIN_MS = 10_000

/** The tab's own tool names (frontend catalog.ts `TOOLS`), forwarded as they are. */
export type TabTool =
  | 'navigate'
  | 'snapshot'
  | 'screenshot'
  | 'click'
  | 'highlight'
  | 'fill'
  | 'search'
  | 'open_model'
  | 'get_params'
  | 'set_param'
  | 'set_params'
  | 'reset_param'
  | 'render'
  | 'generate'
  | 'select_plate'
  | 'open_print_dialog'
  | 'get_editor_text'
  | 'replace_range'
  | 'get_problems'
  | 'get_form'
  | 'set_field'
  | 'test_connection'
  | 'get_gooey_page'
  | 'set_gooey_value'
  | 'change_gooey_page'
  | 'reset_gooey_page'

const paramValue = z.union([z.boolean(), z.number(), z.string()])
const waitMs = (max: number, fallback: number) =>
  z.number().int().min(0).max(max).default(fallback).describe('How long the tab waits, in milliseconds')

/** frontend catalog.ts `SETTINGS_FIELDS`. */
export const SETTINGS_FIELDS = [
  'bambuddy_url',
  'public_url',
  'library_folder_id',
  'default_printer',
  'default_plate',
  'display_unit',
] as const

type Forwarded<S extends z.ZodRawShape> = {
  tool: TabTool
  description: string
  input: z.ZodObject<S>
  risk: Risk
  bambuddyScope?: readonly BambuddyScope[]
  summarize?: (args: z.infer<z.ZodObject<S>>) => string
  label: string
  /** The tool's result from the tab's answer; JSON of it by default. */
  answer?: (result: unknown, ctx: ToolContext) => Promise<CallToolResult>
}

function target(ctx: ToolContext): BrowserTarget {
  return { principal: ctx.principal }
}

function tabs(ctx: ToolContext) {
  if (!ctx.browser) throw new ToolError('no browser attached: this agent service runs without the browser bridge')
  return ctx.browser
}

function forwarded<S extends z.ZodRawShape>(spec: Forwarded<S>): Tool {
  return defineTool({
    name: `browser_${spec.tool}`,
    inTurn: true,
    label: spec.label,
    description: spec.description,
    input: spec.input,
    risk: spec.risk,
    ...(spec.bambuddyScope ? { bambuddyScope: spec.bambuddyScope } : {}),
    ...(spec.summarize ? { summarize: spec.summarize } : {}),
    routes: [],
    source: SOURCE,
    // The call, a wait for the tab to come back, and the call once more (#815 §2).
    waitsMs: (args) => {
      const input = args as Record<string, unknown>
      const call = typeof input.timeout_ms === 'number' ? input.timeout_ms + ROUND_TRIP_MARGIN_MS : CALL_TIMEOUT_MS
      return 2 * call + TAB_WAIT_S * 1000
    },
    handler: async (args, ctx) => {
      const input = args as Record<string, unknown>
      const wait = typeof input.timeout_ms === 'number' ? input.timeout_ms + ROUND_TRIP_MARGIN_MS : undefined
      const call = () =>
        tabs(ctx).call(target(ctx), spec.tool, input, { signal: ctx.signal, ...(wait === undefined ? {} : { timeoutMs: wait }) })
      let outcome = await call()
      // #815 §2: in a session the user owns, a call that finds no tab waits for
      // it as an attention request. When the tab is back, a read runs once more
      // (once only: a tab that came back and dropped again is not waited for twice).
      // A write or outward call is never re-run: the page may have reloaded or
      // changed while the tab was away, and an outward call's approval was given
      // for the page as it was. The model re-checks the page and calls again.
      if (!outcome.ok && outcome.error.code === 'no_browser' && ctx.waitForTab) {
        // Whether a check during the wait found the owner slow: then no reconnect happened, and the
        // checks below need not ask the same slow replica again. Only the call that opened the wait
        // runs its isBack (sessions/manager.ts keeps the opener's), so a call that joined it checks
        // once more after the wait.
        let sawSlow = false
        const waited = await ctx.waitForTab({
          tool: `browser_${spec.tool}`,
          toolUseId: ctx.toolUseId,
          signal: ctx.signal,
          // A slow owner counts as back (#5962 review): the tab may still be connected; a read's
          // retry below finds out, and a write says to snapshot and call again. Read as gone, it
          // would end the turn's tab waits.
          // A tab whose replica is only slow to answer opens no wait (#5974 review): the wait would end
          // at once, show the user no card, and still use up the turn's and the user's tab waits. The
          // manager asks only when the turn may still wait (#5981 review).
          slow: async (signal) => {
            const status = await statusHere(ctx, 'before', signal)
            return status?.attached === false && status.slow === true ? WHY_SLOW_NO_WAIT : undefined
          },
          isBack: async (signal) => {
            // The manager asks again after a `reconnected` verdict (sessions/manager.ts): a slow
            // owner already seen is not probed a second time (#5981 review).
            if (sawSlow) return true
            const status = await tabs(ctx).status(target(ctx), { signal })
            // Remembered only for a check the wait still uses: one whose signal had aborted
            // ended nothing, and a later real reconnect must be checked afresh (#5981 review).
            if (!status.attached && status.slow === true && !signal.aborted) sawSlow = true
            return status.attached || status.slow === true
          },
        })
        if (!waited.back) throw new ToolError(`${outcome.error.message} ${waited.message}`)
        if (spec.risk !== 'read') {
          // reconnected() runs on whichever replica saw the tab, so "reconnected"
          // here does not mean this replica has it. Inviting a retry would only
          // open a wait that cannot end reconnected here (#1393): say so instead,
          // in the hub's own words for why there is none (#1410).
          if (waited.why === 'reconnected' && sawSlow) throw new ToolError(`${outcome.error.message} ${WHY_SLOW}`)
          if (waited.why === 'reconnected') {
            const here = await statusHere(ctx)
            if (here && !here.attached) throw new ToolError(`${here.reason} ${here.slow ? WHY_SLOW : WHY_STILL_GONE.reconnected}`)
          }
          throw new ToolError(tabBackNotRun(`browser_${spec.tool}`, waited.why))
        }
        outcome = await call()
        if (!outcome.ok && outcome.error.code === 'no_browser') {
          // A wait a slow owner ended is no reconnect (#5974 review): say the tab may be connected.
          const slow =
            waited.why === 'reconnected' && (sawSlow || (await statusHere(ctx).then((h) => h?.attached === false && h.slow === true)))
          throw new ToolError(`${outcome.error.message} ${slow ? WHY_SLOW_READ : WHY_STILL_GONE[waited.why]}`)
        }
      }
      if (outcome.ok) return spec.answer ? spec.answer(outcome.result, ctx) : json(outcome.result ?? null)
      const { code, message, issues } = outcome.error
      // The tab's answers can quote the page, so they go in the untrusted envelope (#258).
      if (HUB_CODES.has(code)) throw new ToolError(message)
      const detail = issues?.length ? `${message} ${issues.map((i) => `${i.path || '(root)'}: ${i.message}`).join('; ')}` : message
      // stale_tab's guidance is ScadBuddy's own, said here outside the envelope (#4884):
      // inside it the model is told not to follow instructions, and the tab's text is
      // only a quote of what the page said.
      const hint = code === 'stale_tab' ? ` (${STALE_TAB_HINT})` : ''
      throw new ToolError(`the tab answered ${spec.tool} with ${code}${hint}`, undefined, detail)
    },
  })
}

/**
 * The tab's status here, or undefined when the check itself failed (a pool or
 * connection error in the pairing lookup, #1410). A failed re-check must not
 * turn the not-run guidance into an unexpected error: the caller then words it
 * as if the tab might be here, and the model re-checks with browser_status.
 */
async function statusHere(ctx: ToolContext, when: 'before' | 'after' = 'after', signal: AbortSignal = ctx.signal): Promise<BrowserStatus | undefined> {
  try {
    return await tabs(ctx).status(target(ctx), { signal })
  } catch (err) {
    if (signal.aborted) throw err
    // #1814: a pool that keeps failing re-checks shows in the logs. Only the error's
    // name: its message can quote a connection string or a query (telemetry/scrub.ts).
    console.warn(`browser tools: ${when === 'before' ? 'checking the tab before its wait' : 're-checking the tab after its wait'} failed (${errorName(err)})`)
    return undefined
  }
}

/** #815 §2: a write or outward call that waited for the tab is not re-run when it is back. */
export function tabBackNotRun(tool: string, why: 'reconnected' | 'user_back'): string {
  const ended =
    why === 'reconnected' ? 'the session has a connected tab again' : 'the user said they are back (a tab may not be attached yet)'
  return (
    `${ended}, but ${tool} was not run: the page may have reloaded or changed while the tab was away. ` +
    `Re-check the page (browser_status, then browser_snapshot) and call ${tool} again if it is still what you want.`
  )
}

/**
 * After a wait that ended `reconnected`, when the tab's replica only answered slowly: the tab may
 * well be there, and no reconnect need have happened (a slow probe also ends a wait, #5974).
 */
const WHY_SLOW =
  "The session's tab may be connected (its agent replica was slow to answer), and the call was not run: take a snapshot to see the page, then call again."

/** A call that found no tab while its replica was only slow to answer: no wait is opened (#5974 review). */
const WHY_SLOW_NO_WAIT =
  "The session's tab may be connected (its agent replica was slow to answer), so the user was not asked to reopen it: take a snapshot, then call again."

/** A read retried after a wait a slow owner ended, that still found no tab (#5974). */
const WHY_SLOW_READ =
  "The session's tab may be connected (its agent replica was slow to answer), but the call did not reach it: take a snapshot, then call again."

/** Why a read retried after a tab wait can still find no tab here. */
const WHY_STILL_GONE: Record<'reconnected' | 'user_back', string> = {
  // Neutral (#1410): the hub reaches a tab on any replica (bridge/relay.ts, #4780), so it dropped again,
  // or the replica holding it did not answer.
  reconnected: 'The session\'s tab reconnected, but it cannot be reached now: it may have dropped again.',
  user_back: 'The user said they were back, but no tab is attached here yet.',
}

/** bridge/hub.ts `HubErrorCode`: the hub's own answers, in ScadBuddy's words. */
const HUB_CODES: ReadonlySet<string> = new Set<HubErrorCode>(['no_browser', 'no_answer', 'disconnected', 'busy', 'not_stored'])

/**
 * `screenshot`'s answer, `{ image: { name, mediaType }, width, height, hidden }`, as the
 * image itself (read by name from wherever the tab's replica stored it) and the rest as JSON.
 */
async function screenshotAnswer(result: unknown, ctx: ToolContext): Promise<CallToolResult> {
  const { image: pointer, ...rest } = (typeof result === 'object' && result !== null ? result : {}) as {
    image?: { name?: unknown }
  }
  if (typeof pointer?.name !== 'string') throw new ToolError('the tab answered screenshot without an image')
  const stored = await tabs(ctx).image(pointer.name, { signal: ctx.signal })
  if (!stored) throw new ToolError('the screenshot is no longer held; take it again')
  return { content: [...image(stored.bytes, stored.mediaType).content, ...json(rest).content] }
}

/**
 * The tab is running an older ScadBuddy build than the server's (#4884): it is reloading
 * to the current one, or the user has to reload it. A reload is a new tab, so a pairing
 * made by code ends with it.
 */
export const STALE_TAB_HINT =
  'the tab is on an older ScadBuddy build and nothing was run; it reloads to the current build, or the user ' +
  'must reload it. Wait, check browser_status, and if you paired by code, pair again with browser_pair'

const PREFIX = "In the user's own open ScadBuddy tab, which they watch as it happens: "

export const browserTools: Tool[] = [
  defineTool({
    name: 'browser_status',
    inTurn: true,
    label: "Check your tab's connection",
    description:
      "Whether a ScadBuddy tab is attached for the browser_* tools: the user's tab this chat runs in, or one the " +
      'user paired with this caller (browser_pair). When attached, its route and which browser_* tools its page ' +
      'has live now (the others answer "unavailable" until you navigate to their page).',
    input: z.object({}),
    risk: 'read',
    routes: [],
    source: SOURCE,
    handler: async (_args, ctx) => {
      const status = await tabs(ctx).status(target(ctx))
      if (!status.attached) return json({ attached: false, reason: status.reason })
      return json({
        attached: true,
        via: status.via,
        route: status.route,
        live_tools: status.live.map((name) => `browser_${name}`),
        ...(status.pairing ? { paired_until: status.pairing.expiresAt.toISOString() } : {}),
      })
    },
  }),

  defineTool({
    name: 'browser_pair',
    inTurn: true,
    label: 'Pair with your tab',
    description:
      "Ask to drive the user's open ScadBuddy tab with the browser_* tools. Returns a short code: tell the user " +
      'to type it into the prompt that appears in their ScadBuddy tab. Once they have, browser_status says ' +
      'attached. The code works once, for five minutes. Not needed in a chat the user started from ScadBuddy: ' +
      'that pairs with their tab on its own.',
    input: z.object({}),
    // Pairing is only ever for acting in the tab, which is write.
    risk: 'write',
    routes: [],
    handler: async (_args, ctx) => {
      if (ctx.principal.kind === 'browser') {
        throw new ToolError(
          "this is the user's own chat: it pairs with the tab they send messages from, so there is nothing to pair",
        )
      }
      const browser = tabs(ctx)
      const status = await browser.status(target(ctx))
      if (status.attached) {
        return json({
          status: 'paired',
          route: status.route,
          ...(status.pairing ? { paired_until: status.pairing.expiresAt.toISOString() } : {}),
        })
      }
      try {
        const request = await browser.pair(ctx.principal)
        return json({
          status: 'pending',
          code: request.code,
          expires_at: request.expiresAt.toISOString(),
          shown_to_user_as: request.label,
          next:
            `Tell the user: "Type ${request.code} into the pairing prompt in your ScadBuddy tab." Their tab shows ` +
            `the request as ${request.label}. Then call browser_status until it says attached.`,
        })
      } catch (err) {
        if (err instanceof PairingError) throw new ToolError(err.message)
        throw err
      }
    },
  }),

  // ── Global ──────────────────────────────────────────────────────────────────
  forwarded({
    tool: 'navigate',
    label: 'Go to a page in your tab',
    description:
      PREFIX +
      'go to a route in the app, e.g. "/", "/settings/printers/printers", "/m/name-keychain", "/m/name-keychain/source". ' +
      'Settings is "/settings/<group>/<page>", and "#<section>" opens one section. Pages by group: ' +
      'printers (printers), printing (defaults, print-watcher, remembered), bambuddy (connection, filament-sync, imports), filament (filament), ' +
      'shop (orders, pricing, storefront, payments, customer-mail), library (projects, uploads, fonts, libraries, rendering, history), ' +
      'assistant (status, sessions, memory, flow-answerers), tools (builtin, packages, hosted, remote), ' +
      'access (sign-in, tokens, sessions, service-credentials, mcp) and system (server-address, diagnostics, administration, about). ' +
      'A group path such as "/settings/shop" opens its first page. Hotend usage is on "/printers", the audit log at "/activity/audit". The ' +
      'catalogue ("/") takes its search, filters, sort and view from the query: ' +
      '"/?q=keychain&tag=a&tag=b&origin=builtin|mine&sort=name&view=list" (tags are ANDed). Returns the route ' +
      'that ended up on screen (an unknown path lands on "/").',
    input: z.object({ route: z.string().min(1).describe('An in-app path starting with "/"') }),
    risk: 'write',
  }),
  forwarded({
    tool: 'snapshot',
    label: "Read your tab's page",
    description:
      PREFIX +
      "the agent's view of the screen: the route, open dialogs, form values, validation errors, the page's own " +
      'state, and a compact list of the interactive elements (role and name). Passwords are never read back.',
    input: z.object({}),
    risk: 'read',
  }),
  forwarded({
    tool: 'screenshot',
    label: "Take a screenshot of your tab",
    description:
      PREFIX +
      'fallback for what browser_snapshot cannot say (a layout, a colour, the 3D preview, something drawn): an ' +
      "image of the tab's viewport as the user sees it, at most 1568 px on its long side. Fields that hold a " +
      'password or a code only the user may type, user-only confirmations and the assistant panel are painted ' +
      'over (`hidden` counts them). Prefer browser_snapshot for reading text, values and controls.',
    input: z.object({}),
    risk: 'read',
    answer: screenshotAnswer,
  }),
  forwarded({
    tool: 'click',
    label: 'Click in your tab',
    description:
      PREFIX +
      'fallback for UI no other browser_* tool covers: click the visible element with this ARIA role and ' +
      'accessible name. Refuses the confirmation buttons that send, print, delete or save settings: only the ' +
      'user can press those.',
    input: z.object({
      role: z.string().min(1).describe('ARIA role, e.g. "button", "link", "tab", "checkbox"'),
      name: z.string().describe('Accessible name, matched exactly (case-insensitive)'),
      index: z.number().int().min(0).optional().describe('Which match, when several share the name'),
    }),
    risk: 'write',
  }),
  forwarded({
    tool: 'highlight',
    label: 'Highlight something in your tab',
    description:
      PREFIX +
      'point at the visible element with this ARIA role and accessible name: it scrolls into view and is ' +
      'outlined for a moment, so the user can see what you are explaining. Changes nothing.',
    input: z.object({
      role: z.string().min(1).describe('ARIA role, e.g. "button", "link", "tab", "checkbox"'),
      name: z.string().describe('Accessible name, matched exactly (case-insensitive)'),
      index: z.number().int().min(0).optional().describe('Which match, when several share the name'),
    }),
    risk: 'read',
  }),
  forwarded({
    tool: 'fill',
    label: 'Fill a field in your tab',
    description:
      PREFIX +
      'fallback for UI no other browser_* tool covers: type a value into the visible field with this label (a ' +
      "text box, number box, select or slider). A select takes an option's value or its visible label. Never " +
      'fills a password or API key.',
    input: z.object({
      label: z.string().min(1).describe("The field's accessible name"),
      value: z.string(),
    }),
    risk: 'write',
  }),

  // ── Catalogue ("/") ───────────────────────────────────────────────────────────
  forwarded({
    tool: 'search',
    label: 'Search the catalogue in your tab',
    description:
      PREFIX +
      'on the catalogue ("/"), find models whose name, slug, description or tags contain the query. An empty ' +
      'query lists every model.',
    input: z.object({ query: z.string() }),
    risk: 'read',
  }),
  forwarded({
    tool: 'open_model',
    label: 'Open a model in your tab',
    description: PREFIX + 'on the catalogue ("/"), open a model in the customizer.',
    input: z.object({ slug: z.string().min(1) }),
    risk: 'write',
  }),

  // ── Customizer ("/m/<slug>") ──────────────────────────────────────────────────
  forwarded({
    tool: 'get_params',
    label: 'Read the parameters in your tab',
    description:
      PREFIX +
      "in the customizer, the open model's parameters: each one's type, group, limits, options, default and " +
      'current value.',
    input: z.object({}),
    risk: 'read',
  }),
  forwarded({
    tool: 'set_param',
    label: 'Set a parameter in your tab',
    description:
      PREFIX +
      'in the customizer, set one parameter exactly as editing its field does: the preview re-renders after the ' +
      'same debounce. The value is checked against the parameter first.',
    input: z.object({ name: z.string().min(1), value: paramValue }),
    risk: 'write',
  }),
  forwarded({
    tool: 'set_params',
    label: 'Set several parameters in your tab',
    description:
      PREFIX + 'in the customizer, set several parameters at once (one render). Every value is checked before any is applied.',
    input: z.object({
      // `catchall`, not `z.record`: see `params` in common.ts.
      values: z.object({}).catchall(paramValue).describe('New values by parameter name'),
    }),
    risk: 'write',
  }),
  forwarded({
    tool: 'reset_param',
    label: 'Reset a parameter in your tab',
    description: PREFIX + 'in the customizer, put one parameter back to its default, or all of them when no name is given.',
    input: z.object({ name: z.string().min(1).optional() }),
    risk: 'write',
  }),
  forwarded({
    tool: 'render',
    label: 'Render in your tab',
    description:
      PREFIX +
      'in the customizer, wait for the preview render of the current values to settle and report it: status, ' +
      'bounding box, colours, warnings, the notes the template echoed and, on failure, the OpenSCAD log.',
    input: z.object({ timeout_ms: waitMs(120_000, 30_000) }),
    risk: 'read',
  }),
  forwarded({
    tool: 'generate',
    label: 'Generate in your tab',
    description:
      PREFIX +
      'in the customizer, save the settled render as an output (the Generate button). Needed before the print ' +
      'or send dialog can open. A result with superseded: true was saved, but the template UI state moved ' +
      "while it saved, so it is not the output on screen: generate again once the inputs are settled. It files " +
      "the 3MF in the Project picker's project; when that is not the project this model (with the preset in " +
      'use) was last filed in, it saves nothing and the error names both: call again with project_id set to ' +
      'the one meant (null for no project; an id list_print_projects does not list is refused), which also ' +
      'moves the picker there.',
    input: z.object({
      timeout_ms: waitMs(120_000, 30_000),
      project_id: z.number().int().nullable().optional().describe('The project to file in, past the remembered-project check'),
    }),
    risk: 'write',
  }),
  forwarded({
    tool: 'select_plate',
    label: 'Select a plate in your tab',
    description:
      PREFIX +
      'in the customizer, choose the printer model whose plate the preview draws and checks the fit against; ' +
      'null for the configured default plate.',
    input: z.object({ printer_model: z.string().min(1).nullable() }),
    risk: 'write',
  }),
  forwarded({
    tool: 'open_print_dialog',
    label: 'Open the print dialog in your tab',
    description:
      PREFIX +
      'in the customizer, open the Print or Send to Bambuddy dialog for the generated output. It only opens the ' +
      'dialog: the user reviews it and presses the confirmation themselves.',
    input: z.object({ kind: z.enum(['print', 'send']).default('print') }),
    risk: 'outward',
    summarize: ({ kind }) => `Open the ${kind === 'send' ? 'Send to Bambuddy' : 'Print'} dialog in your ScadBuddy tab`,
  }),

  // ── Source editor ("/m/<slug>/source", "/new") ────────────────────────────────
  forwarded({
    tool: 'get_editor_text',
    label: 'Read the editor text in your tab',
    description: PREFIX + "in the source editor, the source as it stands (saved or not), and whether it's read-only.",
    input: z.object({}),
    risk: 'read',
  }),
  forwarded({
    tool: 'replace_range',
    label: 'Replace editor text in your tab',
    description:
      PREFIX +
      'in the source editor, replace a range of the source (1-based lines and columns, end exclusive) with text, ' +
      'as one undoable edit. start = end inserts. The source is not saved.',
    input: z.object({
      start_line: z.number().int().min(1),
      start_column: z.number().int().min(1),
      end_line: z.number().int().min(1),
      end_column: z.number().int().min(1),
      text: z.string(),
    }),
    risk: 'write',
  }),
  forwarded({
    tool: 'get_problems',
    label: 'Read the editor problems in your tab',
    description:
      PREFIX +
      "in the source editor, OpenSCAD's parse check of the source: ok, diagnostics by line, or the log. With " +
      'wait, waits for the check of the current text first. A missing library file\'s diagnostic carries ' +
      "`fix` ({kind: 'pin_library', name, url, ref, source}): pin it with pin_library when `source` is " +
      "'catalogue', or with pin_library_from_url when it is 'installed' (#8638).",
    input: z.object({ wait: z.boolean().default(true), timeout_ms: waitMs(60_000, 15_000) }),
    risk: 'read',
  }),

  // ── Settings ("/settings/…") ────────────────────────────────────────────────────
  forwarded({
    tool: 'get_form',
    label: 'Read a settings form in your tab',
    description:
      PREFIX +
      'on Settings, the form as it stands, saved or not, and the choices each picker offers. The API key is ' +
      'never returned; only whether one is stored.',
    input: z.object({}),
    risk: 'read',
  }),
  forwarded({
    tool: 'set_field',
    label: 'Set a settings field in your tab',
    description:
      PREFIX +
      'on Settings, change one field in the form. Nothing is saved: the user presses Save. The API key is not a ' +
      'field an agent can set.',
    input: z.object({ field: z.enum(SETTINGS_FIELDS), value: z.string() }),
    risk: 'write',
  }),
  forwarded({
    tool: 'test_connection',
    label: 'Test a connection in your tab',
    description:
      PREFIX +
      'on Settings, test the stored Bambuddy connection. Refused while the form has unsaved changes, because the ' +
      'test saves the form first and that is for the user to do.',
    // `read` as in the tab's catalogue: POST /settings/test only reads Bambuddy's
    // printers with the stored settings (catalog.ts explains).
    input: z.object({}),
    risk: 'read',
    bambuddyScope: ['Read Status'],
  }),
  // Gooey's control plane for a page that runs in the tab (#11905). The printer
  // status page's commands (`open` and `read`, tools/go/gooeypages/printers) open a printer and
  // read again, so new markup there reaches nothing that `browser_click` does not.
  forwarded({
    tool: 'get_gooey_page',
    label: 'Read the Gooey page in your tab',
    description:
      PREFIX +
      'on a Gooey page (/printers/status), its markup as it runs now, the values it binds, and whether an ' +
      'agent changed it.',
    input: z.object({}),
    risk: 'read',
  }),
  forwarded({
    tool: 'set_gooey_value',
    label: 'Set a value of the Gooey page in your tab',
    description:
      PREFIX +
      'on a Gooey page (/printers/status), set one of the values it shows, in this tab only. It keeps its type; ' +
      'a list cannot be set. The page sets its values itself as it reads news, so it may set this one again: to ' +
      'change what the page says for good, change its markup.',
    input: z.object({
      name: z.string().min(1).describe("A name from browser_get_gooey_page's values"),
      value: paramValue,
    }),
    risk: 'write',
    summarize: ({ name, value }) => `Set ${name} to ${JSON.stringify(value)} on the Gooey page`,
  }),
  forwarded({
    tool: 'change_gooey_page',
    label: 'Change the Gooey page in your tab',
    description:
      PREFIX +
      'on a Gooey page (/printers/status), change its markup while it runs, in this tab only: one element, or ' +
      'the whole page. Its data and commands stay. Nothing is saved, and a reload brings the original back. ' +
      'Markup that Gooey refuses changes nothing, and the answer says why. Read browser_get_gooey_page first.',
    input: z.object({
      markup: z
        .string()
        .min(1)
        .describe(
          'Gooey markup, rooted at <Gooey xmlns="wonderforge.io/gooey/2026">. With element: the root has one ' +
            'child, the new element, with that same Name.',
        ),
      element: z.string().min(1).optional().describe('The Name of the one element to replace. Without it, the whole page'),
    }),
    risk: 'write',
    summarize: ({ element }) => (element === undefined ? 'Change the whole Gooey page' : `Change ${element} on the Gooey page`),
  }),
  forwarded({
    tool: 'reset_gooey_page',
    label: 'Put the Gooey page back in your tab',
    description: PREFIX + 'on a Gooey page (/printers/status), put it back as ScadBuddy made it. What is typed in it is lost.',
    input: z.object({}),
    risk: 'write',
  }),
]
