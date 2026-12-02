#!/usr/bin/env bash
# Sets a new issue's board Priority from the intake agent's choice.
#
# The agent is told not to write the board (issue-intake.yml's prompt,
# "Project board"), so it ends its summary comment with a marker,
# `<!-- intake-priority: P<n> -->`,
# chosen by docs/project/issue-priority.md. This step reads the marker from
# comments written by the intake App (BOT_LOGIN) and no one else, so text that
# anyone else puts on the issue cannot pick the Priority. It then sets that
# option on ITEM_ID.
#
# A Priority that is already set is kept: a person set it, or an earlier intake
# did. An issue labelled `duplicate` gets none: intake stops at the duplicate
# (prompt "Step 3") before it picks one. Otherwise no marker, or a Priority field or option that cannot be found, fails the
# step: an issue with no Priority sorts after every ranked one in find-work,
# and nobody notices it there.
#
# Env: GH_TOKEN, REPO, ISSUE_NUMBER, BOT_LOGIN, ITEM_ID.
set -euo pipefail

# shellcheck disable=SC2016 # GraphQL variables, bound by -f.
item="$(gh api graphql \
  -f query='query($i: ID!) { node(id: $i) { ... on ProjectV2Item {
    priority: fieldValueByName(name: "Priority") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
    project { id field(name: "Priority") { ... on ProjectV2SingleSelectField { id options { id name } } } } } } }' \
  -f i="$ITEM_ID")"

current="$(jq -r '.data.node.priority.name // empty' <<< "$item")"
if [ -n "$current" ]; then
  echo "Priority is already ${current}; kept."
  exit 0
fi

if gh api "repos/${REPO}/issues/${ISSUE_NUMBER}" \
     | jq -e '[.labels[].name] | index("duplicate")' > /dev/null; then
  echo "Issue is labelled duplicate; no Priority set."
  exit 0
fi

level="$(gh api --paginate "repos/${REPO}/issues/${ISSUE_NUMBER}/comments" \
  | jq -rs --arg bot "$BOT_LOGIN" '
      add // []
      | [.[] | select(.user.login == $bot) | .body
         | scan("<!-- intake-priority: (P[0-4]) -->") | .[0]]
      | last // empty')"
if [ -z "$level" ]; then
  echo "::error::No '<!-- intake-priority: P<n> -->' marker in a comment by ${BOT_LOGIN} on #${ISSUE_NUMBER}, so Priority is not set. Re-add needs-triage to retry, or set it by hand (docs/project/issue-priority.md)."
  exit 1
fi

project_id="$(jq -r '.data.node.project.id // empty' <<< "$item")"
field_id="$(jq -r '.data.node.project.field.id // empty' <<< "$item")"
option_id="$(jq -r --arg l "$level" \
  '[.data.node.project.field.options[]? | select(.name | startswith($l + " ")) | .id] | first // empty' <<< "$item")"
if [ -z "$project_id" ] || [ -z "$field_id" ] || [ -z "$option_id" ]; then
  echo "::error::The board has no Priority option for ${level} (project='${project_id}' field='${field_id}' option='${option_id}')."
  exit 1
fi

# shellcheck disable=SC2016 # GraphQL variables, bound by -f.
gh api graphql \
  -f query='mutation($p: ID!, $i: ID!, $f: ID!, $o: String!) { updateProjectV2ItemFieldValue(input: {projectId: $p, itemId: $i, fieldId: $f, value: {singleSelectOptionId: $o}}) { projectV2Item { id } } }' \
  -f p="$project_id" -f i="$ITEM_ID" -f f="$field_id" -f o="$option_id" > /dev/null
echo "Priority set to ${level}."
