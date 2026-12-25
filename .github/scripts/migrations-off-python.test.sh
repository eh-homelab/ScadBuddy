#!/usr/bin/env bash
# Tests for migrations-off-python.sh: which new migrations the short set of tests may check.
# Each case is a migration against a small backend/, with what the script must say.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "${tmp:?}"' EXIT
export BACKEND_ROOT="$tmp/repo"
backend="$BACKEND_ROOT/backend"
m=backend/scadbuddy/migrations
mkdir -p "$backend/scadbuddy/migrations" "$backend/scadbuddy/migrations_agent" "$backend/tests/api" "$backend/tests/core" \
  "$backend/scadbuddy/crud/shared"
echo 'SELECT id FROM loaded_from_a_file;' >"$backend/scadbuddy/crud/shared/read.sql"
cat >"$backend/scadbuddy/store.py" <<'PY'
"""Reads `orders`. The table `noted` is named in this text only."""
QUERY = "SELECT id FROM orders JOIN printers USING (printer_id)"
VIEW = f"service_credentials_{caller}"
LINKS = f"SELECT * FROM {kind}_links"
PY
echo 'INSERT = "INSERT INTO only_tests_use (id) VALUES (1)"' >"$backend/tests/api/test_x.py"
# The list of every table and its event is not a use of one.
echo 'SILENT = """fleet_new fleet_old"""' >"$backend/tests/core/event_coverage.py"
cat >"$backend/scadbuddy/migrations/20260101T0000Z_base.sql" <<'SQL'
-- fleet_quiet is named beside the function in a comment only.
CREATE TABLE orders (id bigint PRIMARY KEY);
CREATE FUNCTION tell() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO fleet_outbox (id) VALUES (NEW.id); RETURN NEW; END $$;
CREATE TRIGGER orders_tell AFTER INSERT ON orders FOR EACH ROW EXECUTE FUNCTION tell();
SQL
echo 'CREATE OR REPLACE VIEW ai_seen AS SELECT id FROM fleet_seen;' \
  >"$backend/scadbuddy/migrations_agent/20260101T0000Z_view.sql"
fail=0
# check pass|<text of the reason> SQL
check() {
  local want="$1" said rc=0
  printf '%s\n' "$2" >"$BACKEND_ROOT/$m/20260102T0000Z_case.sql"
  said=$("$here/migrations-off-python.sh" $m/20260102T0000Z_case.sql 2>&1) || rc=$?
  if [ "$want" = pass ]; then
    if [ "$rc" != 0 ]; then echo "FAIL: refused ($said): $2"; fail=1; fi
  elif [ "$rc" != 1 ] || [[ "$said" != *"$want"* ]]; then
    echo "FAIL: rc=$rc, said '$said', want '$want': $2"; fail=1
  fi
}

# Tables only Go uses.
check pass "CREATE TABLE fleet_new (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text CHECK (name LIKE 'a;b%'), UNIQUE (id, name));"
check pass 'CREATE TABLE IF NOT EXISTS fleet_new (id uuid REFERENCES fleet_old ON DELETE CASCADE ON UPDATE CASCADE);'
check pass 'CREATE UNIQUE INDEX fleet_i ON fleet_old (lower(name)) WHERE name IS NOT NULL;'
check pass 'ALTER TABLE ONLY fleet_old ADD COLUMN a numeric(10, 2) DEFAULT 0, DROP CONSTRAINT x, ADD CONSTRAINT x CHECK (a IN (1, 2));'
check pass 'ALTER TABLE fleet_old ALTER COLUMN a SET NOT NULL; ALTER TABLE fleet_old DROP COLUMN b;'
# shellcheck disable=SC2016 # the $ is the SQL comment's
check pass '-- orders, and a $quote that never ends
/* printers; */ CREATE INDEX i ON fleet_quiet (id)'
# A comment changes no behavior, whatever its table and its text.
check pass "COMMENT ON COLUMN orders.id IS 'Isn''t; DROP TABLE orders;' 'more';"
check pass ''

# A table Python names: created, indexed, altered, referenced.
check 'changes orders' 'ALTER TABLE orders ADD COLUMN note text NOT NULL;'
check 'changes orders' 'ALTER TABLE IF EXISTS orders DROP COLUMN note;'
check 'changes orders' 'ALTER TABLE Orders ADD COLUMN note text;'
check 'changes orders' 'CREATE UNIQUE INDEX one_order ON orders ((true));'
check 'changes printers' 'CREATE TABLE fleet_new (printer_id uuid REFERENCES printers (id));'
check 'changes printers' 'ALTER TABLE fleet_old ADD CONSTRAINT p FOREIGN KEY (p) REFERENCES printers;'
check 'changes orders' 'CREATE TABLE fleet_new (id bigint); ALTER TABLE orders ADD COLUMN x int;'
check 'changes only_tests_use' 'CREATE TABLE only_tests_use (id bigint);'
check 'changes noted' 'ALTER TABLE noted ADD COLUMN x int;'
check 'changes loaded_from_a_file' 'ALTER TABLE loaded_from_a_file ADD COLUMN x int;'
# A name Python builds.
check 'changes service_credentials_core' 'ALTER TABLE service_credentials_core ADD COLUMN x int;'
check 'changes fleet_links' 'ALTER TABLE fleet_links ADD COLUMN x int;'
# A table that a trigger's function or a view reaches from another migration.
check 'changes fleet_outbox' 'ALTER TABLE fleet_outbox ADD COLUMN note text NOT NULL;'
check 'changes fleet_seen' 'ALTER TABLE fleet_seen DROP COLUMN x;'

# Statements that can reach past the tables they name.
while IFS= read -r sql; do
  # shellcheck disable=SC2016 # the reason quotes the statement in backticks
  check '`' "$sql"
done <<'SQL'
DO $$ BEGIN ALTER TABLE fleet_old ADD COLUMN x int; END $$;
CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $a$ SELECT 1; $a$;
CREATE TRIGGER t AFTER INSERT ON fleet_old EXECUTE FUNCTION f();
CREATE VIEW v AS SELECT 1;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE TEMP TABLE x (id int);
CREATE TYPE mood AS ENUM ('a');
DROP TABLE fleet_old;
DROP INDEX some_index;
INSERT INTO fleet_old VALUES (1);
UPDATE fleet_old SET x = 1;
GRANT SELECT ON fleet_old TO someone;
SET search_path = other;
ALTER TYPE mood ADD VALUE 'b';
ALTER TABLE fleet_old RENAME TO orders;
ALTER TABLE fleet_old RENAME COLUMN a TO b;
ALTER TABLE fleet_old ADD COLUMN a int, ENABLE ROW LEVEL SECURITY;
ALTER TABLE fleet_old SET SCHEMA other;
SQL
check 'cascades' 'ALTER TABLE fleet_old DROP COLUMN x CASCADE;'
check 'more than a list' 'CREATE TABLE fleet_new AS SELECT * FROM orders;'
check 'more than a list' 'CREATE TABLE fleet_new (LIKE orders INCLUDING ALL);'
check 'more than a list' 'CREATE TABLE fleet_new (a int, LIKE orders);'
check 'more than a list' 'CREATE TABLE fleet_new (a int) INHERITS (orders);'
check 'more than a list' 'CREATE TABLE fleet_new PARTITION OF orders DEFAULT;'
# Text the script cannot read, or a name it cannot place.
check 'qualified name' 'ALTER TABLE public.orders ADD COLUMN x int;'
check 'cannot read' 'ALTER TABLE "orders" ADD COLUMN x int;'
check 'cannot read' "COMMENT ON TABLE fleet_old IS 'never ends"
check 'unbalanced' 'CREATE TABLE fleet_new (id int CHECK (id > 0);'

# Every file named has to pass, and has to be there.
echo 'CREATE TABLE fleet_new (id int);' >"$BACKEND_ROOT/$m/20260103T0000Z_a.sql"
echo 'ALTER TABLE orders ADD COLUMN x int;' >"$BACKEND_ROOT/$m/20260103T0001Z_b.sql"
"$here/migrations-off-python.sh" $m/20260103T0000Z_a.sql >/dev/null || { echo "FAIL: one good file"; fail=1; }
for files in "$m/20260103T0000Z_a.sql $m/20260103T0001Z_b.sql" "$m/20260103T0002Z_gone.sql" ""; do
  read -ra args <<<"$files"
  if "$here/migrations-off-python.sh" "${args[@]}" >/dev/null 2>&1; then echo "FAIL: passed '$files'"; fail=1; fi
done
# A root with no backend/ holds no name, and must not pass.
if BACKEND_ROOT="$tmp" "$here/migrations-off-python.sh" $m/20260103T0000Z_a.sql >/dev/null 2>&1; then
  echo "FAIL: passed with no backend/"; fail=1
fi
exit "$fail"
