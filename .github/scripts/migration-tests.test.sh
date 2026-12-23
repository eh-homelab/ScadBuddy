#!/usr/bin/env bash
# Tests for migration-tests.sh: which test files run on a migration Python does not use.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
fail=0
# On this checkout: the runner's own tests, one that walks the migration files itself,
# ones that read the catalogs and one that starts at an older schema are there, and only test modules are.
files=$("$here/migration-tests.sh")
for want in tests/test_pg_migrations.py tests/test_agent_migrations.py tests/test_projection.py \
  tests/filament/test_event_kinds.py tests/printers/test_print_recordings_backfill.py \
  tests/printers/test_store.py tests/orders/test_costs_k3_migration.py; do
  grep -qxF "$want" <<<"$files" || { echo "FAIL: $want is not listed"; fail=1; }
done
if grep -vE '^tests/(.+/)?test_[^/]+\.py$' <<<"$files"; then echo "FAIL: not a test module"; fail=1; fi

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp:?}"' EXIT
mkdir -p "$tmp/a/backend/tests/api" "$tmp/b/backend/tests"
echo 'from x import MIGRATIONS' >"$tmp/a/backend/tests/test_pg_migrations.py"
echo 'q = "SELECT 1 FROM pg_class"' | tee "$tmp/a/backend/tests/api/test_catalog.py" \
  "$tmp/a/backend/tests/conftest.py" >"$tmp/b/backend/tests/test_catalog.py"
echo 'q = "SELECT 1 FROM orders"' >"$tmp/a/backend/tests/test_orders.py"
got=$(BACKEND_ROOT="$tmp/a" "$here/migration-tests.sh" | paste -sd' ')
[[ "$got" == "tests/api/test_catalog.py tests/test_pg_migrations.py" ]] || { echo "FAIL: listed $got"; fail=1; }
# The runner's tests are not found: the search is broken, and its list must not pass.
if BACKEND_ROOT="$tmp/b" "$here/migration-tests.sh" >/dev/null 2>&1; then echo "FAIL: no runner's tests"; fail=1; fi
exit "$fail"
