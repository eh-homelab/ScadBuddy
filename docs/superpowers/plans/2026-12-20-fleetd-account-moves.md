# fleetd approves account moves: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After fleetd rotates or installs a login, live sessions of another account continue without Claude Code's account dialog.

**Architecture:** A new `claudecreds.ApproveAccountMoves` adds `approvedAccountMoves` entries to `.claude.json`, written like `UpdateOAuthAccount`. `Rotator.oauthAccount` (step 6) calls it.

**Tech Stack:** Go, `tools/go/claudecreds`, `tools/go/fleetd/internal/rotator`.

**Spec:** `docs/superpowers/specs/2026-12-20-fleetd-account-moves-design.md` (issue #10960)

## Global Constraints

- Key format, exactly: `login:<from accountUuid>:<from organizationUuid>>login:<to accountUuid>:<to organizationUuid>`, value `true`.
- Every other key and every existing approval in `.claude.json` stays unchanged.
- Best effort: a failure only logs (`slog.Warn`) and changes nothing else in the rotation.
- No log or error names a token or the file's contents.
- Tests use `t.TempDir()` only: never the real `~/.claude.json`.

## Review Focus

- A `knownAccounts` entry that has no `organizations`, or whose value is not an object: skip it, do not fail. (Task 1 test `TestApproveAccountMovesSkipsMalformedAccounts`.)
- The target account appears in `knownAccounts`, in the same organization: no self-move key; with another organization of that account, add the key. (Task 1 test `TestApproveAccountMovesAddsEveryOtherPair`.)
- All approvals already present: the file is not written, so mtime and bytes stay the same. (Task 1 test `TestApproveAccountMovesWritesNothingWhenApproved`.)
- The new login has no organization uuid: approve nothing, and write nothing. (Task 2 test.)
- Claude Code rewrites the file between fleetd's write and its re-read: retry, at most 3 more times, then `ErrRaceLost`. (Task 1 race tests.)

---

### Task 1: `claudecreds.ApproveAccountMoves`

**Files:**
- Modify: `tools/go/claudecreds/login.go` (after `UpdateOAuthAccount`)
- Modify: `tools/go/claudecreds/README.md` (the list item after `UpdateOAuthAccount`)
- Test: `tools/go/claudecreds/login_test.go`

**Interfaces:**
- Produces: `func ApproveAccountMoves(homeJSONPath, toAccount, toOrg string) (added int, err error)`. `added` is how many approvals it wrote. It reuses `readObject`, `setMember`, `getMember`, `encodeObject`, `writeAtomic` and the `afterOAuthWrite` test hook, and returns `ErrRaceLost` as `UpdateOAuthAccount` does.

- [ ] **Step 1: Write the failing tests** in `login_test.go`, with a fixture whose `knownAccounts` is `{"a1":{"organizations":{"o1":"One"}},"a2":{"organizations":{"o1":"One","o2":"Two"}},"b2":{"organizations":{"o1":"One"}}}`, plus `"approvedAccountMoves":{"login:x:y>login:z:w":true}` and `"numStartups":7`:
  - `TestApproveAccountMovesAddsEveryOtherPair`: `ApproveAccountMoves(p, "b2", "o1")` returns `added == 3`. The file's `approvedAccountMoves` has exactly these keys, each `true`: `login:x:y>login:z:w`, `login:a1:o1>login:b2:o1`, `login:a2:o1>login:b2:o1`, `login:a2:o2>login:b2:o1`. `numStartups` is still 7, and the mode is still 0644.
  - `TestApproveAccountMovesWritesNothingWhenApproved`: a second call returns `added == 0` and `err == nil`, and the file's bytes and mtime are unchanged.
  - `TestApproveAccountMovesNoKnownAccounts`: on `homeFixture` (no `knownAccounts`), it returns `0, nil`, and the bytes are unchanged.
  - `TestApproveAccountMovesSkipsMalformedAccounts`: `knownAccounts` is `{"a1":"x","a3":{},"a4":{"organizations":{"o1":"One"}}}`. It returns `added == 1`, with key `login:a4:o1>login:b2:o1`.
  - `TestApproveAccountMovesRetriesAfterARace` and `TestApproveAccountMovesRaceLost`: the same shape as the `UpdateOAuthAccount` race tests, with the hook restoring the fixture. The first test ends with every key present after 2 writes. The second returns `ErrRaceLost` after 4 writes.

- [ ] **Step 2: Run** `cd tools/go/claudecreds && go test -run ApproveAccountMoves ./...`. Expected: FAIL, `undefined: ApproveAccountMoves`.

- [ ] **Step 3: Implement `ApproveAccountMoves`.** Parse `knownAccounts` as `map[string]json.RawMessage`, and each entry's `organizations` as `map[string]json.RawMessage`. Skip an entry that does not parse, and skip the pair (toAccount, toOrg) itself. Iterate in sorted order so that writes are deterministic. Write only when a wanted key is missing or not `true`. After the write, re-read the file. While a wanted key is missing, retry at most 3 times. Then return `ErrRaceLost` wrapped with the path, as `UpdateOAuthAccount` does. With an empty `toAccount` or `toOrg`, return `0, nil` and do not read the file.

- [ ] **Step 4: Run** `go test -race ./...` in `tools/go/claudecreds`. Expected: PASS.

- [ ] **Step 5: README.** Add a list item after `UpdateOAuthAccount`. It says that `ApproveAccountMoves(path, account, org)` adds Claude Code's "don't ask again" answer to the account dialog (`approvedAccountMoves`, the key format above) from every account and organization in `knownAccounts` to the given one, writes as `UpdateOAuthAccount` does, and writes nothing when all are present.

- [ ] **Step 6: Commit** `feat(claudecreds): ApproveAccountMoves writes Claude Code's account-move approvals (#10960)`.

### Task 2: the rotator approves after each rotation and install

**Files:**
- Modify: `tools/go/fleetd/internal/rotator/rotator.go` (`oauthAccount`)
- Modify: `tools/go/fleetd/README.md` (rotation step 6)
- Test: `tools/go/fleetd/internal/rotator/rotator_test.go`

**Interfaces:**
- Consumes: `claudecreds.ApproveAccountMoves(homeJSONPath, toAccount, toOrg string) (int, error)` from Task 1.

- [ ] **Step 1: Write the failing test.** In the rotation test that already checks `.claude.json` `oauthAccount` (its account is `acct-b`, its organization is `org-new`), seed `.claude.json` with `"knownAccounts":{"acct-a":{"organizations":{"org-old":"Old"}}}`. Assert that `approvedAccountMoves["login:acct-a:org-old>login:acct-b:org-new"] == true` and that `numStartups` is still 3. Add `TestRotationNoOrgApprovesNothing`: when the new lease has no organization in its row or its login, `.claude.json` has no `approvedAccountMoves` key.

- [ ] **Step 2: Run** `cd tools/go/fleetd && go test -run 'Rotat' ./internal/rotator/`. Expected: FAIL on the missing approval.

- [ ] **Step 3: Implement.** In `oauthAccount`, after `UpdateOAuthAccount`, call `ApproveAccountMoves(d.homeJSON, id, org)` with the account and organization written into `acct`. Skip the call when the organization is empty. On an error, `slog.Warn("fleetd: approving Claude Code's account moves failed; a session of another account may wait at its account dialog", "config_dir", d.path, "err", err)`. When `added > 0`, `slog.Info("fleetd: approved Claude Code's account moves to the new login", "config_dir", d.path, "added", added)`. Move the early `return` for an empty account so that it covers both calls.

- [ ] **Step 4: Run** `go vet ./... && go test -race ./internal/rotator/` in `tools/go/fleetd`, and `gofmt -l .` at `tools/go`. Expected: PASS, and gofmt lists nothing.

- [ ] **Step 5: README.** Replace step 6 with this text: "Set `oauthAccount` in `.claude.json`, best effort, at most 3 tries (`claudecreds.UpdateOAuthAccount`): `accountUuid`, `organizationUuid` and `emailAddress`. Then approve Claude Code's account moves to the new login (`claudecreds.ApproveAccountMoves`, #10960): without them, a live session of another account sends nothing and waits at Claude Code's account dialog. fleetd approves the move from every account and organization in the file's `knownAccounts`, in any organization." Keep the step's existing sentence on which file is `.claude.json`.

- [ ] **Step 6: Commit** `fix(fleetd): approve Claude Code's account moves after a rotation (#10960)`.
