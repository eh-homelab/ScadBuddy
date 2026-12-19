# Gooey semantic backend (served UI step 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Gooey renders a served page, on the server, as a semantic tree with deterministic ids and diffs, applies acts from a client, and carries all of it on a `gooey.serve.v1` contract checked by a conformance suite.

**Architecture:** A new root-module package `serve` builds a headless Gooey tree from markup and values (no terminal, no layout), walks it into a semantic tree through a `gooey.Semantic` interface that stock components implement (Gooey #101), diffs trees by node id, and applies acts on its own Dispatcher. The proto contract and its gRPC binding live in the nested `grpc` module, as `control.v1` does.

**Tech Stack:** Go (root module: no third-party deps), protobuf with buf v1.72.0, gRPC in the `grpc` nested module.

**Spec:** `docs/superpowers/specs/2026-12-19-gooey-served-ui-design.md` (eh-homelab/ScadBuddy), §5.1-§5.5. Issues: WonderForgeLabs/gooey#101, #596, #597, #598, #599 (all sub-issues of WonderForgeLabs/gooey#44). All work is in the `WonderForgeLabs/gooey` repo.

## Global Constraints

- Work in a worktree: `git fetch origin main && git worktree add ../gooey-worktrees/<name> -b <branch> origin/main`. Never check out a branch at the root clone (Gooey CLAUDE.md "The root checkout holds `main`").
- Verify every task with `go vet ./... && go test ./...` at the root, and the nested-module loop in Gooey CLAUDE.md "Verify" for each nested module the task touches (`grpc` runs with `-race`). The root suite needs a full clone with `origin/main` fetched.
- No reflection in core: `git grep -l '"reflect"'` must list nothing new.
- The root module takes no third-party dependency. Generated protobuf and gRPC code go only in the `grpc` module. After any dependency change, `go work vendor`.
- Property graph access is UI-goroutine-confined. A `serve.Session` runs all graph work on one goroutine and accepts work only through its Dispatcher.
- Proto: within v1 additive only; regenerate with `go run github.com/bufbuild/buf/cmd/buf@v1.72.0 generate --template proto/buf.gen.yaml`; generated trees are committed; `buf lint` and `buf breaking` pass.
- Gooey's doc guards apply: every test name a doc cites must resolve; no counts of things in prose; each new spec record goes in `docs/specs/` with the date `2026-12-19`.
- Nothing ScadBuddy-specific in Gooey: no ScadBuddy names, routes or kinds.
- Images in a served node are blob references `{name, mediaType}`, never inline bytes.
- One PR per issue, each closing its issue, PR body ending `<!-- claude-agent-owner: $CLAUDE_CODE_SESSION_ID -->` and the Claude Code footer. PR order: #101 (Tasks 1-2), #597 part 1 (Tasks 3-4), #598 (Task 5), #596 (Tasks 6-8), #597 part 2 (Task 9), #599 (Task 10).

## Review Focus

- Two surfaces in one process with different capability grants: a namespace granted to one must not resolve in the other (the handler registry is process-global today). Test in Task 3 and Task 8.
- Rebuild determinism: the same markup and values built twice give identical trees and ids, including `ItemsView` rows identified by key after a reorder. Test in Task 6.
- A stale act: on a node removed at a later revision it is refused with a fresh snapshot; on a node that still exists it applies. Test in Task 8.
- A capability result for an unknown or already-answered request id is refused, with no property write and no panic. Test in Task 8.
- Markup that binds a value missing from the values map, or uses a terminal-only element, fails at `Open`, never as a half-built surface. Test in Task 5 and Task 8.

---

### Task 1: The semantics API and stock components (#101, part 1)

**Files:**
- Create: `semantic.go` (root package `gooey`)
- Modify: each stock component in `components/` that maps to a role (`vstack.go`, `hstack.go`, `grid.go`, `border.go`, `tabs.go`, `text.go`, `button.go`, `checkbox.go`, `toggle.go`, the file holding `Segmented`, `textbox.go`, `image.go`, `progressbar.go`, `meters.go` (Gauge), `spinner.go`, `itemsview.go`)
- Test: `semantic_test.go`, `components/semantic_test.go`

**Interfaces:**
- Produces:
  - `type Role string` with constants `RoleNone, RoleStack, RoleGrid, RoleGroup, RoleTabs, RoleTab, RoleText, RoleButton, RoleCheck, RoleChoice, RoleField, RoleImage, RoleProgress, RoleList, RoleItem`.
  - `type Semantics struct { Role Role; Name string; Value any; States States; Hints map[string]any; Style string }`.
  - `type States struct { Disabled, Checked, Selected, Busy bool; Invalid string }`.
  - `type Semantic interface { Semantics() Semantics }`.
  - `func SemanticsOf(c Component) Semantics` (returns `Role: RoleNone` for a component that does not implement `Semantic`).
  - Hints keys: stack `axis` ("vertical"|"horizontal"), `gap`; grid `rows`, `columns`, and on each child `cell` (`[row, col, rowSpan, colSpan]`); group `title`; tab `selected`; check `switch` (bool); choice `options` ([]string); field `kind` ("text"|"number"|"multiline"), `required`, `minLength`, `maxLength`, `pattern`; progress `determinate`, `min`, `max`; item `key`.

- [ ] **Step 1: Write the failing tests** `TestSemanticsOfStockComponents` (one sub-test per component above: builds it in Go, asserts Role, Name, Value, States and Hints) and `TestSemanticsOfPlainComponentIsNone`.
- [ ] **Step 2: Run** `go test ./ ./components -run Semantics` — expect FAIL (undefined: `Semantics`).
- [ ] **Step 3: Implement** `semantic.go` and `Semantics()` on each component. `Name` is the accessible label: a Button's `Content`, a Border's `Title`, a Text's text, a field's label when set. Read properties with plain `Get` outside any evaluation context.
- [ ] **Step 4: Run** the tests — expect PASS; then the full root verify.
- [ ] **Step 5: Commit** `feat(semantic): components declare role, name, value and states (#101)`.

### Task 2: The semantic tree on the control plane (#101, part 2)

**Files:**
- Modify: `proto/gooey/control/v1/types.proto` (`TreeNode`: replace `reserved 12 to 15` with `string role = 12; string accessible_name = 13; SemanticStates states = 14; TypedValue semantic_value = 15;` and add `message SemanticStates { bool disabled = 1; bool checked = 2; bool selected = 3; bool busy = 4; string invalid = 5; }`); regenerate.
- Modify: `control/snapshot.go` (`Node` gains `Role string`, `AccessibleName string`, `States gooey.States`, `SemanticValue Value`; `walk` fills them from `gooey.SemanticsOf`), the gRPC conversion in `grpc/`, and the MCP snapshot in `mcp/`.
- Create: `docs/learn/` section on the semantic tree and a runnable example under `docs/learn/examples/`; update the README status row.
- Test: `control/snapshot_test.go`, the grpc and mcp snapshot tests.

**Interfaces:**
- Consumes: Task 1's `gooey.SemanticsOf`, `gooey.States`.
- Produces: `control.Node.Role`, `.AccessibleName`, `.States`, `.SemanticValue`; `TreeNode` fields 12-15.

- [ ] **Step 1: Write the failing tests** `TestTreeCarriesSemantics` (control: a page with a Button and a Checkbox yields Role "button"/"check", the accessible names and `Checked`), and the matching grpc and mcp snapshot assertions.
- [ ] **Step 2: Run** them — expect FAIL.
- [ ] **Step 3: Implement** the proto change, regenerate, fill `walk`, convert in grpc and mcp, write the docs section and example.
- [ ] **Step 4: Run** root verify plus the `grpc` and `mcp` module loops — expect PASS; `buf breaking` passes (un-reserving is additive).
- [ ] **Step 5: Commit** `feat(control): the tree snapshot carries the semantic tree (#101)`; open the PR `Closes #101`.

### Task 3: Handler providers per context (#597, part 1)

**Files:**
- Modify: `markup/markup.go` (`Context` gains `Providers map[string]HandlerProvider`), `markup/handlers.go` (resolution consults `ctx.Providers[uri]` first, then the global registry; a child control's context inherits its parent's `Providers`).
- Test: `markup/handlers_test.go`.

**Interfaces:**
- Produces: `markup.Context.Providers map[string]HandlerProvider`.

- [ ] **Step 1: Write the failing tests** `TestContextProviderResolvesWithoutGlobalRegistration` and `TestContextProviderDoesNotLeakToAnotherContext` (two contexts, one grants `urn:test:nfc`; a document using it loads in the first and fails in the second with the existing unregistered-namespace error).
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** the lookup order.
- [ ] **Step 4: Run** root verify — expect PASS.
- [ ] **Step 5: Commit** `feat(markup): a context can grant handler namespaces of its own (#597)`.

### Task 4: The `records` kind and keyed `ItemsView` rows (#597, part 1)

**Files:**
- Modify: `markup/property.go` (`propKinds` row `"records": bindKindOf[[]map[string]any]("records")`), `control/value.go` (`KindOf` case and `KindRecords`), `catalog.go` (`declKind` case), `proto/gooey/control/v1/types.proto` (`TypedValue` case `Records records_value = 9;` with `message Records { repeated Record rows = 1; } message Record { map<string, TypedValue> fields = 1; }`), regenerate; `components/itemsview.go` (`Key` attribute naming the record field used as the row key; default: the row index).
- Test: `markup/property_test.go`, `control/value_test.go`, `components/itemsview_test.go`.

**Interfaces:**
- Produces: kind name `"records"`, Go type `[]map[string]any`; `control.KindRecords`; `ItemsView.Key string`; `components.RecordsSource(p *prop.Property[[]map[string]any]) *prop.Property[ItemSource]`.

- [ ] **Step 1: Write the failing tests** `TestRecordsKindBindsAList`, `TestRecordsRoundTripTypedValue`, `TestItemsViewKeyNamesTheRowKey`.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** the row first, then the wire case, then `Key`.
- [ ] **Step 4: Run** root and `grpc` verify — expect PASS.
- [ ] **Step 5: Commit** `feat(markup): a records kind for lists of rows (#597)`; open the PR `Refs #597` (part 1).

### Task 5: Role set v1 and served-markup validation (#598)

**Files:**
- Create: `serve/roles.go`, `serve/validate.go`, `docs/specs/2026-12-19-role-set-v1.md`
- Test: `serve/validate_test.go`

**Interfaces:**
- Consumes: Task 1's roles.
- Produces:
  - `const RoleSetVersion = 1`; `var RoleSetV1 []gooey.Role` (every role but `RoleNone`).
  - `type Kind string` with `KindPage`, `KindSheet`, `KindNotification`.
  - `func Validate(src []byte, kind Kind, ctx *markup.Context) error`: loads the markup with `ctx`, then refuses any element outside the role set (`Canvas`, `KeyBinding`, `MenuBar`, `Companion`, `FileWatcher`, `ColorPicker`, `Sparkline`, `ToastHost`, `Tooltip`, `AdornmentLayer`, `DragGhost`, `StatusBar`, `ButtonBar`, `TypeAhead`, `Timer`); for `KindNotification` also refuses anything but one title `Text`, one body `Text`, at most one `Image`, at most one `ProgressBar`, and at most three `Button`s. Errors name the element and the rule.

- [ ] **Step 1: Write the failing tests** `TestValidateAcceptsEveryRoleSetElement`, `TestValidateRefusesTerminalOnlyElements` (one sub-test per refused element), `TestValidateNotificationShape` (four buttons refused; two body texts refused), `TestValidateMissingValueIsALoadError`.
- [ ] **Step 2: Run** `go test ./serve` — expect FAIL.
- [ ] **Step 3: Implement**, and write the decision record: the role table (spec §5.2), the hints, the style tokens (`accent`, `warn`, `muted`, `success`), and the rule that a new role or hint is a new role-set version.
- [ ] **Step 4: Run** root verify — expect PASS.
- [ ] **Step 5: Commit** `feat(serve): role set v1 and served-markup validation (#598)`; open the PR `Closes #598`.

### Task 6: The semantic tree builder with deterministic ids (#596)

**Files:**
- Create: `serve/node.go`, `serve/build.go`
- Test: `serve/build_test.go`

**Interfaces:**
- Consumes: `gooey.SemanticsOf`, `markup.Build`, `components.ItemsView` with `Key`.
- Produces:
  - `type Node struct { ID string; Role gooey.Role; Name string; Value any; States gooey.States; Hints map[string]any; Actions []Action; Style string; Children []*Node }`.
  - `type Action struct { Kind string; Name string }` with kinds `"invoke"` (a bound command), `"set"` (an input that takes `set_value`).
  - `func Tree(root gooey.Component, names map[gooey.Component]string) *Node`.
- ID rule: root is `"r"`; a child's id is its parent's id + `"/"` + segment, where segment is the markup `Name` when set, else the child's index; an `ItemsView` row's segment is `"k:" + key`. `ItemsView` contributes one `RoleItem` child per item in its source (the whole list, not the terminal window), each built from its `ItemTemplate`. Components with `RoleNone` and one child are folded into that child; with several, they appear as `RoleNone` grouping nodes.

- [ ] **Step 1: Write the failing tests** `TestTreeIdsAreDeterministic` (build twice, `reflect`-free deep compare via a canonical JSON dump), `TestItemsViewRowsKeepTheirIdsAcrossReorder`, `TestNamedElementIdUsesName`, `TestTreeHasNoTerminalOnlyNodes`, `TestImageNodeCarriesBlobRefNotBytes`.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** `Tree`.
- [ ] **Step 4: Run** root verify — expect PASS.
- [ ] **Step 5: Commit** `feat(serve): the semantic tree with deterministic ids (#596)`.

### Task 7: Tree diffs (#596)

**Files:**
- Create: `serve/diff.go`
- Test: `serve/diff_test.go`

**Interfaces:**
- Consumes: Task 6's `Node`.
- Produces:
  - `type Op struct { Op string; ID string; Parent string; Index int; Node *Node; Fields map[string]any }` with ops `"insert"`, `"remove"`, `"move"`, `"update"`.
  - `func Diff(old, new *Node) []Op` and `func Apply(tree *Node, ops []Op) (*Node, error)` (the reference applier clients mirror).
- Rules: match nodes by id; `update` carries only changed fields (`name`, `value`, `states`, `hints`, `actions`, `style`); a role change is `remove` plus `insert`; ops are ordered removes, then moves and inserts parent-first by index, then updates.

- [ ] **Step 1: Write the failing tests** `TestDiffApplyRoundTrips` (for a table of old/new pairs, `Apply(old, Diff(old, new))` equals `new`), `TestDiffOfEqualTreesIsEmpty`, `TestDiffUpdateCarriesOnlyChangedFields`, `TestDiffRoleChangeIsRemoveInsert`.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement** a keyed child-list diff per parent.
- [ ] **Step 4: Run** root verify — expect PASS.
- [ ] **Step 5: Commit** `feat(serve): semantic tree diffs (#596)`.

### Task 8: The headless session: open, acts, commands, capabilities (#596)

**Files:**
- Create: `serve/session.go`, `serve/act.go`, `serve/capability.go`
- Test: `serve/session_test.go`

**Interfaces:**
- Consumes: Tasks 3-7.
- Produces:
  - `type Surface struct { ID string; Kind Kind; Version, Revision int64; Markup []byte; Values map[string]any }`.
  - `type Hello struct { Client string; RoleSetVersion int; Capabilities []string }`.
  - `type Config struct { OnCommand func(surfaceID, name string, args []string) error; Styles map[string]render.Style }`.
  - `func Open(s Surface, h Hello, cfg Config) (*Session, error)` — refuses `h.RoleSetVersion < RoleSetVersion`; validates with `Validate`; builds with a context whose `Providers` hold the `serve` namespace (URI `wonderforge.io/gooey/serve`, function `Command`) and one proxy namespace per hello capability (URI `wonderforge.io/gooey/cap/<capability>`).
  - `func (s *Session) Snapshot() (*Node, int64)`.
  - `type Act struct { SurfaceID string; RevisionSeen int64; NodeID string; Invoke string; SetValue *string; CapabilityResult *CapabilityResult; Dismissed bool }`, `type CapabilityResult struct { RequestID, Value string }`.
  - `type Result struct { Revision int64; Ops []Op; Requests []CapabilityRequest; Snapshot *Node }` (Snapshot set only on a refused stale act).
  - `type CapabilityRequest struct { RequestID, Capability, NodeID string; Args []string }`.
  - `func (s *Session) Apply(a Act) (Result, error)`.
  - `func (s *Session) Values() map[string]any` (the current values to persist) and `func (s *Session) Close()`.
- Behaviour: every method runs the graph on the session's own goroutine (Post then Drain on its Dispatcher). An act on a node that does not exist at the current revision returns `Result{Snapshot: …}` and an error of kind `ErrStale`. `invoke` on a node runs its bound command; a `serve:Command` calls `OnCommand`; a capability command records a `CapabilityRequest` (fresh `RequestID`) holding the call's `Target`, returned in `Result.Requests`. `capability_result` delivers `Value` into that target once; an unknown or used `RequestID` is `ErrUnknownRequest`. Each act that changes the tree bumps `Revision` and returns the diff.

- [ ] **Step 1: Write the failing tests** `TestOpenRefusesOldRoleSet`, `TestOpenRefusesMissingValue`, `TestInvokeServeCommandCallsOnCommand`, `TestSetValueUpdatesTheBoundPropertyAndDiffs`, `TestStaleActOnRemovedNodeReturnsSnapshot`, `TestStaleActOnLiveNodeApplies`, `TestCapabilityRoundTrip` (invoke → request → result → `into` target set → diff), `TestUnknownOrUsedRequestIDIsRefused`, `TestCapabilityNotInHelloFailsToLoad`, `TestTwoSessionsDoNotShareGrants`, `TestRebuildFromValuesGivesSameTree` (open, act, take `Values()`, open again with them: same snapshot and ids). Run the package under `-race`.
- [ ] **Step 2: Run** `go test -race ./serve` — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** root verify and `go test -race ./serve` — expect PASS.
- [ ] **Step 5: Commit** `feat(serve): headless sessions apply acts, commands and capability results (#596)`; open the PR `Closes #596`.

### Task 9: The `gooey.serve.v1` contract and gRPC binding (#597, part 2)

**Files:**
- Create: `proto/gooey/serve/v1/serve.proto`, `docs/specs/2026-12-19-serve-contract.md`; regenerate (`grpc/gen/gooey/serve/v1`, `clients/python`, `clients/ts`); `grpc/serve.go` (conversions and a reference server).
- Test: `grpc/serve_test.go`

**Interfaces:**
- Consumes: Task 8's `serve` types; `control.v1` `TypedValue`.
- Produces: `package gooey.serve.v1` with messages `Hello`, `Surface`, `Node`, `Action`, `Op`, `Snapshot {surface, node, revision}`, `Diff {surface_id, from_revision, to_revision, repeated Op ops, repeated CapabilityRequest requests}`, `Act`, `CapabilityRequest`, `CapabilityResult`; `service Serve { rpc Open(OpenRequest) returns (Snapshot); rpc Get(GetRequest{surface_id, since_revision}) returns (GetResponse{oneof snapshot|diff}); rpc Act(Act) returns (ActResponse{oneof diff|stale_snapshot}); }`. Node values use `TypedValue`. Go: `grpc.NewServeServer(open func(serve.Surface, serve.Hello) (*serve.Session, error)) servev1.ServeServer`.

- [ ] **Step 1: Write the proto and the decision record** (message by message, the stale rule, the capability flow, the ids-only realtime note for hosts, evolution rules as `control.v1`'s). Run `buf lint`.
- [ ] **Step 2: Write the failing test** `TestServeServerRoundTrip` (bufconn: Open, Act a `set_value`, Get since the old revision returns the same diff the Act returned; a stale Act returns `stale_snapshot`).
- [ ] **Step 3: Run** `cd grpc && go test -race ./...` — expect FAIL.
- [ ] **Step 4: Generate and implement** the conversions and server.
- [ ] **Step 5: Run** the `grpc` module loop, root verify, the buf drift check — expect PASS.
- [ ] **Step 6: Commit** `feat(serve): the gooey.serve.v1 contract and its gRPC binding (#597)`; open the PR `Closes #597`.

### Task 10: The conformance suite (#599)

**Files:**
- Create: `conformance/README.md` (the fixture format), `conformance/server/<case>/{page.gooey,values.json,hello.json,acts.json}` and `conformance/server/<case>/want/{0.snapshot.json,<n>.result.json}`; `conformance/client/<case>/{snapshot.json,diffs.json,want.dump.json,taps.json,want.acts.json}`; `conformance/conformance_test.go`.
- Test: `conformance/conformance_test.go`

**Interfaces:**
- Consumes: Tasks 6-9 (JSON uses the proto's JSON mapping of `Node`, `Op`, `Act`).
- Produces: the fixture format the React and .NET clients run (#600, #601). The client dump is a pre-order list of `{id, role, name, value, states}`.

- [ ] **Step 1: Write the cases**: one per role; a list reorder by key; a field `set_value` with `Validate` giving `invalid`; a capability round trip; a notification surface; refusal cases (unknown role in a client snapshot, a newer role-set version, a capability not granted).
- [ ] **Step 2: Write the failing test** `TestServerConformance` (runs each server case through `serve.Open` and `Apply`, compares with `want/`; `-update` rewrites goldens) and `TestClientFixturesMatchServer` (each client case's `snapshot.json` plus `diffs.json`, applied with `serve.Apply`, gives the tree whose dump is `want.dump.json`).
- [ ] **Step 3: Run** — expect FAIL; generate goldens with `-update`; review each by hand.
- [ ] **Step 4: Run** root verify — expect PASS.
- [ ] **Step 5: Commit** `test(serve): the served-UI conformance suite (#599)`; open the PR `Closes #599`.
