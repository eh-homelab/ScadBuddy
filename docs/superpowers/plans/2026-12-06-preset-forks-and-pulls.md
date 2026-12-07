# Preset forks and pulls (#9990) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A ScadBuddy filament preset can be a fork of another preset (its base): it keeps only its own keys and a pin of the base version, slices with the base's document at the pin under its own keys, shows when the base has moved and what moved, and takes the base's changes only through a pull a person makes, key by key for conflicts.

**Architecture:** Python's write activities merge once at write: a fork's version blob is the merged document, so every reader (the native slicer's `Profiles.own`, the mirror, Go's views) reads a whole document as today. The preset row and each version row carry the pin (`base_id`, `base_version`) and the fork's `own_keys`; the git file of a fork version holds only its own keys and a `_scadbuddy` header. Go core computes `behind`, `changes` and `conflicts` from two stored base blobs, and starts the four new writes (fork, pull, detach, re-base) through `LibraryRun`, as it starts copy, edit and restore.

**Tech Stack:** Python 3.12 (psycopg, Temporal activities, `core/gitrepo.py`), Go (`tools/go/core/internal/filamentpresets`), TypeScript (agent tools, React frontend, msw mocks, Playwright), Postgres migration.

**Spec:** `docs/superpowers/specs/2026-12-06-preset-forks-design.md` (G2 to G6, "Merge at write", "Behind and pull", "Which presets may be bases and forks", "UI", "Agent", "Testing"). Epic #9993. Builds on #9989 (`docs/superpowers/plans/2026-12-06-preset-git-history.md`, PR #9996).

## Global Constraints

- A fork's merged document is computed once, in the write's Python activity, and stored as the version's blob. There is no resolver at read time and no merge in Go. Go only compares two stored blobs.
- A fork is always `source = 'manual'`. A base may be any source. Only a pull moves a fork's pin; a base edit never changes a fork.
- The reserved key `_scadbuddy` (`HEADER_KEY`) is never in a blob, a mirror, a slice or a Go answer. It is in the git file of a fork version only. An edit that sets or unsets it is 422 `key_refused` (Python and Go both).
- Credential keys are stripped (`core/credentials.py` `strip_credentials`, Go `StripCredentials`) from both sides of every merge, from every `changes`, and from every file.
- Any Bambu Studio key may be a fork's own key: no allowlist and no per-setting field (#2998).
- Writes are Python `library` activities started by Go's `LibraryRun`, one attempt each, with an `Idempotency-Key` (R12 of the presets plan): new routes are Go (#7667); only the API holds SQL (root CLAUDE.md "Database access").
- Git work runs after the transaction commits, bounded by `preset_history.WRITE_COMMIT_TIMEOUT` (`preset_writes._committed`); a git failure never fails a write.
- Go's activity timeout for every new write is `writeMirrorBound + activityMargin`, as for copy, edit and restore.
- Commit messages follow `withMessage` / `CommitMessage`: lengths in code points; 1 to 2000; no NUL; the subject (first line, less one `\r`) not blank by Python's `str.isspace` (Go `pythonSpace`, which adds U+001C to U+001F to `unicode.IsSpace`) and at most 200.
- A name is stripped with Pydantic's `strip_whitespace`, which is Unicode White_Space, the same set as Go's `strings.TrimSpace` (`nameOf`). Do not use `pythonSpace` for names.
- A route whose body did not change keeps its workflow id: copy, edit and restore send exactly the inputs they send now. In the new routes an optional field left out (`message`, `take_base`) stays out of Go's activity input and out of Python's ledger key (`_ledger_key`).
- Each preset's versions are committed in version order; a fork version is committed only after its base version has a commit.
- No workflow's commands change: the new writes are activities under Go's existing `LibraryRun`, and `commit_pending` changes only inside its activity. If a change to a workflow becomes needed, it goes behind `workflow.patched` with a recorded history.
- Migrations are new files only: `backend/scadbuddy/migrations/$(date -u +%Y%m%dT%H%MZ)_filament_preset_forks.sql`.
- Docs and comments follow the root CLAUDE.md "Writing docs and comments": no counts, no line numbers, no "currently", no history in comments.
- A test's result never depends on runner speed or the date: no real-clock budgets; inject a clock where a bound is tested.
- Local test runs: only the changed tests, serially (no `-n`). Full suites run in CI.
- Every UI task loads `frontend-design:frontend-design` first.

## Rulings

Decisions the spec left to the builder. Each line ends with its cost if wrong.

1. **Own keys, not own blobs.** A version row keeps `own_keys text[]`; a fork's own values are the merged document's values of those keys (`own_of`). The merged blob holds no header. Cost: a fork can never own the *absence* of a key; that would need a tombstone and a migration.
2. **No removal of an inherited key.** An edit's `unset` of a key the fork does not own is 422 `key_inherited` (with `key`); an `unset` of an own key returns it to the base's value. Cost: a person who needs a key gone must detach.
3. **`name` is always own, and never a change.** Every fork owns `name`. `name`, `_scadbuddy` and credential keys are left out of `changes` and `conflicts`, so a base rename does not make every fork conflict. Cost: a base rename shows as `behind` with no listed change.
4. **Depth counts stored presets.** A chain holds at most `MAX_DEPTH = 4` stored presets, the whole preset at its root included; the system preset that `inherits` names is not counted. A fifth level is 409 `depth_exceeded`. Cost: one level more than meant if the owner counted the system root; one constant.
5. **A pull names the base version it takes.** `POST …/pull` takes a required `base_version` (the base's version the person saw) beside `expected_version` and `take_base`. A base that moved since is 409 `base_moved` with `current_base_version`, so "Take the base's" never takes a value nobody saw. A `take_base` key that is not a conflict is 422 `not_a_conflict` (with `key`). A pull with the base at the pin writes nothing (`changed: false`). Cost: one more field for every caller.
6. **Fork and re-base pin what they read.** They read the base's current version before the transaction and pin that one; a base version written meanwhile leaves the new fork behind, never wrong. Cost: a fork may be born one version behind.
7. **Re-base.** The preset's own keys become `name` plus the keys of its current document that the base lacks or holds with another value; keys only the base has join the preset's document. A re-base onto the base it already has is 409 `same_base` (pull instead). A preset that is not `manual` cannot become a fork (409 `not_manual`); the spec's test "a fork of a non-`manual` preset refused" is read this way, since a base may be any source. Cost: keys only the base has change the merged document; the version's diff shows them.
8. **Archive.** No route or SQL archives or deletes a `filament_presets` row (checked 2026-12-06 with `grep -rn "DELETE FROM filament_presets\|archived" backend/scadbuddy tools/go/core`). "A base with forks cannot be archived" is held by the foreign keys `base_id` and `(base_id, base_version)` (no `ON DELETE` action), which refuse a delete of a base or of a pinned version; Task 2 tests that. Cost: the change that adds a preset archive must refuse forks itself.
9. **`kind` is #9991's.** This plan adds no `kind` column. Cost: none.
10. **Copy and restore of a fork.** A copy of a fork is a whole preset with the merged document. A restore of a fork's version restores that version's pin and own keys too, after the cycle and depth checks; a restore of a whole version on a fork detaches it. Cost: a restore can re-attach to a base; its confirm says so.
11. **`version_on` takes the pin as a required keyword** (`fork: ForkPin | None`), so no write path drops a pin by leaving it out. A version is new when its blob's sha256 or its pin (base, base version, own keys) differs. Cost: every caller names `fork=None`.
12. **`base_commit` is read at commit time.** The git header's `base_commit` is the base version row's `commit` when `commit_pending` writes the file. A fork version whose base version has no commit yet waits, with its preset's later versions, and `commit_pending` reads again after a round that made commits. Cost: a fork's commit can lag its base's by one sweep.
13. **Default messages**, stored in the version's `message` at the write, as a restore's is: `Fork sb-<id> from sb-<base> version <n>`; `Pull sb-<base> v<n> into sb-<id>, kept <k> of <c> conflicts` (just `Pull sb-<base> v<n> into sb-<id>` when `c` is 0); `Detach sb-<id> from sb-<base>`; `Rebase sb-<id> onto sb-<base> version <n>`. Trailer on a pull: `ScadBuddy-Preset-Pulled: sb-<base>@<n>`. Cost: wording only.
14. **Go's list reads blobs for forks that are behind** to give `changes` and `conflicts`: each base version's blob once per request, at most `forkReads = 8` at once. A failed read gives `changes: null`, `conflicts: null` and `changes_error` (the document code). Cost: a list with many behind forks reads more blobs.
15. **"Fork for colours" is a UI flow** over the fork route and the existing `PUT /api/v1/filament/types/{type_id}/presets`: one fork per chosen type (an `Idempotency-Key` per type, kept for the dialog's life), then each type's binding for the preset's `(printer_model, nozzle_diameter)` replaced or added with `sb-<fork id>`, so the type write keeps its `edited` events and sync nudges. It is offered only on a preset with both a printer model and a nozzle. Cost: a failure part way leaves some forks unbound; the dialog shows each type's outcome and "Try again" reuses the keys.
16. **No `filament_preset_history` tool and no History tab rework.** `filament_preset_get` (versions with `commit`, `message`, and now the pin) and `filament_preset_diff` give the history and a diff of any two versions; the page's Versions and Compare sections (#9989) are the history, and this plan adds each version's pin to them. Cost: the agent reads history through two tools.
17. **The real-stack fork seed is #9992's.** `e2e-stack/` seeds no preset today; #9992 must check `project_settings.config` on the real stack for per-part values, and seeds a fork and a pull there. This plan pins the slice with a `slicing/presets.py` unit test (Task 4). Cost: until #9992, a fork's merged values are checked end to end by unit tests only.
18. **Module layout.** The pure rules are `filament/preset_forks.py`; the four writes are `filament/preset_fork_writes.py`, with their own `FORK_ACTIVITIES`; `main._preset_write_activities` registers `PRESET_WRITE_ACTIVITIES` and `FORK_ACTIVITIES`. Go's fork reads are `forks.go`, its fork writes `forkwrites.go`. Cost: none.

## Review Focus

1. **The base moves between the page's read and the pull.** Expected: 409 `base_moved`, nothing written; the page reads again and shows the new changes and conflicts with "Keep mine" selected. Tests: Task 5 `test_a_pull_after_the_base_moved_is_base_moved`, Task 10 `reloads and shows the new changes when the base moved again`.
2. **A fork version is committed before its base version has a commit** (git down when the base was written, or the base's write lost the race for the repository). Expected: the fork version waits, then its file's header names the base commit. Test: Task 3 `test_a_fork_version_waits_for_its_base_commit`.
3. **A base renamed.** Expected: forks show `behind` with no change and no conflict; a pull keeps each fork's name. Tests: the vector case "the base renames itself" (Task 1), Task 6 `TestARenamedBaseIsBehindWithNoChange`.
4. **A restore that would close a cycle or pass the depth cap** (A was a fork of B; A was detached; B was made a fork of A; A's old version is restored). Expected: 409 `cycle`, nothing written. Tests: Task 4 `test_a_restore_that_would_close_a_cycle_is_refused`, `test_a_restore_past_the_depth_cap_is_refused`.
5. **"Fork for colours" sent again after a failure part way.** Expected: no second fork for a type that has one (same key), each type's other bindings kept. Test: Task 11 `retries only what failed, with the same keys, and keeps a type's other bindings`.

---

### Task 1: The fork rules and the shared vectors (Python)

**Files:**
- Create: `backend/scadbuddy/filament/preset_forks.py`
- Create: `backend/tests/filament/test_preset_forks.py`, `backend/tests/filament/test_preset_fork_vectors.py`
- Create: `backend/tests/fixtures/preset-fork-vectors.json` (written by the vectors test)
- Modify: `.github/scripts/select-go.sh` (add `preset-fork` to the `…-vectors` alternation), `.github/scripts/select-go.test.sh` (`expect true backend/tests/fixtures/preset-fork-vectors.json`)

**Interfaces:**
- Produces, in `preset_forks.py`:
  - `HEADER_KEY: Final = "_scadbuddy"`, `NAME: Final = "name"`, `MAX_DEPTH: Final = 4`.
  - `@dataclass(frozen=True) class ForkPin: base_id: int; base_version: int; own_keys: tuple[str, ...]` (sorted, unique, always holds `NAME`; `ForkPin.of(base_id, base_version, keys: Iterable[str]) -> ForkPin` sorts, dedupes and adds `NAME`).
  - `class KeyChange(TypedDict): key: str; before: Any; after: Any` (an absent key is `None`).
  - `clean(doc: Mapping[str, Any]) -> dict[str, Any]`: `strip_credentials`, then `HEADER_KEY` dropped.
  - `merge(base: Mapping[str, Any], own: Mapping[str, Any]) -> dict[str, Any]`: `clean(base) | clean(own)`.
  - `own_of(merged: Mapping[str, Any], own_keys: Iterable[str]) -> dict[str, Any]`: the merged values of the keys it holds.
  - `fork_changes(at_pin: Mapping, now: Mapping) -> list[KeyChange]`: over `clean` of both, `sorted(k for k in {*a, *b} if a.get(k) != b.get(k))` (the rule of `profile_fetch._changed_keys`), less `NAME`.
  - `conflicts(changes: Sequence[KeyChange], own_keys: Iterable[str]) -> list[str]`: the changed keys among the own keys, sorted.
  - `pulled(now: Mapping, own: Mapping, take_base: Collection[str]) -> tuple[dict[str, Any], tuple[str, ...]]`: own less `take_base`, merged over `now`; the merged document and the new own keys (sorted, `NAME` kept).
  - `rebased_own(doc: Mapping, base: Mapping) -> dict[str, Any]`: `NAME` plus each key of `clean(doc)` that `clean(base)` lacks or holds with another value.
  - `fork_file(merged: Mapping, pin: ForkPin, base_commit: str) -> dict[str, Any]`: `own_of(merged, pin.own_keys) | {HEADER_KEY: {"base": sb_ref(pin.base_id), "base_version": pin.base_version, "base_commit": base_commit}}`.
- Produces the file `backend/tests/fixtures/preset-fork-vectors.json`:
  `{"behind": [{"name", "at_pin", "now", "own", "take_base", "changes", "conflicts", "pulled", "pulled_own_keys"}], "chains": [{"name", "whole", "owns", "merged"}], "rebases": [{"name", "doc", "base", "own"}]}`. Go reads `behind` (Task 6).

- [ ] **Step 1: Write the failing tests** in `test_preset_forks.py`:

```python
def test_the_fork_wins_over_the_base_and_the_header_never_merges():
    assert merge({"a": "1", "b": "2", "_scadbuddy": {"x": 1}}, {"b": "3", "name": "F"}) == {"a": "1", "b": "3", "name": "F"}

def test_a_credential_key_never_merges():
    assert "printhost_apikey" not in merge({"printhost_apikey": "k"}, {"name": "F", "print_host": "h"})

def test_name_is_never_a_change():
    assert fork_changes({"name": "Old", "a": "1"}, {"name": "New", "a": "1"}) == []

def test_a_conflict_is_a_changed_key_the_fork_owns():
    changes = fork_changes({"a": "1", "b": "1"}, {"a": "2", "b": "2"})
    assert conflicts(changes, ("b", "name")) == ["b"]

def test_a_pull_keeps_a_conflict_unless_it_is_taken():
    assert pulled({"a": "2", "b": "2"}, {"name": "F", "b": "9"}, []) == ({"a": "2", "b": "9", "name": "F"}, ("b", "name"))
    assert pulled({"a": "2", "b": "2"}, {"name": "F", "b": "9"}, ["b"]) == ({"a": "2", "b": "2", "name": "F"}, ("name",))

def test_a_rebase_owns_what_differs_and_name():
    assert rebased_own({"name": "P", "a": "1", "b": "2", "c": "3"}, {"name": "B", "a": "1", "b": "9"}) == {"name": "P", "b": "2", "c": "3"}

def test_the_file_holds_the_own_keys_and_the_header():
    pin = ForkPin.of(151, 4, ["b"])
    assert fork_file({"a": "1", "b": "2", "name": "F"}, pin, "c0ffee") == {
        "b": "2", "name": "F", "_scadbuddy": {"base": "sb-151", "base_version": 4, "base_commit": "c0ffee"}}

def test_a_pin_always_owns_name_once():
    assert ForkPin.of(1, 1, ["z", "name", "z"]).own_keys == ("name", "z")
```

`test_preset_fork_vectors.py` follows `test_filament_preset_vectors.py`: it builds the file from the functions above and, with `UPDATE_PRESET_FORK_VECTORS=1`, writes it (`json.dumps(…, indent=2, ensure_ascii=False) + "\n"`), else asserts the file equals what it builds. Cases (each named): `behind`: "a value changes", "a list changes length", "the base removes a key", "the base removes a key the fork sets", "the fork sets the base's value", "a credential key", "the base renames itself", "keys beyond ASCII sort by code point" (keys `"é"`, `"z"`, `"Z"`), "nothing changed", "take the base's for one of two conflicts"; `chains`: "a chain of 4" (a whole document and three own documents, merged in turn); `rebases`: "keys only the base has join", "a key equal to the base's is not own".

- [ ] **Step 2: Run; they fail** — `cd backend && uv run --frozen pytest tests/filament/test_preset_forks.py tests/filament/test_preset_fork_vectors.py -v` → `ModuleNotFoundError: scadbuddy.filament.preset_forks`.
- [ ] **Step 3: Implement `preset_forks.py`**, then write the vectors: `UPDATE_PRESET_FORK_VECTORS=1 uv run --frozen pytest tests/filament/test_preset_fork_vectors.py`. Add `preset-fork` to `select-go.sh`'s vectors alternation and the `expect true` line to `select-go.test.sh`.
- [ ] **Step 4: Run; they pass.** Also `bash .github/scripts/select-go.test.sh`, `uv run --frozen ruff check scadbuddy/filament/preset_forks.py tests/filament`, `uv run --frozen mypy`.
- [ ] **Step 5: Commit** — `feat(filament): the fork rules and their shared vectors (#9990)`.

### Task 2: The pin in Postgres and the store

**Files:**
- Create: `backend/scadbuddy/migrations/<UTC stamp>_filament_preset_forks.sql`
- Modify: `backend/scadbuddy/filament/sb_presets.py` (`FilamentPreset`, `create_on`, `version_on`, new `chain_on`, `fork_height_on`), every caller of `version_on` (`filament/profile_fetch.py`, `sb_presets.refresh_bambuddy`, `preset_writes.py`: pass `fork=None`, or the current pin in Task 4)
- Test: `backend/tests/filament/test_sb_presets.py`

**Interfaces:**
- Consumes: Task 1's `ForkPin`.
- The migration:
  - `filament_presets` gains `base_id bigint REFERENCES filament_presets (id)`, `base_version integer`, `own_keys text[]`; `CHECK ((base_id IS NULL) = (base_version IS NULL) AND (base_id IS NULL) = (own_keys IS NULL))`, `CHECK (base_id <> id)`, `CHECK (base_id IS NULL OR source = 'manual')`, `FOREIGN KEY (base_id, base_version) REFERENCES filament_preset_versions (preset_id, version)`, and `CREATE INDEX filament_presets_forks ON filament_presets (base_id) WHERE base_id IS NOT NULL`.
  - `filament_preset_versions` gains the same three columns with the same pin CHECK and composite foreign key, and `pulled boolean NOT NULL DEFAULT false` with `CHECK (NOT pulled OR base_id IS NOT NULL)`.
  - A header comment says what each column means and that the row's pin is its current version's.
- Produces:
  - `FilamentPreset.base_id: int | None`, `base_version: int | None`, `own_keys: list[str] | None`.
  - `create_on(..., fork: ForkPin | None = None) -> int` writes the pin on the row and on version 1.
  - `version_on(conn, preset_id, *, name, key, sha256, doc, made_by, fork: ForkPin | None, pulled: bool = False, fetch_run_id=None, bb_updated_at=None, message=None) -> int | None`: `None` only when both the sha256 and the pin equal the row's; else the next version, with the pin on the row and the version row.
  - `chain_on(conn: Conn, preset_id: int) -> list[int]`: the preset and its bases, nearest first (one recursive query).
  - `fork_height_on(conn: Conn, preset_id: int) -> int`: how many fork levels hang below the preset (0 with none).

- [ ] **Step 1: Failing tests** (`requires_postgres`):
  `test_a_fork_is_made_with_its_pin` (create_on with `ForkPin.of(b, 1, [])`: the row's and version 1's `base_id`, `base_version`, `own_keys == ["name"]`);
  `test_a_new_pin_with_the_same_document_is_a_new_version` (same key and sha256, `fork=None` on a fork → version 2, pin NULL);
  `test_the_same_document_and_pin_is_no_version` (→ `None`);
  `test_a_fork_cannot_pin_a_version_its_base_lacks` (`base_version` 9 → `psycopg.errors.ForeignKeyViolation`);
  `test_a_base_with_forks_cannot_be_deleted` (`DELETE FROM filament_presets WHERE id = base` → `ForeignKeyViolation`);
  `test_a_fork_is_manual` (a fork row with `source = '3dfp'` → `CheckViolation`);
  `test_the_chain_and_the_height` (A ← B ← C: `chain_on(C) == [C, B, A]`, `fork_height_on(A) == 2`, `fork_height_on(C) == 0`).
- [ ] **Step 2: Run; they fail** — `uv run --frozen pytest tests/filament/test_sb_presets.py -v`.
- [ ] **Step 3: Implement** the migration and the store. Give every existing `version_on` caller `fork=None` (imports never touch a `manual` preset).
- [ ] **Step 4: Run; they pass.** Also `tests/filament/test_presets_import.py`, `tests/api/test_crud_profile_fetch.py`, `tests/filament/test_preset_writes.py`, unchanged, and `uv run --frozen mypy`.
- [ ] **Step 5: Commit** — `feat(filament): a preset's pin on its row and its versions (#9990)`.

### Task 3: A fork version's commit

**Files:**
- Modify: `backend/scadbuddy/filament/preset_history.py` (`_pending_rows`, `PendingVersion`, `_prepared`, `commit_pending`, `_commit_version_locked`, `_TRAILERS`, default-message helpers)
- Test: `backend/tests/filament/test_preset_history.py`

**Interfaces:**
- Consumes: Task 1's `fork_file`, `ForkPin`; Task 2's columns.
- Produces: `PULLED_TRAILER: Final = "ScadBuddy-Preset-Pulled"` (in `_TRAILERS`); `PendingVersion.pulled_from: str | None` (`"sb-<base>@<n>"`); `fork_message(base_id: int, base_version: int) -> Callable[[int], str]`, `pull_message(preset_id, base_id, base_version, kept: int, conflicts: int) -> str`, `detach_message(preset_id, base_id) -> str`, `rebase_message(preset_id, base_id, base_version) -> str` (texts in Ruling 13).
- `_pending_rows` also selects `v.base_id, v.base_version, v.own_keys, v.pulled` and the base version's commit (`LEFT JOIN filament_preset_versions b ON b.preset_id = v.base_id AND b.version = v.base_version`, as `base_commit`).
- `_prepared` returns `(pending, bad, waiting)`: a fork row whose `base_commit` is NULL puts its preset in `waiting` (logged at debug, not warning), with its later versions; a fork row's text is `fork_file(json.loads(blob), pin, base_commit)` written as `file_text` writes a document (sorted, indent 2, one newline).
- `commit_pending` reads again (`skipped` keeps only `bad`) while a round made at least one commit and left presets waiting, within `limit`.

- [ ] **Step 1: Failing tests** (`requires_git`, `requires_postgres`):
  `test_a_fork_version_commits_its_own_keys_and_the_header` (base sb-1 v1 committed; fork sb-2 v1 with own `name`, `b`: the file at the fork's commit is `{"_scadbuddy": {"base": "sb-1", "base_version": 1, "base_commit": <sb-1 v1 sha>}, "b": …, "name": …}`, and no inherited key);
  `test_a_fork_version_waits_for_its_base_commit` (base v2 and fork v1 pinned to v2 both pending, the fork's `made_at` older: one `commit_pending` commits both, base first, and the header names base v2's sha; with the base's blob lost, the fork stays uncommitted and nothing is logged at warning);
  `test_a_pull_carries_its_trailer` (a `pulled` row: `log_for(...)[0].trailers["ScadBuddy-Preset-Pulled"] == "sb-1@2"`);
  `test_a_detached_version_commits_the_whole_document`;
  `test_the_fork_messages` (each of Ruling 13's texts, `kept`/`conflicts` 0 and non-zero).
- [ ] **Step 2: Run; they fail** — `uv run --frozen pytest tests/filament/test_preset_history.py -v`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** Also `tests/test_housekeeping.py` and `tests/test_housekeeping_replay.py` (the sweep's commands do not change).
- [ ] **Step 5: Commit** — `feat(filament): a fork version commits its own keys and its pin (#9990)`.

### Task 4: Fork, and the existing writes on a fork

**Files:**
- Create: `backend/scadbuddy/filament/preset_fork_writes.py`
- Modify: `backend/scadbuddy/filament/preset_writes.py` (`_keys_allowed` refuses `HEADER_KEY`; `_edit_once` and `_restore_once` keep or check the pin; `_parsed` bound to `BaseModel`; `KEY_INHERITED`), `backend/scadbuddy/main.py` (`_preset_write_activities` adds `preset_fork_activities`)
- Test: `backend/tests/filament/test_preset_fork_writes.py` (new), `backend/tests/filament/test_preset_writes.py`, `backend/tests/slicing/test_presets.py`

**Interfaces:**
- Consumes: Tasks 1 to 3. The helpers of `preset_writes.py` (`_parsed`, `_replayed`, `_write`, `_or_replayed`, `_committed`, `_mirrored`, `_locked_row`, `_editable`, `_refused`, `_ledger_key`, `PresetName`, `CommitMessage`, `PresetWritten`), imported as they are named.
- Produces, in `preset_fork_writes.py`:
  - `FORK_ACTIVITY = "filament_preset_fork"`, `PULL_ACTIVITY = "filament_preset_pull"`, `DETACH_ACTIVITY = "filament_preset_detach"`, `REBASE_ACTIVITY = "filament_preset_rebase"`; `FORK_ACTIVITIES` (that order); routes `FORK_ROUTE = "POST /filament/presets/{preset_id}/fork"`, `PULL_ROUTE`, `DETACH_ROUTE`, `REBASE_ROUTE` alike.
  - Codes: `NOT_A_FORK = "not_a_fork"`, `BASE_MOVED = "base_moved"` (detail: the base's current version), `CYCLE = "cycle"`, `DEPTH_EXCEEDED = "depth_exceeded"`, `SAME_BASE = "same_base"`, `NOT_A_CONFLICT = "not_a_conflict"` (detail: the key, `_shown`), `BASE_NOT_FOUND = "base_not_found"`. In `preset_writes.py`: `KEY_INHERITED = "key_inherited"` (detail: the key).
  - `PresetForkInput(preset_id: int, name: PresetName, message: CommitMessage | None = None, actor: str, idempotency_key: str)`; `preset_id` is the base.
  - `async def fork_preset(pool, blobs, settings, body, history=None) -> PresetWritten` (reply 201 `{"preset_id", "version": 1, "changed": true}` before `mirror`, `commit`).
  - `check_chain_on(conn: Conn, preset_id: int, base_id: int) -> None`: `CYCLE` when `preset_id in chain_on(conn, base_id)`; `DEPTH_EXCEEDED` when `len(chain_on(conn, base_id)) + 1 + fork_height_on(conn, preset_id) > MAX_DEPTH`.
  - `preset_fork_activities(pool, blobs, settings, history) -> dict[str, Callable[..., Any]]`, the shape of `preset_write_activities`.
- Fork: before the transaction, read the base (`_current`: `preset_not_found`, `document_missing`) and its current version; the fork's document is `merge(base_doc, {"name": body.name})`. In the transaction: `_locked_row(base)`; `len(chain_on(base)) + 1 > MAX_DEPTH` is `DEPTH_EXCEEDED`; `create_on(source="manual", fork=ForkPin.of(base, read_version, []), type_id, printer_model, nozzle_diameter from the base, message=body.message or fork_message(base, read_version))`.
- Edit of a fork (`_edit_once`): read the base's blob at the pin; `unset` of a key not in `own_keys` → `KEY_INHERITED`; own = `own_of(doc, own_keys)` less `unset`, with `set` and the name; the document is `merge(base_at_pin, own)`; `version_on(fork=ForkPin.of(base_id, base_version, own))`. A whole preset's edit passes `fork=None`.
- Restore (`_restore_once`): the old version row's pin; with one, `check_chain_on` in the transaction; `version_on(fork=that pin or None)`.

- [ ] **Step 1: Failing tests** (`requires_postgres`; the writes run as in `test_preset_writes.py`):
  `test_a_fork_is_a_manual_preset_of_the_base_document_and_its_name` (base `3dfp`: fork reply 201 shape, `source == "manual"`, pin = base's version, `own_keys == ["name"]`, blob = base doc with the new name);
  `test_a_fork_of_any_source_is_allowed` (parametrize `3dfp`, `bambuddy`, `manual`);
  `test_a_repeated_fork_key_makes_one_fork`;
  `test_a_fifth_level_is_depth_exceeded` (chain of 4, fork of the last → `depth_exceeded`, no row);
  `test_an_edit_of_a_fork_changes_its_own_keys_over_the_pinned_base` (base edited to v2 after the fork; fork edit `set b` → blob is base **v1** with `b`; own keys `["b", "name"]`; pin still v1);
  `test_unsetting_an_own_key_takes_the_base_value_back`;
  `test_unsetting_an_inherited_key_is_key_inherited` (refusal `type == "key_inherited"`, detail the key);
  `test_the_header_key_is_refused` (`set {"_scadbuddy": "x"}` → `key_refused`);
  `test_a_base_edit_leaves_its_forks_alone` (fork's version, sha256 and blob unchanged after the base's edit);
  `test_a_copy_of_a_fork_is_a_whole_preset`;
  `test_a_restore_of_a_fork_version_restores_its_pin`;
  `test_a_restore_that_would_close_a_cycle_is_refused` (Review Focus 4: A fork of B at v1 → detach A → B rebased onto A (write the pin with `version_on` directly) → restore A v1 → `cycle`, A unchanged);
  `test_a_restore_past_the_depth_cap_is_refused`;
  `test_the_fork_activities_are_registered` (`list(preset_fork_activities(...)) == list(FORK_ACTIVITIES)`).
  In `tests/slicing/test_presets.py`: `test_a_forks_filament_file_equals_the_whole_preset_it_replaces` (a whole preset W and a fork F of W's base whose own keys make the same document as W: `build_presets` gives byte-equal filament files for `sb-W` and `sb-F`, name aside).
- [ ] **Step 2: Run; they fail** — `uv run --frozen pytest tests/filament/test_preset_fork_writes.py tests/filament/test_preset_writes.py tests/slicing/test_presets.py -v`.
- [ ] **Step 3: Implement.** Register in `main._preset_write_activities`: `[*preset_write_activities(...).values(), *preset_fork_activities(...).values()]`.
- [ ] **Step 4: Run; they pass.** Also `tests/test_library_worker_task.py` and `tests/filament/test_preset_mirror.py`.
- [ ] **Step 5: Commit** — `feat(filament): fork a preset; edits and restores keep a fork's pin (#9990)`.

### Task 5: Pull, detach and re-base (Python)

**Files:**
- Modify: `backend/scadbuddy/filament/preset_fork_writes.py`, `backend/CLAUDE.md` (the `sb_presets.py` entry: one sentence each on forks, the four writes and `preset-fork-vectors.json`)
- Test: `backend/tests/filament/test_preset_fork_writes.py`, `backend/tests/filament/test_preset_mirror.py`

**Interfaces:**
- Produces:
  - `PresetPullInput(preset_id: int, expected_version: int > 0, base_version: int > 0, take_base: list[str] = [], message: CommitMessage | None = None, actor: str, idempotency_key: str)`; `take_base` keys match `preset_writes.KEY`, at most `MAX_EDIT_KEYS`, no repeat (`invalid_input`).
  - `PresetDetachInput(preset_id, expected_version > 0, message?, actor, idempotency_key)`.
  - `PresetRebaseInput(preset_id, base_id: int > 0, expected_version > 0, message?, actor, idempotency_key)`.
  - `pull_preset`, `detach_preset`, `rebase_preset`, each `async (pool, blobs, settings, body, history=None) -> PresetWritten`, through `_or_replayed`, `_write`, `_committed`, `_mirrored` as `restore_preset` is.
- Pull: the fork (`NOT_A_FORK`, `not_manual`, `version_moved`); the base's version `body.base_version` read before the transaction (a version above the base's current is `BASE_MOVED`); `changes = fork_changes(at_pin, at_base_version)`, `conflicts(...)`; a `take_base` key outside the conflicts is `NOT_A_CONFLICT`; `body.base_version == pin` writes nothing (`changed: false`). In the transaction: `_editable`; the base's current version still `body.base_version`, else `BASE_MOVED` with it; `version_on(fork=ForkPin(base, body.base_version, own_keys), pulled=True, message=body.message or pull_message(...))`.
- Detach: a fork only (`NOT_A_FORK`); the same blob, `fork=None`, `detach_message`.
- Re-base: `manual` only; `base_id == preset_id` is `CYCLE`; a missing base is `BASE_NOT_FOUND`; the current base is `SAME_BASE`; own = `rebased_own(doc, base_doc)`, document `merge(base_doc, own)`; in the transaction `check_chain_on`; `rebase_message`.

- [ ] **Step 1: Failing tests:**
  `test_a_pull_takes_what_the_fork_does_not_set` (base v1 `{a:1,b:1}`, fork owns `b:9`, base v2 `{a:2,b:2}`; pull `base_version 2`, no `take_base` → blob `{a:2,b:9,name}`, pin v2, `pulled` true, message `Pull sb-<b> v2 into sb-<f>, kept 1 of 1 conflicts`);
  `test_a_pull_takes_the_base_for_a_key_it_names` (`take_base ["b"]` → `b:2`, own keys `["name"]`);
  `test_a_pull_after_the_base_moved_is_base_moved` (base at v3, `base_version 2` → `base_moved`, detail 3, no version);
  `test_a_pull_of_a_key_that_is_not_a_conflict_is_refused` (`not_a_conflict`, detail the key);
  `test_a_pull_when_not_behind_changes_nothing`;
  `test_a_pull_of_a_whole_preset_is_not_a_fork`;
  `test_a_stale_write_is_version_moved` (parametrized over pull, detach and re-base: `version_moved` with the current version, nothing written);
  `test_a_repeated_key_answers_the_stored_reply` (parametrized over pull, detach and re-base: the second run answers the first reply after a later edit, and writes nothing);
  `test_a_detach_keeps_the_document_and_drops_the_pin` (new version, same sha256, pin NULL; its forks keep theirs);
  `test_a_rebase_owns_only_what_differs` (Ruling 7; keys only the base has join);
  `test_a_rebase_onto_itself_or_its_fork_is_cycle`;
  `test_a_rebase_onto_its_own_base_is_same_base`;
  `test_a_rebase_of_a_3dfp_preset_is_not_manual`;
  `test_a_rebase_onto_a_missing_preset_is_base_not_found`.
  In `test_preset_mirror.py`: `test_a_fork_is_mirrored_as_its_merged_document` and `test_a_base_edit_sends_nothing_for_its_forks`.
- [ ] **Step 2: Run; they fail** — `uv run --frozen pytest tests/filament/test_preset_fork_writes.py tests/filament/test_preset_mirror.py -v`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `uv run --frozen ruff check . && uv run --frozen ruff format --check . && uv run --frozen mypy`.
- [ ] **Step 5: Commit** — `feat(filament): pull, detach and re-base a preset fork (#9990)`.

### Task 6: Go reads: the pin, behind, changes and conflicts

**Files:**
- Create: `tools/go/core/internal/filamentpresets/forks.go`, `forks_test.go`
- Modify: `list.go` (`selectRows`, `scanRows`, `Row`), `detail.go` (`Version`, `Detail`, `read`), `vectors_test.go` (the fork vectors), `test-fixtures/filament/preset-wire.json` (a fork row and a fork detail), `detail_test.go`, `list_test.go`

**Interfaces:**
- Consumes: Task 2's columns; Task 1's vectors file.
- Produces:
  - `type BaseRef struct { ID int64 "id"; Ref string "ref"; Name string "name"; Version int32 "version" }` (the base's current version).
  - `Row` gains `Base *BaseRef "base"`, `BaseVersion *int32 "base_version"`, `OwnKeys []string "own_keys"` (null for a whole preset), `Behind bool "behind"`, `Changes []KeyChange "changes"`, `Conflicts []string "conflicts"` (both null for a whole preset or when not read; empty when not behind), `ChangesError *string "changes_error"`.
  - `Version` gains `BaseID *int64 "base_id"`, `BaseVersion *int32 "base_version"`, `Pulled bool "pulled"`.
  - `Detail` gains `Forks []ForkRow "forks"`: `ForkRow{ID, Ref, Name, BaseVersion int32, Behind bool}`, by name.
  - `ForkChanges(atPin, now jsonv.Object) []KeyChange`: `ChangedKeys(StripCredentials(atPin), StripCredentials(now))` less `name` and `_scadbuddy`.
  - `Conflicts(changes []KeyChange, own []string) []string`.
  - `withForkState(ctx context.Context, blobs Blobs, rows []Row) []Row`: for each fork that is behind, reads the base's blob at the pin and now (each key once, at most `forkReads = 8` at once), and sets `Changes`, `Conflicts` or `ChangesError`. `List` and `detailOf` call it.
- `selectRows` joins `filament_presets b ON b.id = p.base_id` and `filament_preset_versions bv ON (bv.preset_id, bv.version) = (p.base_id, p.base_version)` for the two blob keys (unexported fields).

- [ ] **Step 1: Failing tests:**
  `TestForkChangesMatchPython` and `TestConflictsMatchPython` (every `behind` case of `preset-fork-vectors.json`: keys, `before`, `after`, conflicts);
  `TestAForkIsListedWithItsBaseAndBehind` (base edited after the fork: row has `base`, `base_version`, `behind: true`, `changes` `[{key: "a", …}]`, `conflicts: []`);
  `TestAForkThatIsNotBehindHasNoChanges` (`behind: false`, `changes: []`, no blob read);
  `TestARenamedBaseIsBehindWithNoChange`;
  `TestALostBaseBlobIsAChangesError` (`changes: null`, `changes_error: "document_missing"`);
  `TestDetailListsTheForksAndEachVersionsPin`;
  the wire fixture test in `detail_test.go` reads the fork row and fork detail.
- [ ] **Step 2: Run; they fail** — `cd tools/go && go test ./core/internal/filamentpresets/...`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `gofmt -l core/internal/filamentpresets` prints nothing; `go vet ./core/...`.
- [ ] **Step 5: Commit** — `feat(core): a preset fork's base, behind, changes and conflicts (#9990)`.

### Task 7: Go writes: fork, pull, detach and re-base

**Files:**
- Create: `tools/go/core/internal/filamentpresets/forkwrites.go`, `forkwrites_test.go`
- Modify: `filamentpresets.go` (paths, routes, problem codes), `writes.go` (`activityCodes`, `run`'s extras, `editFields` refuses `_scadbuddy`), `tools/go/core/README.md` (the four routes)
- Test: `writes_test.go` (the `_scadbuddy` refusal)

**Interfaces:**
- Consumes: Task 4 and 5's activity names, inputs and codes.
- Produces the routes, each with `Idempotency-Key` (428 without), keyed by `keyedID(op, caller, key, id, input)` with op `fork`, `pull`, `detach`, `rebase`, timeout `writeMirrorBound + activityMargin`:
  - `POST /api/v1/filament/presets/{preset_id}/fork` `{name, message?}` → 201, the new fork's `Detail` (as copy answers). Input `{preset_id, name, message?, actor, idempotency_key}`.
  - `POST …/{preset_id}/pull` `{expected_version, base_version, take_base?, message?}` → `Edited`. Input `{preset_id, expected_version, base_version, take_base?, message?, actor, idempotency_key}`; `take_base` a list of strings, each `editKey`, at most `maxEditKeys`, no repeat; left out when absent or null.
  - `POST …/{preset_id}/detach` `{expected_version, message?}` → `Edited`.
  - `POST …/{preset_id}/rebase` `{base_id, expected_version, message?}` → `Edited`.
  - Problems: `not_a_fork` 409, `base_moved` 409 (extension `current_base_version`), `cycle` 409, `depth_exceeded` 409, `same_base` 409, `base_not_found` 404, `key_inherited` 422 (extension `key`), `not_a_conflict` 422 (extension `key`). Each detail one plain sentence ("A chain of forks holds at most four presets.").

- [ ] **Step 1: Failing tests:**
  `TestForkStartsItsActivity` (workflow id `keyedID("fork", …)`, activity `filament_preset_fork`, input members in the order above, 201 with the fork's detail);
  `TestPullPassesTakeBaseOnlyWhenSent` (two bodies, with and without `take_base`: the input has the member only in the first);
  `TestPullRefusesATakeBaseThatIsNotAListOfKeys` (422 `invalid_input`; a repeated key 422);
  `TestDetachAndRebaseStartTheirActivities`;
  `TestRebaseRefusesABaseIDThatIsNotAPositiveInteger`;
  `TestBaseMovedCarriesTheCurrentBaseVersion` (fake failure `base_moved`, detail `3` → extension `current_base_version: 3`);
  `TestKeyInheritedAndNotAConflictCarryTheKey`;
  `TestTheNewWritesAnswer503WithoutTemporal`;
  in `writes_test.go`: `TestAnEditOfTheHeaderKeyIsRefused` (`set {"_scadbuddy": …}` and `unset ["_scadbuddy"]` → 422 `key_refused`, no start), and `TestAnEditsWorkflowIDIsUnchanged` (a fixed body's `keyedID` equals the value computed before this task, pinned as a literal).
- [ ] **Step 2: Run; they fail.**
- [ ] **Step 3: Implement.** Reuse `begin`, `run`, `withMessage`, `expectedVersion`, `positiveField`, `nameOf`, `answerEdited`.
- [ ] **Step 4: Run; they pass.** `gofmt -l`, `go vet ./core/...`, and `go test ./core/internal/libraryrun/...` unchanged.
- [ ] **Step 5: Commit** — `feat(core): fork, pull, detach and re-base routes for presets (#9990)`.

### Task 8: Agent tools

**Files:**
- Modify: `agent/src/tools/filament.ts` (four tools; `filament_preset_get` and `filament_preset_list` descriptions; the `linked` map), `agent/src/api/filamentPresets.ts` (the fork fields and bodies), `agent/CLAUDE.md` (the "Filament presets" entry names the four tools)
- Test: `agent/test/filament.test.ts`

**Interfaces:**
- Consumes: Task 7's routes, bodies and codes.
- Produces (each `risk: 'outward'`, `routes: []`, `presetOk`, `Idempotency-Key` from `idempotencyKey(ctx)`, `message: presetMessage`, a `summarize` ending in `withMessage(message)`):
  - `filament_preset_fork` `{preset_id, name: 1..200, message?}`: "Fork sb-<preset_id> as "<name>"".
  - `filament_preset_pull` `{preset_id, expected_version, base_version, take_base?: string[] (max 500), message?}`: summary names how many keys it takes from the base.
  - `filament_preset_detach` `{preset_id, expected_version, message?}`.
  - `filament_preset_rebase` `{preset_id, base_id, expected_version, message?}`.
  - `filament_preset_get`'s description names `base`, `base_version`, `own_keys`, `behind`, `changes`, `conflicts`, `forks`, and each version's pin; it says a conflict keeps the fork's value unless the pull names it in `take_base`, and that `base_version` for a pull is `base.version`.
  - Each description lists its problem codes (Task 7's and the shared ones) and says only a person-approved call writes.
  - The `linked` map gives the four tools kind `'preset'`.

- [ ] **Step 1: Failing tests:** each tool posts to its path with an `Idempotency-Key` and the body as given; `take_base` absent is not sent; each is tiered `outward` in classic and durable modes (as the restore tool's test runs both); a 409 `base_moved` answer surfaces `current_base_version`; a 404 with no `code` names the area `filament-presets`.
- [ ] **Step 2: Run; they fail** — `cd agent && pnpm gen:api && pnpm exec vitest run test/filament.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`, `pnpm lint`, and `pnpm exec vitest run test/coverage.test.ts` (no new Python route, so no `coverage.ts` entry).
- [ ] **Step 5: Commit** — `feat(agent): fork, pull, detach and re-base filament presets (#9990)`.

### Task 9: Frontend data and the preset list

Load `frontend-design:frontend-design` first.

**Files:**
- Modify: `frontend/src/api/filamentPresets.ts`, `frontend/src/mocks/features/filament/presets.ts` (the four writes and the fork fields, merging and comparing as Task 1's rules do), `frontend/src/pages/filament/PresetsTab.tsx`, `frontend/src/pages/filament/presetWrites.ts` (texts for the new codes)
- Test: `frontend/src/mocks/features/filament/presets.test.ts`, `frontend/src/pages/filament/PresetsTab.test.tsx`

**Interfaces:**
- Consumes: Task 6 and 7's JSON.
- Produces:
  - Types: `PresetBaseRef`, `PresetRow` fields of Task 6, `PresetVersion.base_id | base_version | pulled`, `PresetDetail.forks: PresetForkRow[]`, `PresetPull {expected_version, base_version, take_base?, message?}`, `PresetDetach`, `PresetRebase`.
  - `forkPreset(id: number, name: string, key: string, message?: string): Promise<PresetDetail>`; `pullPreset(id, body: PresetPull, key): Promise<PresetEdited>`; `detachPreset(id, body: PresetDetach, key)`; `rebasePreset(id, body: PresetRebase, key)`.
  - `presetWrites.ts`: `forkFailure(cause): WriteFailure` texts for `not_a_fork`, `base_moved`, `cycle`, `depth_exceeded`, `same_base`, `base_not_found`, `key_inherited`, `not_a_conflict`; `behindText(row): string | null` → `null` when not behind, `"1 change behind"`, `"<n> changes behind"`, or `"Behind"` when `changes` is empty or null.
  - The list: a fork whose base is in the list sits under it, indented with a fork mark; one whose base is not listed sits in name order; a behind fork shows `behindText` as a chip.

- [ ] **Step 1: Failing tests:** `lists each fork under its base, with how far behind it is`; `a fork whose base is filtered out stays in the list`; `a behind fork with no listed change says Behind`; mocks: `a pull merges and moves the pin`, `a stale base version answers base_moved`, `a fork of the fifth level is depth_exceeded`.
- [ ] **Step 2: Run; they fail** — `cd frontend && pnpm gen:api && pnpm exec vitest run src/pages/filament/PresetsTab.test.tsx src/mocks/features/filament/presets.test.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`, `pnpm lint`.
- [ ] **Step 5: Commit** — `feat(frontend): preset forks under their base, with how far behind (#9990)`.

### Task 10: A fork's page and the pull dialog

Load `frontend-design:frontend-design` first.

**Files:**
- Create: `frontend/src/pages/filament/PullDialog.tsx`
- Modify: `frontend/src/pages/filament/PresetPage.tsx` (header, Document, Versions, a "Base changes" section), `frontend/src/pages/filament/PresetForms.tsx` (`EditForm` on a fork)
- Test: `frontend/src/pages/filament/PresetPage.test.tsx`, `frontend/src/pages/filament/PullDialog.test.tsx`

**Interfaces:**
- Consumes: Task 9's types and calls.
- Produces:
  - The header says "Fork of <link to the base> at v<n>"; the base's page lists its forks (`forks`), each linked, with "behind" on those that are.
  - Document: each key is marked "own" or "from sb-<base> v<n>" (by `own_keys`).
  - Versions: each version shows its pin ("sb-151 v3"), and "pulled" for a pull.
  - `EditForm` on a fork: an own key's remove reads "Use the base's value"; an inherited key has no remove.
  - "Base changes" (a fork that is behind): `ChangesTable` of `changes`, conflict rows marked, and "Pull v<base.version>".
  - `PullDialog({ preset, onPulled, onMoved, onClose, onOff })`: one row per conflict with a radio group "Keep mine" (checked by default) / "Take the base's", each showing both values; an optional commit message (`CommitMessageField`); it sends `base_version: preset.base.version` and `take_base` only when not empty, under one key for the dialog's life (frozen body, as `RestoreDialog` does). On `base_moved` it closes, the page reads again and says "The base has a newer version: check its changes and pull again."

- [ ] **Step 1: Failing tests:** `shows a fork's base and marks inherited values`; `keeps every conflict by default and sends no take_base`; `sends the keys a person takes from the base`; `reloads and shows the new changes when the base moved again`; `an edit of a fork offers no remove for an inherited key`; `the base's page lists its forks`.
- [ ] **Step 2: Run; they fail** — `pnpm exec vitest run src/pages/filament/PresetPage.test.tsx src/pages/filament/PullDialog.test.tsx`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`, `pnpm lint`.
- [ ] **Step 5: Commit** — `feat(frontend): a preset fork's page and its pull dialog (#9990)`.

### Task 11: Fork, detach, re-base and "Fork for colours"

Load `frontend-design:frontend-design` first.

**Files:**
- Create: `frontend/src/pages/filament/ForkForColoursDialog.tsx`
- Modify: `frontend/src/pages/filament/PresetForms.tsx` (`ForkForm`, `DetachDialog`, `RebaseForm`), `frontend/src/pages/filament/PresetPage.tsx` (`Actions`), `frontend/e2e/presets.spec.ts`, `docs/features/spools-and-filament.md` (the presets section: forks, behind, pull, detach, re-base, "Fork for colours")
- Test: `frontend/src/pages/filament/PresetPage.test.tsx`, `frontend/src/pages/filament/ForkForColoursDialog.test.tsx`

**Interfaces:**
- Consumes: Task 9's calls; `listTypes`, `getType`, `setTypePresets` (`frontend/src/api/filament.ts`).
- Produces:
  - Actions: "Fork" on every preset (a name, required, and an optional message; navigates to the new fork); on a `manual` preset "Re-base…" (a base picked from `listPresets()`, less itself and its forks; the confirm says the keys only the base has join this preset); on a fork "Detach" (a confirm: "It keeps its values and no longer follows sb-<base>").
  - `ForkForColoursDialog({ preset, onDone, onClose })`, offered when `printer_model` and `nozzle_diameter` are both set: pick spool types (unarchived, searchable); each row's fork name defaults to `<preset name> · <type colour_name or T-<number>>`, cut to 200 code points, and can be edited. "Fork and bind" runs, per type in order: `forkPreset` under that type's key (made once per type when the dialog opens), then `getType`, then `setTypePresets` with the row for the preset's `(printer_model, nozzle_diameter)` replaced or added as `{slicer_filament: fork.ref, slicer_filament_name: fork.name}` and every other row kept. Each type shows `forked`, `bound` or its failure; "Try again" reruns the failed types with the same keys.

- [ ] **Step 1: Failing tests:** `forks a preset and opens the fork`; `detaches a fork after a confirm`; `re-bases a preset onto another and offers neither itself nor its forks`; `forks once per type and binds each type to its fork`; `retries only what failed, with the same keys, and keeps a type's other bindings` (Review Focus 5: the second type's PUT fails once; "Try again" sends no second fork for the first type, and the first type's other printer's binding is still in the PUT body); `is not offered on a preset with no printer model`. Playwright (`frontend/e2e/presets.spec.ts`, in a describe `"a filament preset's forks (#9990)"` on the mocks): fork a preset; edit the base; the fork shows "1 change behind"; pull it keeping "Keep mine"; "Fork for colours" with two types.
- [ ] **Step 2: Run; they fail** — `pnpm exec vitest run src/pages/filament/PresetPage.test.tsx src/pages/filament/ForkForColoursDialog.test.tsx`, then `pnpm exec playwright test e2e/presets.spec.ts`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run; they pass.** `pnpm typecheck`, `pnpm lint`, and the Playwright spec.
- [ ] **Step 5: Commit** — `feat(frontend): fork, detach, re-base and fork a preset for colours (#9990)`.
