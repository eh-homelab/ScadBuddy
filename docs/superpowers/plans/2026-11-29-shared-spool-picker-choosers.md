# The other spool choosers use the shared picker (#8756) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The tag-bind page, the invoice line's "Fills existing spools" and the Ledger's spool filter choose a spool with the shared picker's "Pick by hand" (`HandWay` in `frontend/src/components/filament/IdentifySpool.tsx`).

**Architecture:** `HandWay` is the shared list: search, material, brand and place filters, details, and opt-in "Show archived". Each chooser keeps its own rules: its suggestions stay on top, and `narrow` keeps only the spools it may take. `HandWay` gets a multi-select mode for the invoice line.

**Tech Stack:** React 19, TypeScript, shadcn/ui, vitest with msw.

**Spec:** eh-homelab/ScadBuddy#8756 (the issue body) and the owner's story eh-homelab/ScadBuddy#8704 §3 and §5.

## Rulings

Each is also on eh-homelab/ScadBuddy#8756.

- `PrinterAmsSlots.tsx` "From a spool" is out of scope. The owner (2026-11-29, on #8948) wants slot control off Settings → Printers; #8948 replaces it on the Printers page.
- `ScanField.tsx` (`kind: spool`) is done already: #8787 (PR #8790) opens `HandWay` with the read in its search when a scan names no spool. No change here.
- `NewTag.tsx`: the ranked `TagCandidates` stay on top, with their reasons. `HandWay` replaces the "Bind to a spool" search box and its list. No scan or NFC way: the scan page already reads the tag, and a second reader would race it.
- `SpoolMatchPicker.tsx`: `HandWay` in a dialog (the popover is too small for its filters), `multiple` mode, `narrow` to the line's `candidates`, at most `quantity` ticked. A used-up (archived) candidate is listed with "Show archived" and is never restored: it takes the cost only and stays archived (#6707).
- `HandWay`'s multi-select mode keeps no ticks of its own: the caller owns `selected`. `SpoolMatchPicker` drops a ticked id that is no longer one of the line's candidates (Task 1 review, 2026-11-29).
- A pick in `NewTag` and in the Ledger filter only selects a spool; a confirm button commits it ("Bind to S-n", "Show S-n's events"). In a Radix radio group an arrow key checks the row it moves to, so a commit on pick bound a tag to a spool the person only moved past (final review, 2026-11-29). The confirm button also serves a retry after a failed bind, so this replaces the earlier `pickAgain` ruling, and `pickAgain` is removed.
- `LedgerTab.tsx`: the spool filter becomes a button that opens `HandWay` in a dialog, with `allowArchived` (an archived spool has a ledger). The URL keeps `spool=<number>`. A Clear button removes it.

## Global Constraints

- Simplified Technical English in every user-visible string and comment.
- No new dependency.
- Local runs: only the test files a task changes, one at a time (`pnpm exec vitest run <file>`), plus `pnpm exec eslint <files>` and `pnpm typecheck`. Never a full vitest run, Playwright, Postgres or Docker (the machine is memory-constrained).
- Load the `frontend-design` skill before UI work.
- A test must not depend on runner speed or the date.

## Review Focus

1. A multi-select list at its limit: unticked rows are disabled, and a ticked row can still be unticked.
2. `narrow` with archived candidates: they show only with "Show archived" on, and a pick never restores them.
3. A form around `HandWay`: none of these callers nests it in a `<form>`.
4. The Ledger filter with a number that names no spool: "No spool has the number N." stays.
5. A bind that fails after a pick in `NewTag`: the error shows, and the list stays usable.

---

### Task 1: `HandWay` multi-select mode

**Files:**
- Modify: `frontend/src/components/filament/IdentifySpool.tsx` (`HandWay`)
- Test: `frontend/src/components/filament/IdentifySpool.test.tsx`

**Interfaces:**
- Produces: `HandWay` takes an optional `multiple?: { selected: readonly string[]; max: number; onChange: (next: string[]) => void }`. With it, each row is a checkbox (its accessible name keeps the spool's code), a row past `max` is disabled unless ticked, and `onIdentified` is not called. Without it, nothing changes.

- [ ] Write tests: ticking two rows calls `onChange` with both ids; with `max: 1` and one ticked, the other rows are disabled and the ticked one can be unticked; an archived row shows only with "Show archived" on.
- [ ] Run them; they fail.
- [ ] Implement.
- [ ] Run the file; it passes. eslint and typecheck clean.
- [ ] Commit.

### Task 2: `SpoolMatchPicker` uses `HandWay`

**Files:**
- Modify: `frontend/src/components/filament/purchasing/SpoolMatchPicker.tsx`
- Test: its test file (find it with `grep -rl SpoolMatchPicker frontend/src --include=*.test.tsx`)

**Interfaces:**
- Consumes: Task 1's `multiple`.
- Keeps: `SpoolMatchPicker`'s props and its trigger button's name and text.

- [ ] Tests: a ticked id that is not among the candidates is dropped from `value`; the dialog lists only the line's candidates; ticking up to `quantity` works and the rest disable; a used-up candidate shows under "Show archived" with "used up" and its pick calls no restore; "replaces <cost>/kg" stays visible for a costed spool (in the row or in a line under the list).
- [ ] Implement: a Dialog holding `HandWay` with `narrow` (candidate ids), `allowArchived`, `multiple`.
- [ ] Run the test file(s) that render it; eslint, typecheck. Commit.

### Task 3: `NewTag` binds with `HandWay`

**Files:**
- Modify: `frontend/src/components/filament/scan/NewTag.tsx`
- Test: `frontend/src/components/filament/scan/NewTag.test.tsx` (or the scan page test that covers the bind search)

- [ ] Tests: "Bind to a spool" opens `HandWay`; picking a spool posts `bind_spool_id`; a failed bind shows the alert and the list stays; `TagCandidates` still shows above.
- [ ] Implement: remove the local search, `found` and `matches` if nothing else uses them; render `HandWay` (no `allowArchived`) under a "Bind to a spool" heading.
- [ ] Run the changed test files; eslint, typecheck. Commit.

### Task 4: Ledger spool filter uses `HandWay`

**Files:**
- Modify: `frontend/src/pages/filament/LedgerTab.tsx`
- Test: its test file

- [ ] Tests: the filter button opens a dialog with `HandWay`; a pick selects a spool, and "Show S-n's events" sets `spool=<number>` in the URL and closes the dialog (final-review ruling); Clear removes it; an archived spool can be picked with "Show archived"; an unknown number in the URL still says "No spool has the number N.".
- [ ] Implement.
- [ ] Run the changed test file; eslint, typecheck. Commit.

### Task 5: Docs

- [ ] `docs/features/spools-and-filament.md`: where it lists the choosers that use the shared picker, add these three and the multi-select mode; say `PrinterAmsSlots` moves to #8948.
- [ ] Commit.
