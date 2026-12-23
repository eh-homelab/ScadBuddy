#!/usr/bin/env bash
# Prints the backend's test files, one per line from backend/, that a new migration can fail
# even when Python uses none of its tables: those that read the list of migrations or the
# database's catalogs, and those that migrate an empty database themselves (`pg_empty`, for
# one that starts at an older schema). `backend-migrations` runs them in place of the whole
# suite on a change that select-lanes.sh gives the `backend_migrations` lane. Every one of
# them that opens a database applies each migration first (`tests/conftest.py`
# `_pg_template`), so a file that does not apply fails them all.
#
# The list is read from the tests, not kept here: a new test that does so is on it.
# BACKEND_ROOT names another checkout, for the tests.
set -euo pipefail
root="${BACKEND_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
cd "$root/backend"
reads='\b(pg_empty|MIGRATIONS|load_migrations|scadbuddy_migrations|information_schema'
reads+='|pg_(attribute|attrdef|catalog|class|constraint|depend|description|enum|index|indexes'
reads+='|matviews|namespace|policies|policy|proc|rewrite|sequence|sequences|stat_user_tables'
reads+='|tables|trigger|type|views))\b'
reads+="|[\"']migrations[\"']"  # a path to the folder, built part by part
# Sorted, so the tests/api modules stay together (backend/CLAUDE.md, "Commands").
files=$(grep -rlE --include='test_*.py' "$reads" tests | LC_ALL=C sort) || true
# The migration runner's own tests are always on it: without them the search is broken.
grep -qx 'tests/test_pg_migrations.py' <<<"$files" \
  || { echo "tests/test_pg_migrations.py is not among the migration tests found" >&2; exit 1; }
echo "$files"
