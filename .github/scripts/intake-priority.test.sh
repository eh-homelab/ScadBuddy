#!/usr/bin/env bash
# Tests for intake-priority.sh: which Priority a new issue gets on the board.
#
# A stub `gh` answers the item query and the comments read from files, and
# records the mutation, so "what was set?" is observable without GitHub.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/intake-priority.sh"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/bin"
cat > "$work/bin/gh" <<EOF
#!/usr/bin/env bash
case "\$*" in
  *updateProjectV2ItemFieldValue*) echo "\$*" >> "$work/mutations"; echo '{}' ;;
  *ProjectV2Item*) cat "$work/item.json" ;;
  *"/comments"*) cat "$work/comments.json" ;;
  *"issues/123") cat "$work/issue.json" ;;
  *) echo "unexpected gh call: \$*" >&2; exit 2 ;;
esac
EOF
chmod +x "$work/bin/gh"

pass=0
fail=0

check() {
  local name="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    printf 'ok   %s\n' "$name"
    pass=$((pass + 1))
  else
    printf 'FAIL %s\n       expected: %s\n       actual:   %s\n' "$name" "$expected" "$actual"
    fail=$((fail + 1))
  fi
}

options='[{"id":"o0","name":"P0 - Critical Path"},{"id":"o1","name":"P1 - High"},{"id":"o2","name":"P2 - Medium"},{"id":"o3","name":"P3 - Low"},{"id":"o4","name":"P4 - Future"}]'

# item <current priority or ""> [options json]
item() {
  labels
  jq -n --arg cur "$1" --argjson opts "${2:-$options}" \
    '{data: {node: {priority: (if $cur == "" then null else {name: $cur} end),
      project: {id: "PVT_1", field: {id: "F_PRI", options: $opts}}}}}' > "$work/item.json"
}

# comments <login> <body> [<login> <body> ...]; written as two pages, the way
# `gh api --paginate` prints one JSON array per page.
comments() {
  : > "$work/comments.json"
  while [ $# -gt 0 ]; do
    jq -nc --arg u "$1" --arg b "$2" '[{user: {login: $u}, body: $b}]' >> "$work/comments.json"
    shift 2
  done
}

# labels <name>...: the issue's labels.
labels() {
  jq -n '{labels: [$ARGS.positional[] | {name: .}]}' --args "$@" > "$work/issue.json"
}

# Returns "<exit>:<option set or none>". Each run starts with no labels,
# unless the case calls `labels` after `item`.
run() {
  local status set_to
  : > "$work/mutations"
  set +e
  env PATH="$work/bin:$PATH" GH_TOKEN=stub REPO=owner/repo ISSUE_NUMBER=123 \
    BOT_LOGIN='intake[bot]' ITEM_ID=PVTI_1 \
    bash "$script" > "$work/stdout" 2>&1
  status=$?
  set -e
  set_to="$(grep -o 'o=o[0-9]' "$work/mutations" | cut -d= -f2 || true)"
  printf '%s:%s' "$status" "${set_to:-none}"
}

item ""
comments 'intake[bot]' $'[View job run](x)\n\nSummary.\n\n<!-- intake-priority: P1 -->'
check "the bot's marker sets that option" "0:o1" "$(run)"

item ""
comments 'intake[bot]' 'first <!-- intake-priority: P3 -->' 'intake[bot]' 'retriage <!-- intake-priority: P2 -->'
check "the latest marker wins (a re-triage)" "0:o2" "$(run)"

item ""
comments 'someone' 'please <!-- intake-priority: P0 -->' 'intake[bot]' 'summary <!-- intake-priority: P4 -->'
check "a marker from anyone but the bot is ignored" "0:o4" "$(run)"

item ""
comments 'someone' '<!-- intake-priority: P0 -->'
check "only someone else's marker: fails, sets nothing" "1:none" "$(run)"

item ""
comments 'intake[bot]' 'summary with no marker'
check "no marker: fails, sets nothing" "1:none" "$(run)"

item ""
labels bug duplicate
comments 'intake[bot]' 'Possible duplicate of #12'
check "a duplicate with no marker passes and sets nothing" "0:none" "$(run)"

item "P3 - Low"
comments 'intake[bot]' '<!-- intake-priority: P1 -->'
check "a Priority already set is kept" "0:none" "$(run)"

item "" '[{"id":"o2","name":"P2 - Medium"}]'
comments 'intake[bot]' '<!-- intake-priority: P1 -->'
check "a level the board has no option for: fails" "1:none" "$(run)"

item ""
comments 'intake[bot]' '<!-- intake-priority: P9 -->'
check "an out-of-range level is no marker: fails" "1:none" "$(run)"

printf '\n%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
