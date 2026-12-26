import * as z from 'zod'
import type { Risk, Scope } from './types'

/**
 * Every browser tool, declared once: name, description, argument schema, tier and the
 * part of the app that provides it. The implementations live in the pages and
 * components that own the state they act on (`useAgentHandlers`), so a tool can only
 * run while its page is mounted — and the list here stays the same on every route, as
 * the AI design spec §5.2 asks ("Unavailable handlers return an error instead of
 * disappearing, so the session's tool list stays stable").
 *
 * This module is loaded lazily by the bridge, so zod stays out of the entry chunk
 * until something actually asks for a tool.
 */
interface ToolSpec<I extends z.ZodType> {
  description: string
  risk: Risk
  scope: Scope
  input: I
}

function tool<I extends z.ZodType>(spec: ToolSpec<I>): ToolSpec<I> {
  return spec
}

const none = z.object({}).strict()
const paramValue = z.union([z.string(), z.number(), z.boolean()])

export const SETTINGS_FIELDS = [
  'bambuddy_url',
  'public_url',
  'library_folder_id',
  'default_printer',
  'default_plate',
  'display_unit',
] as const

export const TOOLS = {
  // ── Global ────────────────────────────────────────────────────────────────────────
  navigate: tool({
    description:
      'Go to a route in the app, e.g. "/", "/settings/printers/printers", "/m/name-keychain", "/m/name-keychain/source". ' +
      'Settings is "/settings/<group>/<page>", and "#<section>" opens one section. Pages by group: ' +
      'printers (printers), printing (defaults, print-watcher, remembered), bambuddy (connection, filament-sync, imports), filament (filament), ' +
      'shop (orders, pricing, storefront, payments, customer-mail), library (projects, uploads, fonts, libraries, rendering, history), ' +
      'assistant (status, sessions, memory, flow-answerers), tools (builtin, packages, hosted, remote), ' +
      'access (sign-in, tokens, sessions, service-credentials, mcp) and system (server-address, diagnostics, administration, about). ' +
      'A group path such as "/settings/shop" opens its first page. Hotend usage is on "/printers", the audit log at "/activity/audit". ' +
      'The catalogue ("/") takes its search, filters, sort and view from the query: ' +
      '"/?q=keychain&tag=a&tag=b&origin=builtin|mine&sort=name&view=list" (tags are ANDed). ' +
      'Returns the route that ended up on screen (an unknown path lands on "/").',
    risk: 'read',
    scope: 'global',
    input: z.object({ route: z.string().min(1).describe('An in-app path starting with "/"') }).strict(),
  }),
  snapshot: tool({
    description:
      "The agent's view of the screen: the route, open dialogs, form values, validation errors, " +
      "the page's own state, and a compact list of the interactive elements (role and name).",
    risk: 'read',
    scope: 'global',
    input: none,
  }),
  screenshot: tool({
    description:
      "Fallback for what snapshot cannot say (a layout, a colour, the 3D preview): an image of the tab's " +
      'viewport, at most 1568 px on its long side. Password fields, user-only controls and the assistant ' +
      'panel are painted over.',
    risk: 'read',
    scope: 'global',
    input: none,
  }),
  click: tool({
    description:
      'Fallback for UI no other tool covers: click the visible element with this ARIA role and ' +
      'accessible name. Refuses confirmation buttons that send, print, delete or save settings — ' +
      'only the user can press those.',
    risk: 'write',
    scope: 'global',
    input: z
      .object({
        role: z.string().min(1).describe('ARIA role, e.g. "button", "link", "tab", "checkbox"'),
        name: z.string().describe('Accessible name, matched exactly (case-insensitive)'),
        index: z.number().int().min(0).optional().describe('Which match, when several share the name'),
      })
      .strict(),
  }),
  highlight: tool({
    description:
      'Point at the visible element with this ARIA role and accessible name: it scrolls into view and ' +
      'is outlined for a moment, so the user can see what you are talking about. Changes nothing.',
    risk: 'read',
    scope: 'global',
    input: z
      .object({
        role: z.string().min(1).describe('ARIA role, e.g. "button", "link", "tab", "checkbox"'),
        name: z.string().describe('Accessible name, matched exactly (case-insensitive)'),
        index: z.number().int().min(0).optional().describe('Which match, when several share the name'),
      })
      .strict(),
  }),
  fill: tool({
    description:
      'Fallback for UI no other tool covers: type a value into the visible field with this label ' +
      "(a text box, number box, select or slider). A select takes an option's value or its visible label. " +
      'Never fills a password or API key.',
    risk: 'write',
    scope: 'global',
    input: z
      .object({
        label: z.string().min(1).describe("The field's accessible name"),
        value: z.string(),
      })
      .strict(),
  }),

  // ── Catalogue ─────────────────────────────────────────────────────────────────────
  search: tool({
    description:
      'Find models in the catalogue whose name, slug, description or tags contain the query. ' +
      'An empty query lists every model.',
    risk: 'read',
    scope: 'catalogue',
    input: z.object({ query: z.string() }).strict(),
  }),
  open_model: tool({
    description: 'Open a model from the catalogue in the customizer.',
    risk: 'read',
    scope: 'catalogue',
    input: z.object({ slug: z.string().min(1) }).strict(),
  }),

  // ── Customize ─────────────────────────────────────────────────────────────────────
  get_params: tool({
    description:
      "The open model's parameters: each one's type, group, limits, options, default and current value." +
      " With a template's own interface, also its full inputs and the interface's own summary (`ui_summary`).",
    risk: 'read',
    scope: 'customize',
    input: none,
  }),
  set_param: tool({
    description:
      'Set one parameter, exactly as editing its field does: the preview re-renders after the ' +
      'same debounce. The value is checked against the parameter first.',
    risk: 'write',
    scope: 'customize',
    input: z.object({ name: z.string().min(1), value: paramValue }).strict(),
  }),
  set_params: tool({
    description:
      'Set several parameters at once (one render). Every value is checked before any is applied.',
    risk: 'write',
    scope: 'customize',
    input: z.object({ values: z.record(z.string(), paramValue) }).strict(),
  }),
  reset_param: tool({
    description: 'Put one parameter back to its default, or all of them when no name is given.',
    risk: 'write',
    scope: 'customize',
    input: z.object({ name: z.string().min(1).optional() }).strict(),
  }),
  render: tool({
    description:
      'Wait for the preview render of the current values to settle and report it: status, ' +
      'bounding box, colours, warnings, the notes the template echoed and, on failure, the OpenSCAD log.',
    risk: 'read',
    scope: 'customize',
    input: z
      .object({ timeout_ms: z.number().int().min(0).max(120_000).default(30_000) })
      .strict(),
  }),
  generate: tool({
    description:
      'Save the settled render as an output (the Generate button). Needed before the print or send dialog can open. ' +
      "It files the 3MF in the Project picker's project. When that is not the project this model (with the preset " +
      'in use) was last filed in, it saves nothing and names both: call again with project_id set to the one meant ' +
      '(null for no project; an id Bambuddy does not list is refused), which also moves the picker there.',
    risk: 'write',
    scope: 'customize',
    input: z
      .object({
        timeout_ms: z.number().int().min(0).max(120_000).default(30_000),
        project_id: z.number().int().nullable().optional(),
      })
      .strict(),
  }),
  select_plate: tool({
    description:
      "Choose the printer model whose plate the preview draws and checks the fit against; null for the configured default plate.",
    risk: 'write',
    scope: 'customize',
    input: z.object({ printer_model: z.string().min(1).nullable() }).strict(),
  }),
  open_print_dialog: tool({
    description:
      'Open the Print or Send to Bambuddy dialog for the generated output. It only opens the ' +
      'dialog: the user reviews it and presses the confirmation themselves.',
    risk: 'outward',
    scope: 'customize',
    input: z.object({ kind: z.enum(['print', 'send']).default('print') }).strict(),
  }),

  // ── Source editor ─────────────────────────────────────────────────────────────────
  get_editor_text: tool({
    description: "The source in the editor, as it stands (saved or not), and whether it's read-only.",
    risk: 'read',
    scope: 'source',
    input: none,
  }),
  replace_range: tool({
    description:
      'Replace a range of the source (1-based lines and columns, end exclusive) with text, as one ' +
      'undoable edit. start = end inserts. The source is not saved.',
    risk: 'write',
    scope: 'source',
    input: z
      .object({
        start_line: z.number().int().min(1),
        start_column: z.number().int().min(1),
        end_line: z.number().int().min(1),
        end_column: z.number().int().min(1),
        text: z.string(),
      })
      .strict(),
  }),
  get_problems: tool({
    description:
      "OpenSCAD's parse check of the source: ok, diagnostics by line, or the log. With wait, " +
      'waits for the check of the current text first.',
    risk: 'read',
    scope: 'source',
    input: z
      .object({
        wait: z.boolean().default(true),
        timeout_ms: z.number().int().min(0).max(60_000).default(15_000),
      })
      .strict(),
  }),

  // ── Settings ──────────────────────────────────────────────────────────────────────
  get_form: tool({
    description:
      'The settings form as it stands, saved or not, and the choices each picker offers. The ' +
      'API key is never returned; only whether one is stored.',
    risk: 'read',
    scope: 'settings',
    input: none,
  }),
  set_field: tool({
    description:
      'Change one settings field in the form. Nothing is saved: the user presses Save. The API ' +
      'key is not a field an agent can set.',
    risk: 'write',
    scope: 'settings',
    input: z.object({ field: z.enum(SETTINGS_FIELDS), value: z.string() }).strict(),
  }),
  test_connection: tool({
    description:
      'Test the stored Bambuddy connection. Refused while the form has unsaved changes, because ' +
      'the test saves the form first and that is for the user to do.',
    // `read`, though it reaches Bambuddy: AI spec §8.1 tiers by effect, and `outward` is
    // "send, print, delete, settings or credential writes". This changes nothing:
    // `POST /settings/test` runs only `GET /printers/` on Bambuddy with the stored settings
    // and reports the write scopes as not checked (backend/scadbuddy/api/settings.py
    // `test_settings`); the handler skips the
    // button's save and refuses while the form is dirty, and the stored key never
    // reaches the browser or the result.
    risk: 'read',
    scope: 'settings',
    input: none,
  }),

  // ── Gooey pages ───────────────────────────────────────────────────────────────────
  // Gooey's control plane (`gooey.control.v1`) for the page as it runs in this tab
  // (`gooey/GooeyPage.tsx`). `write`, though nothing is saved: the page tells the person that
  // it was changed, and has a button that puts it back.
  get_gooey_page: tool({
    description:
      "The Gooey page as it runs in this tab: its markup now, the values it binds, and whether an agent changed it.",
    risk: 'read',
    scope: 'gooey',
    input: none,
  }),
  set_gooey_value: tool({
    description:
      'Set one of the values the Gooey page shows, in this tab only. It keeps its type (text, number or ' +
      'true/false); a list cannot be set. The page sets its values itself as it reads news, so it may ' +
      'set this one again: to change what the page says for good, change its markup.',
    risk: 'write',
    scope: 'gooey',
    input: z
      .object({ name: z.string().min(1).describe("A name from get_gooey_page's values"), value: paramValue })
      .strict(),
  }),
  change_gooey_page: tool({
    description:
      'Change the markup of the Gooey page while it runs, in this tab only: one element, or the whole page. ' +
      'Its data and commands stay. Nothing is saved, and a reload brings the original back. Markup that ' +
      'Gooey refuses changes nothing, and the answer says why. Read get_gooey_page first.',
    risk: 'write',
    scope: 'gooey',
    input: z
      .object({
        markup: z
          .string()
          .min(1)
          .describe(
            'Gooey markup, rooted at <Gooey xmlns="wonderforge.io/gooey/2026">. With element: the root has one ' +
              'child, the new element, with that same Name.',
          ),
        element: z.string().min(1).optional().describe('The Name of the one element to replace. Without it, the whole page'),
      })
      .strict(),
  }),
  reset_gooey_page: tool({
    description: "Put the Gooey page back as ScadBuddy made it. What is typed in it is lost.",
    risk: 'write',
    scope: 'gooey',
    input: none,
  }),
} as const

export const SCOPE_ROUTES: Record<Scope, string> = {
  global: 'any page',
  catalogue: 'the model catalogue ("/")',
  customize: 'the customizer ("/m/<slug>")',
  source: 'the source editor ("/m/<slug>/source" or "/new")',
  settings: 'settings ("/settings/…")',
  gooey: 'a Gooey page ("/printers/status")',
}
