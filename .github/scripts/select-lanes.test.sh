#!/usr/bin/env bash
# Tests for select-lanes.sh — which path-selected CI lanes run on this change.
# Both directions matter: a lane's change must select it, and an unrelated one (a
# near-miss path included) must not.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
fail=0
# expect "<backend> <agent_durable> <rust> <image> <android> <frontend> <agent> <docs_only>" path...
expect() {
  local want="$1"; shift
  local got
  got=$(printf '%s\n' "$@" | "$here/select-lanes.sh" | cut -d= -f2 | paste -sd' ')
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
expect "false false false true false false false false" go.work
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
got=$(printf '' | "$here/select-lanes.sh" | paste -sd' ')
[[ "$got" == "backend=false agent_durable=false rust=false image=false android=false frontend=false agent=false docs_only=false" ]] || { echo "FAIL: empty -> $got"; fail=1; }
got=$("$here/select-lanes.sh" all | paste -sd' ')
[[ "$got" == "backend=true agent_durable=true rust=true image=true android=true frontend=true agent=true docs_only=false" ]] || { echo "FAIL: all -> $got"; fail=1; }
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
