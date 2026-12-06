# Preset forks: source-controlled presets, per-colour forks, and pulls (#9943)

Status: approved by the owner, 2026-12-06.

Epic #9993 (under #717). Issues, in build order: #9943 (this design), #9989 (the repository and
history), #9990 (forks and pulls), #9991 (process presets), #9992 (process values per part).

## Intent

The owner, 2026-12-05 and 2026-12-06: "I want the same capabilities that are available to Bambu
Studio", "I want the shared preset, but the ability to set per color -- effectively a fork. with
pulls for when diff underlying is different.", "source controled would be ideal".

A filament line (one brand, one material, one modifier: "DEEPLEE PLA Silk") is tuned once, in one
shared preset that every colour of the line uses. A colour that needs other values gets a
**fork** of the shared preset. The fork keeps only the keys it changes. When the shared preset
changes later, the fork does not change by itself: it shows that its base moved, what moved, and
offers a **pull**, as a git fork does. Every preset lives in a git repository: each version is a
commit, with its author, its message, its diff and its history.

Bambu Studio's own model is the floor: a filament preset per line, a process preset of the
person's own, and per-part settings. ScadBuddy has the first and the last; it has no process
presets of its own. Wall speeds, bridge flow and elephant foot from the DEEPLEE tuning of
2026-12-05 have nowhere to live today, and the owner does not want remembered process choices to
be required for them (2026-12-05).

On 2026-12-05 the agent made 36 copies of whole presets for nine colours and edited each by hand.
On 2026-12-06 the nine colours were pointed back at the shared presets (sb-151 to sb-154), and the
36 copies (sb-184 to sb-219) are bound to nothing. This design is what makes that work a few clicks.

## Goals

- G1 **Source control.** Every ScadBuddy preset is a file in a git repository of its own,
  `data/presets`. Each version is one commit, with the author's trailers and a message. The
  preset page shows the history, the diff between two versions and who made each; a restore of
  an old version is a new commit.
- G2 **Forks.** A ScadBuddy preset may be a fork of another ScadBuddy preset (its **base**). Its
  file holds only its own keys and its pin: the base version (and that version's commit) it last
  took.
- G3 **What a fork slices with.** The base's merged document at the pinned version, then the
  fork's own keys over it. A base that is itself a fork merges the same way, down to a preset
  with no base. A system root stays as today: `inherits` names it, and the slice flattens it
  (`slicing/profiles.py` `flatten_over`).
- G4 **Behind.** When the base has versions after the pin, the fork is **behind**. Its page and
  the preset list say so, with the keys the base changed since (`before`, `after`), and which of
  them the fork sets itself (**conflicts**).
- G5 **Pull.** A pull moves the pin to the base's current version, as a new version of the fork.
  A key the base changed and the fork does not set takes the base's new value. A conflict keeps
  the fork's value unless the person picks the base's, key by key, before it writes.
- G6 **Detach and re-base.** A fork can be detached (it becomes a whole preset with its current
  merged values, no base), and a whole preset can be made a fork of a base (it keeps as its own
  keys only those that differ from the base).
- G7 **Process presets of ScadBuddy's own.** The same repository holds process presets: copy a
  Bambu system process preset, edit any key, keep versions, fork, pull. The print dialog offers
  them beside the system ones; the chosen one is the remembered default per printer and nozzle,
  as a system one is today. Remembering stays optional: a print can always pick one by hand.
- G8 **Per part, defaulted per slot.** The owner, 2026-12-06: "apply per part but default per
  slot". A filament preset may name process values for the parts it prints (wall speeds, bridge
  flow). They go onto that slot's parts as part settings (#5571, #5627). A key Bambu Studio does
  not take per object goes print-wide (order below).

## Non-goals

- No new "line profile" entity, no catalog-level settings (the owner, 2026-12-06). The base is an
  ordinary preset; brand, material and modifier stay names.
- No automatic pull. A base change never reaches a fork until a person pulls (G5). A fork that
  sets no key of the change still shows behind; the pull is one click.
- No merge of two forks, and no fork of a Bambu system preset as a stored chain: a preset whose
  root is a system preset keeps today's `inherits`.
- No push of the repository to a remote (GitHub) in this work. The repository is plain git, so a
  later change can add one.
- No editing of the repository's files by hand outside ScadBuddy. ScadBuddy is the only writer.

## Anti-goals

- A base edit that silently changes how a colour prints. Only a pull changes a fork (G5).
- A pull that drops a fork's own value without a person seeing the conflict.
- A slice of a fork that differs from what its page shows.
- Bambuddy or Bambu Studio given a chain they cannot read. Both get the merged document
  (Bambu Studio's user presets inherit only from a system preset).
- A preset version with no commit, or a commit with no version.

## Constraints

- Only the CRUD service holds SQL (root CLAUDE.md, "Database access"). New routes and workers are
  Go (owner, #7667); the preset writes are Go's `LibraryRun` over Python activities today
  (`filament/preset_writes.py`), and the new writes follow the same path. Git runs where the
  flows' repository runs: the API process, on the data volume.
- Bytes that other processes read stay blobs (`filament/sb_presets.py`, a blob per version); state
  stays in Postgres. Git is the history; the blob is the read copy.
- Any Bambu Studio key is accepted (#2998); credential keys are stripped (`core/credentials.py`)
  before a document reaches git, a blob or a mirror.
- Writes are approved actions for the agent (outward), as `filament_preset_copy` and
  `filament_preset_update` are; every tool works in classic and durable modes.
- Every print option is a remembered choice with a toggle (#6219).
- Slicer rules follow Bambu Studio's source at the pinned tag, cited (owner, 2026-12-02): which
  keys a part may override is Bambu Studio's per-object option list, not ours.

## Approaches

Fork model:

1. **Live inheritance.** A fork always reads its base's current values. Simple, but a base edit
   changes every colour at once: the anti-goal. The owner asked for pulls.
2. **Pinned fork with pulls (chosen).** A fork pins a base version; the base's later versions
   show as behind; a pull moves the pin and resolves conflicts. It costs a pin and a three-way
   compare (base at pin, base now, fork's keys), all on versions the store already keeps.
3. **Whole copies with a diff tool.** What was done by hand on 2026-12-05. A copy cannot tell its
   own choice from an old base value.

Source control:

1. **Git repository beside the blobs (chosen).** The flows' pattern (`flows/repository.py`
   `FlowHistory` over `core/gitrepo.py` `GitRepo`): git holds each version as a commit; Postgres
   indexes the versions; the blob stays the copy every other process reads (the print worker, Go
   core's Presets view, the mirror). History, diff and blame come from git.
2. **Git only.** Readers read files from the repository. The print worker and Go core have no
   data volume, so every read would need a new route into the API's git. More moving parts for
   no gain over 1.
3. **Version rows and blobs only (today's store).** Versions and diffs exist already, but there is
   no commit, author, message or log. Not what the owner asked for.

## Design

### Repository

- `data/presets`, a `GitRepo` subclass `PresetHistory` modelled on `FlowHistory`: the write lock
  (`RepoCoordinator`) held across the commit and the index write, `--allow-empty` for a version
  whose document did not change (a restore of the current one), author trailers from
  `core/authorship.py`.
- Layout: `filament/<id>.json` and `process/<id>.json`, by the stable `sb-<id>`, never by name (a
  rename is one commit that changes `name`). The file is the preset's own document: for a fork,
  only its own keys, plus a ScadBuddy header `{"base": "sb-<id>", "base_version": N,
  "base_commit": "<sha>"}` under one reserved key (`_scadbuddy`), stripped before any document
  leaves ScadBuddy.
- Trailers: `ScadBuddy-Preset: sb-<id>`, `ScadBuddy-Preset-Version: <n>`, and on a pull
  `ScadBuddy-Preset-Pulled: sb-<base>@<n>`. A commit message is the person's or the agent's, else
  one that says what the write did ("Pull sb-151 v4 into sb-201, kept 2 of 3 conflicts").
- Postgres keeps `filament_presets` (gains `kind` `filament` or `process`, `base_id`,
  `base_version`) and each version's commit sha beside its blob key.
- Every stored version of today's presets is committed once at the first start that has the
  repository, oldest first, with its recorded time and author `system` (my call: the history is
  the point; the store is small).

### Merge at write

A fork's merged document depends only on its own version and its base's pinned version, and both
never change once written. So the write merges, once, in the write's activity, and stores the
merged document as the version's blob. Every reader (the slicer through `Profiles.own`, the
preset page, the mirror, the export, Go core's view) reads that blob as it does today. There is
one merge, in Python's write path (`filament/preset_writes.py`), and no second resolver in Go.

- The mirror compares the merged blob's sha256, as today; a base edit sends nothing for its forks
  until each is pulled.
- A cycle is refused. Depth is capped at 4 (my call: system, line, colour, one more).
- Archiving a base that has forks is refused until each is detached or re-based.

### Behind and pull

- `behind`: the base's current version > the pin. `changes`: the keys whose merged value differs
  between the base's blob at the pin and the base's current blob (Go core's existing key diff,
  `internal/filamentpresets` `diff.go`, over two stored blobs). `conflicts`: those of them in the
  fork's own keys.
- `behind`, `changes` and `conflicts` look at the direct base only. A change to a base's own base
  reaches a fork once the middle preset is pulled; the fork then shows behind its direct base.
- A pull takes `expected_version` (the fork's) and `take_base` (keys of `conflicts` to take from
  the base; each one taken leaves the fork's own keys). It writes one commit and one version with
  the new pin.

### Which presets may be bases and forks

- A fork is always `manual`: only ScadBuddy writes it. Fork, pull, detach and re-base are edits.
- A base may be any source. A `3dfp` re-fetch or a `bambuddy` refresh that versions a base puts
  its forks behind, which is the point: "pulls for when diff underlying is different".

### UI

- The preset list shows each fork under its base, with "N changes behind" on a fork that is.
- A preset's page has a History tab: the commits, newest first, each with author, message and
  "Show diff"; any two versions can be compared; "Restore this version" makes a new commit.
- A fork's page shows its own keys, the inherited values (marked as the base's), and, when
  behind, the base's changes with a Pull button; each conflict row has "Keep mine" (the default)
  and "Take the base's".
- "Fork for colours" on a preset: pick spool types; it makes one fork per type and binds each
  type to its fork.

### Process values per part (G8)

- A filament preset's process keys live under `process_overrides` in its document (a ScadBuddy
  key, stripped from what Bambuddy and Bambu Studio get).
- Order, lowest first, per part: the process preset (system or ScadBuddy's), the slot's filament
  preset's `process_overrides`, the dialog's per-slot part settings. Print-wide: the process
  preset, the filament presets' value for a key that is not per-object (the most careful of the
  plate's slots: the lowest speed, the lowest flow, the largest compensation; a key with no order
  takes the slot that prints the most of the plate), the dialog's print-wide `process_overrides`.
  A filament's values are about that filament, so they sit over a general process preset; what a
  person sets in the dialog wins over both (my call).
- The dialog has "Apply filament process values", on by default, a remembered choice (#6219).
  Off, the filament presets' process values are left out.

### Slicer backends

G7 and G8 work on the native slicer (`slicer_backend` `native`), ScadBuddy's own path. On the
Bambuddy backend, filament forks work (the mirror sends merged documents), and the dialog shows
that ScadBuddy process presets and filament process values are not applied there (my call:
Bambuddy is an optional integration, owner 2026-11-27, and its slicer path offers only its own
process presets).

### Agent

Tools beside today's preset tools: `filament_preset_fork`, `filament_preset_pull`,
`filament_preset_detach`, `filament_preset_rebase`, `filament_preset_restore` (outward), and
`filament_preset_history` (read: commits, and a diff of two versions). `filament_preset_get`
gains `base`, `behind`, `changes` and `conflicts`. The process presets get the same tools under
`process_preset_*`.

## Testing

Each part is tested in the layer that already tests its neighbour. Nothing here is a new
framework.

- **Shared vectors, Python and Go.** A new file `backend/tests/fixtures/preset-fork-vectors.json`,
  written by Python with `UPDATE_PRESET_FORK_VECTORS=1` from its own merge and pull, read by Go's
  `internal/filamentpresets` tests, as `filament-preset-vectors.json` is today. Each case: the
  base at the pin, the base now, the fork's own keys, `take_base`, and the expected merged
  document, `changes` and `conflicts`. Go computes `behind` and `changes` for the page; Python
  writes the pull. The vectors keep the two from disagreeing about which keys conflict. The cases
  include a list value that changes length, a key the base removes, a key the fork sets to the
  base's value, a credential key, and a chain of 4.
- **The repository** (`requires_git`, beside `tests/flows/test_flow_repository.py`): one commit
  per version with its trailers; two writers in two processes never interleave; a crash between
  the commit and the index write is reconciled at the next write; the backfill commits every
  stored version once, in order, and a second start commits nothing.
- **The writes** (`tests/filament/test_preset_writes.py`): fork, pull, detach, re-base and
  restore under `idempotent_write` (a repeat answers the stored reply); `version_moved` on a stale
  `expected_version`; a cycle and depth 5 refused; archive of a base with forks refused; a fork of
  a non-`manual` preset refused; the mirror sends the merged blob and nothing for forks on a base
  edit (`test_preset_mirror.py`).
- **Go's routes and `LibraryRun`** (`writes_test.go`, `list_test.go`): the new writes start one
  activity attempt each; the list shows forks under their base with "behind".
- **The slice** (native slicer): `slicing/presets.py` tests that a fork's filament file equals the
  whole preset it replaces; G8's order per part and print-wide, and the toggle off, in
  `Metadata/model_settings.config` and the process file. The real-stack run (`e2e-stack/run.sh`,
  weekly) seeds a fork and a pull and slices with it; the sliced 3MF's `project_settings.config`
  holds the merged values.
- **The dialog and pages** (vitest, and Playwright `frontend/e2e/presets.spec.ts` on the mocks):
  the History tab, a diff of two versions, the Pull dialog with "Keep mine" as the default, and
  "Fork for colours".
- **The agent** (`agent/test`): each new tool's schema and its outward tier, in classic and
  durable modes; `coverage.ts` lists every new route.
- **Replay**: no workflow's commands change. If one must, it goes behind `workflow.patched` with
  a recorded history, as the repo's other workflows do.

## What the owner decided

- Bambu Studio parity first; no new line-profile concept (2026-12-06).
- One shared preset per line; per-colour forks; pulls when the base changes (2026-12-06).
- Presets are source controlled (2026-12-06).
- The work is tested in the existing test framework (2026-12-06).
- Process values per part, defaulted per slot (2026-12-06).
- Remembered process choices are not required (2026-12-05).

Calls made while writing this down:

- Git beside the blobs (flows' pattern); every existing version backfilled as a commit.
- Merge once at write; no resolver at read time.
- Pulls are by hand; a conflict keeps the fork's value unless a person picks the base's.
- Forks are `manual`; a base may be any source.
- Depth cap 4; a base with forks cannot be archived.
- Order: process preset < filament values < the dialog; print-wide keys take the most careful
  filament value; filament values have a remembered toggle, on by default.
- Process presets and filament process values on the native slicer only; forks on both.
- No remote push in this work.

## Left to the builder

- The order of the work inside each issue. The issues' order: the repository and history for
  today's filament presets (#9989), then forks and pulls (#9990), then process presets (#9991),
  then per-part values (#9992).
- The per-object key list's source and how it is pinned.
- The rename of `sb-151`..`sb-154` to the line's name ("DEEPLEE PLA Silk (SB) @H2C") is a
  person's edit, not a migration.
