#!/usr/bin/env bash
# Tests for select-lanes.sh — which path-selected CI lanes run on this change.
# Both directions matter: a lane's change must select it, and an unrelated one (a
# near-miss path included) must not.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
fail=0
tmp="$(mktemp -d)"
trap 'rm -rf "${tmp:?}"' EXIT
# expect "<backend> <agent_durable> <rust> <image> <android> <frontend> <agent> <docs_only>" path...
expect() {
  local want="$1"; shift
  local got
  got=$(printf '%s\n' "$@" | "$here/select-lanes.sh" 2>/dev/null | grep -v '^backend_migrations=' | cut -d= -f2 | paste -sd' ')
  [[ "$got" == "$want" ]] || { echo "FAIL: $* -> $got, want $want"; fail=1; }
}
expect "true false false true false true true false" backend/scadbuddy/main.py
expect "true false false true false true true false" models/keychain/model.scad
expect "true false false true false true true false" test-fixtures/makerworld/manifest.json
expect "true false false true false true true false" test-fixtures/prime-tower/tower-choice.json
expect "true false false true false false false false" e2e-stack/compose.yaml
expect "true false false true false false false false" deploy/security/seccomp/profile-fetch.json
expect "true false false true false false false false" deploy/security/apparmor/scadbuddy-intake-sandbox
expect "true false false true false false false false" deploy/camera/mediamtx-relay.yml
expect "true false false true false true true false" backend/scadbuddy/camera/recorder.py
expect "false false false false false false false true" deploy/CLAUDE.md
expect "true false true true false false false false" workers/rust/vectors/slice_plate.json
expect "true false false true false true false false" frontend/page-csp.txt
expect "true false false true false false true false" workers/playwright-mcp/browser-vectors.json
expect "false false false false false false true false" workers/playwright-mcp/options.mjs
expect "true false false true false false false false" THIRD_PARTY_NOTICES.md
expect "true false false true false false false false" .github/scripts/merge-test-durations.sh
expect "true true false true false true true false" backend/uv.lock
expect "true true false true false true true false" backend/scadbuddy/migrations_agent/20261114T1609Z_session_file_bytes.sql
expect "true false false true false true true false" backend/scadbuddy/migrations/20260928T0840Z_settings.sql
expect "false true false false false false false false" agent-durable/scadbuddy_durable/worker.py
expect "false true false false false false true false" agent/src/secrets.ts
expect "false false false false false false true false" plugins/scadbuddy/skills/print/SKILL.md
expect "false true false false false false false false" .github/scripts/uv-git-pin.sh
expect "false true false false false false false false" .github/scripts/harness-pin.test.sh
expect "false false true false false false false false" workers/rust/crates/sb-slicer/src/lib.rs
expect "false false false true false true false false" frontend/src/main.tsx
expect "false false false true false false false false" deploy/cups/start.sh
expect "false false false true false true true false" scripts/gen-api-request-defaults.mjs
expect "false false false false false false false false" scripts/generate-go-client.sh
expect "false false false true false false false false" tools/go/bambuddy-fs/main.go
expect "true false false true false false false false" tools/go/core/internal/bus/testdata/history/entity_property.changed.json
expect "true false false true false false false false" tools/go/core/internal/inventory/store/testdata/actors.json
expect "false false false true false false false false" tools/go/core/internal/inventory/store/tx.go
# The backend reads Go's recorded answers, the Python input's payload and Go's notice
# (#6949 K1: tests/inventory/test_go_answers.py, test_core_client.py).
expect "true false false true false false false false" tools/go/core/internal/inventory/activities/testdata/answers/Item.json
expect "true false false true false false false false" tools/go/core/internal/inventory/activities/testdata/python_input.json
expect "true false false true false false false false" tools/go/core/internal/publish/testdata/inventory_operation_changed.json
# Go's money cases are Go's own fixture; no backend test reads them (#9301).
expect "false false false true false false false false" tools/go/core/internal/inventory/money/testdata/cases.json
expect "false false false true false false false false" tools/go/core/internal/inventory/money/money.go
expect "false false false true false false false false" tools/go/core/internal/inventory/activities/activities.go
expect "false false false true false false false false" tools/go/core/internal/bus/in.go
# The web page that the Gooey program is built into (#11784).
expect "false false false true false true false false" go.work
expect "false false false true false true false false" tools/go/gooeypages/printers/printers.gooey
expect "false false false true false true false false" vendor/github.com/WonderForgeLabs/gooey/serve/session.go
expect "false false false true false false false false" vendor/github.com/rivo/uniseg/grapheme.go
expect "false false false true false false false false" vendor/modules.txt
expect "false false false true false false false false" .github/scripts/bambuddy-fs-live.sh
expect "true true true true false false true false" Dockerfile
expect "true true true true false false true false" .dockerignore
expect "true true true true true true true false" .github/workflows/ci.yml
expect "true true true true true true true false" .github/scripts/select-lanes.sh
expect "true true true true true true true false" .github/scripts/changed-paths.sh
expect "false false false false false false false false" README.md
# A backend test change runs the backend lane only: the frontend and agent read the API
# spec the backend's code makes, not its tests. The storefront edge test is the one the
# `frontend` job runs.
expect "true false false true false false false false" backend/tests/test_settings.py
expect "true false false true false true false false" backend/tests/storefront/test_real_build.py
expect "true false false true false true false false" backend/tests/fixtures/preset-fork-vectors.json
expect "false false false true false true true false" frontend/src/agent/chat/protocol.ts
expect "false false false true false true true false" frontend/src/api/sessionTurn.ts
expect "false false false true false true false false" frontend/src/components/Nav.tsx
expect "false false false true false true false false" tools/go/core/internal/inventory/routes/problems.go
expect "false false false true false true false false" tools/go/fleetd/testdata/made-again-vectors.json
expect "false false false true false false false false" tools/go/fleetd/testdata/registry-vectors.json
expect "false false false false true false false false" app/ScadBuddy/MainPage.xaml.cs
expect "false false false false true false false false" app/ScadBuddy/Resources/Raw/nfc-polyfill.js
expect "false false false false false false false true" app/CLAUDE.md
expect "false false false false false false false false" appx/foo.cs
# The design spec is the exception: agent/test/evalScoring.test.ts reads its §6.2, so a
# change to it is not docs-only and the agent job runs (#7792).
expect "false false false false false false true false" docs/superpowers/specs/2026-09-22-scadbuddy-design.md
# So is the inventory model README: the Go proof tests compare its matrix (#6949).
expect "false false false false false false false false" docs/inventory-model/README.md
expect "false false false false false false false true" docs/superpowers/specs/2026-09-27-template-pipelines-design.md
expect "false false false false false false false false" .github/workflows/build-image.yml
expect "false false false false false false false false" backendx/foo.py
expect "false false false false false false false false" workers/rustacean.md
expect "false false false true false true false false" frontend/page-csp.txt.bak
expect "true false true true false false false false" backend/x.py workers/rust/Cargo.toml
expect "false false false false false false false true" docs/ai/operating.md docs/architecture/ci-and-deploy.md
expect "false false false false false false true false" docs/superpowers/specs/2026-09-22-scadbuddy-design.md README.md
expect "false false false false false false false false" docs/architecture/diagram.png
expect "false false false false false false false false" docs.md
expect "true false false true false false false false" backend/docs/notes.md
# CLAUDE.md and AGENTS.md are docs in every directory, and select no lane.
expect "false false false false false false false true" CLAUDE.md
expect "false false false false false false false true" AGENTS.md
expect "false false false false false false false true" backend/CLAUDE.md
expect "false false false false false false false true" workers/rust/CLAUDE.md agent-durable/AGENTS.md models/CLAUDE.md docs/ai/operating.md
expect "false false false true false true false false" backend/CLAUDE.md frontend/src/main.tsx
expect "true false false true false true true false" frontend/CLAUDE.md backend/scadbuddy/main.py
expect "false false false false false false false false" CLAUDE.md README.md
expect "true false false true false false false false" backend/NOTCLAUDE.md
expect "true false false true false false false false" backend/CLAUDE.md.bak
expect "true false false true false false false false" backend/CLAUDE.md/x.py
expect "true false false true false false false false" backend/CLAUDExmd
# A vendored module's CLAUDE.md or AGENTS.md is code: the Go vendor drift check runs.
expect "false false false true false false false false" vendor/go.opentelemetry.io/otel/AGENTS.md
expect "false false false true false false false false" tools/go/scadbuddy-client/vendor/go.opentelemetry.io/otel/CLAUDE.md
expect "false false false true false false false false" CLAUDE.md tools/go/scadbuddy-client/vendor/go.opentelemetry.io/otel/AGENTS.md
# The `backend_migrations` lane, against a small backend/ where Python uses `orders` and
# `printers` and only Go uses the `fleet_*` tables. The added files are those with a `+`.
# expect_suite "<backend> <backend_migrations>" [+]path...
export BACKEND_ROOT="$tmp/repo"
new="$BACKEND_ROOT/backend/scadbuddy/migrations"
mkdir -p "$new" "$BACKEND_ROOT/backend/scadbuddy/migrations_agent" "$BACKEND_ROOT/backend/tests"
echo 'SQL = "SELECT id FROM orders JOIN printers USING (id)"' >"$BACKEND_ROOT/backend/scadbuddy/store.py"
expect_suite() {
  local want="$1" path got; shift
  : >"$tmp/added"; : >"$tmp/changed"
  for path in "$@"; do
    [[ "$path" != +* ]] || echo "${path#+}" >>"$tmp/added"
    echo "${path#+}" >>"$tmp/changed"
  done
  got=$("$here/select-lanes.sh" "$tmp/added" <"$tmp/changed" 2>/dev/null \
    | grep -E '^backend(_migrations)?=' | cut -d= -f2 | paste -sd' ')
  [[ "$got" == "$want" ]] || { echo "FAIL: suite for ${*:0:60} -> $got, want $want"; fail=1; }
}
m=backend/scadbuddy/migrations
# PR 11430 ran the whole suite for one new table of Go's: its file list and its migration.
archive=$m/20261223T0204Z_fleet_archive_pushes.sql
cp "$here/../../$archive" "$new/"
pr_11430=(
  docs/features/fleet-session-page.md docs/security/trust-boundaries.md frontend/CLAUDE.md
  frontend/src/api/fleetArchive.ts frontend/src/api/fleetSession.ts
  frontend/src/components/fleet/EndedSessions.tsx frontend/src/components/fleet/PushNote.tsx
  frontend/src/mocks/features/fleetArchive.ts frontend/src/mocks/features/fleetSession.ts
  frontend/src/pages/FleetPage.test.tsx frontend/src/pages/FleetSessionPage.test.tsx
  frontend/src/pages/FleetSessionPage.tsx tools/go/CLAUDE.md tools/go/core/README.md
  tools/go/core/fleet_archive_push_test.go tools/go/core/fleet_files_test.go
  tools/go/core/internal/fleet/archive_push.go tools/go/core/internal/fleet/files.go
  tools/go/core/internal/fleet/registry.go tools/go/core/internal/fleet/retention.go
  tools/go/core/internal/fleet/session.go tools/go/core/main.go tools/go/fleetd/README.md
  tools/go/fleetd/archive.go tools/go/fleetd/archive_test.go
  tools/go/fleetd/internal/discover/files.go tools/go/fleetd/internal/discover/files_test.go
  tools/go/fleetd/internal/registry/files.go tools/go/fleetd/internal/registry/registry.go
  tools/go/fleetd/internal/upload/asked.go tools/go/fleetd/internal/upload/asked_test.go
  tools/go/fleetd/internal/upload/upload.go tools/go/fleetd/internal/upload/upload_test.go
  tools/go/fleetd/main.go tools/go/fleetd/main_test.go
)
expect_suite "false true" "+$archive" "${pr_11430[@]}"
echo "$archive" >"$tmp/added"
got=$(echo "$archive" | "$here/select-lanes.sh" "$tmp/added" 2>/dev/null | paste -sd' ')
[[ "$got" == "backend=false backend_migrations=true agent_durable=false rust=false image=true android=false frontend=true agent=true docs_only=false" ]] \
  || { echo "FAIL: the other lanes of a new migration -> $got"; fail=1; }
go=$m/20261224T0000Z_go.sql
alter=$m/20261224T0001Z_alter.sql
echo 'CREATE INDEX fleet_archive_asked ON fleet_archive_pushes (asked_at);' >"$new/${go##*/}"
echo 'ALTER TABLE orders ADD COLUMN note text NOT NULL;' >"$new/${alter##*/}"
expect_suite "false true" "+$archive" "+$go"
expect_suite "false true" "+$go" backend/CLAUDE.md
# A new table's line in the list of tables and their events comes with its migration.
expect_suite "false true" "+$go" backend/tests/core/event_coverage.py
expect_suite "true false" "+$alter" backend/tests/core/event_coverage.py
expect_suite "true false" backend/tests/core/event_coverage.py
expect_suite "true false" "+$go" backend/tests/core/test_event_library.py
# A migration that alters a table Python uses, alone or beside one that passes.
expect_suite "true false" "+$alter"
expect_suite "true false" "+$go" "+$alter"
# A migration plus Python code, a test, or anything else the suite reads.
expect_suite "true false" "+$archive" "${pr_11430[@]}" backend/scadbuddy/store.py
expect_suite "true false" "+$go" +backend/tests/test_new.py
expect_suite "true false" "+$go" models/keychain/model.scad
expect_suite "true false" "+$go" tools/go/core/internal/bus/testdata/history/entity_property.changed.json
# An edited file, a removed one, a renamed one, and no list of added files.
expect_suite "true false" "$go"
expect_suite "true false" "$m/20261224T0002Z_gone.sql"
expect_suite "true false" "+$go" "$m/20261224T0003Z_before_rename.sql"
got=$(echo "$go" | "$here/select-lanes.sh" 2>/dev/null | grep '^backend' | paste -sd' ')
[[ "$got" == "backend=true backend_migrations=false" ]] || { echo "FAIL: no added list -> $got"; fail=1; }
# The agent's migrations, another kind of file and a folder below are the suite's.
expect_suite "true false" +backend/scadbuddy/migrations_agent/20261224T0000Z_go.sql
expect_suite "true false" "+$m/README.txt"
expect_suite "true false" "+$m/old/20261224T0000Z_go.sql"
# A change to the lane itself runs its job.
expect_suite "false true" .github/scripts/migrations-off-python.sh
expect_suite "false true" .github/scripts/migration-tests.test.sh
expect_suite "true true" .github/workflows/ci.yml
expect_suite "true true" .github/scripts/select-lanes.sh
expect_suite "true false" Dockerfile
expect_suite "false false" frontend/src/main.tsx
# A long list of other backend files is never read as none.
mapfile -t many < <(seq -f 'backend/scadbuddy/generated/module_%06g.py' 20000)
expect_suite "true false" "+$go" "${many[@]}"
unset BACKEND_ROOT

got=$(printf '' | "$here/select-lanes.sh" | paste -sd' ')
[[ "$got" == "backend=false backend_migrations=false agent_durable=false rust=false image=false android=false frontend=false agent=false docs_only=false" ]] || { echo "FAIL: empty -> $got"; fail=1; }
got=$("$here/select-lanes.sh" all | paste -sd' ')
[[ "$got" == "backend=true backend_migrations=false agent_durable=true rust=true image=true android=true frontend=true agent=true docs_only=false" ]] || { echo "FAIL: all -> $got"; fail=1; }
# #7891: each path `read_by_tests` names is re-included in ci.yml's push `paths`, so a
# push to main that changes only that doc still runs CI. The check runs one way: ci.yml
# also re-includes paths that `read_by_tests` does not name (`**/vendor/**`).
read_by_tests=$(sed -n "s/^read_by_tests='\(.*\)'$/\1/p" "$here/select-lanes.sh")
[[ -n "$read_by_tests" ]] || { echo "FAIL: no read_by_tests in select-lanes.sh"; fail=1; }
IFS='|' read -ra patterns <<<"$read_by_tests"
for pattern in "${patterns[@]}"; do
  path=$(sed -e 's/^\^//' -e 's/\$$//' -e 's/\\//g' <<<"$pattern")
  # Each entry must be a literal path; a regex could not be matched to a ci.yml line. Only an
  # escaped dot is literal: any other escape (`\w`, `\d`) leaves its backslash and fails here.
  if [[ "$(sed -e 's/^\^//' -e 's/\$$//' -e 's/\\\.//g' <<<"$pattern")" =~ [][*+?(){}^$.\\] ]]; then
    echo "FAIL: read_by_tests entry $pattern is not a literal path"; fail=1; continue
  fi
  grep -qxF -- "      - \"$path\"" "$here/../workflows/ci.yml" \
    || { echo "FAIL: ci.yml push paths do not re-include $path"; fail=1; }
done
exit "$fail"
