# Fleet session page

## What it does

The Fleet session page (`/fleet/sessions/<session_id>`,
[#9414](https://github.com/eh-homelab/ScadBuddy/issues/9414)) shows one Claude Code session of
the fleet to the person who owns it. Each session row on the Fleet page links to it. It has
three tabs:

- **Messages**: what the person and the assistant wrote, and each tool call as one line. The
  call's result, its changes (for an edit) and its subagent's messages fold under it. The page
  reads the transcript page by page and reads on when new bytes come.
- **Touched**: each file the session read or changed, with the tools and their counts, the
  `owner/repo#N` references it named, and where it ran. "Show changes" draws the Edit, MultiEdit,
  Write and NotebookEdit changes of a file as a line diff, built from the calls' input.
- **Files**: the session's side files (scratchpad, task output, uploads). A text file shows as
  text and a picture as a picture; every file has a download link.

The page leaves room for a "Context" tab (`FleetSessionPage.tsx` `TABS`), which part 4 of
#9414 adds.

## How it works

1. The page reads core's routes under `/api/v1/fleet/sessions/{session_id}/`: `events`,
   `touches`, `touches/edits` and `files/content` (`frontend/src/api/fleetSession.ts`). The
   routes, their answers, the caps and the redaction are in
   [`tools/go/core/README.md`](../../tools/go/core/README.md) "The session page's reads (#9414)".
2. Core reads the transcript from its chunks in the blob store, line by line, and answers
   normalized events (`tools/go/core/internal/fleet/sessionlog.go` `ParseLine`). It replaces
   the shapes credentials have with `[redacted]` (`redact.go`). The raw `files/content` is not
   redacted.
3. At each transcript chunk commit, core counts the chunk's touches and references into
   `fleet_session_touches` and `fleet_session_refs`, once per blob key
   (`touches.go` `afterCommit`). A touches read first counts a few chunks that no count reached
   and answers `pending_chunks`; the page reads it again while that is above 0. That is the
   backfill.
4. After each commit core publishes `fleet.session_files` on the topic
   `fleet:session:<session_id>`. The page follows that topic on the realtime socket
   (`useSubscription`) and reads on from its last cursor.

## Data

- `fleet_session_touches`, `fleet_session_refs` and `fleet_session_indexed_chunks` (migration
  `backend/scadbuddy/migrations/20261201T1602Z_fleet_session_touches.sql`). They hold paths,
  references and counts, never file bytes.
- The transcript and files stay in the blob store (`fleet_session_file_chunks`).

## Tests

- Core: `tools/go/core/internal/fleet/sessionlog_test.go`, `tools/go/core/internal/realtime/fleet_test.go` and `tools/go/core/fleet_session_test.go` (the last needs `SCADBUDDY_TEST_DATABASE_URL`).
- Frontend: `frontend/src/pages/FleetSessionPage.test.tsx`,
  `frontend/src/components/fleet/session/sessionView.test.ts`; mocks
  `frontend/src/mocks/features/fleetSession.ts`.

## Open

- Part 4 of #9414 (the session's context and controls).
- A transcript rewritten as a new generation is counted again in the touches.
- Bash paths are counted only when the command names them beyond doubt.
