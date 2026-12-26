#!/usr/bin/env bash
# Prints which path-selected CI lanes this change needs, one `<lane>=true|false`
# line each, from the changed paths on stdin (changed-paths.sh). With `all`, every
# lane but `backend_migrations` is true: a push, the schedule, a dispatch, or a diff that
# cannot be read. Otherwise the argument, when there is one, is a file that lists the paths
# this change adds (changed-paths.sh --added).
#
#   backend        the backend's pytest shards and their LFS fixtures
#   backend_migrations
#                  the `backend-migrations` job: the tests a migration can fail when Python
#                  uses none of its tables (migration-tests.sh). It stands in for `backend`
#                  when all that lane has to check is new files in
#                  backend/scadbuddy/migrations/ that migrations-off-python.sh passes, with or
#                  without their tables' lines in backend/tests/core/event_coverage.py. An
#                  edited or removed migration, one it does not pass, and one whose path the
#                  added list does not hold select `backend`. A change to its own scripts, to
#                  ci.yml or to this one runs it too.
#   agent_durable  the `agent-durable` job
#   rust           the `rust` and `slicer-image` jobs
#   image          the `profile-fetch-image`, `camera-image` and `cups-image` jobs
#                  (#6625, #7328, deploy/cups/): every backend change, plus the
#                  frontend and Go trees that run against it. The `image` job itself
#                  is e2e (container smoke, real-backend Playwright, the bambuddy-fs
#                  live mount) and runs on every change but a docs-only one; only its
#                  ruff and mypy steps follow the `backend` lane.
#   android        the `android` job: the phone app's build (app/, #7905). It selects
#                  on its own wiring only, not on the Dockerfile, which it never reads.
#   frontend       the `frontend` and `frontend-unit` jobs: frontend/ and what its
#                  lint, typecheck, build and unit tests read (the backend's API spec,
#                  models/, test-fixtures/, the storefront edge test, the preset fork vectors,
#                  fleetd's made-again vectors,
#                  the Gooey pages' Go program with go.work and its vendored gooey, #11784). The msw
#                  Playwright suite (`frontend-e2e`) is e2e and runs on every change
#                  but a docs-only one.
#   agent          the `agent` job: agent/ and what its tests and images read (the
#                  backend's API spec, plugins/, frontend/src/agent and /api,
#                  models/, test-fixtures/, workers/playwright-mcp/, the design spec).
#   docs_only      every changed path is a Markdown file under docs/, or a CLAUDE.md
#                  or AGENTS.md in any directory but a vendor/ tree, and none is a doc a
#                  test reads (`read_by_tests`): the lint, frontend, agent, models,
#                  freshness and Go jobs skip, and only the `markdown` job checks the
#                  change. False with `all` and on an empty diff.
#
# Those docs paths select no lane, so `backend/CLAUDE.md` runs no backend job.
# A path under a vendor/ directory is never docs: a vendored module's CLAUDE.md or
# AGENTS.md is module content, and the Go job's vendor drift check must see it.
#
# Each lane also selects on the shared build inputs (Dockerfile, .dockerignore) and
# on its own wiring (ci.yml, this script, changed-paths.sh), as select-go.sh does.
# The android and frontend lanes are the exceptions: their jobs build no image, so
# they select on their own trees and wiring only, never on the Dockerfile or
# .dockerignore.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"

lanes=(backend agent_durable rust image android frontend agent)
if [ "${1:-}" = all ]; then
  for lane in "${lanes[@]}"; do
    echo "$lane=true"
    # The whole suite holds this lane's tests.
    if [ "$lane" = backend ]; then echo "backend_migrations=false"; fi
  done
  echo "docs_only=false"
  exit 0
fi

wiring='Dockerfile$|\.dockerignore$|\.github/workflows/ci\.yml$|\.github/scripts/(select-lanes|changed-paths)(\.test)?\.sh$'
migration_wiring='\.github/scripts/(migrations-off-python|migration-tests)(\.test)?\.sh$'
backend="^(backend/|models/|deploy/camera/|deploy/grafana/|deploy/security/|test-fixtures/|e2e-stack/|workers/rust/vectors/|workers/playwright-mcp/browser-vectors\.json$|tools/go/core/internal/bus/testdata/|tools/go/core/internal/inventory/store/testdata/|tools/go/core/internal/inventory/activities/testdata/|tools/go/core/internal/publish/testdata/|frontend/page-csp\.txt$|THIRD_PARTY_NOTICES\.md$|\.gitattributes$|\.github/scripts/merge-test-durations\.sh$|$wiring)"
migrations='^backend/scadbuddy/migrations/[^/]+\.sql$'
# The list of every table and its event: a new table's migration adds a line, and the test that
# reads it is one of migration-tests.sh's.
event_coverage='^backend/tests/core/event_coverage\.py$'
# agent-durable's tests read agent/ (fixtures, vectors) and the agent's migrations in
# backend/scadbuddy/migrations_agent/ (#5299). The job also checks the backend's harness pin.
agent_durable="^(agent-durable/|agent/|backend/scadbuddy/migrations_agent/|backend/(pyproject\.toml|uv\.lock)$|\.github/scripts/(uv-git-pin|harness-pin)(\.test)?\.sh$|$wiring)"
rust="^(workers/rust/|$wiring)"
ci_wiring='\.github/workflows/ci\.yml$|\.github/scripts/(select-lanes|changed-paths)(\.test)?\.sh$'
android="^(app/|$ci_wiring)"
# The backend files that make the API spec `pnpm gen:api` exports (not its tests).
api_spec='backend/(scadbuddy/|scripts/|pyproject\.toml$|uv\.lock$)'
frontend="^(frontend/|models/|test-fixtures/|$api_spec|backend/tests/storefront/|backend/tests/fixtures/preset-fork-vectors\.json$|scripts/gen-api-request-defaults\.mjs$|tools/go/core/internal/inventory/routes/problems\.go$|tools/go/fleetd/testdata/made-again-vectors\.json$|tools/go/gooeypages/|go\.work$|vendor/github\.com/WonderForgeLabs/gooey/|$ci_wiring)"
agent="^(agent/|plugins/|frontend/src/(agent|api)/|models/|test-fixtures/|$api_spec|scripts/gen-api-request-defaults\.mjs$|workers/playwright-mcp/|docs/superpowers/specs/2026-09-22-scadbuddy-design\.md$|$wiring)"
image_extra='^(frontend/|deploy/cups/|scripts/gen-api-request-defaults\.mjs$|tools/go/|go\.work(\.sum)?$|vendor/|\.github/scripts/(bambuddy-fs-live|fonts-probe)\.sh$)'

docs='^(docs/.+\.md|(.+/)?(CLAUDE|AGENTS)\.md)$'
# A doc a test reads is code, not docs-only: `agent/test/evalScoring.test.ts` resolves
# the design spec's §6.2 from disk (#7792), and the Go proof tests in
# `tools/go/core/internal/inventory/modeldata/` read `docs/inventory-model/README.md` (#6949).
# A new test that reads a doc adds its path here.
read_by_tests='^docs/superpowers/specs/2026-09-22-scadbuddy-design\.md$|^docs/inventory-model/README\.md$'
paths=$(cat)
code=$(grep -vE "$docs" <<<"$paths" || true; grep -E "(^|/)vendor/|$read_by_tests" <<<"$paths" || true)
pick() { if grep -qE "$1" <<<"$code"; then echo true; else echo false; fi; }

# new_migrations_off_python FILE...: each is a file this change adds, and none reaches
# Python through a table. The reason one does not pass goes to stderr, for the job's log.
added=${1:-}
new_migrations_off_python() {
  local file
  for file in "$@"; do
    if [ -z "$added" ] || ! grep -qxF -- "$file" "$added"; then
      echo "the whole backend suite runs: $file is not a new file" >&2
      return 1
    fi
  done
  if ! "$here/migrations-off-python.sh" "$@" >&2; then
    echo "the whole backend suite runs: a migration can reach Python" >&2
    return 1
  fi
}

b=$(pick "$backend")
suite=$b
short=$(pick "^($migration_wiring|$ci_wiring)")
if [ "$b" = true ]; then
  # What the lane has to check beside migrations. Only grep's "no line" (1) reads as nothing.
  rest=$(grep -E "$backend" <<<"$code" | grep -vE "$migrations|$event_coverage") || [ $? = 1 ]
  if [ -z "$rest" ]; then
    mapfile -t files < <(grep -E "$migrations" <<<"$code" | sort -u)
    if new_migrations_off_python "${files[@]}"; then suite=false short=true; fi
  fi
fi
echo "backend=$suite"
echo "backend_migrations=$short"
echo "agent_durable=$(pick "$agent_durable")"
echo "rust=$(pick "$rust")"
if [ "$b" = true ]; then echo "image=true"; else echo "image=$(pick "$image_extra")"; fi
echo "android=$(pick "$android")"
echo "frontend=$(pick "$frontend")"
echo "agent=$(pick "$agent")"
if [ -n "$paths" ] && [ -z "$code" ]; then
  echo "docs_only=true"
else
  echo "docs_only=false"
fi
