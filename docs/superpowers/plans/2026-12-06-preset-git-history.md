# Presets in a git repository, with history and restore (#9989) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every version of every ScadBuddy filament preset is one commit in the git repository `data/filament-presets`, with its author and message, and a person or the agent can restore an old version as a new one.

**Architecture:** Postgres stays the record of versions (`filament_preset_versions`); every write path already ends in `sb_presets.create_on` or `version_on`. After a write's transaction commits, `commit_pending` commits each version row that has no commit yet, in order, and stores its sha on the row. The same function backfills at the API's start and runs as a housekeeping sweep, so a crash between a write and its commit is repaired. Go core reads `commit` and `message` from the version rows; it never reads git. Restore is a new `library` activity run by Go's `LibraryRun`, as copy and edit are.

**Tech Stack:** Python 3.12 (psycopg, Temporal activities, `core/gitrepo.py`), Go (`tools/go/core/internal/filamentpresets`), TypeScript (agent tools, React frontend), Postgres migration.

**Spec:** `docs/superpowers/specs/2026-12-06-preset-forks-design.md` (G1, "Repository", "Testing"). Epic #9993.

## Global Constraints

- Repository root `data/filament-presets` (`core/paths.py` `presets`), a `GitRepo` subclass `PresetHistory` modelled on `flows/repository.py` `FlowHistory`; every API replica commits to the one repository on the share, under a Postgres repo coordinator.
- Layout: `filament/<id>.json` by the stable `sb-<id>`, never by name. The file is the version's stored document, `json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n"`.
- Trailers: `ScadBuddy-Preset: sb-<id>`, `ScadBuddy-Preset-Version: <n>`, and `ScadBuddy-Agent-Principal: <made_by>` (`core/authorship.py` `PRINCIPAL_TRAILER`) when `made_by` is one printable token. The commit date is the version's `made_at`.
- A commit message is the writer's `message`, else one that says what the write did: `Create sb-<id> "<name>"`, `Edit sb-<id> "<name>"`, `Restore sb-<id> to version <n>`, `Import sb-<id> from 3DFP`, `Import sb-<id> from Bambuddy`.
- Credential keys never reach git: the stored document is already stripped (`core/credentials.py`); `commit_pending` strips again before it writes a file.
- Only the API process runs git (it holds the data volume). Go core reads `commit` and `message` from Postgres only.
- Bytes other processes read stay blobs; git is history. No push to a remote (spec non-goal).
- Docs and comments follow the root CLAUDE.md "Writing docs and comments": no counts, no line numbers, no "currently".
- New backend routes are Go (#7667); the restore's write is a Python activity because the API alone holds the database and the repository.
- Local test runs: only the changed tests, serially (owner, 2026-11-28).

## Rulings

- A restore whose document equals the current one makes no version and no commit (`version_on` returns `None` on an equal sha256, as an edit that changes nothing does). The spec's "`--allow-empty` for a restore of the current one" is not built: a commit with no version is the spec's own anti-goal. Cost if wrong: a restore of the current version leaves no record.
- Git is written after the Postgres transaction commits, never inside it: a write never waits on git, and `commit_pending` repairs any gap.

## Review Focus

1. A version written while git is unavailable (no `git`, the share read-only): the write still succeeds and the version gets its commit at the next `commit_pending`. Test in Task 2.
2. Two replicas running `commit_pending` at once: each version is committed exactly once. Test in Task 1.
3. A crash after the git commit and before the row's `commit` is stored: the next run finds the commit by its trailers and records it, and makes no second commit. Test in Task 1.
4. Restore of the current version: answers `changed: false` and makes no version and no commit. Test in Task 3.
5. A preset name with quotes, newlines or non-ASCII text in the default message: the message stays one subject line. Test in Task 1.

---

### Task 1: The repository and `commit_pending`

**Files:**
- Create: `backend/scadbuddy/migrations/<UTC stamp>_filament_preset_commits.sql`
- Create: `backend/scadbuddy/filament/preset_history.py`
- Modify: `backend/scadbuddy/core/paths.py` (`presets`), `backend/scadbuddy/library/repo_lock.py` (`presets_coordinator`)
- Test: `backend/tests/filament/test_preset_history.py`

**Interfaces:**
- Produces: `PresetHistory(root: Path, *, timeout: float, coordinator: RepoCoordinator | None)`; `preset_path(preset_id: int) -> str` (`"filament/<id>.json"`); `async def commit_pending(history: PresetHistory, pool: ConnectionPool[Conn], blobs: BlobStore, *, limit: int = 500) -> int` (versions committed); `presets_coordinator(conninfo: str) -> PgRepoCoordinator`; `PRESET_TRAILER = "ScadBuddy-Preset"`, `PRESET_VERSION_TRAILER = "ScadBuddy-Preset-Version"`.
- Migration adds to `filament_preset_versions`: `commit text`, `message text`, and a partial index `WHERE commit IS NULL`; creates `presets_repo_head` with the same definition as `flows_repo_head`.

- [ ] **Step 1: Write the failing tests** (`requires_git`, `requires_postgres`)

```python
def test_each_version_is_one_commit_with_its_trailers_and_date(...):
    # two presets, sb-1 at v1 and v2, sb-2 at v1, made_at increasing
    assert await commit_pending(history, pool, blobs) == 3
    log = history.log_for(preset_path(1))  # or git log --format via history._out
    assert [c.trailers["ScadBuddy-Preset-Version"] for c in log] == ["2", "1"]
    assert log[0].trailers["ScadBuddy-Preset"] == "sb-1"
    assert log[0].author_date == made_at_v2
    assert json.loads(history.read_at(log[0].commit, preset_path(1))) == doc_v2
    assert all(row["commit"] for row in versions(pool))

def test_a_second_run_commits_nothing(...):
    await commit_pending(...); assert await commit_pending(...) == 0

def test_a_commit_whose_row_was_not_updated_is_found_not_made_again(...):
    # commit, then set commit = NULL on one row (the crash)
    assert await commit_pending(...) == 0
    assert row["commit"] == the_original_sha and history.commit_count() == 3

def test_two_runs_at_once_commit_each_version_once(...):
    # two PresetHistory objects on one root, one coordinator table; asyncio.gather
    assert history.commit_count() == 3

def test_the_default_message_is_one_line(...):
    # name 'Silk "red"\nline 2 é'
    assert subject == 'Create sb-1 "Silk \\"red\\" line 2 é"' and "\n" not in subject

def test_a_credential_key_never_reaches_the_file(...):
    # blob holds {"print_host": "x", ...}; the committed file has no print_host
```

- [ ] **Step 2: Run them; they fail** — `uv run --frozen pytest tests/filament/test_preset_history.py -v` → import error.

- [ ] **Step 3: Implement.** `commit_pending` reads up to `limit` rows `WHERE commit IS NULL ORDER BY made_at, preset_id, version` with the preset's name and the row's `message`, reads each blob, then under `history.write_lock()`: for each row, looks for a commit carrying both trailers (`git log --all --format=%H --grep` on both trailer lines, fixed strings); found, it records that sha; else it writes the file and calls `history.commit(message, path, trailers=[...], allow_empty=True, date=made_at)`; then `UPDATE filament_preset_versions SET commit = %s WHERE preset_id = %s AND version = %s AND commit IS NULL`. The default message: the version's own `message` if set, else `Create …` for version 1 and `Edit …` after it (Task 3 and Task 2 store the specific messages in `message`). Quote the name with `json.dumps` and replace control characters with spaces.

- [ ] **Step 4: Run them; they pass.**

- [ ] **Step 5: Commit** — `feat(filament): preset versions as commits in data/filament-presets (#9989)`.

### Task 2: Every write path commits; backfill at start; the sweep

**Files:**
- Modify: `backend/scadbuddy/filament/preset_writes.py` (after `_write` commits, before the mirror), `backend/scadbuddy/filament/profile_fetch.py` (`import_run`, after its transaction), `backend/scadbuddy/filament/sb_presets.py` (`import_presets`, `refresh_bambuddy`, `adopt_held`: after their transactions), `backend/scadbuddy/slicing/component.py` (start: one `commit_pending` loop until it returns 0, beside `adopt_at_start`, on one replica by a try-lock like `ADOPT_LOCK`), `backend/scadbuddy/workflows/housekeeping.py` (`PRESET_HISTORY_SWEEP = "housekeeping_commit_preset_versions"` in `SWEEPS`), `backend/scadbuddy/main.py` (the `PresetHistory` on the app state, passed to the preset write activities and the sweep), `backend/CLAUDE.md` (the `sb_presets.py` entry: one sentence on `data/filament-presets` and `commit_pending`)
- Test: `backend/tests/filament/test_preset_writes.py`, `test_presets_import.py`, `tests/test_housekeeping*.py` (whichever lists `SWEEPS`)

**Interfaces:**
- Consumes: Task 1's `commit_pending`, `PresetHistory`.
- Produces: `preset_write_activities(pool, blobs, settings, history: Callable[[], PresetHistory | None])`; `PresetWritten.commit: str | None`.

- [ ] **Step 1: Failing tests:** `test_an_edit_answers_its_commit` (the reply's `commit` equals the row's and the file holds the edited document); `test_a_copy_commits_version_1`; `test_a_3dfp_import_commits_each_preset_it_wrote`; `test_a_bambuddy_refresh_commits_the_new_version`; `test_an_edit_succeeds_when_git_fails` (a `PresetHistory` whose `commit` raises `GitError`: the edit answers `changed: true`, `commit: None`, the row's `commit` stays NULL, and a later `commit_pending` fills it); `test_the_sweep_commits_what_is_pending`.
- [ ] **Step 2: Run; they fail.**
- [ ] **Step 3: Implement.** A failure of `commit_pending` after a write is logged and never fails the write (as a mirror failure never does); the reply's `commit` is read back from the row.
- [ ] **Step 4: Run; they pass.** Also `tests/filament/test_preset_mirror.py`, unchanged.
- [ ] **Step 5: Commit** — `feat(filament): every preset write commits, with a backfill and a sweep (#9989)`.

### Task 3: Messages and restore (Python)

**Files:**
- Modify: `backend/scadbuddy/filament/preset_writes.py`, `backend/scadbuddy/filament/sb_presets.py` (`create_on`, `version_on` take `message: str | None = None` and store it)
- Test: `backend/tests/filament/test_preset_writes.py`

**Interfaces:**
- Produces: `PresetCopyInput.message` and `PresetEditInput.message`: `str | None`, 1 to 2000 characters; the first line is the subject (at most 200 characters, else `invalid_input`). `RESTORE_ACTIVITY = "filament_preset_restore"` in `PRESET_WRITE_ACTIVITIES`; `PresetRestoreInput(preset_id: int, version: int > 0, expected_version: int > 0, message: str | None, actor: str, idempotency_key: str)`; the reply is `PresetWritten`. Refusals: `not_manual`, `version_moved` (with `current_version`), `version_not_found`, `preset_not_found`, `idempotency_key_reused`.

- [ ] **Step 1: Failing tests:** `test_an_edit_keeps_its_message_as_the_commit_subject`; `test_a_restore_makes_a_new_version_with_the_old_document` (v1 doc A, v2 doc B, restore v1 → v3 holds A, its message `Restore sb-<id> to version 1`, the mirror sent); `test_a_restore_of_the_current_document_changes_nothing` (`changed: false`, no version, no commit); `test_a_restore_of_a_missing_version_is_version_not_found`; `test_a_restore_at_an_old_expected_version_is_version_moved`; `test_a_restore_of_a_3dfp_preset_is_not_manual`; `test_a_restore_repeated_with_its_key_answers_the_stored_reply`; `test_a_message_with_a_200_plus_character_subject_is_invalid_input`.
- [ ] **Step 2: Run; they fail.**
- [ ] **Step 3: Implement** `restore_preset` beside `edit_preset`, through `idempotent_write` under route `RESTORE_ROUTE`, `lock_presets_on`, the row `FOR UPDATE`, the old version's blob reused as the new version's (`version_on` with its key and sha256).
- [ ] **Step 4: Run; they pass.**
- [ ] **Step 5: Commit** — `feat(filament): commit messages and restore of a preset version (#9989)`.

### Task 4: Go core: restore route, message, commit on versions

**Files:**
- Modify: `tools/go/core/internal/filamentpresets/filamentpresets.go` (`restorePath = detailPath + "/restore"`, `POST`), `writes.go` (`restore`, and `message` accepted by copy and edit), `detail.go` (`Version.Commit *string`, `Version.Message *string`)
- Test: `writes_test.go`, `detail_test.go`; `tools/go/core/README.md` (the route)

**Interfaces:**
- Consumes: Task 3's activity name and input shape.
- Produces: `POST /api/v1/filament/presets/{id}/restore` with `Idempotency-Key`, body `{version, expected_version, message?}`, answers as the edit does; detail `versions[]` gain `commit` and `message`.

- [ ] **Step 1: Failing tests:** `TestRestoreStartsItsActivity` (workflow id `keyedID("restore", …)`, activity `filament_preset_restore`, input carries `version`, `expected_version`, `message`, `actor`, `idempotency_key`); `TestRestoreRefusesAVersionThatIsNotAPositiveInteger` (422 `invalid_input`); `TestEditPassesItsMessage`; `TestAMessageThatIsNotTextIsRefused`; `TestDetailListsEachVersionsCommitAndMessage`.
- [ ] **Step 2: Run; they fail** — `cd tools/go && go test ./core/internal/filamentpresets/...`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** Also `gofmt -l` and `go vet ./core/...`.
- [ ] **Step 5: Commit** — `feat(core): restore a preset version and pass commit messages (#9989)`.

### Task 5: Agent tools

**Files:**
- Modify: `agent/src/tools/filament.ts` (`filament_preset_restore`, outward, approved first; `message` on `filament_preset_copy` and `filament_preset_update`; `filament_preset_get`'s description names `commit` and `message` on versions), `agent/src/tools/coverage.ts` if it lists routes
- Test: the agent's filament tool tests (beside the existing `filament_preset_update` tests)

- [ ] **Step 1: Failing tests:** the restore tool posts to `/filament/presets/{id}/restore` with an `Idempotency-Key` and the body, and is tiered outward; `message` passes through on copy and update; the route coverage test lists the restore route.
- [ ] **Step 2: Run; they fail** — `cd agent && pnpm exec vitest run <test files>` (after `pnpm gen:api`).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`.
- [ ] **Step 5: Commit** — `feat(agent): restore a preset version, and commit messages (#9989)`.

### Task 6: The preset page

Load `frontend-design:frontend-design` first.

**Files:**
- Modify: `frontend/src/pages/filament/PresetPage.tsx` (each version shows its message and short commit; a manual preset's older version has "Restore this version", which opens a confirm with an optional message and calls the restore; the edit form gets an optional "Commit message" field), the msw handlers for the presets routes (`frontend/src/mocks/`)
- Test: `frontend/src/pages/filament/PresetPage.test.tsx`, `frontend/e2e/presets.spec.ts`

- [ ] **Step 1: Failing tests:** `shows each version's message and short commit`; `restores an older version with a message and shows the new version`; `offers no restore on the current version or on a preset that is not manual`; `sends the edit's commit message`; the Playwright spec restores a version on the mocks.
- [ ] **Step 2: Run; they fail** — `cd frontend && pnpm gen:api && pnpm exec vitest run src/pages/filament/PresetPage.test.tsx`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`, `pnpm lint`, and `pnpm exec playwright test e2e/presets.spec.ts`.
- [ ] **Step 5: Commit** — `feat(frontend): preset history with messages and restore (#9989)`.
