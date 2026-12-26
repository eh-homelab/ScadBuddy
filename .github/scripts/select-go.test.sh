#!/usr/bin/env bash
# Tests for select-go.sh — whether the `go` job checks the Go workspace on this
# change (#2686). Both directions matter: a Go change must be selected, and an
# unrelated one (a near-miss path included) must not be.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
fail=0
expect() { local want="$1"; shift; got=$(printf '%s\n' "$@" | "$here/select-go.sh"); [[ "$got" == "$want" ]] || { echo "FAIL: $* -> $got, want $want"; fail=1; }; }
expect true  tools/go/bambuddy-fs/main.go
expect true  backend/scadbuddy/migrations/20261102T0645Z_service_credentials.sql
expect true  backend/scadbuddy/migrations_agent/20260928T0107Z_sessions.sql
expect false backend/scadbuddy/migrationsx/a.sql
expect true  backend/scadbuddy/crud/shared/crud_requests_insert.sql
expect true  backend/scadbuddy/entities/shared/ensure_entity.sql
expect false backend/scadbuddy/crud/idempotency.py
expect true  backend/scadbuddy/filament/shopping.py
expect false backend/scadbuddy/filament/shopping.pyx
expect true  docs/inventory-model/kinds.yaml
expect true  backend/tests/fixtures/blob-upload-vectors.json
expect true  backend/tests/fixtures/pack-dir-vectors.json
expect false backend/tests/fixturesx/a.json
expect true  backend/tests/fixtures/event-stream-vectors.json
expect true  go.work
expect true  Dockerfile
expect false tools-Dockerfile
expect false backend/Dockerfile
expect true  go.work.sum
expect true  vendor/modules.txt
expect true  scripts/generate-go-client.sh
expect true  scripts/generate-go-client.jq
expect true  .github/scripts/generate-go-client-jq.test.sh
expect true  .github/workflows/go-module-ci.yml
expect true  tools/go/bambuddy-fs/Dockerfile
expect true  tools/go/fleetd/main.go
expect true  .github/workflows/ci.yml
expect true  .github/scripts/select-go.sh
expect true  .github/scripts/select-go.test.sh
expect true  .github/scripts/changed-paths.sh
expect true  agent/test/fixtures/rate-limit-reset-vectors.json
expect true  agent/test/fixtures/hosted-plugin-hash-vectors.json
expect true  test-fixtures/plugin-package/hash/skills/hello/SKILL.md
expect true  test-fixtures/plugin-package/vet-vectors.json
expect true  backend/tests/fixtures/plugin-seal-vectors.json
expect true  backend/tests/fixtures/workspace-seal-vectors.json
expect true  backend/tests/fixtures/auth-vectors.json
expect true  backend/tests/fixtures/filament-preset-vectors.json
expect true  backend/tests/fixtures/preset-fork-vectors.json
expect true  backend/tests/fixtures/preset-use-vectors.json
expect true  backend/tests/fixtures/entity-history-vectors.json
expect true  test-fixtures/filament/preset-wire.json
expect true  backend/tests/fixtures/unknown-tray-vectors.json
expect true  backend/tests/fixtures/unknown-trays-block.json
expect true  backend/tests/fixtures/secret-vectors.json
expect true  backend/tests/fixtures/payload-vectors.json
expect true  backend/tests/fixtures/subject-vectors.json
expect true  backend/tests/fixtures/approval-hash-vectors.json
expect true  backend/tests/fixtures/response-hash-vectors.json
expect true  backend/tests/fixtures/pending-input-vectors.json
expect true  backend/tests/fixtures/device-assertion-vectors.json
expect true  backend/tests/fixtures/still-url-vectors.json
expect true  backend/tests/fixtures/cost-refusal-vectors.json
expect true  backend/tests/fixtures/unstorable-vectors.json
expect true  test-fixtures/filament/tag-uid-vectors.json
expect true  backend/scadbuddy/bambuddy/filament_ids.json
expect false backend/scadbuddy/bambuddy/filament_ids.py
expect false test-fixtures/filament/tag-uid-vectors.jsonx
expect true  test-fixtures/inventory/invoice-text-wire.json
expect true  app/ScadBuddy.Tests/fixtures/notices.json
expect true  test-fixtures/fleet/approved-reads.json
expect false test-fixtures/fleet/approved-reads.jsonx
expect false test-fixtures/inventory/invoice-text-wire.jsonx
expect false test-fixtures/inventory/ui-paths.json
expect false agent/test/fixtures/secret-vectors.json
expect true  backend/tests/fixtures/python-json-vectors.json
expect true  backend/tests/fixtures/activity-title-vectors.json
expect true  backend/tests/fixtures/fetch-grant-vectors.json
expect true  backend/tests/fixtures/assistant-cost-vectors.json
expect false backend/tests/fixtures/assistant-cost-vectors.jsonx
expect false agent/src/harness/credentialErrors.ts
expect false backend/scadbuddy/api/library_print.py
expect false README.md
expect false toolsy/go.mod
expect false go.workfoo
expect false .github/workflows/build-image.yml
expect false .github/scripts/select-models.sh
expect false .github/scripts/select-lanes.sh
exit "$fail"
