#!/usr/bin/env bash
# migrations-off-python.sh FILE...: exits 0 when no backend test can notice these NEW
# migrations through a table it uses, so `backend-migrations` may stand in for the whole
# backend suite (select-lanes.sh). Exits 1, saying which file and why, when one can, or when
# this script cannot tell. FILE is a path in backend/scadbuddy/migrations/, from the root
# (BACKEND_ROOT, for the tests; this checkout otherwise).
#
# A migration reaches Python through the tables it changes. It passes when:
#   - each statement is one whose effect stays in the tables it names: CREATE TABLE with its
#     own columns, CREATE INDEX, ALTER TABLE that adds, drops, alters or validates a column
#     or a constraint, COMMENT ON. Any other statement fails (DO, a function, a trigger, a
#     view, INSERT, DROP TABLE, RENAME, a CASCADE that is not a foreign key's), and so does
#     text the reader does not know;
#   - no .py file under backend/, and no .sql file there but the migrations, holds the name of
#     a table it creates, indexes, alters or references. A name in a comment counts. So does one built at run time from a prefix or a
#     suffix that fits it (`f"service_credentials_{caller}"`);
#   - no migration that defines a function, a view, a trigger, a rule or a policy names such a
#     table: a write by Python to a table of its own can reach it through one of those.
# backend/tests/core/event_coverage.py names every table, as a list that only
# test_event_library.py reads, which migration-tests.sh finds: a name there does not count.
# COMMENT ON changes no behavior, so the table it names may be any.
set -euo pipefail
root="${BACKEND_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
[ "$#" -gt 0 ] || { echo "no migration named" >&2; exit 1; }
[ -d "$root/backend/scadbuddy" ] && [ -d "$root/backend/tests" ] \
  || { echo "no backend/scadbuddy and backend/tests under $root" >&2; exit 1; }
python3 -I - "$root" "$@" <<'PY'
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
backend = root / "backend"

TOKEN = re.compile(
    r"""(?P<skip>\s+|--[^\n]*|/\*(?:(?!/\*).)*?\*/)
      | (?P<text>[eE]'(?:[^'\\]|\\.|'')*'|'(?:[^']|'')*'|\$(?P<tag>\w*)\$.*?\$(?P=tag)\$)
      | (?P<name>[A-Za-z_][A-Za-z0-9_]*)
      | (?P<other>[0-9]+|[-+*/<>=~!@#%^&|?:;,.()\[\]])""",
    re.S | re.X,
)
ACTIONS = {
    ("add", "column"), ("drop", "column"), ("alter", "column"),
    ("add", "constraint"), ("drop", "constraint"), ("validate", "constraint"),
}
DEFINES = re.compile(
    r"\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:\w+\s+){0,2}?"
    r"(?:FUNCTION|PROCEDURE|VIEW|TRIGGER|RULE|POLICY)\b",
    re.I,
)


class Unknown(Exception):
    """A statement this script does not know to stay in the tables it names."""


def statements(sql):
    """Each statement as its tokens, lower case. A text literal is one token, `''`."""
    out, now, at = [], [], 0
    while at < len(sql):
        m = TOKEN.match(sql, at)
        if m is None:
            raise Unknown(f"cannot read {sql[at:at + 20]!r}")
        at = m.end()
        if m["skip"]:
            continue
        token = "''" if m["text"] else m[0].lower()
        if token == ";":
            out.append(now)
            now = []
        else:
            now.append(token)
    return [s for s in [*out, now] if s]


def closes(tokens, at):
    """Where the parenthesis opened at `at` closes."""
    depth = 0
    for i in range(at, len(tokens)):
        depth += (tokens[i] == "(") - (tokens[i] == ")")
        if depth == 0:
            return i
    raise Unknown("unbalanced parentheses")


def parts(tokens):
    """The tokens split at the commas outside any parentheses."""
    out, depth = [[]], 0
    for token in tokens:
        depth += (token == "(") - (token == ")")
        if token == "," and depth == 0:
            out.append([])
        else:
            out[-1].append(token)
    if depth:
        raise Unknown("unbalanced parentheses")
    return out


def table(tokens, at):
    """The table named at `at`: a bare name, so a schema cannot hide another one."""
    if at >= len(tokens) or not re.fullmatch(r"[a-z_][a-z0-9_]*", tokens[at]):
        raise Unknown("no table name where one belongs")
    if tokens[at + 1 : at + 2] == ["."]:
        raise Unknown(f"a qualified name, {tokens[at]}.{''.join(tokens[at + 2 : at + 3])}")
    return tokens[at]


def after(tokens, at, *words):
    """`at`, moved past `words` when they stand there."""
    return at + len(words) if tokens[at : at + len(words)] == list(words) else at


def tables(statement):
    """The tables `statement` changes or references; Unknown for one it may reach past."""
    s = statement
    shown = " ".join(s[:4])
    for i, token in enumerate(s):
        if token == "cascade" and s[max(i - 2, 0) : i] not in (["on", "delete"], ["on", "update"]):
            raise Unknown(f"`{shown} ...` cascades")
    referenced = {table(s, i + 1) for i, token in enumerate(s) if token == "references"}
    if s[:2] == ["comment", "on"]:
        return set()
    if s[:2] == ["create", "table"]:
        at = after(s, 2, "if", "not", "exists")
        name = table(s, at)
        # One list in parentheses and nothing after it: no AS, INHERITS or PARTITION OF.
        if s[at + 1 : at + 2] != ["("] or closes(s, at + 1) != len(s) - 1:
            raise Unknown(f"`{shown} ...` is more than a list of columns")
        items = parts(s[at + 2 : -1])
        if any(item[:1] in ([], ["like"]) for item in items):
            raise Unknown(f"`{shown} ...` is more than a list of columns")
        return referenced | {name}
    if s[:2] == ["create", "index"] or s[:3] == ["create", "unique", "index"]:
        if "on" not in s:
            raise Unknown(f"`{shown} ...` names no table")
        return {table(s, after(s, s.index("on") + 1, "only"))}
    if s[:2] == ["alter", "table"]:
        at = after(s, after(s, 2, "if", "exists"), "only")
        name = table(s, at)
        for action in parts(s[at + 1 :]):
            if tuple(action[:2]) not in ACTIONS:
                raise Unknown(f"`{shown} {' '.join(action[:2])} ...`")
        return referenced | {name}
    raise Unknown(f"`{shown} ...`")


changed = {}  # table -> the first migration here that names it
for name in sys.argv[2:]:
    path = root / name
    try:
        for statement in statements(path.read_text(encoding="utf-8")):
            for t in tables(statement):
                changed.setdefault(t, path.name)
    except (Unknown, OSError, UnicodeDecodeError) as why:
        print(f"{path.name}: {why}")
        sys.exit(1)

FOLDERS = [backend / "scadbuddy" / name for name in ("migrations", "migrations_agent")]
# The SQL Python loads from a file of its own counts as Python.
code = [p for p in backend.rglob("*") if p.suffix in (".py", ".sql") and p.parent not in FOLDERS]
code = [p for p in code if p != backend / "tests" / "core" / "event_coverage.py"]
for path in sorted(code):
    text = path.read_text(encoding="utf-8")
    words = set(re.findall(r"[a-z0-9_]+", text.lower()))
    starts = tuple(set(re.findall(r"\b([a-z][a-z0-9_]*_)(?=[{%\"'])", text)))
    ends = tuple(set(re.findall(r"[}](_[a-z0-9_]+)|%s(_[a-z0-9_]+)", text)))
    ends = tuple(e for pair in ends for e in pair if e)
    for t, migration in sorted(changed.items()):
        if t in words or t.startswith(starts) or t.endswith(ends):
            print(f"{migration}: changes {t}, which {path.relative_to(root)} names")
            sys.exit(1)

for folder in FOLDERS:
    for path in sorted(folder.glob("*.sql")):
        sql = re.sub(r"--[^\n]*", "", path.read_text(encoding="utf-8"))
        if DEFINES.search(sql):
            for t in sorted(changed.keys() & set(re.findall(r"[a-z0-9_]+", sql.lower()))):
                print(
                    f"{changed[t]}: changes {t}, which {path.name} names beside a function,"
                    " view, trigger, rule or policy"
                )
                sys.exit(1)
PY
