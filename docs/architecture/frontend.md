# Frontend

`frontend/` is a React and Vite app with two entries: the back office (the app people
use inside Bambuddy) and the public storefront. Commands, Playwright and the folder
layout are in [`frontend/CLAUDE.md`](../../frontend/CLAUDE.md). Paths below are under
`frontend/` unless they say otherwise; line numbers are for `main` at `67d7ff6`
(2026-11-21).

## Two entries, one build

| Entry | HTML | Boot | Router | API base |
|---|---|---|---|---|
| Back office | `index.html` | `src/main.tsx` | `src/App.tsx` | `/api/v1` (`src/api/client.ts:337`) |
| Storefront | `storefront.html` | `src/storefront/main.tsx` | `src/storefront/App.tsx:86-97` | `/api/store/v1` (`src/storefront/api/client.ts:67`) |

The API image serves the back-office bundle; the storefront edge serves only the
storefront's closure, which the build manifest lists (`vite.config.ts:93-100`). A lint rule
(`eslint.config.js:19-36`) and `scripts/check-storefront-bundle.mjs` keep back-office code
and `/api/v1/` out of the storefront bundle.

`src/main.tsx` installs the CSRF request header (`:13`), the stale-chunk reload (`:14`),
the msw worker when `VITE_MOCK_API==='1'` (`:15-21`) and the agent bridge (`:23`), renders
the router (`:28-34`), and loads tracing after the first paint (`:50-56`).

## Back-office routes

Every route sits under `AppShell` (`src/App.tsx:84`); every page but the catalogue and
Activity (both imported eagerly, `src/App.tsx:6-7`) is a lazily loaded chunk
(`src/App.tsx:17-58`). The sidebar lists the pages in `src/components/AppShell.tsx` `NAV`.
Below them it links the [user guide](../user-guide.md) on GitHub.

| Path | Page | Feature doc |
|---|---|---|
| `/` | `CataloguePage` | [catalogue](../features/catalogue-and-models.md) |
| `/new`, `/m/:slug/source`, `/m/:slug/source/:file` | `NewModelPage`, `EditSourcePage`, `EditSourceFilePage` (Monaco) | [source editing](../features/source-editing.md) |
| `/m/:slug` | `CustomizePage` | [customizer](../features/customizer-and-parameters.md) |
| `/m/:slug/history`, `/m/:slug/versions` | `HistoryPage`, `VersionsPage` | [versions and history](../features/versions-and-history.md) |
| `/m/:slug/prints`, `/history`, `/history/:archiveId`, `/history/queue/:itemId` (`/prints/*` redirects) | `TemplatePrintsPage`, `PrintsPage`, `PrintDetailPage`, `QueueItemPage` (`MovedPrints`) | [print history](../features/print-history-and-watcher.md) |
| `/printers/status` | `PrinterStatusPage`: what each printer is doing, on one page: ScadBuddy's first Gooey page, whose markup and Go (`tools/go/gooeypages`) run in the tab as WebAssembly (#11784) | [served UI spec §11](../superpowers/specs/2026-12-19-gooey-served-ui-design.md#11-pages-whose-engine-is-in-the-browser-2026-12-25) |
| `/printers`, `/printers/:printerId` | `PrintersPage`: the printers as a row of links (`PrinterList`) over the selected printer's card (`/printers/<id>`), with its live state, camera button, nozzles and AMS slots, and an Advanced switch (#10975); an old `#printer-<id>` address redirects to `/printers/<id>` (#8948, #9561) | [spools and filament](../features/spools-and-filament.md) |
| `/recordings`, `/recordings/:recordingId` | `RecordingsPage`, `RecordingPage` | [printer cameras](../features/printer-cameras.md) |
| `/scan` | `ScanPage`: the hand-held Scan mode (#7273); `/filament/scan` redirects here (#7799) | [spools and filament](../features/spools-and-filament.md) |
| `/filament/spools`, `/filament/types`, `/filament/presets`, `/filament/tags`, `/filament/locations`, `/filament/catalog`, `/filament/metrics`, `/filament/ledger` | `FilamentPage`, one tab per path (`src/pages/filament/tabs.ts`); `/filament` redirects to `/filament/spools`, and `/filament/suppliers`, `/filament/invoices` and `/filament/shopping-list` to the inventory's | [spools and filament](../features/spools-and-filament.md) |
| `/filament/spools/:id`, `/filament/types/:id`, `/filament/presets/:id`, `/filament/locations/:id`, `/filament/labels`, `/filament/swap` | `SpoolPage`, `TypePage`, `PresetPage`, `LocationPage`, `LabelsPage`, `SwapPage` | [spools and filament](../features/spools-and-filament.md) |
| `/devices` | `DevicesPage`: the paired phones | [spools and filament](../features/spools-and-filament.md) |
| `/fleet`, `/fleet/sessions/:id`, `/fleet/shells/:id`, `/fleet/desktops`, `/fleet/desktops/:id` | `FleetPage`, `FleetSessionPage`, `FleetShellPage`, `FleetDesktopsPage`, `FleetDesktopPage` | [fleet chat](../features/agent-fleet-chat.md), [fleet session page](../features/fleet-session-page.md), [fleet shells](../features/fleet-shell.md), [remote desktops](../features/fleet-desktops.md) |
| `/station`, `/station/:place`, `/x/:code` | `StationPage`, `CodePage` | [flows](../features/flows.md) |
| `/edit/:outputId` | `EditPage` | [Arrange](../features/arrange-and-plates.md) |
| `/library/*` | `LibraryPage` | [print library](../features/print-library.md) |
| `/orders`, `/orders/profit`, `/orders/:id`, `/customers`, `/customers/:id` | orders, profit, customers; `/orders/parts` redirects to `/inventory?kind=hardware` (#7067, #6949) | [orders](../features/orders-and-quotes.md) |
| `/inventory`, `/inventory/kinds`, `/inventory/items/:id`, `/inventory/units/:id`, `/inventory/lots/:id` | `src/pages/inventory/`: `InventoryPage` (with the model part rules), `KindsPage`, `ItemPage`, `UnitPage`, `LotPage` (opens its item's page at the lot) (#7067) | [inventory](../features/inventory.md) |
| `/inventory/invoices`, `/inventory/suppliers`, `/inventory/shopping-list`, `/inventory/metrics/purchasing`, `/inventory/invoices/:id`, `/inventory/suppliers/:id` | `PurchasingPage` (one tab per path), `InvoicePage`, `SupplierPage` | [inventory](../features/inventory.md) |
| `/storefront`, `/storefront/listings/:id` | `StorefrontPage`, `StorefrontListingPage` | [storefront](../features/storefront-and-payments.md) |
| `/workflows`, `/workflows/flows/:id`, `/workflows/runs/:id` | `WorkflowsPage`, `FlowPage`, `WorkflowRunPage` | [flows](../features/flows.md) |
| `/activity`, `/activity/audit` | `ActivityPage`, `AuditLogPage` | [activity](../features/activity.md) |
| `/settings/*` | `SettingsPage`, groups and pages in `src/pages/settings/areas.ts` `GROUPS` and `PAGES` | [settings and auth](../features/settings-and-sign-in.md) |
| `*` | redirect to `/` | |

Settings sections are found by an eager glob of `src/pages/settings/sections/*.tsx`
(`src/pages/settings/registry.ts` `SECTION_REGISTRY`); each declares its group, page, title and order.

The storefront's routes (`src/storefront/App.tsx:86-97`) are `/` (listings), `/l/:id`
(customize), `/draft` (cart), `/request`, `/print-my-model`, `/o` (order), `/pay`,
`/account` and `/account/sign-in`.

## How API types flow

The generated-files rule is in the root
[`CLAUDE.md` "Generated API files"](../../CLAUDE.md#generated-api-files); the pipeline is
drawn in [data.md](data.md#generated-api-files).

- `scripts/gen-api.mjs` exports the backend's spec (or reads `SCADBUDDY_OPENAPI_JSON`)
  and runs `openapi-typescript` into `src/api/schema.d.ts`, then does the same for the
  storefront spec into `src/storefront/api/schema.d.ts` (`scripts/gen-api.mjs:29-46`).
- `src/api/types.ts` holds only aliases into `components['schemas']` (`:1-21`).
- `src/api/client.ts` is the back-office client: `request` and friends (`:428-465`),
  RFC 9457 problems as `ApiError` (`:369-388`), and `command()`, which posts an
  operation with an `Idempotency-Key` (`:891-917`).
- The agent's `/api/v1/ai/*` routes are not in the backend's OpenAPI. Their types are
  hand-written (for example `src/api/aiCredential.ts`, `src/api/aiPlugins.ts`), and the
  chat protocol is checked with zod (`src/agent/chat/protocol.ts:44`, `:624`).

## Realtime and the assistant

| Channel | Path | Code |
|---|---|---|
| Backend events | WebSocket `/api/v1/ws` | `src/lib/realtime.ts:8-15` |
| Assistant chat | WebSocket `/api/v1/ai/chat` | `src/agent/chat/socketTransport.ts:37`, `:66` |
| Browser bridge | WebSocket `/api/v1/ai/bridge` | `src/agent/link.ts:32`, mounted by `src/components/AgentLink.tsx:36` |
| Pending approvals | SSE `/api/v1/ai/pending-input/changes`, plus a 15 s poll while the tab is shown, or hidden with OS notifications granted | `src/lib/pendingChanges.ts`, `src/agent/attention.ts` `useAttention` |
| "Needs you" sources | the backend events' topics `needs-you:<list>` (`needs_you.changed`, from database triggers, or from the API for `mesh_checks`), `print-runs` and `flows`, and a 5 min read while the tab is shown | `src/lib/followedRead.ts` `useFollowedRead` |
| Source editor LSP | WebSocket `/api/v1/models/{slug}/lsp` | `src/lib/languageClient.ts:34-36` |

The ingress sends `/api/v1/ai/*` to the agent sidecar and the rest to the API; the dev
server's proxy does the same (`vite.config.ts:43-49`). The assistant panel is
`src/components/assistant/AssistantPanel.tsx:22` and `AssistantChat.tsx:154`, in the shell or
popped out to a window of its own (`/assistant`, `AssistantWindow.tsx`, #11491); the tools a
paired tab offers the assistant are in `src/agent/`. See [agent.md](agent.md) and
[features/ai-assistant.md](../features/ai-assistant.md).

## Inside Bambuddy's iframe

The sandbox constraints (downloads through a popup, `window.open` for deep links, the
full-screen fallback) are in the root
[`CLAUDE.md` "Bambuddy iframe facts"](../../CLAUDE.md#bambuddy-iframe-facts). The code:

- `src/lib/embed.ts`: `isEmbedded` (`:7`), `downloadBlob` (`:46`), `openExternal` (`:127`).
- `src/lib/useFullscreen.ts:36`: the Fullscreen API or the covering view.
- `src/lib/bambuddyLinks.ts:145`: deep links into Bambuddy.
- `src/components/AppShell.tsx:268-279`: notifications are off when embedded.
- `e2e/bambuddyFrame.ts` and `e2e/downloads.spec.ts`: a replica of the frame.

## Template-owned UIs

A template can ship its own interface: `model.json` declares
`ui: {module, slot: "panel"|"page", api}`
(`backend/scadbuddy/library/catalogue.py:264-275`; `src/template-ui/types.ts:14-18`).
The design is in the
[template-pipelines spec §4](../superpowers/specs/2026-09-27-template-pipelines-design.md).

`TemplateUi` (`src/template-ui/TemplateUi.tsx:63`) is "not sandboxed, style-isolated"
(`:62`): it refuses an unsupported `api` major (`:84-87`), attaches an open shadow root
and adopts the app's styles (`:94-95`), builds the host API (`src/template-ui/host.ts:85`),
`import()`s the module from the backend's versioned UI route (`:108`,
`src/api/client.ts:1822-1826`) and calls its `mount` within 15 s (`:16`, `:119-127`). The
`<sb-param>`, `<sb-preview>` and `<sb-generate>` elements render the app's own widgets
through `createPortal` (`:167-178`). When a UI fails, the customizer falls back to the
generated form (`src/pages/CustomizePage.tsx:1431-1441`).

## Browser tracing

`src/lib/tracing.ts:93` starts a tracer (`service.name` `scadbuddy-web`) that drops polls,
propagates trace context same-origin only, scrubs spans (`src/lib/traceScrub.ts:113`) and
exports to the API's relay `/telemetry/v1/traces` (`src/lib/relayExporter.ts:7`, `:51`).
User actions are spans named by `traceAction` (`src/lib/traceAction.ts:68`). See
[README "Tracing"](../../README.md#tracing-988).

## Tests

- Vitest (jsdom), colocated `*.test.ts(x)` files, msw handlers in `src/mocks/` (one
  module per feature under `src/mocks/features/`, `src/mocks/features.ts:38-40`).
- Playwright against the mocked production bundle by default, or a real stack with
  `E2E_BASE_URL` (`playwright.config.ts:13-53`). The specs in `e2e/` are grouped by
  feature in each [feature doc](../features/README.md).
