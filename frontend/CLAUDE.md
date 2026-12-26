# Frontend — notes for agents

These notes cover `frontend/`; paths are repo-relative; the root `CLAUDE.md` has the repo-wide rules.

## Commands
Frontend (`frontend/`, Node 24, pnpm via corepack from `packageManager`):

```bash
cd frontend
corepack enable
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm test && pnpm build
pnpm exec playwright test         # msw-mocked e2e against `pnpm preview` of the bundle
```

CI runs the lint, typecheck and build in the `frontend` job, the unit tests in three
`frontend-unit` jobs (`pnpm test --shard=N/3`; in one job they took 11 to 16 minutes and
cancelled it at 20, #6783), and Playwright
in three `frontend-e2e` jobs of its own (`--shard=N/3`, with the CI worker count of `workers` in `playwright.config.ts`);
`frontend-e2e-split` checks that the three selections add up to the whole `--list` and
that each shard ran what it selected, as `backend-pytest-split` does.
`e2e/real-backend.spec.ts` skips unless `E2E_BASE_URL` points at a running container.
`e2e/real-agent.spec.ts` also needs `E2E_AGENT=1`: a stack whose one origin routes
`/api/v1/ai/*` to a real agent with a credential pointed at a fake Anthropic endpoint
(its header lists the script `E2E_AGENT_SCRIPTED=1` expects; `pnpm preview` routes the
same way, `vite.config.ts`).
- `pnpm exec tsc -p tsconfig.app.json --noEmit` - the quick typecheck. It skips
  `pretypecheck`, so run `pnpm gen:api` once first, or the generated `src/api/schema.d.ts`,
  `src/storefront/api/schema.d.ts` and `src/api/eventKinds.json` (the event kind catalog), `src/api/eventLibrary.json` (the event library) and `src/api/settingDocs.json` (the Settings field docs
  `mocks/fixtures.ts` imports) are missing.
  Run it again after a merge or rebase onto main: a stale `schema.d.ts` gives type errors
  about fields the merge added or removed.
  Playwright's web server runs `pnpm build`, which typechecks first, so one type error in
  a test also fails all three `frontend-e2e` shards (#6238).
- No prettier here; eslint is the only lint and format check.
- Shared test helpers go in `src/test/` (e.g. `src/test/appLinks.ts`), not copied per file.
- `SCADBUDDY_SLOW_READS=<ms> pnpm exec vitest run <file>` answers every mock GET that many
  milliseconds late (`vitest.setup.ts`, #11111). A test that checks a page before its reads land
  then fails on every run, not only on a loaded runner. Wait for the loaded page (a value only the
  answered read shows), never for a heading or status that the loading view shows too.
- The pending-input stream (`lib/pendingChanges.ts`) opens in a passive effect after the
  first paint: a test that ticks a fake `EventSource` waits for `stream.open()` first (#6287).


## Layout
- `frontend/src/` — React 19 + Vite; `src/mocks/` is the msw API used by vitest and
  the mocked e2e run. A new feature's mocks go under `src/mocks/features/`, in
  `<feature>.ts` or a `<feature>/` folder. Every `.ts` file there except tests is picked
  up without editing `handlers.ts`, and must export `handlers` (and optionally
  `reset`) (#508).
- `frontend/src/gooey/` — the Gooey pages (#11784): `program.ts` (the one WebAssembly program of
  the tab, `tools/go/gooeypages`), `GooeyPage.tsx` (draws one page, and lets the tab's agent change
  it while it is open, #11905), `PrintNotices.tsx` (the printers' notices in the bell, #11910), `events.ts` (the window events between it and the page) and
  `gooey.css` (Gooey's look in ScadBuddy's colours). `pnpm gen:gooey` writes
  `src/gooey/generated/` (gitignored: the program, gzipped, and Go's `wasm_exec.js`) and needs
  Go; `pnpm build` runs it. Lint, typecheck and the unit tests need neither file: a unit test
  mocks `gooey/program`, and `e2e/printer-status.spec.ts` runs the real one. For `pnpm dev`,
  run it once by hand, and again after a change in `tools/go/gooeypages`. The first page is
  `pages/PrinterStatusPage.tsx`.
- `frontend/src/lib/tracing.ts` — the browser's OpenTelemetry (#988), a lazy chunk
  `main.tsx` loads after the first paint; spans leave through `traceScrub.ts` and
  `relayExporter.ts` to the backend relay `/telemetry/v1/traces`, and stop for the
  page's life when it answers `X-ScadBuddy-Tracing: off` (`startTracing` then undoes
  itself, so no `traceparent` is sent; msw always answers off,
  `src/mocks/features/telemetry.ts`). A user action is `traceAction`
  (`lib/traceAction.ts`, entry chunk, API only): a request issued after an `await` joins
  the action's trace only inside its `within`. `traceparent` goes on same-origin
  requests only. The chunk loads through `loadOptionalChunk` (`lib/staleChunks.ts`), so
  a blocked one (an error naming `tracing-<hash>.js`, or Safari's naming no URL while it
  loads) does not trigger the stale-chunk reload; any other chunk's error still does.
  Rollouts (#8684): each failed chunk load (`frontend.chunk_load_failed`, with
  `scadbuddy.recovery` `reload`, `reload_spent` or `no_storage`) and each crash an
  `ErrorBoundary` catches (`frontend.error_boundary`, `scadbuddy.boundary` its `name`) is a
  span from `lib/frontendFailures.ts`, with `scadbuddy.build` and the failing `/assets/` path
  as `scadbuddy.chunk`. A failure before the SDK loaded, or one the page reloads over, is
  kept in sessionStorage and sent by `startTracing` (`sendKeptFailures`). While the reload
  runs (`staleChunks.ts` `whenReloadGivesUp`) `lazyRetry` keeps the page loading instead of
  failing, for at most `RELOAD_WAIT_MS` (a "Stay on page" answer cancels the reload); then
  the chunk's error reaches the page boundary, which shows "ScadBuddy was updated…" for a
  chunk failure. Once the SDK is registered, a failure it does not sample is dropped, not kept. The
  API and the storefront edge serve the other deployed builds' chunks too, from the blob
  store (`backend/scadbuddy/store/frontend_assets.py`). `lib/frontendFailures.ts` imports
  no back-office module (`ErrorBoundary` reaches the storefront's bundle), so it names the
  tracer through `lib/tracerName.ts`.
- `frontend/src/components/search/` — the lists' query box (#9487): `QueryBox` (`key:value`
  tokens with Ctrl+Space completion), `TimeRangePicker` (`anyTime` for a list whose range starts
  open), `ListSearch` (the row), `useQueryText` (keeps the typed text while the URL follows it).
  Activity, Orders, Customers, Print history, Storefront and the Filament tabs use it; each page
  maps its keys to its URL parameters with `lib/queryTokens.ts` `readQueryText` and
  `writeQueryText`. The keys are listed in `docs/features/activity.md`. Tests add to a box with
  `src/test/queryBox.ts` `addToQueryBox` (one paste: a list reads again on each change).
- `frontend/src/template-ui/` — template-owned UIs (#425): `host.ts` (Host API v1 over the page's
  inputs), `TemplateUi.tsx` (loads `ui/<module>` with `import()`, mounts into a shadow root, and
  reports a failure through `onFailure`; the Customize page then falls back to the generated form
  with a banner), `elements.ts` (`sb-param`/`sb-preview`/`sb-generate`, rendered by portal). Inputs are `{params, v, …ui state}` (`backend/scadbuddy/render/inputs.py`);
  `backend/scadbuddy/api/template_ui.py` serves `ui/**` live and at `/versions/{commit}/`;
  `api/static.py` `PAGE_CSP` (mirrored in `frontend/page-csp.txt`) is the page's policy.
  Its one `script-src` hash is `frontend/index.html`'s inline entry-reload handler (#4873):
  a page whose entry `index-*.js` or CSS 404s mid-rollout reloads, up to 3 times per failed
  URL, for parse-time tags only (a lazy chunk's CSS is `staleChunks.ts`'s, #4874). Editing
  that script changes the hash; `src/entryReload.test.ts` names the new one.

- `frontend/src/storefront/` — the public storefront page (#5282, spec 2026-11-02 §5): a
  second Vite entry, `storefront.html`, that the storefront edge serves on its own host
  (`backend/scadbuddy/storefront/static.py`: the page and only the chunks the
  `storefront.html` entry loads, read from `dist/.vite/manifest.json`). Its client
  (`api/client.ts`) calls the edge's `/api/store/v1`, typed by `api/schema.d.ts` from the
  edge's spec; every write sends one `Idempotency-Key` per visitor action, which the edge
  forwards bound to the visitor. It imports nothing from the back office:
  `eslint.config.js` `storefrontImports` refuses its pages, any `api/*` module but the
  types-only `api/types`, its feature components and `agent/` (`lint.test.ts`), and CI's
  `frontend` job runs `pnpm check:storefront-bundle` after the build
  (`scripts/check-storefront-bundle.mjs`: no back-office API path and no mocks in the
  entry's closure). So the shared viewer takes its unit as a prop (`Preview` `unit`), and
  only the back office fetches the stored one (`lib/loadDisplayUnit.ts`). The customer's
  form is `components/ListingView.tsx`, which the back office's Storefront page mounts as
  its live preview (the back office may import from `src/storefront`, never the reverse).
  Its colour parts are one block, `components/ColourParts.tsx` (#8127): from `colourParts.ts`
  `GROUP_FROM` parts in two or more groups it shows the schema's groups, the first open, a
  closed one as a strip of its colours, and an "All N parts" row; each part is a compact
  `ColourPicker` row whose grid shows the colours the design uses first. The mock `l5`
  (`DOLLHOUSE`) has 31 parts in five groups.
  `vite dev` and
  `vite preview` serve the page under `/store` (`storefrontPreview`); its mocks are
  `src/mocks/features/storefrontPublic.ts`, its e2e `e2e/storefront.spec.ts` (390 px wide).
  The price (#6153, #6921): `pages/CustomizePage.tsx` reads `store.variant` (the instant
  read, `POST /listings/{id}/variant`) first on load and on each change. A cached preview
  shows at once; with it and a `slice` price the page posts no render (the add takes the
  variant the shop priced). Otherwise it renders and reads the estimate as before. A
  price, once known, stays on screen: `components/Estimate.tsx` `updating` marks one that
  is not yet the firm price of the choices on screen, and a `last` price is always marked,
  never firm. A render that ends with no price (refused, failed, too slow, or its estimate
  read failed) drops any other price and a `last` one, so nothing shows as updating when
  nothing is. "Working out the price…" shows only with no price known; "We price this
  design by hand" only when the render's estimate answers `none`. The mock holds a variant
  once its render's estimate answered (`holdVariant` seeds one).
  A file listing (#6710 PR 6, `source` `library_file`): `CustomizePage` hands it to
  `pages/FileCustomize.tsx` before its render effect sees it, so it renders nothing. Its
  parts are colour parameters named `colours.<slot>` (`fileParts.ts` `partsView`), shown by
  `ListingView` under the same `colourPlan` rule; the preview is the plate's held GLB
  (`listing.previews`, a plate chooser over the viewer for more than one), recoloured by
  `Preview` `slotColours` (`lib/partOpacity.ts` `ownSlotMaterials`, `recolourSlots`: a mesh
  with a `scadbuddy_slot` extra takes its slot's colour, one with none keeps its own). The
  price is `store.price` (`POST /listings/{id}/price`), the add sends `values` empty and
  `colours` by slot. A `last` price shows marked as updating while the page reads again; a
  read that ends with no price (a limit, a failure, too slow) keeps it on screen as `Estimate`
  `held` ("This was our last price…"), neither updating nor firm; "We confirm the price before
  you pay" only while the design can be ordered (`orderable`, #7523). Over a limit (429
  `render_limited`, or a `last` with a wait over `LIMIT_WAIT_MS`) the page reads once more on
  its own after the wait (at most `timing.limitMs`), then offers "Try again" once the wait is
  over; a colour change drops the wait. The mock lists `FILE` (`l4`) and every file listing the back office's
  mock published in the tab (`storefront.ts` `publishedFiles`, from `sessionStorage`); e2e
  `e2e/storefront-sell.spec.ts` sells a library file, publishes it and opens its public page.
  The bot check (#5283): `turnstile.ts` reads the site key (`GET /api/store/v1/turnstile`)
  and loads Cloudflare's script only when `components/Turnstile.tsx` mounts. A form that
  takes the check sends the widget's token as `X-Turnstile-Token` and draws a new widget
  after each send, because a token passes one check only. The mocks keep the check off.
  The customer's order page (#5283, spec §5.6) is `pages/OrderPage.tsx` at `/o#<token>`: it
  reads the order link's token from the fragment and posts it in each body (never a path or
  the history); a 404 with no body is a link that opens nothing. It says "Paid" only from
  the edge's answer ("Check for updates" reads again), never from a provider's redirect
  (spec §7). The mocks open one order with the token `tok`. Its pay link keeps
  `rel="noreferrer"` (a provider's hosted page never learns `/o?order=<id>`), so the pay
  page (`pages/PayPage.tsx`) cannot read the referrer to offer "Back to your order": a
  click on a same-origin pay link sets the `sb_pay_from_order` sessionStorage flag
  (`payReturn.ts`), and the pay page reads and clears it (and needs `history.length > 1`).
  No flag, or blocked storage, shows only the mail-link line and "Your orders".
  Accounts (#5283, spec §5.2): `pages/SignInPage.tsx` (`/account/sign-in`, two steps:
  "Send me a code" mails a code to the address, Turnstile `sign_up`, and says the same for
  every address; then the address and the code, Turnstile `sign_in`. A mailed link opens on
  the second step, the code filled from its `#code=` and then dropped from the address)
  and `pages/AccountPage.tsx` (`/account`; "Your orders",
  each linking through `api/client.ts` `ACCOUNT_ORDER_URL` to `/o?order=<id>`, and
  sign-out, which on a 503 `sign_out_incomplete` shows the edge's text). Each order's
  status reads from the page's `STATUS_LABELS`, typed by the spec's status enum (backend
  `OrderStatus`, so tsc names a missing label); a value outside it reads "In progress".
  The edge's two `sign_out_incomplete` bodies are
  `test-fixtures/storefront/sign-out-incomplete.json`: `backend/tests/storefront/
  test_accounts_edge.py` checks the real edge answers them, and the page's test serves
  them. The session is
  the edge's HttpOnly cookie; the page never sees it. Mocks
  `src/mocks/features/storefrontAccount.ts`, e2e `e2e/storefront-account.spec.ts`.
  A customer's own models (#6133 PR 4, spec 2026-11-13 §4, §10.5): `components/ModelForm.tsx`
  at `/print-my-model` (linked from the listings' "Have something else in mind?"). It asks
  the edge for presigned slots, PUTs each file straight to the bucket with XHR
  (`api/client.ts` `putFile`, for the progress bar), tries a failed PUT again on the same
  URL until it expires, then adds the request (Turnstile `model`). `components/PurchaseLinks.tsx`
  is the "things to buy" list it shares with `RequestForm` (the multipart part
  `purchase_links`). `components/ModelSources.tsx`: `CartSources` (the draft page reads the
  cart again while a file is `checking`, `poll.ts` timing) and `OrderSources` (the order
  page reads each preview by a POST of the reader, `orderPreview`, into a `blob:` URL, so no
  URL holds the token). A customer's link is always text, never an anchor. Mocks
  `src/mocks/features/storefrontModels.ts` (the bucket on the page's own origin,
  `/mock-bucket/staging`, because `vite preview` sends `page-csp.txt`, which names no
  bucket; the order `/o#models`). One route has one feature module
  (`mocks/features.test.ts`), so `storefrontPublic.ts`'s `GET /draft` and order view call
  its `advanceChecks` and `modelsOrderOf`. e2e `e2e/storefront-models.spec.ts`.

- "Sell on storefront" (#6131, design 2026-11-13): Generate's menu (`/storefront?sell=job:<id>`)
  and a History row (`?sell=output:<id>`) open the listing editor with the listing filled in,
  unsaved (`components/storefront/sellSource.ts`; the list redirects the address to
  `/storefront/listings/new?sell=…`); `?listing=<id>` redirects to a saved one's editor. The smart defaults are `listingDraft.ts` `defaultsFor` (free text and
  every colour offered, from the priced filaments of the design's material, the rest locked;
  a support setting is never offered, `isSupport`; an offered colour whose template default
  no colour on offer has starts at the closest one on offer, `fittedDefault`, #6144, #8126, by
  `storefront/closestColour.ts`, whose agent twin is `agent/src/tools/closestColour.ts`), pinned by
  `test-fixtures/storefront/sell-draft-vectors.json`, which the agent's copy
  (`agent/src/tools/storefrontDraft.ts`) is tested against too (its case with `file` is a new
  file listing's body, #6710: `fileTitle`, `fileColours` over `declaredSlots`, `platePictures`; its
  cases with `source` are a pipeline design's, #5701, `designInputs.ts` `soldDesign`, whose agent copy is `storefrontDraft.ts` `soldDesign`); a
  colour no listing filament has is `colourProblems`. e2e `e2e/storefront-sell.spec.ts`.

- The Storefront back office (#6157): `pages/StorefrontPage.tsx` is the list, a table the
  server searches, filters, sorts and pages (`GET /storefront/listings` answers 50 rows, the
  matches' `total` and the shop's `places`, the last place a move can name; a page past the
  last moves to the last); `components/storefront/listingsQuery.ts` keeps that state in the URL. Bulk
  Publish, Unpublish and Delete run one listing at a time. "Move to top" and "Move to
  position…" send `POST /storefront/listings/{id}/move`; there is no drag. The editor is
  `pages/StorefrontListingPage.tsx` at `/storefront/listings/<id>` (or `new`); the list's
  links pass its query in the history state, which "Back to listings" returns to. While it
  holds unsaved edits, `lib/useLeaveGuard.ts` holds every in-app navigation away and asks.
  Each offered parameter's "Starts at" (`DefaultField`, #6144) is the value an unpicked render
  takes: the template's while the bounds allow it, else the listing's `default`, which
  narrowed bounds move to the nearest value they allow (`listingDraft.ts` `fittedDefault`). A
  publish refused about one parameter (`listingRefusal` kind `param`) is said under it. The old
  `/storefront?listing=<id>` and `?sell=…` addresses redirect to the editor. Mocks
  `src/mocks/features/storefront.ts`; e2e `e2e/storefront-admin.spec.ts` seeds 2,000
  listings into the mock's `sessionStorage`.
  Materials (#6258): the editor's "Materials allowed" is the listing's `materials`, first
  preferred (`components/storefront/MaterialOrder.tsx`: up, down and remove buttons, the
  moved row's button keeps the focus; "Add a material" offers the price book's customer
  materials); empty shows "Shop default (…)" from `storefront_materials`, which Settings › Shop
  › Pricing's `components/settings/StorefrontMaterials.tsx` edits with the same
  list. "Colours on offer" groups the price book's filaments by allowed material, in that
  order, with "Offer all" and "Offer none", support filaments last; a ticked filament of a
  material not allowed is named apart. A publish refused `listing_material_not_allowed` or
  `listing_locked_colours_unprintable` (`listingDraft.ts` `listingRefusal`) is said beside
  "Materials allowed" or "Colours on offer" until the next edit. The mock's publish checks
  only the materials (`materialRefusal`).
  Pictures (#6213): the editor's `components/storefront/ListingPictures.tsx` lists every
  id of the draft's `media_ids` (a video, a missing file or an unknown id says so), orders,
  removes and adds a listing's images, uploads one into the template's media, and marks
  each one Live from the listing's published `media` (`media_id`; a listing published
  before that was kept says to publish again, never matched by place). A template's Media
  dialog has "Storefront…" per image (`components/storefront/StorefrontPicture.tsx`),
  which sets the image on each listing of that template through `PUT
  /storefront/listings/{id}/media`; a published listing is published again at once.
  Pipeline listings (#5701, spec 2026-11-17 §5): `components/storefront/designInputs.ts` is the
  rules and `DesignBlock.tsx` the block under the Design line, for a commit whose schema has
  `pipeline` (`RevisionSchema`). "Set up the design" (`DesignDialog.tsx`) mounts the template's
  UI over a working copy at the commit's `INPUTS_VERSION` (`designStart`, through
  `inputs/migrate`), or the form of the inputs' own schema; only "Use this design" writes the
  draft (`withDesign`), and it saves no output, preset or print. A save always sends `inputs`
  with their `inputs_v`. `shownParams` leaves out `pipeline_params`; `withoutUnknown` takes
  them off a listing. A refusal `listing_inputs_*` (`listingRefusal` kind `inputs`) is said in
  the block by the schema's titles (`inputsRefusalText`), never by its path. The mocks'
  pipeline template is the dollhouse (`mocks/fixtures.ts` `pipelines`). e2e
  `e2e/storefront-design.spec.ts`.
  File listings (#6710, spec 2026-11-21 §9): the editor's Source block chooses a design or a
  library file (`ListingDraft.source`, `switchSource`); a file comes from `LibraryFilePicker`
  with `types` (3MF and STL). `components/storefront/listedFile.ts` `useListedFile` reads the
  file, its plates and its parts (the publish snapshot's once published, else the file's
  declared slots); `FileSource.tsx` has the picked file, the §9.4 notes ("Use the library's
  version", "Keep the published version"), Parts (a support part read-only) and
  `FilePictures` (`plate:<n>`, `upload:<sha256>`; an upload saves a new listing first). The
  page asks before a save drops a pin (another file picked, or a switch to a design). The Library page's file menu
  has "Sell on storefront…" (`?sell=library:<id>`). The changed-file note compares the
  library entry's `file_hash` (#7073) with the pin, and shows nothing when no hash is stated.
  Prepared colours (#6237): `components/storefront/PrepareColours.tsx`, under a published
  listing's actions, shows the count (`GET …/prepare`), confirms, starts (`POST …/prepare`)
  and shows "n of N ready", read again while the run is open (`running`) or renders are in
  the queue (a failed read does not stop the reads; the next good one clears its error, a
  failed start's message stays, #6299 review); renders that could not be started (`failed_to_start`) are named, with "Prepare
  again"; over the cap it says the count and the cap. Mocks in
  `src/mocks/features/storefront.ts` (`setPrepareCap`, `failNextPrepareStarts`).

- The order lists (#6334): `pages/OrdersPage.tsx`'s views (`lib/orderViews.ts`
  `ORDER_VIEWS`, each a fixed set of URL filters; the active one is the one the URL holds)
  and its closed-order rule: a closed or cancelled order that ended more than N days ago is
  left out by the API's `ended_since` (`endedSince`, local midnight, so the list's key moves
  once a day) unless `old=1` or the query is a profit report row's (`isReportFiltered`: a
  row's orders are mostly closed long ago, and its link lists them all). N, "Remember my view" and the last view's query (never the
  search or a profit report row's filters) live in `localStorage` (`ORDERS_MEMORY_KEY`); a
  visit to `/orders` with no query opens the remembered one. An order's items table puts
  the live lines first and the fulfilled and cancelled ones in groups after them
  (`components/orders/itemGroups.ts`, `DataTable` `groups`), each group's state remembered
  there too. A unit test of the list pins `Date` (`vi.useFakeTimers({ toFake: ['Date'] })`)
  and the e2e `page.clock.setFixedTime`, so the mocks' closed order stays on its side of N.
- Customer messages (#5660): Settings › Shop › Orders' `components/settings/CustomerMessaging.tsx`
  (bind, check, test send, unbind) and the order page's `components/orders/OrderMessages.tsx`
  ("Mark sent", "Send again" through a preview). The list and "Mark sent" go through the
  backend (`api/client.ts` `orderMessages`, `markOrderMessageSent`); the binding's check and
  test send, and the preview and send, go through the agent's routes (`api/orderMessages.ts`).
  An open preview keeps one `Idempotency-Key` for all its sends, so a retry after a lost
  answer is served from the first claim. A `storefront_mail` refusal asks "Send it here too?"
  and a row skipped for it offers "Send here too", both sending with
  `also_when_storefront_mails`. Mocks `src/mocks/features/orders/messages.ts`.

- Ranked library search (#7336): `api/librarySearch.ts` `searchLibraryRanked` calls Go core's
  `GET /library/search` (area `library-search`; types by hand, as `pnpm gen:api` exports Python's
  OpenAPI only). A 404 with no reason (core does not serve the area) or a 409 `library_not_native`
  (Bambuddy's library) is `served: false`, and the caller uses `api.searchLibrary`, Python's
  name-only search. A hit's `matches` are half-open spans in code points of the field they name
  (`Array.from(text).slice(start, end)`). The mock `src/mocks/features/librarySearch.ts` ranks the
  mocked library as core does, with a port of pg_trgm's `similarity` and `word_similarity`
  (`setLibrarySearchServed`, `setLibrarySearchNative`).
- The library file picker (#7337): `components/library/LibraryFilePicker.tsx` chooses a library file
  for Import print, Open a mesh as a model, Add order item, a storefront listing's file, a flow's
  `library_file` field, Associate and a print's source file (`components/prints/PrintSourceFile.tsx`, #9603); the caller owns the dialog. A combobox on the shadcn `Command` (cmdk:
  the arrows move, Enter chooses; `/` focuses it, except inside a dialog the picker is not in) over "Suggested" (the caller's `suggested`), "Recent" (the files chosen
  in any picker, `localStorage` `RECENT_KEY`, which `vitest.setup.ts` clears; a Recent file is read again when chosen, and one
  gone or whose id names another file leaves Recent, `recentStillThere`) and "Best matches" (the
  ranked search, paged by its cursor; on `served: false` Python's name-only search, with the matches
  found on the client, and "More files match" when that search answered fewer files than it matched or the picker shows fewer than it kept). `components/library/libraryPick.ts` holds the rules: `LibraryPick` (a row
  from any source), `parseQuery` (`type:3mf`, `type:stl`, `type:sliced`, `printed`, `-printed`; the
  chips edit the same terms), `tellingFolders` and `foldPath` (the folder that tells same-name rows
  apart is bold, the rest of the middle folds into "…"). Props: `keep`, `types`, `suggested`,
  `scope` (a folder, with a chip that takes it off) and `onChoose`. "Browse all files" opens
  `BrowseLibraryDialog.tsx` (#7338): Recent, Suggested and Printed before, the Bambuddy projects and
  `LibraryTree` on the left; on the right one folder's files as cards or a list (the choice in
  `localStorage` `BROWSE_VIEW_KEY`), read `FOLDER_PAGE` at a time, or a search in the folder and its
  subfolders or everywhere, where a hit outside the folder is dimmed and says so; a type filter and
  sort; the footer names the picked file with its path. Choose goes through the picker's own choose,
  so `keep`, `types` and Recent apply. The rows are `LibraryFileRow.tsx` (`Thumb`, `RowText`). While `chosen` is set it checks the file again on each window focus (`check`,
  by default `GET /print/library/{id}`, where a 404 is gone) and shows it removed or replaced;
  Import print passes its own check (`checkImportTarget`) and holds the `gone` state.
- The settings catalogue (#6281): `api/settingsCatalogue.ts` reads Go core's `GET /print/settings-catalogue`
  (area `settings-catalogue`, types by hand) once per page, and `lib/useSettingsCatalogue.ts` hands it to
  `components/print/SlicerSettingsEditor.tsx` once a list is opened (labels, sections, wiki links, the Develop
  badge, `perPart`'s whole-print note). A 404 with no reason, or a failed read, lists every key by its key. Mocks
  `src/mocks/features/settingsCatalogue.ts` (`setSettingsCatalogueServed`).
- The plate viewer (#6277, spec `2026-11-14-web-bambu-studio-design.md` §4): `components/plate/PlateEditor.tsx`
  reads a source's plate document (`api/plateDocument.ts`, Go core's area `plate-documents`, types by hand) and
  draws `PlateViewport` (each part's mesh blob from `GET /plate-meshes/{name}`, three's `ThreeMFLoader`) beside
  `ObjectList`, with one selection (`useSelection`) and the unsaved edits (`usePendingOps`); the object actions
  (#6279: `usePlateActions.tsx` decides them from the capabilities and the selection, `ObjectActions.tsx` draws
  them in the toolbar and each row's context menu) push their ops there. The host passes
  `capabilities` (`capabilities.ts`, spec §4.1) and a `fallback`, shown on a 404 with no reason or a failed read;
  after one 404 with no reason the page asks no more for `UNSERVED_RECHECK_MS` and shows each host's fallback at once (`plateDocumentsUnserved`).
  The hosts are library file details, a print's model view (`components/prints/PrintFiles.tsx`) and the print
  page's design, as-printed and library plates (`pages/PrintDetailPage.tsx`, which passes `filaments`, the colour
  each slot printed in, over the document's own). Unit tests mock `PlateViewport` (jsdom has no WebGL); e2e
  `e2e/plate-editor.spec.ts`. Mocks
  `src/mocks/features/plateDocuments.ts` (off until `setPlateDocumentsServed`, or `"1"` under `sessionStorage`
  `PLATE_DOCUMENTS_SEED_KEY`).
- The print dialog's footer cost (#10757): `lib/useSliceCost.ts` prices the footer's estimate, each
  slot's grams at the spool the plan names (`sliceUses`; a tray chosen for itself is a slot with no
  price), through `api/useCosts.ts` `priceFilamentUses`, Go core's `POST /filament/use-costs` (area
  `filament-use-costs`, types by hand). A 404 with no reason shows no cost. `FooterStatus` shows it
  as `footer-cost` only while the estimate is of the choices on screen (not stale, no slice on its way), and the slots with no price as `footer-cost-unpriced`. Mocks
  `src/mocks/features/filamentUseCosts.ts` (`setUseCostsServed`, `setUnpricedSpools`).
- Unknown spools (#7143): `api/unknownTrays.ts` (the list, resolve and dismiss calls; a 404 on the
  list is an empty list with `served: false`, as the area may be off; `UnknownSpoolButton` then says to link from the slot's page, `UnknownSpoolAreaOff`, and the Needs-you source and callouts stay quiet), `lib/unknownSpools.ts` (`useUnknownSpools`,
  read on the realtime topic `needs-you:unknown_trays`, `lib/followedRead.ts` `useFollowedRead`; `useUnknownTrayList`;
  `useTagMadeToasts`, one toast for each new spool in `made_from_tags`; `codeFromScan`, `prefillReading`)
  and `components/filament/UnknownSpoolDialog.tsx` (pick a ranked candidate, `IdentifySpool`'s `pinned`, or
  name the spool through the rest of `IdentifySpool` with `allowArchived`, #8699: an archived spool is restored
  with `bulk-restore` before the resolve, which always sends `spool_id` (it never sends `code`, so `code_unknown` cannot come); enter the scale's reading of the whole spool, "Weight on the scale (g)", prefilled from the remain percent plus the empty weight (#8760); for a spool known to have no empty weight (`emptyWeightG === null`) it offers "Link with … g of filament" (`net_weight_g`) or the spool's page at once and sends no `reading_g`, and it makes the same offer on 422 `no_empty_weight` (the insert catalog unreadable); "Link spool";
  "Read the tag again", `ReadTagAgain.tsx`, #8758, sends the AMS slot refresh for a tray whose report gave no tag;
  "Dismiss" is only for a slot that is no longer there). The tray's
  `seen_at` goes back as listed, never as a `Date`. `needsYou.ts` has the source as the kind
  `unknown_spool`, beside the agent requests, the flow grants and the pairings. Four places open the
  dialog through `useUnknownSpoolDialog` and `UnknownSpoolButton`: the Needs-you list (`AppShell.tsx`),
  Filament → Locations (`LocationsTab.tsx`), a place's page (`LocationPage.tsx`) and the print dialog's
  verdict (`components/print/PrintVerdict.tsx`, from `PrintCheck.unknown_trays`). Mocks
  `src/mocks/features/filament/unknownTrays.ts`, which checks the body and answers each code as Go's
  resolve route does (`resolveWritesOff`, `resolvePendingOnce`; #8489). The dialog has its own text
  for each code; a 404 with no code (the area off) or a 503 `writes_not_configured` names the same
  path as the button (Filament → Locations → the place), and a 503 `resolve_pending` reads the list
  again. The print
  verdict e2e is `e2e/unknown-spool.spec.ts` (the mock tray: `unknownTrays.ts` `UNKNOWN_TRAY_SEED_KEY`).
- Devices (#7905, spec `docs/superpowers/specs/2026-11-27-devices-design.md`, plan Task 9): `api/devices.ts`
  (Go core's `/devices` routes, typed by hand because Python's spec has none; the decoders' bodies and answers are the spec's `TagReadIn`/`TagReadResult` and `api/scan.ts` `CodeScan`), `pages/DevicesPage.tsx` at `/devices`
  (nav "Devices": each paired phone online, online with the app behind (`in_front` false: core sends it no call, #8574) or offline, its methods, its idle expiry and pairing end, Revoke),
  and `components/devices/`: `AddDevice` (`POST /devices/pairings`; the code as `scadbuddy://pair?url=<encoded>`,
  a QR code and a tap link, moved onto `window.location`'s host by `onThisHost`; `USER_ONLY`, as the code is a
  credential), `DeviceCall` (starts one call, follows `device:call:<id>` with `useSubscription`, reads
  `GET /devices/calls/{id}` on each `'resync'` for the events in log order, polls while the socket is down and past the deadline,
  and gives the parent the result's `read_id`; unmounted with its call open, it cancels it, `POST /devices/calls/{id}/cancel`, #9097) and `UseMyPhone`, the Scan page's one mount: `nfc.read` or
  `code.scan` on a phone core says is `callable` (core's call rule, #8772; not `online` or `in_front`), then the read to `POST /filament/tags/reads {read_id}` or
  `POST /scan/codes {read_id}`; the pairing button when no phone is callable; nothing on a 404.
  The page reads the phones (`phoneReads.ts` `usePhones(PHONE_METHODS)`) and hands them in; a read
  takes the page's way on (`scanRouter.ts`, below) and shows as the page's other reads do
  (`CodeCard`, `NewTag`, `ScanCode.tsx` `ScannedCodeView`). Offline phones that share a name show
  once, the one seen last, with "And N older pairings" and a link to `/devices` (`awayByName`, #9825).
  The assistant composer's "Scan" (`components/assistant/TagScanPicker.tsx`, below) also calls
  `usePhones`, `DeviceCall` and `decodeDeviceRead`, with `nfc.read`. A print's "Take a photo"
  (`components/prints/TakePhoto.tsx`, #8996) calls `usePhones` and `DeviceCall` with `camera.capture`
  and uploads the read's bytes (`api/devices.ts` `photoOfRead`, `GET /devices/reads/{id}/blob`). Mocks
  `src/mocks/features/devices.ts` (`PHONE` online and in front, `OLD_PHONE` offline; a call goes only to a `callable` device and plays its events 400 ms apart
  on the mock socket, `setStepMs` in tests); e2e `e2e/devices.spec.ts`. After a reconnect `lib/realtime.ts`
  resubscribes the `device:call:<id>` topics in frames of at most `MAX_CALL_TOPICS` (8, core's `MaxCallTopics`; a frame with more is refused whole), apart from the other topics.
- The assistant panel's size and its own window (#11491): `components/assistant/PanelResizer.tsx`
  (the left edge; a drag writes `--assistant-width` on the panel and commits once at its end) and
  `popout.ts` ("Pop out", "Pop in"). The window is a page of its own at `/assistant`
  (`AssistantWindowRoot`, rendered by `main.tsx` in place of `App`), not a portal into a blank one:
  Radix reads the global `document`. It has no bridge and no router of the browser's: it reads its
  page through `window.opener.__scadbuddyAssistantHost`. So a part of the chat that needs something of the
  page takes it from `ChatPageContext` (`agent/chat/page.ts`) or the router, not from `bridge` or
  `window.location`, which in the window are its own and not the page's. What the composer holds unsent is in `ChatHandover` (`handover.ts`): new composer
  state goes there too, or a pop-out loses it. Tests: `popout.test.tsx` (the page's side),
  `AssistantWindow.test.tsx` (the window's), e2e `e2e/assistant-window.spec.ts`.
- The assistant panel's tag scans (#7905, plan `docs/superpowers/plans/2026-12-02-assistant-tag-scan-attachment.md`):
  the composer's "Scan" beside "Image" is `components/assistant/TagScanPicker.tsx`, a popover of the sources the
  page can use now: "Read with {phone name}" (a `callable` phone that lists `nfc.read`, `usePhones`, then
  `DeviceCall` and `decodeDeviceRead`), "Read with this phone" (`nfcSupport() === 'ok'`: `NfcSession`, then
  `postTap`) and "From an AMS slot" (`api.listPrinters`, then `api.printerAms` for a LAN-linked printer, its slots
  with `rfid`; `recordSlotRead`). With no phone and no Web NFC it says how to get one and offers "Pair a phone" (`AddDevice`) where core serves the devices routes; when the devices read failed (`usePhones` `failed`) it says "Could not read your phones." and offers no pairing. A slot whose tag core does not know (`tag_not_found`) says to read the tag with a phone first or add its spool.
  The popover mounts its sources only while open, so closing it (Escape included) cancels the phone's call and
  stops the NFC scan. A scan becomes a ref (`agent/chat/protocol.ts` `TagScanRef`) only from core's id: the
  decoder's `tag_read_id` or the slot read's `id`, checked by `TagScanRefSchema`. `AssistantChat` holds the
  scans (`scans`, at most `TAG_SCANS_MAX`, one per tag: a later scan with an attached read id or tag id, the
  picker's `PickedScan` `tagId`, compared case-insensitively, is dropped with "This tag is already attached.", and one past the most with "This message holds the most scans it can."), shows each as a
  `TagScanChip` (with the slot read as its `view`, else read by id), and `submit` sends them as `tagScans` with
  the images; a sent message shows its chips under `SentImages` (`FeedItemView`), and so does a queued one (`QueuedMessages`). `api/tagReads.ts` is typed by
  hand, because the read routes are Go core's. Tests `TagScanPicker.test.tsx`, `AssistantPanel.test.tsx`
  ("tag scans in the composer"); e2e `e2e/assistant-tag-scan.spec.ts`. The feature doc is
  [spools-and-filament.md](../docs/features/spools-and-filament.md) ("Tag scans in an assistant message").
- Fleet (#7994, epic #7972): `pages/FleetPage.tsx` at `/fleet` (nav "Fleet"). It reads the
  fleet server's own API, never core's tables: `api/fleet.ts` (types by hand from `tools/go/fleetchat`
  `registry.go`, `rotations.go` and `chat.go`, and core's `tools/go/core/internal/fleet/continue_target.go`), same-origin `/fleet/api/sessions` (paged by `limit` only; the route
  has no cursor) and `/fleet/api/rotations` (paged by `after`; a refresh lays the first page over the
  pages read, `components/fleet/fleetView.ts` `mergeRotations`). The LAN host routes `/fleet/api/`
  to the fleet server (eh-homelab/clusters#4657); any other host serves it only when core has
  `SCADBUDDY_CORE_FLEET_URL` set (`tools/go/core/fleet_proxy.go`), which needs every request to
  carry `X-ScadBuddy-Request: 1` (`api/fleet.ts` sends it). A non-JSON 404, a redirect or a 2xx non-JSON answer is `FleetAbsentError` (a JSON 404 is the fleet server's own and shows its `detail`; a continue's JSON 404 is core's only with the reason `unknown-machine` or `unknown-session`, else Python's, which is `FleetContinueUnservedError`: core serves no fleet area, and the dialog says this server does not send continues yet), which shows
  "The fleet is reachable on the LAN host only" with a link to the host's `internal` sibling
  (`lanFleetUrl`); a 404 on rotations alone says the server lists none yet. A 403 `not_a_person` or
  401 `signed_out` is `FleetSignInError` (#9430), which shows "Sign in to see the fleet". Machines are derived from
  the sessions' hosts; live is a host's `stale` false. It reads again on "Reload list" and every
  `FLEET_POLL_MS` while the tab is shown. Its write is "Continue" (`api/fleet.ts` `continueFleet`,
  core's `POST /api/v1/fleet/continue`, `CONTINUE_PATH`, with the target, `seen_since` and the person's `text`): on the header for all live sessions, under each
  machine with a live host and on each live session's row (none where nothing is live), through `components/fleet/ContinueDialog.tsx`, which asks,
  sends, then says how many sessions the started send tells or why not (429 `continue-too-soon` gives the time it
  can be sent again, and after a timeout says a send to the target is already going out, and whether a try that timed out had a different message; any other failure offers "Try again"). Core answers once the send is started (#9633), and
  `continueFleet` gives up after `CONTINUE_TIMEOUT_MS`. No continue shows where the fleet is absent.
  The list's rules are `components/fleet/sessionList.ts` (state from Claude Code's `status`, order, search,
  whether a terminal can open) and its row is `components/fleet/SessionRow.tsx`, which holds the
  session's actions (Terminal, Type, Continue, Refresh, Details) where each applies. `q`, `state`
  and `machine` in the address hold the filters. Each row shows the session's
  summary as text (#8613, `components/fleet/SessionSummary.tsx`), which the person edits or clears
  through core's `PUT /api/v1/fleet/sessions/{id}/summary` (`api/fleet.ts` `setSessionSummary`, on
  ScadBuddy's own origin, not the fleet server; a 404 is a session the person does not own, or
  one that no longer exists). The text is trimmed of Go's space on both sides (`api/fleet.ts`
  `trimSummary`, core's `strings.TrimSpace`). Mocks `src/mocks/features/fleet.ts`
  (`setFleetAbsent`, `setRotationsAbsent`; a continue that tells a session refuses the same target
  again within `CONTINUE_EVERY_MS`; `failNextContinue` answers a 502; `OTHERS_SESSIONS` answers the
  summary write 404).
  Each session's handle links to the session page (#9414), `pages/FleetSessionPage.tsx` at
  `/fleet/sessions/:id`: the tabs in `TABS`, in
  `components/fleet/session/`. It reads core's routes, not the fleet server's
  (`api/fleetSession.ts`, types by hand from `tools/go/core/internal/fleet/session.go`): the
  transcript's events by cursor (`useTranscript.ts`: the newest page first (#11673), older ones on
  "Show older messages", and on from the last cursor on each signal of the realtime topic
  `fleet:session:<id>`; `lib/realtime.ts`
  resubscribes the topic in capped frames of its own, apart from the `device:call:` topics), the touches (read again every `TOUCHES_RECOUNT_MS`
  while `pending_chunks` is above 0), an edited file's changes (`sessionView.ts` `lineDiff`) and
  the side files through `files/content`. Mocks `src/mocks/features/fleetSession.ts`
  (`appendFleetSessionEvents`, `setPendingChunks`). The feature doc is
  [fleet-session-page.md](../docs/features/fleet-session-page.md).
  A machine's "Shell" (#11495, `components/fleet/shell/ShellControl.tsx`, shown while
  `GET /api/v1/fleet/tmux` says `shell`) opens a recorded shell and goes to `pages/FleetShellPage.tsx`
  at `/fleet/shells/:id`: `LiveTerminal.tsx`'s `ShellTerminal` while it runs, then `CastPlayer.tsx`,
  which plays the asciicast v3 text (`cast.ts`, untrusted: output only to xterm.js, through `castDrawer.ts`; no asciinema
  player, whose WASM the CSP refuses). `ShellList` lists them on the Fleet page. `api/fleetShells.ts`,
  mocks `src/mocks/features/fleetShells.ts`. `SnippetLibrary.tsx` holds the person's saved commands
  (`api/fleetSnippets.ts`, mocks `fleetSnippets.ts`) and types a pick through `ShellTerminal`'s
  `handle`. Doc [fleet-shell.md](../docs/features/fleet-shell.md).
  tmux (#9413): `api/fleetTmux.ts` reads core's `GET /api/v1/fleet/tmux`
  with the other reads, and `components/fleet/TmuxControls.tsx` adds "New session" under a machine
  (a known folder only, no free path, picked in `DirTree.tsx`, the tree of `dirTree.ts`, which hides
  worktrees until "Show worktrees" is on; an optional first prompt, #10866) while `spawn` is on, "Type" on a live session in a tmux pane
  while `send` is on, "Open terminal" (`AdoptControl`, core's adopt) on one in no pane while both are on (`sessionList.ts`
  `adoptHosts`; it says first what it closes, unless the session is a background one), "Open a copy" (`CopyControl.tsx`, #11599)
  on one a program runs (`copyHosts`), "Restart" (`RestartControl.tsx`, #11598) on an ended session
  and on the session page's Terminal tab (all `USER_ONLY`), each command's state, and the rotation's Remote Control
  chips; `components/fleet/useFleetTmux.ts` reads the commands again every `TMUX_POLL_MS` while
  one waits for fleetd, and after an adopt or a restart until the pane shows (`isSettling`). The session page's Context tab uses the same hook and controls, plus
  "Start Remote Control" (`RemoteControlControl`, a send of `/remote-control`), only where core
  would take the send (`SessionContext.tsx` `controlsBlocked`, from the read's `send` and
  `commandable`). Mocks `src/mocks/features/fleetTmux.ts` (settings off until `setFleetTmux`;
  `ranTmuxCommand`, `paneLater`, `refuseTmux`, `putInTmux`, `notAPerson`).
  A machine's login (#11537, #11538): `components/fleet/MachineLoginControl.tsx` shows the login each
  machine uses, its lock and a choice that waits, and "Login" chooses one from a dropdown and locks the machine to
  it, or to it and the logins ticked, among which it still rotates (#11548). It
  leaves out the logins captured on other machines, and leads each with its email and plan (#11585). The rules are in `components/fleet/machineLogin.ts`. `useMachineLogins.ts` reads core's `GET
  /api/v1/fleet/machine-logins` (`api/fleetMachineLogins.ts`) with the page's reads, and every
  `LOGINS_POLL_MS` while a choice waits for fleetd; a core that does not serve it shows no control.
  Mocks `src/mocks/features/fleetMachineLogins.ts` (`ranLoginChoice`, `limitLogin`,
  `refuseMachineLogins`, `setMachineLoginsAbsent`).
  A machine's Remote Control folders (#11805): `components/fleet/RemoteFoldersControl.tsx` adds a folder,
  sets where its new sessions start and removes it, and says how each server stands (`remoteFolders.ts`).
  `useRemoteFolders.ts` reads core's `GET /api/v1/fleet/remote-folders` (`api/fleetRemoteFolders.ts`) with the
  page's reads, and every `FOLDERS_POLL_MS` for a while when fleetd is about to report. Mocks
  `src/mocks/features/fleetRemoteFolders.ts` (`listFolder`, `reportFolder`, `refuseRemoteFolders`,
  `setRemoteFoldersAbsent`).
  Ended sessions (#11414, #11662, `components/fleet/EndedRow.tsx`): the fleet server lists running
  sessions only, so the page reads core's `GET /api/v1/fleet/ended-sessions` (`api/fleetArchive.ts`)
  and lists the ended ones after the running ones, in the one list. The `state` filter takes
  `running`, a running state, `ended` or `archived` (`sessionList.ts` `ListFilter`). A search with no
  filter reads both kinds (`q`, #11597). It reads for the machine picked, again when the page reads
  the fleet and after each change, and the answer's `counts` are those of the Ended and Archived
  buttons. Until core answers for a search, a filter or a machine, the rows of the last answer that
  fit it stay (`matchingEnded`). `components/fleet/ArchiveControl.tsx` ("Archive", "Unarchive") sets
  core's archive mark there and on the session page, for a host where the session ended. Core also
  sets it itself a day after the end (#11820), which a line under the Ended filter says.
  `components/fleet/RefreshControl.tsx` ("Refresh", on the session page for each host, live or ended)
  asks the machine to send the session's missing files. `components/fleet/PushNote.tsx` says whether
  the files of an archived or refreshed session are in ScadBuddy or may be only on its machine
  (#11410, `pushState`). A 404 (an older core) leaves the running sessions alone in the list, with no
  Ended or Archived filter.
  Each row has a checkbox, and the list one for all shown (`components/fleet/SelectRow.tsx`), and
  `components/fleet/BulkBar.tsx` (#11536) refreshes, continues, types into (`USER_ONLY`) or archives the ticked rows in view.
  `components/fleet/bulk.ts` holds which rows an action reaches, by the rules of its row button, and why it skips the
  others (`planBulk`), and sends the row button's own request for each session, `BULK_AT_ONCE` at a time; there is no bulk
  route. A new row action's rule belongs in both places. The page holds the ended read (`useEndedSessions.ts`) for it. Mocks
  `src/mocks/features/fleetArchive.ts` (`endFleetSession`, `runAgain`, `answerPush`, `latePush`,
  `refuseEndedSessions`).
  The Chat (#9465, #11663, `components/fleet/chat/FleetChat.tsx`, `?view=chat`) and a session page's
  Chat tab (#11664, `chat/SessionChat.tsx`) read core's routes (`api/fleetChat.ts`), as a transcript
  does. Both show one pane (`chat/ChatPane.tsx`): `useChatFeed.ts` reads its newest page every
  `CHAT_POLL_MS` and older ones on demand, and `useStayAtEnd.ts` keeps it at the newest message unless
  the person scrolled up. Each message is drawn as text (`chatText.ts` `textParts` links
  `owner/repo#N`). `chat/seen.ts` keeps in the browser what the person saw. Mocks
  `src/mocks/features/fleetChat.ts` (`postChatMessage`, `refuseChat`); e2e `e2e/fleet.spec.ts`.
- Remote desktops (#11899): `pages/FleetDesktopsPage.tsx` (the setting, a typed host, the saved
  connections with the fleet's machines, the open desktops) and `pages/FleetDesktopPage.tsx` (one of them:
  `components/fleet/desktops/`, MJPEG in an `<img>` and an input socket). Types by hand in
  `api/fleetDesktops.ts`; mocks `mocks/features/fleetDesktops.ts`. A password goes in an open's body only.
  Doc [fleet-desktops.md](../docs/features/fleet-desktops.md).
- A native run's spools (#8683): `FilamentPicker` offers this printer's trays, then the SB
  spools in another printer, then the shelf (`lib/filaments.ts` `tileGroups`; only a
  `tray_only` row is drawn as a tray), with the filters. `PrintPicker` shows
  `ColourMatchSwitch` on a native run too. A run that waits for its spools shows them in
  `LanRunControls` (`awaiting_spools`, with the AMS side a spool must go into, `side`;
  `waiting_for_trays` while the trays cannot be read, #8842);
  `lib/awaitedSpools.ts` `useAwaitedSpools` reads `GET /filament/spools?awaited=true`, and
  `needsYou.ts` lists each as the kind `spool-wait` (source `awaited`, since
  `awaited_since`), titled with the print and the printer of the first run in `awaited_by`
  (#11778, `awaitedSpoolTitle`). A run that waits because a chosen tray lost its planned colour names no
  SB spool (#8841): the same hook reads `GET /filament/awaited-trays`, and each slot is a
  `spool-wait` item with `tray` in place of `spool` (`spoolWaitTitle`, `awaitedTrayTitle`:
  the material and colour, the AMS side and the printer), keyed by run and slot, from its own
  source `awaited-trays` (#8995): each source is known once its own read answered, so a failed
  spools read holds up no tray toast. A failed or 404 read of the trays lists none. Mocks: `mocks/features/filament/index.ts`
  `setMockAwaitedSpools`, `setMockAwaitedTrays`.
  A queued run's place (#8908): `QueuedPanel` shows the progress's `lan_run.queue_place`,
  counted at each read, and only before the first progress read the run's
  `lan_queued.place`, which `GET /print/runs/{id}` also counts at the read.
- Flow tasks that notify (#9889): `needsYou.ts` `useNotifyTasks` reads
  `GET /tasks?notify=true&state=open` on the realtime topic `tasks`, and each task is the kind
  `task` (source `tasks`, key `task:<id>`, since `created_at`); its row opens the task's run
  (`taskPath`). The bell counts it, the page toasts it and a hidden tab notifies the OS, as for
  the other kinds. A task that ends, is answered or is cancelled leaves with the next read.
  Mocks: `mocks/features/tasks.ts` `NOTIFY_TASK`, `BLOCK_TASK` (added with `addTask`) and an
  ended task in the defaults.
- Mesh checks (#10216): `lib/meshChecks.ts` `useMeshChecks` reads `GET /render-checks` on the
  realtime topic `needs-you:mesh_checks`, and each check is the kind `mesh-check` (source
  `mesh-checks`, key `mesh-check:<sha256>`). The shell owns the dialog
  (`components/print/useMeshCheckDialog.tsx`, `NeedsYou.showMeshCheck`):
  `MeshCheckDialog.tsx` feeds the stored report to `AnalyzerPanel` (`analysis`), and offers the
  output's print dialog, the model's remembered "Repair the mesh" and the notice's dismissal.
  A finding's places open on the plate's model from the panel (#10230,
  `components/print/PlaceViewDialog.tsx`, `lib/meshPlace.ts`; the report's `mesh_frame`).
  Mocks: `mocks/features/renderChecks.ts` `seedMeshCheck`, or `"1"` under `sessionStorage`
  `MESH_CHECK_SEED_KEY`; e2e `e2e/mesh-check.spec.ts`.
- Label printers (#9037): `lib/labelConditions.ts` `useLabelConditions` reads
  `GET /label-printing/conditions` (Go core; a 404 is none) on the realtime topic
  `needs-you:label_printers`, and each condition is the kind `label-printer` (source
  `label-printers`, key `label-printer:<queue>:<kind>`, with the job id for `job_waiting`). The
  row has no button. Mocks: `mocks/features/labelPrinting.ts` `seedLabelCondition` and
  `clearLabelConditions`; the list is empty by default.
- Offers after a swap (#11554): `lib/spoolOffers.ts` `useSpoolOffers` reads
  `GET /filament/spool-offers` (Go core, `api/spoolOffers.ts`; a 404 is none) on the realtime
  topic `needs-you:spool_offers`. A box offer is the kind `spool-offer` (source `spool-offers`, key
  `spool-offer:<id>`) and stands in for that spool's own `home-return` item; a slot offer goes on
  its tray's `unknown_spool` item as `offer`. `NeedsYou.answerOffer` opens `HomeReturnDialog` with
  `offer`, and `answerSpool` opens `UnknownSpoolDialog` with `offered`: each starts with the offered
  spool picked (`IdentifySpool` `pinned.picked`), says why, and lets the person name another. Send
  `answers` only when the offer's box is the spool's own home. Leaving that box empty dismisses the
  offer. An offer preselects its spool for the box; with no offer, nothing is preselected. Mocks:
  `mocks/features/filament/spoolOffers.ts` `seedBoxOffer`, `seedSlotOffer`, or `"1"` under
  `sessionStorage` `SPOOL_OFFER_SEED_KEY`; e2e `e2e/spool-offer.spec.ts`.
- Dry boxes and the home return (#7167): a dry box is a dry-storage place of capacity 1 (the
  "Dry box" switch in the place editor, `components/filament/LocationEditor.tsx`, shown only for a dry-storage kind, sets
  capacity 1; a 422 `box_has_many` shows its text). `lib/homeReturns.ts` `useHomeReturns` reads
  `GET /filament/spools?awaiting_home=true` as the unknown trays are read; `needsYou.ts` lists each
  as the kind `home-return` (source `homes`, since `home_asked_at`). The shell owns the dialog
  (`components/filament/useHomeReturnDialog.tsx`, `NeedsYou.answerHome`); the spool page's "Dry box"
  banner opens the same `HomeReturnDialog`. Each place row of the Locations tab that is not a tray
  (a dry box included) has a "Print label" link to the place label (`LocationTree.tsx`). The person always names the spool that goes in, through
  `components/filament/IdentifySpool.tsx` (#8758: one "Scan a label, barcode or tag" way,
  `identify/SpoolScanWay.tsx`, where every reader listens at once and the newest read wins: the
  phone app first, `identify/PhoneRow.tsx` "Tap on my phone" and "Scan on my phone", or "Pair a
  phone"; a typed code; the live camera where `window.BarcodeDetector` exists; "Attach a photo" on
  every device through `api/scan.ts`, which a 404 hides; and Web NFC where the browser has it.
  Pick by hand, with search and the Material, Brand and Where filters, `FilterChips`, and row details, #8699; `pinned` suggestions, `narrow`, `allowArchived` and `multiple` (tick mode; the caller owns `selected`) are opt-in props; a code that names no thing becomes a "Pick by hand" search, `lib/scanSearch.ts` `searchesSpools`, #8372): nothing is preselected, the unloaded spool included (an offer is the exception, #11554). The box's spool or
  an empty box moves with `if_occupied: 'refuse'` and `answers`. With another spool in the box, the
  dialog asks what happened to that one (#11547, `BoxSpoolQuestion.tsx`, `lib/boxSpool.ts`; only a slot that fits it, `recommendedTray`, is chosen at first):
  a slot from `useUnknownSpools` opens `UnknownSpoolDialog` with `named` (no picker), another place or "I don't know"
  moves it out first (`takeOut`), "still in the box" moves nothing in, and only "It is empty, so remove it" sends `replace` with
  `expected_occupant_id` (the box's spool it showed; a replace without it is a 422 `expected_occupant_required`). Never make
  `replace` the default again. A 409 `box_full` reads the box again, and a new occupant is asked about afresh. "Leave <box> empty" moves the unloaded spool to no place with itself in `answers`. A new act on a spool's place or archive offers its undo with `lib/undo.ts` `offerUndo`: the steps done, in order. `IdentifySpool` calls `onIdentified(null)` whenever no spool is named any more (a
  new way, an edited code, a failed lookup or read), and a tag's new spool is made through
  `scan/useSpoolFromTag.ts`, which the scan page's `NewTag` shares (required properties; a failed
  bind keeps the made spool). The archive dialog says the grams it books as
  non-print waste (`closing.non_print_waste_g`). Mocks: `mocks/features/filament/index.ts`
  `seedHomeReturn` (S-11 out of the H2C's AMS-A slot 1, home `Dry box 2` holding S-7), or `"1"` under
  `sessionStorage` `HOME_RETURN_SEED_KEY` for the dev preview.
- The spool picker's style and way (#8704): `lib/spoolPickerChoice.ts` `useSpoolPickerChoice` keeps them in
  the `spool_picker` settings row (`remember` off stores list and no way); `identify/StyleSwitch.tsx`
  switches the style, and `pages/settings/RememberedChoicesPanel.tsx` lists and forgets the row
  (`forgetSpoolPickerChoice`). The feature page: `docs/features/spools-and-filament.md`.
- The print watcher (#4699 phase 2): Settings › Printing › "Print watcher"
  (`pages/settings/sections/print-watcher.tsx`; the list fields' form values are
  comma-joined, `values.ts` `sourcesValue`, `printerIdsValue`, `registryIdsValue`), and History's
  "Unsorted imports" (`components/prints/UnsortedImports.tsx`). The inbox reads ScadBuddy
  only, so it shows on every backend before Bambuddy's lists are asked for. "Link…" opens
  `ImportPrintDialog` with `start`: that print, and the source the watcher recorded chosen
  when the sources list it and it can be used (a kept printer file is its library file;
  the printer is never read for it; a recorded source that is not listed falls back to
  the preselected one), with no way back to the archive picker. "Dismiss" calls the
  dismiss route. While a page of 50 is full, "Show more" reads the next (`before`); once
  every shown print is dismissed, the first page is read again (the functional `setPages`
  update decides it, so dismisses that answer together still read again, #6029). Mocks
  `src/mocks/features/printWatch.ts`.
  #6041, LAN-only printers (no Bambuddy link): the section's "Leave these LAN-only printers
  alone" skips them by registry id (`print_auto_import_skip_lan_printers`, the registry's
  physical printers with no `bambuddy_printer_id`). Unsorted imports lists their inbox
  records in a second list (`GET /print-imports/auto/lan`), each with its printer's and
  job's name, paged on its own (`useInbox`: the record ids are not archive ids). "Link…"
  opens `ImportPrintDialog` with `start` `{lan: row}` (#11567): the same targets as an
  archive's (a model, a new model from the kept 3MF, or a library file; `PrintTargetForm`),
  read from `GET /print-imports/auto/lan/{id}/sources`, with the file the watcher kept as the
  one source; with none kept, only the new model is refused (#11637). Its answer says the print is in Activity (`prints.ts`
  `lanPrintsActivityPath`). A model's Prints tab, History filtered to a native library file
  and that file's details say so too, when the model or the file has such a print
  (`components/prints/LanPrintsNote.tsx`).
- `frontend/src/pages/PrintersPage.tsx` and `components/printers/` — the Printers page (#8948):
  the printers as a row of links (`PrinterList`) over the selected printer's card (`/printers/<id>`): its live state (`PrinterLiveState`: job, plate, HMS errors, run controls), its camera behind a Show camera button (`cameraShown`, #10975), its nozzles and a swatch per AMS slot. The page's Advanced switch (`useAdvanced`, `PRINTERS_ADVANCED_KEY`) adds the camera's feed states, each slot's preset, the sensors fold and the hotend usage. `usePrinterAms` reads a
  printer's slots, `SlotDialog` sets a slot, `SlotActions` holds its commands and
  `presetMemory` stores a spool's own preset. `HotendUsagePanel` (below the card, folded, with Advanced or at `#hotend-usage`) is each rack hotend's use, read for each listed printer by its registry id from Go core's `GET /api/v1/printers/{id}/rack-usage` (`api/rackUsage.ts`, area `printer-rack-usage`, #10307); a printer linked to Bambuddy is read from Python's Bambuddy route when its card is read through Bambuddy and its report has no rack, or when core answers the route 404 with no reason (the area not served); core's 404 `printer_not_found` lists no rack. `RefillGroups` (#9452, under the units) is the printer's AMS auto-refill groups and whether auto-refill is on, from Go core's `GET /api/v1/printers/{id}/refill` (`api/printerRefill.ts`, area `printer-refill`, types by hand), read again each time a field of the card's AMS units that the groups follow changes (`unitsKey`, not the sensors or a slot's remain); it shows nothing while it loads, on a failed first read for the printer (a later one keeps the last answer), on a 404 with no reason (the area not served) and when no group has two slots. When the read's `supported` is true, its On/Off is a switch (`RefillSwitch`, `USER_ONLY`) that asks first, sends core's `PUT …/refill` `{enabled}` through `printerCommand` (`setPrinterRefill`), says the refusal's detail, and reads the report again after `refillReread` (mocks `mocks/features/printerRefill.ts`, `setMockRefill`, `refillSwitches`). `PrinterSensors` (#9252) has each unit's humidity,
  temperature and drying, and the folded "Sensors" panel (nozzles, bed, chamber, each unit's codes, track switch,
  fans, lights); a report value whose meaning is not verified shows as a code. Mocks:
  `mocks/features/printerAmsSlots.ts` (`setMockAms`, with `sensors`; `dryingHt`;
  `setMockPresetChoices`, `setMockSuggested`, `setMockPresetsUnavailable`). E2e:
  `e2e/printers-page.spec.ts`. The feature doc is
  [spools-and-filament.md](../docs/features/spools-and-filament.md).
- `frontend/src/pages/filament/` and `components/filament/` — the Filament section (#6262, spec
  2026-11-14 §10). `/filament` opens Spools; the tabs are Spools, Types, Presets, Tags, Suppliers, Invoices, Locations,
  Catalog, Metrics, Shopping list and Ledger (`pages/filament/tabs.ts`). Suppliers, Invoices and Shopping list link
  out to the purchasing pages under `/inventory` (their `path` in `tabs.ts`).
  Presets (#7204, Go core's area `filament-presets`): the Presets tab
  (`pages/filament/PresetsTab.tsx`) lists each preset with its source, version and mirror
  state, and filters by source and by type. A preset's page `/filament/presets/:id`
  (`PresetPage.tsx`) shows its versions, newest first, 10 at a time with "Show more", the
  diff between two versions and the document. Links come from `lib/filamentLinks.ts`. The
  mock is `mocks/features/filament/presets.ts`. Forks (#9990): the tab puts each fork under its
  base with its behind chip (`presetWrites.ts` `behindText`); a fork's page is the same
  `PresetPage.tsx`, which names the base, marks each key "own" or inherited, shows "Base changes"
  while behind and opens `PullDialog.tsx`; a base's page lists its forks. "Fork", "Re-base…" and
  "Detach" are `PresetForms.tsx` `ForkForm`, `RebaseForm` and `DetachDialog`, and "Fork for
  colours…" is `ForkForColoursDialog.tsx` (one fork per picked spool type, each under its own
  `Idempotency-Key`, then the type's binding for the preset's printer model and nozzle through
  `setTypePresets`). Process presets (#9991): the tab's "Filament | Process" switch
  (`?kind=process`) shows the process view, with no source, type or mirror column, and its "New
  from a Bambu process" opens `FromSystemDialog.tsx` (`listSystemPresets`, then
  `presetFromSystem`; the copy opens its page). A process preset's page is the same
  `PresetPage.tsx` (`isProcess`): it says "Process preset" and "Inherits <system name>" (from
  the document's `inherits`), hides the mirror state, "Send again", the type, the use counts and
  "Fork for colours", and its back link opens the process view. `RebaseForm` lists the presets
  of the preset's own kind. While the native slicer drops a process preset, its page says why
  (#10020, `useDropReason`, from `POST /print/process-values` `own_process_presets_dropped`). The
  mock's process presets are `PROCESS_PRESET`, its fork `PROCESS_FORK` and `DROPPED_PROCESS`,
  which the mock's process values list as dropped, its Bambu processes `SYSTEM_PRESETS`, and `noSystemPresets()` is an image with
  no profile tree. A filament preset's process values (#9992, `process_overrides`) are a
  section of the page's document and rows of `EditForm` of their own, edited by the dotted key
  `process_overrides.<key>` (`processValues.ts`); the mock's are `PROCESS_VALUES` and its fork
  `PROCESS_VALUES_FORK`. The feature doc is
  [spools-and-filament.md](../docs/features/spools-and-filament.md). A copy, an edit of a manual preset, a restore of one of its older versions (#9989, `RestoreDialog`, with an optional commit message that the copy and edit forms take too, `presetWrites.ts` `messageProblem`) and "Send again" (shown for a `failed` or `pending` mirror, on the tab and the page) are `PresetForms.tsx` and `presetWrites.ts`: one `Idempotency-Key` for each opened form or restore confirm (1 to 200 characters; each write but a send again needs it), sent again after a 503 `preset_write_pending` with the body first sent, the form's fields locked; clearing a whole list text sends `[]`, and only an empty item inside a non-empty list is refused in the form; a 409 `version_moved` reads the preset again; a 503 `writes_not_configured` says writes are not on yet (`writesOff()` in the mock: core has no `SCADBUDDY_TEMPORAL_ADDRESS`). The mock checks as Go's `writes.go` does: the path id, then the writes, then the key (428 with none, 422 `invalid_input` for a length outside 1 to 200), then the body, and its `isCredential` is Go's rule, U+0130 included. A 404 with no `code` means Python answered
  because core does not serve the area yet. The tab then shows "Presets are not on yet on
  this server." in place of the table, and the page shows it in place of the versions and the
  document (`PresetsTab.tsx`, `PresetPage.tsx`). "Delete…" (#10123, `PresetForms.tsx`
  `DeleteDialog`) is off while a type, a spool, an AMS slot, a fork, a remembered print choice or
  an open order item's quote uses the preset (the detail's counts, `used_by_choices` and
  `used_by_quotes` since #10158), and says which and what to do (`presetWrites.ts` `inUseText`);
  the mock's `PROCESS_PRESET` has a remembered choice and an open quote (`Seeded.uses`). Its confirm sends core's `DELETE` with the shown version and
  a key, a 409 `preset_in_use` closes it and names what uses the preset now, remembered print choices and open order items' quotes included (`deleteFailure`), and
  a delete that landed replaces the page with what it did to the Bambuddy copy (`deletedCopyText`).
  Codes and labels (#6955): `/x/:code` (`pages/CodePage.tsx`) asks `GET /api/v1/codes/{code}` and opens
  the spool, place or item kind (`codeTarget`, `inventoryPaths.kind`), or, when a flow's inputs take the thing, shows `CodeCard` with those flows (#9833), and sends a 404 text with no code shape to `lib/scanSearch.ts` `scanSearchPath` (#8372); `filament/locations/:id` (`pages/filament/LocationPage.tsx`) is a place's page, with its files and links (entity `location:<id>`, #6950). Its "Edit details" (#9827) opens the place editor in place, the item and unit pages' edit-in-place shape. The Locations tab's add and edit form is the same editor (#9830): `components/filament/LocationEditor.tsx`, with its rules in `components/filament/locationRules.ts` (tests `locationRules.test.ts`). It sends `PATCH /filament/locations/{id}` with the changed fields only (`patchOf`; a stored blank label or note counts as none, any other is compared as stored, so a save strips its spaces, #9839), and an untouched form sends nothing. A field the person has not changed follows the reloaded place (`rebaseOf`, #9845); one they changed that the reloaded place also changed is named before the save writes over it (`conflictsOf`, #9843). It shows the API's refusal detail in the form (a name taken, a loop, `box_has_many`). What it edits follows `roleOf` and `editsOf`: a new place and a person's place every field, a printer's own place its parent ("Inside") and note, an AMS unit its name and note, and a tray nothing. "Inside" is `pages/inventory/PlaceSelect.tsx` over `parentChoices`: no place under the place itself, no archived place and no printer's place. `LocationTree` reads its rows' roles with the same `roleOf`. A person's place also has Archive and Restore. The
  Locations tab's name opens that page, its count badge opens the spools filter, and "Print printer
  labels" opens the labels page with `?printers=`. The Locations tab's filters (#9828,
  `components/filament/locationsQuery.ts`, in the URL as `q`, `kind`, `inside`, `printer` and `status`; `archived=true` reads as `all`)
  are a `ScanQueryBox` (free text over the name, the label and the whole code; `kind:`, `inside:` at any depth, `is:printer`, `not:printer`)
  and the Spools tab's Status group, over the loaded tree; a parent the filters hide stays greyed for its matches' path
  (`LocationTree` `PathOnly`). Each shown place has a checkbox, "Select all shown" picks only the shown ones, and a filter
  change keeps the selection; `PlaceLabelsBar` counts it and links "Print labels" to `filamentLinks.locationLabels` in the
  tree's order, the first `MAX_LABELS` past the limit (`labelIds`). The selection is kept in `sessionStorage`, ids only
  (`placeSelection.ts`, read and written in try/catch), and following the link drops the linked ids from it, so Back shows
  the rest still picked; a Ctrl, Meta, Shift, Alt or non-primary click leaves the selection as it is. Once every
  place has loaded (`Loaded.complete`), a kept id no loaded place holds leaves the selection. The tab's links to the labels page pass its `location.search` as the history state `back`, which
  `LabelsPage` `locationsBack` returns to. Tests `LocationsTab.labels.test.tsx`. The labels page also takes `?locations=<id>,<id>`
  (`CodeLabel`; a place that cannot be read is named and the rest are drawn; `?types=`, `?items=`, `?kinds=` and `?units=` draw spool type, item, kind and unit labels the same way, #7169, #8419; a spool's unit is named as unread, since its spool has the label;
  `labelSheet.ts` `httpsOrigin`, `labelBase` and `locationPayload`: the QR of every code label is
  `<base>/x/<code>`, and a payload over 84 bytes is refused with an alert). The printer mode and the
  code-label mode each draw at most `MAX_LABELS` (100) labels, as spool labels do, and none past it
  (#7081); the code-label mode counts `?locations=`, `?types=`, `?items=`, `?kinds=` and `?units=` together.
  The spool and type pages' section "Files, links and properties" (on the spool page, anchor `#files-and-links`) holds
  `components/entities/PropertiesPanel.tsx` (#7026), which lists only the keys the form above it does not show: the spool and type pages and a catalog row's edit form pass `hideKeys={definedKeys(schema)}` (#8227), and the item page passes it while it edits; `lib/filamentSearch.ts` `propertyTexts` makes
  search match property values.
  History and metrics (#6269, plan `docs/superpowers/plans/2026-11-18-filament-history-metrics.md`):
  the spool page's timeline (`SpoolTimeline`, `eventText.ts`), grams-left chart (`GramsChart` over
  `charts/LineChart`) and metrics panel (`SpoolMetricsPanel`); the Metrics tab (`pages/filament/MetricsTab.tsx`:
  range, bucket and group in the address through `metricsQuery.ts`, behind "Remember my view"; its "By material number" table, `MaterialNumberTable`, #7152; prices and spend are on the purchasing metrics page); the type page's cost calculator (`CostCalculator`, #7152: the sum is `GET /filament/cost-per-kg`'s, and "Use as default cost" only fills the cost field); the
  forecast view of the Spools tab (`SpoolForecast`, `TypeForecastTable`) and the "Consumed" tile. The
  charts are plain SVG in `components/filament/charts/` (`ColumnChart`, `LineChart`, `BarList`, `useWidth`).
  A value's colour follows the value, ranked over 365 days (`MetricsTab` `ranked`); until that request
  returns the chart uses the range's own rank. The forecast table's "Reorder now" badge moves under the type
  name by a container query (`@max-[44rem]`), exactly when the table scrolls sideways. The mocks are
  `mocks/features/filament/metrics.ts`; the burn depends on today, so tests and `e2e/filament-metrics.spec.ts`
  fix the clock at 2026-11-18T12:00Z.
  Purchasing (#6266, for every item since #9006 K3): `api/purchasing.ts`, the exact decimal strings of `lib/decimal.ts`
  (money never goes through `Number`), and the mocks `src/mocks/features/purchasing.ts` (offers and prices
  live in `mocks/features/inventory.ts`, which mirrors the spool types as filament items). The pages are
  `pages/inventory/purchasing/` (`PurchasingPage`, with the tabs Invoices, Suppliers, Shopping list and
  Metrics; `PurchasingMetrics` at `/inventory/metrics/purchasing`), the parts `components/inventory/purchasing/`,
  and the paths `lib/inventoryLinks.ts` `inventoryPaths`. The old `/filament/{invoices,suppliers}[/:id]` and
  `/filament/shopping-list` redirect and keep the id, query and hash (`moved.tsx`).
  `TypePage` and the item page show an item's supplier prices (`PricePanel`, `itemId`);
  "Use as default cost" shows only on `TypePage` and only fills the cost field as an unsaved edit, and the Types tab's
  "Newest price" column reads the suppliers' price sheets. A lot or a unit an invoice line made shows
  "Bought on" (`BoughtOn`). The Invoices tab (`InvoicesTab`,
  `components/inventory/purchasing/invoicesQuery.ts`: status and supplier in the address, "Remember my
  view", the last supplier) starts a draft from a dropped, chosen or pasted file
  (`InvoiceUpload`; the file goes through `api/purchasing.ts` `storeInvoiceFile`, a presigned PUT
  to the store and core's commit, #9283: the draft opens only once its file is stored, and "Try
  again" sends the same create key and the same upload; `docs/features/inventory.md` "The
  invoice's file"), and `/inventory/invoices/:id` (`InvoicePage`) is the file beside the typed
  receipt (`InvoiceFile`: a PDF in a same-origin `<iframe>`, never an `<object>`, which the page
  CSP's `object-src 'none'` blocks, and inside Bambuddy's sandboxed frame (`isEmbedded()`) a "Use Open
  or Download" line instead, since Chromium shows no PDF viewer there; a photo in `InvoicePhoto`, zoomed 1x to 8x by the wheel, the
  buttons, a double-click or a pinch, and panned by a drag, #6889): the header saves on blur, the lines through `putInvoiceLines` as they are left
  (debounced, `invoiceLines.ts` checks them first). A line names an item of any kind (`ItemPicker`, or
  "New item"), its offer, packs and pack size (billed units), and the units received, with the free or
  short gap. Confirm waits for an item, named or proposed, on every line but an expense or a personal one, the shop's currency and `reconciles`.
  A confirmed invoice keeps only its note, its file, each line's links and an expense or personal line's kind ("Mark as personal" / "Mark as business expense", #9290); "Amend" (`AmendDialog`)
  changes its amounts and adds lines. A draft with no file says its file is still to upload
  and offers it (`InvoiceFile` `draft`). A unit test whose file goes to the multipart route
  (a GIF, or core's route not served) answers the `/file` part itself (jsdom's `FormData` does
  not reach msw; `InvoiceUpload.test.tsx`); the presigned path goes through the mock's
  `INVOICE_FILE_BUCKET`. The Shopping list tab (`ShoppingListTab`) adds any item or a
  typed text, in packs, marks an item an empty spool added "Auto" with its note linked to that spool (#6868; the switch
  is Settings › Filament's `filament_shopping_auto_add_empty`), marks it purchased (it sorts below the pending ones) or removes it, and confirms "Clear
  purchased" and "Clear all"; the last quantity is remembered (`QUANTITY_KEY`). The Types tab's row
  and `TypePage` add a type to it as one pending spool (one click at a time: the button is off
  while its request is out). `useMoney.format` shows the bare decimal, with no symbol, while the
  shop's currency is unread or failed to read. `InvoicePage` refetches only when no save is in
  flight (it waits and refetches after it), keys the server figures by line id, dims them while
  an edit is unsaved, holds Confirm while a header change is in flight, and on a phone folds the
  file viewer so the form leads. `AddProductSheet`, `message` and `today` are shared in
  `components/inventory/purchasing/` (`priceFormat.ts`).
  `/filament/spools/:id` (`SpoolPage`: sections, a "Go to section" select below
  1024 px, `OverrideField` with "Reset to type", `RgbaColourField` with Opaque, Translucent and
  Clear presets, `TagPanel` with "Tag is on spool #N — Move it here", which sends `override: false`, a "Read or write with a phone"
  link to the scan page (#7273), the "Override" mark of an open override binding, the weight-lock line (from `weight_locked`), and
  the override checkbox, on with a tray UUID and any kind but `ntag*` (ticking it sets the kind to `bambu_mifare`; the bind sends the flag only with that kind), and the Override mark, which is read again after every bind, #6264) and `/filament/types/:id`
  (`TypePage`; its Drying section, the temperature and hours a spool's drying form starts
  from unless the spool overrides them in Storage, the spool page saying where they came from
  and that a profile's are the AMS HT's (#6720, R-6714-18); its K table says who set each saved
  row, and nothing on a row edited since, `KValueTable` `saved`, R-6714-19, R-6714-22; its "3DFP id" and "Fetch from 3DFP", `components/filament/ProfileFetchPanel.tsx`, #6625: the fetch uses the saved id, reads the run again every 10 s while it is `running`, lists the printer models and nozzles with no preset yet (`gaps`) when no run is going, and the page shows the presets it set unless they hold unsaved edits; the nozzles are Settings › Filament's `profile_fetch_nozzles`). `/filament/labels` (`LabelsPage`, `Label`, `labelSheet.ts`, #6264) prints labels from a copy in `#label-print-root`: a QR code of `spoolPayload` (#8550): `<base>/x/S-<n>` when a label base is set and the address fits in 84 bytes, else `scadbuddy:spool:<id>` (`labelPayload`), with a quiet zone of 4 modules or more (`QUIET_MM`); the layout (`roll` or `sheet`) is kept in `localStorage` under `scadbuddy.labels.layout`. The size is the label template (#7157: `GET /filament/label-templates`, 50 x 25 mm by default, a custom size, or an Avery sheet printed on its own grid, `[data-sheet-page]`), saved in the stored setting `filament_label_template`. Saved sheet grids (#7216, R-7216-11 to R-7216-13) are a "Saved sheets" group of the template picker (picker value `saved:<id>`; the choice `{template: 'saved', sheet_id}`, which `cleanChoice` keeps whole). "New sheet…" opens `components/filament/LabelSheetEditor.tsx` (it sends numbers, and shows the API's 409 and 422 text as the only check); a chosen sheet has "Edit sheet…" and "Delete" (after a confirm; a deleted choice goes back to the 50 x 25 mm roll). A saved sheet becomes the choice through the same saver, and the page reads `GET /label-templates` again after each save or delete, when its tab is shown again, and before Print, which waits for the newest read (also one a save, a delete or the shown tab starts meanwhile) and draws on its grid, but waits at most 5 s (`labelSheet.ts` `printTiming`; a failed or unanswered read prints with what the page has; R-7216-21, R-7216-22, so a sheet the agent edits meanwhile prints as edited); only the newest read's answer lands, and a delete goes back to the roll only while the choice still names the deleted sheet. `sizeOf` draws a saved sheet on its grid; a stored choice whose sheet the list lacks draws at the default with a note, and "Download" still sends it (409 `label_sheet_gone`). The mocks keep the sheets in `mocks/features/filament/index.ts` `savedSheets` with the route's refusals. The file's format, PDF or PNG, and a PNG's dpi (203, 300 or 600) are `components/filament/LabelOutputPicker.tsx`, saved in the stored setting `filament_label_output`. The same setting holds the spool label's fields (#7216, R-7216-9), chosen in `components/filament/LabelFieldsPicker.tsx` (a checkbox per field; the last checked box is off); code labels show a note instead, since they print their code and name. `labelSheet.ts` `spoolLines` makes the backend's line texts and sizes, and `fitLines` leaves off lines from the bottom by line heights only, as `label_pdf.py` `fit_lines` does (R-7216-10, the same constants; `test-fixtures/filament/label-fit-vectors.json` holds them and fit cases, which `labelFitVectors.test.ts` and the backend's `test_label_fit_vectors.py` both run, R-7216-19), so `Label` (`fields`) keeps the PDF's lines; with no `qr` the text column takes the QR box's width. One saver writes the whole value (R-7216-17): a pick changes only its part (the format, the dpi or one field's box: a tick is "this field on" or "this field off", `labelSheet.ts` `tickField`, R-7216-18), keeps the other parts as read or picked, and saves no part the page has not read; a pick before `GET /settings` answers waits for it and is saved once (each tick applied in turn to the stored fields; a tick that would leave no field is not applied), and after a failed read no pick is saved. The note's first line strips Python's whitespace set (`noteLine`), not JavaScript's `trim()`. "Download" sends the fields shown. Both settings save through `lib/useSettingSaver.ts` (R-7157-9, R-7216-16: one `PUT /settings` at a time, a newer value replaces one that waits, only the newest save's failure sets `failed`, and `savedBeforeRead` keeps a pick over a stored value read after it). "Download" (its `title` names the format) saves `api/filament.ts` `labelsFile` (`POST /filament/labels`: a PDF, one PNG, or a ZIP of PNGs) through `downloadBlob`, named by `fileName` from the answer's type, and is off, with a note beside it, for code labels while Settings gives no label address (no label address and no https public URL: the route refuses them `no_label_base`) (mocks: `mocks/features/filament/index.ts` `LABEL_TEMPLATES`; the mock `POST /labels` answers one byte of `image/png` for one PNG page and `application/zip` for more pages, counted as `label_pdf.py` `page_count` does). The Spools tab imports a CSV (`SpoolImport`: a dry run, Import is off while any
  line is an error). Search (#6894): the Spools and Types tabs filter their loaded lists by
  `q=` (`ScanQueryBox`, the shared query box with the tab's keys, #9487; "/" focuses it) with `lib/filamentSearch.ts` (every token must
  match a field; `#87` is spool 87 only; a hex with or without `#`; SKUs from the suppliers'
  products, trays from `/filament/inventory`, each spool's open tag's UID and tray UUID from 4 hex digits
  (#7151, `tagsBySpool`), and each spool's and type's property values (#7026; a spool also by its type's, and a `key:value` token equals one key's whole value, GTIN-14 for digits, #8372; with `from=scan` the Spools tab shows no rows until the list and both property reads settle, then opens a single match),
  read by `readKindPropertyTexts` on every load of the tab's list; a failed reload keeps the values it had); when any search matches spools that the list filters hide, the tab names those filters ("Spools match, but these filters hide them: …") and offers a "Clear filters" button (#8411), and every Filament tab has the quick find
  (`FilamentQuickFind`, Ctrl+K or ⌘K: spools and types in groups, Enter opens one), which shares the
  colour picker's remembered filters (`lib/filamentPickerFilters.ts`). Sort by colour (#11628): `lib/colourOrder.ts` is the grids' one colour order and the colour families, worked out from the hex, and `lib/colourSort.ts` and `components/filament/ColourSortHeader.tsx` are its header and its remembered switch (`docs/features/spools-and-filament.md` "Sort and group by colour"). The agent's
  `filament_spool_list` and `filament_type_list` `q` run a copy (`agent/src/tools/filamentSearch.ts`), which matches property values too; both tests run `test-fixtures/filament/search-vectors.json`. The price book is edited on Filament → Types, not in Settings; the ledger
  tab asks `GET /filament/events` with `since` and `until`. Settings › Filament keeps the
  configuration a spool falls back on (`pages/settings/sections/filament.tsx`, section `filament`,
  where the old anchors `#native-spools` and `#inventory` land), the drying defaults among it
  (`filament_drying_temp_c` and `filament_drying_hours`: empty offers none, and the spool page then
  says "the default in Settings"). What moves to and from Bambuddy is in the Bambuddy group:
  Settings › Bambuddy › Filament sync (`sections/bambuddy-sync.tsx`, section `bambuddy-sync`, saved
  with "Save Filament sync") and Settings › Bambuddy › Imports (`sections/bambuddy-imports.tsx`,
  the one-time spools and presets imports, which save no setting). The Catalog tab's Colours (#6907) adds
  `ColourSources` ("Sync from filamentcolors", "Add Bambu Lab colours", each run's progress read
  while it runs) and a server search (`q`, at most `SHOWN_MAX` rows drawn, no re-order); mocks in
  `mocks/features/filament/index.ts` (`MOCK_SYNC_COLOURS`). The type and spool pages'
  `RgbaColourField` has "From the catalog" (`CatalogColourPick`, #6912, R-6912-1 to 5): the
  same server search, and a pick sets the whole `#RRGGBBAA` and the extra colours. #6265 (plan
  `docs/superpowers/plans/2026-11-18-filament-bb-sync.md` Decisions 3, 16, 19): Filament sync
  has one `ChoiceSelect` row per data type (spools and types, weights, tags,
  suppliers and prices, locations, presets and K values; `SYNC_ROWS`, `SYNC_KINDS` in
  `pages/settings/values.ts`) with Off, ScadBuddy → Bambuddy, Bambuddy → ScadBuddy or Both
  ways (newer change wins), saved as `filament_sync`, beside "Pull from Bambuddy every"
  (`spool_overlay_refresh_seconds`); the sync status
  (`getSyncStatus`, `GET /filament/sync/status`: the last pass, why none runs, and each
  item whose last write failed or was held back, with `syncErrorText`); and "Sync now"
  (`runSync`, `POST /filament/sync/run`), after which the status is read again until a
  pass has started at or after the run's `requested_at` (R-T11-2, #6836). Under the status,
  "Recent passes" (#6905, `SyncPassesRow`, `listSyncPasses`, `GET /filament/sync/passes`) lists
  the passes newest first, 10 a page with "Show older passes", read again when the status's last
  pass moves, and "Keep sync history for (days)" is the stored `filament_sync_pass_ttl_days`
  (empty is 30). While the status says
  `instance_changed` it offers "Reset Bambuddy links" (#6773, `ResetLinks`: a dry run's
  counts in a confirm dialog, then `resetSyncLinks` with the dry run's `instance`; the mock's
  `linkOtherBambuddy` sets that state; with the dry run's `same_bambuddy` the dialog is "Keep the
  Bambuddy links?" and the reset sends `expect_kept` and deletes nothing, #6845,
  `linkOtherBambuddy(id, { same: true })`; a 409 `proof_changed` reads the dry run again and
  says why, `loseSameBambuddy`; a dry run with `changed_since_pull` says every linked spool (or, with no spool linked, every linked filament preset) ScadBuddy could compare (a time on both sides) changed in Bambuddy since ScadBuddy last saw it, and offers the delete, `linkOtherBambuddy(id, { changed: true })`; a dry run that cannot read Bambuddy notes it and offers the
  delete, `linkOtherBambuddy(id, { unreadable: true })`). It also has the "RFID override mode" switch with "Apply now", #6264, and above it the stored switch `filament_auto_add_unknown_rfid` (#7156; the mode's status line says when that setting holds Bambuddy's auto-add off, and both statuses are read again after "Save Filament sync"), and the preset mirror
  `filament_preset_mirror`;
  the mocks for the sync routes are `src/mocks/features/filament/sync.ts` (its spool import answers
  503 `import_unfinished` after `leaveImportUnfinished`, or with any value under `sessionStorage`
  `IMPORT_UNFINISHED_SEED_KEY` for the dev preview, #6261), the e2e is
  `e2e/filament-sync.spec.ts`. Colour is `#RRGGBBAA` (`lib/rgba.ts`). Mocks:
  `src/mocks/features/filament/` (`seed.ts` has 12 spools that cover the cases; `rfid.ts` owns
  `/filament/rfid/*`; `tags.ts` owns the phone page's routes, `/filament/tags/reads` (a code in
  the records resolves through `index.ts` `resolveCodeText`, which `GET /codes/{code}` shares; a
  read with `mifare_blocks` gets core's 422 `mifare_invalid` and `mifare_unreadable`, `mifareRefusal`,
  #8271), core's `GET /filament/tags/{id}/dump` (the seed's Bambu tag has one, `BLACK_DUMP_KEY`),
  core's read history `GET /filament/tag-reads/{id}` (each read `POST /tags/reads` makes, and the
  seed's `SEED_READ`) and the AMS slot read `POST /filament/tags/reads/slot` (a printer with no LAN
  link has sent no report; `setMockSlotTray`), the backups,
  `tag-records`, `tag-written` and the restore, and the agents' `/filament/nfc-jobs`, with
  `seedNfcJob`; its test `tags.test.ts` holds it to the real routes' order and answers).
  `/scan` (`pages/filament/ScanPage.tsx`, #7273, spec
  `docs/superpowers/specs/2026-11-23-web-nfc-tags-design.md`; the hand-held Scan mode, plan
  `docs/superpowers/plans/2026-11-25-scan-mode.md`) is the phone page, with its own nav entry
  "Scan" (`AppShell.tsx` `NAV`; `filamentLinks.scan`; the old `/filament/scan` redirects): Web NFC
  (`lib/webNfc.ts`, `NfcSession`; Chrome on Android, top level only), one tap's read posted to
  `POST /tags/reads`, which opens what the tag names: the spool that holds it (`KnownTag`), the
  thing a typed code or `scadbuddy:spool:<id>` text in its records names (`next` `open_code`,
  `resolved` in the `/codes/{code}` shape; `components/filament/scan/CodeCard.tsx`, with
  `lib/resolvedCode.ts` for the label "Place L-4" / "Spool S-142" / "Type T-4" / "Item I-7" / "Kind K-3" / "Unit U-2" and the target page; a kind opens `inventoryPaths.kind`, a unit `inventoryPaths.unit`), or the
  New tag card. Every reader on the page (Web NFC, `ScanCode`'s camera or photo, `UseMyPhone`)
  hands its read to one router (#9825, `components/filament/scan/scanRouter.ts`
  `useScanRouterState`, over `lib/scanOutcome.ts` `hitOfTagRead`, `hitOfCodeScan` and
  `scanRoute`): a task that waits for the spool or place opens `/x/<code>` (#8550), else
  `/x/<code>` opens with the switch on (#9833: `CodePage` offers the thing's flows or opens the
  thing), else the read shows on the page, where `CodeCard` offers the flows whose inputs take
  the thing (`components/flows/FlowsForScan.tsx`); only the newest read of any reader navigates. The switch "Open what I scan at once" (the page's, for every reader;
  localStorage `scadbuddy.scan.openAtOnce`, `"1"` when on, read in try/catch) also starts the
  Web NFC scan by itself when the page opens, falling back to the Scan button with the reason
  when the browser refuses. `ScanPage.tsx` `primaryWay` puts one way first (the app's own
  reader, else a callable phone, else Web NFC, else the camera); the others are under "Other
  ways to scan". `UseMyPhone` and `ScanCode` each keep one place in the tree, and CSS `order`
  moves them (`data-place`), so a change of the primary way keeps a read and an open call
  (#9836). A phone's tag read with no UID offers no bind (`phoneReads.ts` `phoneTagUid`,
  `NO_TAG_UID`, which `SpoolScanButton` uses too). The Web NFC set-up (Chrome on Android, Turn NFC on) is under "Help". A spool's "Write tag", a backup's restore and "Clear tag" (#8362,
  `tagWrite.ts` `clearTag`: backup `clear`, one empty record, read back, then the unbind with
  `reason=cleared`; never a Bambu tag, only the tag on screen) go through
  `lib/tagWrite.ts` `writeWithBackup` (backup, write, read back; in the ScadBuddy app a record
  larger than the reading's `tag.max_ndef_bytes` stops before the write), and an agent's NFC job shows
  in `NfcJobBanner` (`components/filament/scan/`); tests stub Web NFC with `src/test/ndefStub.ts`.
  The write guard (#8068, `lib/tagGuard.ts`): a `spool_write`, `place_write` or `agent_write` over a
  tag that holds data (not blank, not the records to write) reads it with `tap: false` (not when it holds an OpenPrintTag record) and asks
  through `confirmOverwrite` (`WriteFlow`'s `RunHooks`, and `NfcJobBanner`, both with
  `scan/OverwriteQuestion.tsx`); with no `confirmOverwrite` it refuses. After a yes it writes only
  when the same tag answers again with the same records (steps `checking_tag`, `tap_to_write`).
  `NfcJobBanner`'s `asking` phase is outside `WRITE_BEGUN`, and it hides the job's records while it
  asks. `target` is the spool or place written, whose own record needs no question. A restore and
  a clear are not guarded. A tag that reads as blank (#9566, `tagGuard.ts` `blankCheck`) is asked
  about as `raw_data` when the ScadBuddy app found other data in its raw memory
  (`TagInfo.raw_memory` `data`); the question then says the backup does not keep it
  (`backupKeeps`). When the reader did not read the raw memory (Web NFC never can),
  `writeWithBackup` calls `onUnchecked` and writes: `WriteFlow` and `NfcJobBanner` show
  `UncheckedNote` ("Not checked for other data", in `scan/OverwriteQuestion.tsx`) beside the run
  and its outcome.
  A read posts the app's chip, `max_ndef_bytes` and `writable` (`webNfc.ts` `chipFields`, #8366), and
  the Tags tab's Chip column shows the tag's last known ones; with none, "Read chip" queues an NFC `read`
  job (`POST /nfc-jobs`, as the agent's `nfc_probe` does), reads it every `PROBE_POLL_MS` and cancels it on
  Stop or when the tab goes. A Bambu tag shows "MIFARE Classic" and offers no read.
  "Scan code" (#8155, `components/filament/scan/ScanCode.tsx`) shows the rear camera's live
  preview, or a chosen photo where the browser gives no camera (inside Bambuddy's frame too).
  An unresolved code that `searchesSpools` allows gets a "Search spools for" link (#8372); any
  other unresolved code says nothing has it and links "make the spool by hand" (#9825).
  `ScanCameraProvider` wraps the page; `useScanCamera()` (`scanCamera.ts`) gives any read the
  camera: `capture(source)` takes a still of the preview as a JPEG (canvas `toBlob`), stores it
  (`api/scan.ts` `storeScanImage`: `POST /scan/uploads`, a presigned PUT of the bytes to the blob store, then `POST /scan/uploads/{id}/commit`, #8162; the mock store is `mocks/features/scan.ts` `SCAN_BUCKET`) and decodes it on the server (`POST /scan/codes`
  with the key, the source and a GPS fix that waits at most 3 s), and answers `{key, mediaType,
  scan}`; a caller that already asked for a fix passes it (`capture(source, place)`). While the
  camera is on, a tag read sends its photo and one fix with it, and with the camera off neither
  (`scanOfRead`, #8271; the mock route refuses them as core does, `tags.ts` `scanRefusal`). These
  routes are core's (Go), so `api/scan.ts` writes their shapes by hand, as `api/tagReads.ts` does
  for one tag read and an AMS slot's read (#7905, `isAmsReport`); mocks
  `src/mocks/features/scan.ts` (`queueScanCodes`: the mock reads no image). e2e: `e2e/filament.spec.ts`, `e2e/filament-rfid.spec.ts`,
  `e2e/filament-sensors.spec.ts` (a place's sensor, its limit and history, #6268) and
  `e2e/purchasing.spec.ts` (a supplier, a price and an invoice confirmed into spools, and into a
  hardware lot; the old invoice path's redirect; a total that cannot be confirmed), plus `hot-path.spec.ts` (SB spool numbers in the trays, no Bambuddy
  call), `settings.spec.ts` and `page-titles.spec.ts`. Sensors and weights (#6268):
  `LocationSensors` and `SensorChart` on the Locations tab (#6646: the "Notify me through Bambuddy" box in the add and edit forms, and the newest `last_notification` under the sensor: sent, waiting (within about a minute while a Bambuddy URL is set, else "once Bambuddy is connected in Settings"; no promise before settings load), or not sent ("may not have been sent" for `interrupted`) with `NOTIFY_FAILURE`'s reason for each `error` code; the seed's shelf sent one, the dry box's failed `scope`), `NeedsDrying` and `outsideDry.ts`,
  and the Spools tab button "Sync weights from AMS". Type proposals (#6701): `TypeProposals` ("Create types") shows on the Needs-type filter, over
  `GET /filament/type-proposals` and its confirm; the mocks group the seed's untyped spools (#6 is one
  group, #7 lacks a label weight).
- A flow run's questions (#7364): `components/flows/PendingCard.tsx` draws `TaskCard` for an
  entry with a `task` (a `prompt`, or a `wait_for_human` since #8062) and the text answer for a
  `wait_for_human` from before #8062, on the run's
  page and the order's (`OrderFlowRuns`). The card's key is the run's execution and the task's
  id, so a Reset gives a new form. `TaskCard` reads the task again on `task:<id>`
  (`lib/flows.ts` `taskTopic`) and shows the newer of its read and the page's. Both answer
  forms are `USER_ONLY`. A question the flow asked of people only says so (`pendingParts.tsx`
  `PeopleOnly`); the run's steps and the task card name an assistant that answered and link its
  session (`AnsweredBy`, `lib/flows.ts` `answererLabel`), and say when the run's grant let it
  answer. Settings, Assistant, "Flows' questions" (`pages/settings/sections/flow-answerers.tsx`)
  is `flow_answerers` (#7471); it and a run grant's `answers` in `GrantEditor` share
  `components/flows/AnswerersPicker.tsx`.
  `SchemaForm` draws a form from a schema, for an answer (`answer`) and
  for Start run; `inputsForm.tsx` `useInputs` holds the fields, `lib/flowInputs.ts` the parse:
  an answer leaves out a blank field, Start run sends a cleared text. Mocks:
  `src/mocks/features/tasks.ts` (the task of `run-prompt`, and a scan task at the Workshop).
  e2e `e2e/workflows.spec.ts`.
  Task screens (#8062): `components/flows/TaskPanel.tsx` is a task's context and answer form,
  shared by `TaskCard`, the station and the code page. `ContextBlocks.tsx` draws the checked
  context blocks; a `print_labels` block is `PrintLabelsBlock.tsx` (#10360), which prints on the
  saved label queue through `api/labelPrinting.ts` `sendLabels`, the Labels page's own send; a
  `write_tag` block is `WriteTagBlock.tsx` (#10365), which writes the place's tag with
  `filament/WritePlaceTag.tsx`, or links to the place's page with `?write=tag` where the browser
  has no Web NFC. `components/flows/widgets/` holds the controls of `x-sb-widget`
  (`ScanField`, `UploadField`, `LibraryField`, `Stepper`, `Segmented`; `ScanButton`, the camera
  and NFC reader of a scan field, an entity field of a spool or place, and the station's box, #8550);
  `lib/flowInputs.ts` reads `widget`, `expects` and `kind`, `lib/scanRead.ts` parses a read and
  checks it on the device (vectors `test-fixtures/flows/scan-read-vectors.json`, which the backend's
  `tests/tasks/test_scan_read_vectors.py` runs too), and `lib/scanMisfit.ts` says why a code does
  not fit. Tests fake the camera with `src/test/cameraStub.ts`. A scan that matches (and an
  uploaded photo) sends the answer by itself once every required field is filled, unless the
  field has `x-sb-autosubmit` false (#8787, `lib/scanAutoSend.ts`: `useInputs` sets `auto`, and
  `SchemaForm` submits with the note "Sent S-36"). A scan with no match in a field that takes
  spools opens `IdentifySpool`'s exported `HandWay` under the field, with the read in its search.
  A photo or file field with `attach_to` (#9003, `flowInputs.ts` `attachTo` and `role`) uploads to
  that entity and offers its image attachments to pick (`UploadField`); one that attaches to a scan
  or entity field (`inputsForm.tsx` `attachSource`) looks the field's code up (`GET /codes/{code}`)
  and stays off, saying "Scan … first", until it names a row the field takes; another code empties
  the answer. A picked photo, like an upload, may send the answer by itself.
  `pages/StationPage.tsx` is `/station` and `/station/:place` (a location's id; it lists the
  tasks whose place is that location's code, `L-7`), and `pages/CodePage.tsx` offers
  the task that waits for a scanned code before it opens the place or spool. With no task, it
  shows `CodeCard` with the flows whose inputs take the thing, and opens the thing when there is
  none (#9833). The card shows while the flows are read; a task, a 404 and an archived thing do
  not wait for that read (#9846).
  A scan's flows (#9833, `docs/features/flows.md` "A scan offers flows"): `lib/flowsForSubject.ts`
  `flowsForSubject` is the rule (an input with `x-sb-widget` `scan` whose `expects` the thing
  fits, `scanMisfit.ts` `misfit`, or `entity` of its kind; the first such input of each flow) and
  `readStartableFlows` the read (`GET /workflows`, then each flow by id, as the list has no
  schema, `FLOW_READS_AT_ONCE` at a time; readers at the same time share one read, #9846; a
  finished read serves later readers for at most `FLOWS_FRESH_MS`, only while the realtime socket
  is live and has not left live since, until a signal on the `flows` topic (except the confirmation of a first subscribe made while the socket was live, #9854), and only when it read the list and every flow,
  #9850; `vitest.setup.ts` resets it per test); `components/flows/useStartableFlows.ts` holds it
  and reads again for each new code, and `FlowsForScan.tsx` draws "Start
  a flow" with a `StartRun` per flow (`fill`: the form opens with the code in that input as a
  `ScanOffer` with `send: false`; a flow whose only input it is starts at once). Mocks:
  `src/mocks/features/flows.ts` `weigh-spool` (`WEIGH_INPUTS`, a spool and a weight) and
  `count-shelf` (`SHELF_INPUTS`, a place only). The place's
  "Station for flow tasks" switch is in the place editor, `components/filament/LocationEditor.tsx`. e2e
  `e2e/flow-station.spec.ts`.
- "Needs you" (#6399): `lib/needsYou.ts` is every request that waits on the person in one list
  (the agent's pending input, `attention.ts` `WaitingEntry`; the flow grants of
  `GET /api/v1/flow-grant-requests`; the tab's pairing requests, from `AgentLink`'s
  `onPairings`; the open tasks a flow opened with `notify`, #9889, among the other kinds), which `AppShell` provides as `NeedsYouContext`. The bell
  (`components/activity/ActivityBell.tsx`) lists it first, counts it until it is answered
  (opening the bell clears only the finished rows) and turns `bg-needs` (the `--sb-needs`
  tokens, AA in `theme.contrast.test.ts`) while anything waits; the Activity page's
  `#needs-you` (`components/activity/NeedsYou.tsx`) lists it in full. Each new item is
  toasted and, while the page is hidden, notified (`needsYouNotices`). With every tab closed
  the agent pushes the grants, the pairing requests, the open notify tasks and (#11632) the spools that wait (`agent/src/notify/waiting.ts`, read
  every 30 s, and pushed only in its first 24 h, so a swept claim never pushes it again), under the same notice ids (`run-grant:<grant id>`, `trigger-grant:<grant id>:<requested_at, epoch s>`,
  `pairing:<id>`, a notify task's `task:<id>`, #9889, and `unknown_spool:<tray id>`, `home-return:<spool id>`, `spool-offer:<offer id>`), so a push and the page's notification share one tag; a click opens
  `#needs-you`, a task's run page for a `task:<id>`, or a spool's window (`/activity?review=<id>#needs-you`) (`public/push-sw.js` `hrefOf`). A task's
  pushed notification closes on the next push once the task is not open, and when it leaves an
  open tab's list (`agent/webPush.ts` `closePushedNotices`, #9926), except inside Bambuddy's frame. Tests build the same
  context with `src/test/needsYou.tsx` `NeedsYouHarness`; a Playwright test parks agent
  requests with the `sessionStorage` key `scadbuddy.mock.pending-input`
  (`mocks/features/pendingInput.ts`). The sources other than the agent's read on realtime topics,
  not a timer (#9258, `lib/followedRead.ts` `useFollowedRead`): the awaited spools and trays on
  `print-runs` (each `print.run`); the home returns, the unknown trays, the grants, the mesh checks and the label printers on
  `needs-you:<list>`, the event `needs_you.changed` that database triggers publish at commit for
  the writes that change the list (migrations `*_needs_you_*.sql` and `*_label_print_conditions.sql`), and that the API publishes for
  `mesh_checks` (`render_checks/checks.py`); the grants on
  `flows` too; the notify tasks on `tasks`. A hidden tab reads on a signal only while OS notifications are granted (so the
  new item is still notified), and otherwise once when it is shown again; a shown tab reads each
  `FALLBACK_MS`, or each `UNAVAILABLE_POLL_MS` while the socket is unavailable. The mocks announce
  a list as the triggers do (`mocks/realtime.ts` `announceNeedsYou`). The mocks hold two requested grants by default
  (`run-ask`, `trig-render`), so the tab title of the mocked app starts with `(2)`.
- Hosted plugins (#6937, spec 2026-11-21 §6.2, §6.3): Settings › Tools & plugins › Hosted
  plugins (`pages/settings/sections/hosted-plugins.tsx`, `components/settings/HostedPlugins.tsx`,
  `HostedPluginEditor.tsx`; client `api/hostedPlugins.ts`, file bytes as the raw body through
  `client.ts` `requestRaw`). A draft file opens in Monaco (`HostedFileEditor.tsx`, a lazy chunk;
  unit tests mock it with a textarea). `hostedDraft.ts` checks paths first (the API's refusal is
  shown as it is) and works out `offerState` from the package row. A Publish offers the new
  version at once (spec §6.3 step 5): the agent's package install with `{ kind: 'hosted', name }`,
  an unapproved install or a re-pin, never an approval. Offer runs the same install for a version
  a failed offer left unoffered. Publish, Offer and Delete are `USER_ONLY`. Close, or Edit on
  another plugin, asks before it drops unsaved files. The two
  package panels tell each other of a change (`packagesChanged.ts`), and both, with the open
  editor, read again on the realtime topic `plugin-packages` (`plugin_packages.changed`, #7460),
  so a publish, re-pin, approval or delete made elsewhere shows without a reload. Mocks
  `src/mocks/features/hostedPlugins.ts` (seeds `print-notes`, version 1 never offered), which
  tell `mocks/aiPlugins.ts` what an Offer installs (`setHostedLookup`). e2e `e2e/hosted-plugins.spec.ts`.
- `frontend/src/lib/appLinks.ts` (`appUrl`, `useAppUrl`, `components/AppLink.tsx`) — links
  to ScadBuddy's own pages use the host the user is on: a path, or a URL on a known origin
  (`public_url` plus `SCADBUDDY_ALLOWED_ORIGINS`), is put on `window.location.origin`
  (#6232). `public_url` is only for links that leave the browser. Bambuddy links:
  `lib/bambuddyLinks.ts`.

## See also

- Real-stack e2e: see `e2e-stack/CLAUDE.md`. Generated API files: see the root `CLAUDE.md`.
- Backend side of the Orders UI, Activity UI and `LanRunControls`: see `backend/CLAUDE.md` (orders, activity, hot path).
- Bambuddy iframe facts (`embed.ts`, `useFullscreen.ts`): see the root `CLAUDE.md`.
