# Finder: core route and the phone's task scan — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Go core find route runs a seeded finder definition over codes and text and answers grouped, ranked hits that say why they matched. The phone's task scan goes through it, so an EAN on a spool type finds that type's spools.

**Architecture:** A new package `tools/go/core/internal/find` holds the definition shape, the handler catalog, the step pipeline and the person route `POST /api/v1/find`. Area `devices` adds the device twin `POST /api/v1/devices/find` and changes `taskScan` to call `find.Run`. Its reply keeps the old `code`/`resolved`/`fits` fields, so an older app still works. The app's `ScanControl` draws the new `find` part of the reply as a grouped list. This plan does not change its still-photo capture.

**Tech Stack:** Go 1.x (`tools/go/core`, pgx, the core test harness `internal/testdb`), OpenTelemetry spans, .NET MAUI (`app/ScadBuddy`, xUnit `app/ScadBuddy.Tests`), Pomerium routes in eh-homelab/clusters.

**Spec:** `docs/superpowers/specs/2026-12-02-finder-design.md` (decisions after review: #9552).

**Plan series (each its own plan, written when the one before it merges):** 1. this plan (spec migration steps 1 and 2); 2. native `FinderView` (live CameraX + ML Kit bundled model, NFC armed at once, mode toggle) and the phone's picker fields; 3. web package `useFinder`/`<Reader>`/`<FindResults>`/`<Picker>` (isolated in this repo), the definitions editor, and flow `ScanField` and `StationPage`; 4. `IdentifySpool`/`IdentifyPlace`; 5. `/scan` with the waiting-task `accept` handler; 6. "use my phone" as an input module; 7. the assistant tool.

## Global Constraints

- New backend code is Go in `tools/go/core`. No new SQL client. No Python change.
- Images and tag dumps arrive as blobs (`scan_image` blob key) or as the request body of a device route. Never base64 in JSON (#2479).
- Read only: no handler writes a tag. In this plan, no find handler writes a row; only the definitions store (Task 4b) writes `finder_definitions`, and core's `internal/history` subscriber writes its history.
- Match strength filters first: exact ScadBuddy code, then an exact field value, then a prefix, then full text. A weaker hit never ranks above a stronger one because of a signal.
- A spool type in a spool field is a way to reach spools, never the answer.
- `accept` is set only when exactly one hit across all codes fits the field.
- The server span per step carries the definition id, the step, the handler and the hit counts, never a code's text beyond its format.
- Device routes check the device token and are listed in eh-homelab/clusters `clusters/prod/pomerium/routes/cluster-apps.yaml` (`scadbuddy-devices`).
- Rules that stay true: a typed code is never an answer until its lookup fills it (#8909); a refused code does not hold a matched read (#8944); `codes.Resolve` keeps the label shapes `scadbuddy:spool:<uuid>` and `/x/S-<n>`.
- Load tasks default to oldest purchase first (FIFO), a remembered sort (owner, 2026-12-02).
- Definitions are editable from the first build (owner, 2026-12-02): a table through core's routes, with history; a seed is an id's default.
- Docs and comments follow the repo CLAUDE.md "Writing docs and comments" rules: no counts, no line numbers.

## Review Focus

- A GTIN stored as a 14-digit value and scanned as EAN-13 or UPC-A must match as an exact field value (padded compare, as `codes` `valueMatch` does with the SQL function `property_value_texts`). Test in Task 2.
- One photo with the same code twice, or a label QR plus its printed text, must give one group per distinct code text. Test in Task 4.
- Archived spools must never auto-accept, and they rank below every live hit of the same strength. Test in Task 3.
- A text shorter than 3 characters must not run a full-text search, so it cannot return every spool. It still runs code resolution. Test in Task 2.
- An app from before this plan that reads only `code`/`resolved`/`fits` must get the same answer it got before for a ScadBuddy label. Test in Task 5 (the existing `TestTaskScanOfASpoolLabel` stays green unchanged).

---

## File Structure

| File | Responsibility |
|---|---|
| `tools/go/core/internal/find/definition.go` | `Definition`, `Input`, `StepConfig`, seeded definitions `Seeds()`, `(Definition).With(overrides)` |
| `tools/go/core/internal/find/catalog.go` | handler `Spec`s with parameter schemas; `Check(Definition) error` |
| `tools/go/core/internal/find/wire.go` | `Request`, `Reply`, `Group`, `Section`, `Hit`, `Match`, `Badge`, `Offer` (the spec's JSON) |
| `tools/go/core/internal/find/resolve.go` | `resolve.code`, `resolve.tag_uid`, `resolve.property_exact` |
| `tools/go/core/internal/find/search.go` | `search.properties`: one SQL search, match field and spans |
| `tools/go/core/internal/find/rank.go` | strength, signals, sort options, badges |
| `tools/go/core/internal/find/shape.go` | `filter.expects`, `group.by`, `present.schema`, `accept.single_fit` |
| `tools/go/core/internal/find/run.go` | `Run`: the pipeline with a span per step |
| `tools/go/core/internal/find/routes.go` | area `find`, `POST /api/v1/find` |
| `tools/go/core/internal/find/store.go` | the definitions table: load (seed as default), write with history |
| `backend/scadbuddy/migrations/<UTC>_finder_definitions.sql` | the definitions table |
| `tools/go/core/internal/devices/find.go` | `POST /api/v1/devices/find`; `taskScan` calls `find.Run` |
| `app/ScadBuddy/TaskForm.cs`, `app/ScadBuddy/TaskControls.cs` | `FindReply` records; `ScanControl` hit list |

---

### Task 1: Definitions, catalog and wire types

**Files:**
- Create: `tools/go/core/internal/find/definition.go`, `catalog.go`, `wire.go`
- Test: `tools/go/core/internal/find/definition_test.go`

**Interfaces:**
- Produces:
  - `type Step string`, with the steps in this order: `decode resolve search filter rank group present accept`.
  - `type StepConfig struct { Handler string; Params map[string]any }`; `resolve` holds a list: `Steps struct { Decode StepConfig; Resolve []StepConfig; Search, Filter, Rank, Group, Present, Accept StepConfig }`.
  - `type Input struct { ID, Type string; Params map[string]any }`. Types: `barcode.live nfc image.upload text device.call`.
  - `type Definition struct { ID string; Inputs []Input; Mode struct{ Default []string; Remember bool }; Steps Steps }`
  - `func Seeds() map[string]Definition` returns `task.scan`, `task.load_spool` and `pick`.
  - `func (d Definition) With(overrides map[string]map[string]any) (Definition, error)` merges params by step name. An unknown step or param is an error.
  - `type Spec struct { ID string; Steps []Step; Params map[string]Param }` and `type Param struct { Type string; Required bool; Enum []string }` (the same shape as `inventory/handlers.Param`).
  - `func Builtin() map[string]Spec`, `func Check(d Definition) error`.
  - Wire structs with JSON tags exactly as the spec's request and reply. `Request` adds `Codes []Code` (`format, text, source, local`), `Reads []Read` (`kind`, `blob`), `Context map[string]string`, `Sort map[string]string`, `Group string`, `Cursor *string`, `Definition string`, `Overrides map[string]map[string]any`, `Query string`.

- [ ] **Step 1: Write the failing tests**

```go
func TestSeedsPassTheCatalog(t *testing.T) {
	for id, d := range Seeds() {
		if err := Check(d); err != nil { t.Fatalf("%s: %v", id, err) }
	}
}
func TestLoadSpoolSortsOldestPurchaseFirst(t *testing.T) {
	d := Seeds()["task.load_spool"]
	expect(t, d.Steps.Rank.Params["default_sort"], any("oldest_purchase"))
}
func TestOverrideMergesAndRefusesUnknown(t *testing.T) {
	d, err := Seeds()["task.scan"].With(map[string]map[string]any{"filter": {"kinds": []any{"location"}}})
	if err != nil { t.Fatal(err) }
	expect(t, d.Steps.Filter.Params["kinds"], any([]any{"location"}))
	if _, err := Seeds()["task.scan"].With(map[string]map[string]any{"filter": {"nope": 1}}); err == nil { t.Fatal("unknown param taken") }
	if _, err := Seeds()["task.scan"].With(map[string]map[string]any{"nope": {}}); err == nil { t.Fatal("unknown step taken") }
}
func TestCheckRefusesAHandlerOnTheWrongStep(t *testing.T) {
	d := Seeds()["pick"]; d.Steps.Search = StepConfig{Handler: "rank.signals"}
	if Check(d) == nil { t.Fatal("rank.signals taken on search") }
}
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd tools/go/core && go test ./internal/find/ -run 'Seeds|LoadSpool|Override|Check' -v`
Expected: FAIL (package does not build).

- [ ] **Step 3: Implement the three files**

Catalog handlers and params:
- `decode.server` (decode; `trust_local` enum `hint|trust`)
- `resolve.code`, `resolve.tag_uid`, `resolve.property_exact` (resolve)
- `search.properties` (search; `kinds` list, `min_length` integer, default 3)
- `filter.expects` (filter; `kinds` list, `codes` list)
- `rank.signals` (rank; `order` list, `default_sort` enum `best|last_used|newest_purchase|oldest_purchase|least_left`)
- `group.by` (group; `default` enum `code_then_kind|kind|none`)
- `present.schema` (present)
- `accept.single_fit` (accept; `auto` boolean)
- `refuse` (every step)

Seed `task.load_spool` as the spec's example, with `rank.default_sort: oldest_purchase`. Seed `task.scan` the same, with `default_sort: best` and an empty `filter.kinds`; the caller fills it from the field. Seed `pick` with only the `text` input, with `decode` and `resolve` set to `refuse`.

- [ ] **Step 4: Run them to see them pass**

Run: `cd tools/go/core && go test ./internal/find/ -v`
Expected: PASS

- [ ] **Step 5: Commit**

`git commit -m "feat(core): finder definitions, handler catalog and wire types (#9505)"`

---

### Task 2: Resolve and search

**Files:**
- Create: `tools/go/core/internal/find/resolve.go`, `search.go`
- Modify: `tools/go/core/internal/codes/resolve.go` (export `IsLabel`)
- Test: `tools/go/core/internal/find/search_test.go` (uses `internal/testdb`)

**Interfaces:**
- Consumes: `codes.Resolve`, `codes.Querier` (`tools/go/core/internal/codes/resolve.go`). `codes.Resolve` also matches property values (`resolveValue`) for a text that is no label shape; the finder does not use that path, so a property value is never an `ExactCode` hit.
- Produces:
  - `type Strength int` with values `ExactCode`=0, `ExactField`=1, `Prefix`=2, `Text`=3.
  - `type candidate struct { Kind, ID, Code string; Name *string; Archived bool; Strength Strength; Match Match; Via string }`. `Via` names the spool type a spool was reached through, or is empty.
  - `func resolveCode(ctx, q codes.Querier, text string) ([]candidate, error)`, Strength ExactCode. It answers label shapes only: a spool label's payload, a place label's address and a typed code. For any other text it answers nil and does not call `codes.Resolve`. Package `codes` exports the test as `codes.IsLabel(text) bool` (true for `spoolPayload`, `placeURL`, a `ParseCode` match, `typedShape` or a `scadbuddy:` prefix), the same test `Resolve` runs before `resolveValue`.
  - `func resolvePropertyExact(ctx, q codes.Querier, text string, kinds []string) ([]candidate, error)`, Strength ExactField. It matches property values in SQL through `property_value_texts`, as `codes` `valueMatch` does, and keeps every row when a value names two or more things (`codes.Resolve` answers nil there). It then calls `expandTypes`.
  - `func expandTypes(ctx, q codes.Querier, cands []candidate, kinds []string) ([]candidate, error)`. When `spool` is asked and `spool_type` is not, it replaces each spool_type candidate with its live and archived spools, each with the type's strength and match and with `Via` set to the type's code. `resolvePropertyExact` and `search` both call it.
  - `func resolveTagUID(ctx, q, uid string) ([]candidate, error)`. It moves `devices.spoolOfTag`'s SQL here. `devices` calls this from then on.
  - `func search(ctx, q codes.Querier, text string, kinds []string, minLength int, limit int) ([]candidate, error)`

- [ ] **Step 1: Write the failing tests** (each seeds rows through the testdb helpers `devices` tests use)

```go
func TestAnEAN13FindsATypeStoredAsGTIN14(t *testing.T) {
	// spool type T-1 with property gtin "06975337032946"; spools S-1, S-2 of it
	got := search(ctx, db, "6975337032946", []string{"spool"}, 3, 50)
	// both spools, ExactField, Via "T-1", Match{Field:"gtin", Value:"06975337032946", Spans:[[1,14]]}
}
func TestTextMatchesASubstringWithItsSpan(t *testing.T) {
	// spool type colour_name "Blue Gray"; query "gray" -> Strength Text, field colour_name, spans [[5,9]]
}
func TestAPrefixOutranksText(t *testing.T) { /* "blue" on "Blue Gray" is Prefix */ }
func TestAShortTextSearchesNothing(t *testing.T) {
	got, _ := search(ctx, db, "ab", nil, 3, 50); if len(got) != 0 { t.Fatal(got) }
}
func TestTwoThingsWithOneValueBothResolve(t *testing.T) { /* two live spools with lot "L123": resolvePropertyExact gives both, ExactField */ }
func TestAPropertyValueIsNoCode(t *testing.T) { /* spool type gtin "06975337032946": resolveCode("6975337032946") gives nil */ }
func TestAnEANResolvesToTheTypesSpools(t *testing.T) { /* same type, spools S-1, S-2, want spool: resolvePropertyExact gives both spools, ExactField, Via "T-1", match field gtin */ }
func TestATypeExpansionKeepsArchivedSpools(t *testing.T) { /* type T-1 with live S-1 and archived S-2, want spool: both hits, Via "T-1", S-2 Archived true */ }
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd tools/go/core && go test ./internal/find/ -run 'EAN13|Substring|Prefix|ShortText|OneValue|NoCode|ResolvesTo|TypeExpansion' -v`
Expected: FAIL

- [ ] **Step 3: Implement**

- `search` reads string property values (and string items of arrays) from `entity_properties` joined to `entities` for the asked kinds. Expand `spool` to `spool_type` (to reach spools) and also read the spools' and types' text columns: `colour_name`, brand and material names, the place name, and the code.
- An 8 to 14 digit text compares in SQL through `property_value_texts`, as `codes` `valueMatch` does, and gives `ExactField`.
- A value equal in any case gives `ExactField`. A value starting with the text gives `Prefix`. A value containing it gives `Text`.
- `Match.Label` is the schema property's `description` from `entity_property_schemas`, else the key. A column match uses the column's plain name ("colour", "brand").
- `Spans` are rune offsets into `Match.Value`.
- `search` passes its hits through `expandTypes`, so a spool_type hit, when `spool` is asked and `spool_type` is not, becomes its live and archived spools.
- `limit` caps the rows per kind.

- [ ] **Step 4: Run them to see them pass**

Run: `cd tools/go/core && go test ./internal/find/ -v`
Expected: PASS

- [ ] **Step 5: Commit**

`git commit -m "feat(core): finder resolve and property search with match spans (#9505)"`

---

### Task 3: Rank, filter, group, present, accept

**Files:**
- Create: `tools/go/core/internal/find/rank.go`, `shape.go`
- Test: `tools/go/core/internal/find/rank_test.go`, `shape_test.go`

**Interfaces:**
- Consumes: `candidate` (Task 2), wire types (Task 1).
- Produces:
  - `func signals(ctx, q, cands []candidate) (map[string]Signals, error)`, with `type Signals struct { InUse string; LastUsed, Purchased *time.Time; GramsLeft *float64 }`.
    - `InUse` is the slot text from `tray_spool_links`, such as "AMS-B 2".
    - `LastUsed` is `filament_spools.last_used_at`.
    - `Purchased` is the stock lot's receipt date through `filament_spools.unit_id` when it is set, else `created_at`.
  - `func order(cands []candidate, sig map[string]Signals, sort string)` sorts in place. Strength comes first, always. Then archived last. Then the sort: `best` = in use, last used, purchased newest, name; `oldest_purchase` = purchased oldest first; and the others by their names.
  - `func badge(s Signals) []Badge` gives the top signal only. Copy: `In <slot> now`, `Used <n> days ago` (`today`, `yesterday`), `Bought <Mon d>`.
  - `func shape(groups map[string][]candidate, want filter, sort string, sig map[string]Signals) Reply`. It groups by code (the query is a group with a nil code) and then by kind. The asked kind comes first and is not folded. Other kinds are folded. A kind the field does not take gets `asked_for: false`. Each hit gets `fits`.
  - `func acceptOne(r Reply) *string` gives the ref of the only fitting live hit across every group, else nil.

- [ ] **Step 1: Write the failing tests**

```go
func TestStrengthBeatsRecency(t *testing.T) { /* Text hit used today ranks below ExactField hit unused */ }
func TestArchivedRanksLastAndNeverAccepts(t *testing.T) { /* one live Text + one archived ExactCode fitting: accept nil when only archived fits */ }
func TestOldestPurchaseFirstForLoad(t *testing.T) { /* two ExactField spools; sort oldest_purchase -> older first */ }
func TestBadgeShowsTheTopSignal(t *testing.T) { expect(t, badge(Signals{InUse:"AMS-B 2"})[0].Text, any("In AMS-B 2 now")) }
func TestOtherKindsFoldAndDoNotBlockAccept(t *testing.T) { /* one spool hit + two location hits, want spool: accept the spool; location section folded, asked_for false */ }
func TestNoFitOpensNoAccept(t *testing.T) { /* only spool_type... none fits: accept nil, sections listed */ }
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd tools/go/core && go test ./internal/find/ -run 'Strength|Archived|Oldest|Badge|Fold|NoFit' -v`
Expected: FAIL

- [ ] **Step 3: Implement `rank.go` and `shape.go` per the Interfaces block.** `sort.offered` lists only the options for which some hit has data. `group.offered` is `code_then_kind`, `kind` and `none` in this plan.

- [ ] **Step 4: Run them to see them pass**

Run: `cd tools/go/core && go test ./internal/find/ -v`
Expected: PASS

- [ ] **Step 5: Commit**

`git commit -m "feat(core): finder ranking, grouping and single-fit accept (#9505)"`

---

### Task 4: `Run` and `POST /api/v1/find`

**Files:**
- Create: `tools/go/core/internal/find/run.go`, `routes.go`
- Modify: `tools/go/core/main.go`: mount area `find`'s public routes as area `scan`'s are mounted: add `find.PublicAreas` to `main.go` `publicPackages`, beside `scan.PublicAreas`.
- Modify: `tools/go/core/README.md`: add a row for the route in the routes table, in the `POST /api/v1/scan/codes` row's style.
- Test: `tools/go/core/internal/find/run_test.go`, `routes_test.go`

**Interfaces:**
- Consumes: Tasks 1–3. Decoding uses `scan`'s decoder through a function value, as `devices.Store.Decode` does: `type Decoder func(ctx context.Context, image []byte) ([]string, string)`.
- Produces:
  - `type Runner struct { Pool codes.Querier; Decode Decoder; Blobs BlobReader; Tracer trace.Tracer }`
  - `func (r Runner) Run(ctx context.Context, d Definition, req Request) (Reply, error)`. `Run` drops duplicate code texts after trimming. It sends each code to the resolve handlers in order (`resolve.code`, then `resolve.tag_uid`, then `resolve.property_exact`) and stops at the first that returns hits. When none returns hits, and the text is not a ScadBuddy code shape (`codes` `typedShape`, exported as `codes.TypedShape`), it searches. `req.Query` always searches. Only `resolve.code` gives `ExactCode` hits; `resolve.property_exact` gives `ExactField` hits already expanded to spools, so an EAN on a spool type reaches its spools without `search`.
  - `const Area = "find"`; `func Routes(r Runner) ...` in the same shape as `scan.go`'s `route(...)`. Person and service callers may call it.

- [ ] **Step 1: Write the failing tests**

```go
func TestDuplicateCodesGiveOneGroup(t *testing.T) { /* codes ["S-1"," S-1"] -> len(groups)==1 */ }
func TestACodeAndAnEANGroupSeparately(t *testing.T) { /* ["S-1","6975337032946"] -> two groups, accept nil when two fitting spools */ }
func TestALabelShapeThatNamesNothingDoesNotSearch(t *testing.T) { /* "S-999" -> one group, no sections */ }
func TestAnEANReachesTheTypesSpoolsInRun(t *testing.T) { /* task.scan, filter kinds [spool], codes ["6975337032946"], type gtin "06975337032946" with spools S-1, S-2: one group, spool section with both hits, ExactField, match field gtin, accept nil */ }
func TestEachStepWritesASpanWithoutCodeText(t *testing.T) {
	// tracetest recorder: one span per step named "find.<step>", attrs definition, handler, hits; no attribute value contains "6975337032946"
}
func TestFindRouteAnswersAPerson(t *testing.T) { /* POST /api/v1/find {"definition":"pick","query":"blue"} -> 200, groups[0].code null */ }
func TestFindRouteRefusesAnUnknownDefinition(t *testing.T) { /* 422 reason definition_unknown */ }
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd tools/go/core && go test ./internal/find/ -v`
Expected: FAIL

- [ ] **Step 3: Implement `run.go`, `routes.go` and the `main.go` mount.** An unknown definition gives 422 `definition_unknown`. A bad override gives 422 `override_invalid`. A `reads` blob that is no `scan_image` gives 404 `image_not_found`, as `POST /api/v1/scan/codes` does.

- [ ] **Step 4: Run them to see them pass**

Run: `cd tools/go/core && go test ./internal/find/ ./ -run 'Find|Duplicate|Group|Label|Span' -v`
Expected: PASS

- [ ] **Step 5: Add `find` to `SCADBUDDY_CORE_AREAS`** wherever `scan` is listed: grep this repo (`e2e-stack/compose.yaml`) and eh-homelab/clusters for the prod value. The clusters change is its own PR (Task 6).

- [ ] **Step 6: Commit**

`git commit -m "feat(core): POST /api/v1/find runs a finder definition (#9505)"`

---

### Task 4b: Editable definitions

**Files:**
- Create: `backend/scadbuddy/migrations/$(date -u +%Y%m%dT%H%MZ)_finder_definitions.sql` (a NEW file, nothing else edited)
- Create: `tools/go/core/internal/find/store.go`
- Modify: `tools/go/core/internal/find/routes.go`, `run.go` (load definitions through the store), `tools/go/core/README.md` (the routes' rows)
- Test: `tools/go/core/internal/find/store_test.go`

**Interfaces:**
- Consumes: `Definition`, `Seeds`, `Check`, `(Definition).With` (Task 1); the route shape (Task 4).
- Produces:
  - Table `finder_definitions (id text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9_.]{0,63}$'), body jsonb NOT NULL, updated_at timestamptz NOT NULL, updated_by jsonb NOT NULL)`, and its history written the way `entity_property_schema_history` is: a trigger in the migration emits a `finder_definition.changed` event (as `20261126T0308Z_property_history_events.sql` does for `entity_property_schema.changed`), and core's `internal/history` subscriber (`tools/go/core/internal/history/history.go`) writes the history row from it.
  - `type Store struct { Pool ... }`; `func (s Store) Load(ctx, id string) (Definition, bool, error)`: the row when there is one, else the seed, else false.
  - `func (s Store) List(ctx) ([]Listed, error)`: every seed id and row id, `Listed{ID string; Edited bool; Definition Definition}`.
  - `func (s Store) Put(ctx, id string, d Definition, actor ...) error`: refuses a definition that `Check` refuses.
  - `func (s Store) Reset(ctx, id string, actor ...) error`: deletes the row; a seed id goes back to its seed.
  - Routes: `GET /api/v1/find/definitions`, `GET /api/v1/find/definitions/{id}`, `PUT /api/v1/find/definitions/{id}`, `DELETE /api/v1/find/definitions/{id}`. Person and service callers may call them. A PUT of an invalid definition gives 422 `definition_invalid`, with `Check`'s message.

- [ ] **Step 1: Write the failing tests**

```go
func TestLoadFallsBackToTheSeed(t *testing.T) { /* no row: Load("task.load_spool") == Seeds()["task.load_spool"], true */ }
func TestPutThenLoadGivesTheEdit(t *testing.T) { /* Put with rank.default_sort "last_used"; Load gives it; List marks Edited */ }
func TestPutRefusesWhatCheckRefuses(t *testing.T) { /* search handler "rank.signals" -> error, no row */ }
func TestResetGoesBackToTheSeed(t *testing.T) { /* Put, Reset, Load == seed */ }
func TestAPutWritesHistory(t *testing.T) { /* one history row/event with old and new */ }
func TestDefinitionRoutes(t *testing.T) { /* PUT invalid -> 422 definition_invalid; PUT valid -> 200; GET shows it; DELETE -> seed */ }
func TestFindRunsTheEditedDefinition(t *testing.T) { /* Put "pick" with group.default "kind"; POST /api/v1/find {"definition":"pick","query":"blue"} -> group.current "kind" */ }
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd tools/go/core && go test ./internal/find/ -run 'Load|Put|Reset|History|DefinitionRoutes|Edited' -v`
Expected: FAIL

- [ ] **Step 3: Implement the migration, `store.go` and the routes.** `Runner` gets a `Defs interface{ Load(ctx, id string) (Definition, bool, error) }` field, and the find routes use it in place of `Seeds()`.

- [ ] **Step 4: Run them to see them pass**

Run: `cd tools/go/core && go test ./internal/find/ -v`
Expected: PASS

- [ ] **Step 5: Commit**

`git commit -m "feat(core): finder definitions are editable through core with history (#9505)"`

The web editor for definitions is part of plan 3 (the web package).

---

### Task 5: Device twin and `taskScan` through the finder

**Files:**
- Create: `tools/go/core/internal/devices/find.go`
- Modify: `tools/go/core/internal/devices/taskmedia.go` (`taskScan`, `ScanResult`, `spoolOfTag`), `tools/go/core/internal/devices/areas.go` (register `POST /api/v1/devices/find`)
- Modify: `tools/go/core/README.md` (both routes' rows)
- Test: `tools/go/core/internal/devices/taskmedia_test.go`, `tools/go/core/internal/devices/find_test.go`

**Interfaces:**
- Consumes: `find.Runner`, `find.Store` (loaded through `Runner.Defs`), `find.Request`, `find.Reply`, `find.resolveTagUID` (exported as `find.ResolveTagUID`).
- Produces:
  - `ScanResult` gains `Find *find.Reply \`json:"find"\``. `Code`, `Resolved` and `Fits` keep their meaning. When the reply has an accept, `Resolved` is that hit and `Fits` is true. Otherwise, when the reply holds exactly one `ExactCode` hit and no other hit fits the field, `Resolved` is that hit and `Fits` says whether it fits. In every other case `Resolved` and `Code` are nil and `Fits` is false. An `ExactField`, `Prefix` or `Text` hit that the accept step did not choose never fills `Resolved`, and neither does one of several `ExactCode` hits, so an app that reads only `code`, `resolved` and `fits` never fills one of several spools. `TestTaskScanOfAnEANFindsTheTypesSpools` and `TestTaskScanOfTwoLabelsFillsNothing` check it.
  - `POST /api/v1/devices/find` takes a `find.Request` with the device token. It reads what `taskScan` reads, with no owner filter, as `codes.Resolve` has none.
  - `taskScan` builds a `find.Request` with `definition: task.scan` (`task.load_spool` when the task's field has `"x-find": {"definition": "task.load_spool"}`), the decoded texts as codes, and the tag UID as a resolve input. The field's `expects` becomes the `filter` override.

- [ ] **Step 1: Write the failing tests**

```go
func TestTaskScanOfAnEANFindsTheTypesSpools(t *testing.T) {
	// the owner's report: spool type with gtin "06975337032946", spools S-1,S-2; tag dump whose NDEF text is "6975337032946"
	// 200; body.find.groups[0].sections[0].kind=="spool", count 2, hits[0].match.field=="gtin"; body.code nil; body.fits false
}
func TestTaskScanWithOneFittingSpoolAccepts(t *testing.T) { /* one spool of that type -> find.accept set, code "S-1", fits true */ }
func TestTaskScanOfTwoLabelsFillsNothing(t *testing.T) { /* tag dump with texts "S-1" and "S-2", both spools fit: find.accept nil; body.code nil; body.resolved nil; body.fits false */ }
func TestDevicesFindListsSpoolsForAnEmptyQuery(t *testing.T) { /* POST /api/v1/devices/find {"definition":"pick","query":"","overrides":{"filter":{"kinds":["spool"]}}} -> spools, cursor */ }
func TestDevicesFindNeedsTheDeviceToken(t *testing.T) { /* no token -> 401 */ }
func TestTaskScanRunsTheEditedDefinition(t *testing.T) { /* Put "task.scan" with an override; the task scan's reply reflects it */ }
```

`TestTaskScanOfASpoolLabel` and `TestTaskScanOutsideExpects` must pass with no edit.

- [ ] **Step 2: Run them to see them fail**

Run: `cd tools/go/core && go test ./internal/devices/ -run 'TaskScan|DevicesFind' -v`
Expected: the new tests FAIL, the old ones PASS.

- [ ] **Step 3: Implement.** An empty `query` with `pick` lists the asked kinds, live first, sorted by the definition's sort, 50 per page, with the cursor as the last hit's sort key.

- [ ] **Step 4: Run them to see them pass**

Run: `cd tools/go/core && go test ./internal/devices/ ./internal/find/ -v`
Expected: PASS

- [ ] **Step 5: Commit**

`git commit -m "feat(core): the phone's task scan and a device find go through the finder (#9505)"`

---

### Task 6: Pomerium route for the device twin (eh-homelab/clusters)

**Files:**
- Modify: eh-homelab/clusters `clusters/prod/pomerium/routes/cluster-apps.yaml`: add `/api/v1/devices/find` beside `/api/v1/devices/task-scan` in `scadbuddy-devices`. Add `find` to the prod `SCADBUDDY_CORE_AREAS` too.

- [ ] **Step 1: Make the change on a branch of eh-homelab/clusters. Run its own lint, and run `kubectl apply --dry-run=server` on the changed Ingress (memory: dry-run Ingresses before merge).**
- [ ] **Step 2: Open the PR with `Refs eh-homelab/ScadBuddy#9505`. It merges after Task 5's PR deploys.**
- [ ] **Step 3: Verify off-LAN after the sync.** `curl -s -o /dev/null -w '%{http_code}' -X POST https://<public device host>/api/v1/devices/find` should answer 401 (the token check), not 404 or the Pomerium sign-in.

---

### Task 7: The phone draws the hits

**Files:**
- Modify: `app/ScadBuddy/TaskForm.cs` (`ScanResult`, `OutcomeOf`), `app/ScadBuddy/TaskControls.cs` (`ScanControl.Read`, a new `ShowHits`)
- Test: `app/ScadBuddy.Tests/TaskFormTests.cs`

**Interfaces:**
- Consumes: the `find` part of the reply (Task 5).
- Produces:
  - `public sealed record FindHit(string Ref, string? Code, string Title, string? Subtitle, string? Swatch, string? Badge, string MatchLabel, string MatchValue, int[][] Spans, bool Fits);`
  - `public sealed record FindSection(string Kind, string Label, int Count, bool AskedFor, bool Folded, FindHit[] Hits);`
  - `public sealed record FindGroup(string? Code, FindSection[] Sections);`
  - `ScanResult` gains two optional positional parameters at its end: `public sealed record ScanResult(string? Code, string? Name, string? Kind, bool Fits, FindGroup[]? Groups = null, string? Accept = null);`. The four-argument constructions (`OldReplyWithoutFindKeepsTheOldOutcome`, the existing tests in `TaskFormTests.cs`) still compile.
  - `ReadOutcome` gains `Hits`: there is no accept and some section has hits.

- [ ] **Step 1: Write the failing tests**

```csharp
[Fact] public void HitsWhenSeveralSpoolsAndNoAccept() =>
    Assert.Equal(ReadOutcome.Hits, TaskForm.OutcomeOf(ResultWith(groups: TwoSpools, accept: null), SpoolExpects));
[Fact] public void MatchWhenAccepted() =>
    Assert.Equal(ReadOutcome.Match, TaskForm.OutcomeOf(ResultWith(groups: TwoSpools, accept: "spool:a", code: "S-1", fits: true), SpoolExpects));
[Fact] public void OldReplyWithoutFindKeepsTheOldOutcome() =>
    Assert.Equal(ReadOutcome.Match, TaskForm.OutcomeOf(new ScanResult("S-1", "x", "spool", true), SpoolExpects));
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd app && dotnet test ScadBuddy.Tests --filter "FullyQualifiedName~TaskFormTests"`
Expected: FAIL

- [ ] **Step 3: Implement.** `ShowHits` draws a list grouped by code, then by section. A section with `Folded` set shows its label and count and opens on tap. Each hit shows its title, subtitle, swatch and badge, and `MatchLabel: MatchValue` with the span parts in bold. A tap on a hit where `Fits` is true fills the field the way `Pick` does: it posts `TaskForm.CodeTag(hit.Code)` and fills only when that lookup's `PickFills` is true, so #8909 holds. A tap on a hit where `Fits` is false does nothing and shows "not asked for". Load frontend-design for the look, and match the mockup "phone hits" (spec, Left to the builder).

- [ ] **Step 4: Run them to see them pass, then build and install.**

Run: `cd app && dotnet test ScadBuddy.Tests && task phone`
Expected: tests PASS. The app installs (adb on port 5039).

- [ ] **Step 5: The acceptance test on the phone.** Make a task whose spool field takes `spool`. On the phone, take a photo of a Bambu box EAN of a type with a stored GTIN. The type's spools show under the code, and the match line reads "type GTIN" with the value. Tempo has `find.*` spans for that request (TraceQL `{ name =~ "find.*" }`).

- [ ] **Step 6: Commit**

`git commit -m "feat(app): the task scan shows the finder's grouped hits (#9505)"`
