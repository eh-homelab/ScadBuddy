#!/usr/bin/env bash
# Tests cloud-setup.sh: it finds its pins in ci.yml, it stays off other machines, and a
# failed step neither stops the session nor passes for a success. Offline: the script
# runs in a repo of its own, with stubs for every command that would reach the network.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/cloud-setup.sh"
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; printf '%s\n' "${2:-}" | sed 's/^/       /'; fails=$((fails + 1)); }

if out="$("$script" --pins)" &&
  [ "$(cut -d' ' -f1 <<<"$out" | paste -sd' ' -)" = "kustomize temporal" ] &&
  [ "$(grep -cE '^[a-z]+ v?[0-9]+\.[0-9.]+ [0-9a-f]{64}$' <<<"$out")" = 2 ]; then
  ok "every pin is found in ci.yml"
else
  bad "cloud-setup.sh no longer finds every pin in ci.yml" "$out"
fi

# shellcheck disable=SC2016 # Claude Code expands it, not this shell
want='"$CLAUDE_PROJECT_DIR"/.claude/cloud-setup.sh'
hook="$(jq -r '.hooks.SessionStart[] | select(.matcher == "startup|resume") | .hooks[].command' "$here/settings.json")"
if [ "$hook" = "$want" ] && [ -x "$script" ]; then
  ok "settings.json runs the script when a session starts or resumes"
else
  bad "settings.json does not run .claude/cloud-setup.sh at startup and resume" "$hook"
fi

if [ "$(uname -sm)" != "Linux x86_64" ]; then
  echo "skip: the rest is for cloud machines, which are Linux on x86_64"
  exit "$((fails > 0))"
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo" home="$tmp/home" stubs="$tmp/stubs" serve="$tmp/serve" opt="$tmp/opt"
mkdir -p "$repo/.claude" "$repo/.github/workflows" "$repo"/{workers/rust,backend,agent-durable,frontend,agent} \
  "$home" "$stubs" "$serve" "$opt/node24/bin"
cp "$script" "$repo/.claude/"

# What the stub curl serves: tools that print their own name.
for t in kustomize temporal; do
  printf '#!/bin/sh\necho %s\n' "$t" >"$serve/$t"
  tar -C "$serve" -czf "$serve/$t.tgz" "$t"
done
sha() { sha256sum "$serve/$1.tgz" | cut -d' ' -f1; }
cat >"$repo/.github/workflows/ci.yml" <<YML
          node-version: "24"
          KUSTOMIZE_VERSION: v1.2.3
          KUSTOMIZE_SHA256: $(sha kustomize)
          TEMPORAL_CLI_VERSION: 1.2.3
          TEMPORAL_CLI_SHA256: $(sha temporal)
YML

# stub <name>: records each call and the directory it was made in; the body is stdin.
stub() {
  # shellcheck disable=SC2016 # the stub expands it, not this shell
  { printf '#!/bin/bash\necho "%s $* (${PWD##*/})" >>"%s/calls"\n' "$1" "$tmp"; cat; } >"$stubs/$1"
  chmod +x "$stubs/$1"
}
stub curl <<STUB
[ ! -e "$tmp/hang" ] || exec sleep 60
while [ \$# -gt 0 ]; do
  case "\$1" in
    -o) out=\$2; shift ;;
    */kustomize/*) name=kustomize ;;
    */temporalio/*) name=temporal ;;
  esac
  shift
done
cp "$serve/\$name.tgz" "\$out"
STUB
stub uv <<STUB
[ ! -e "$tmp/hang" ] || exec sleep 60
[ ! -e "$tmp/no-uv" ] || { echo "the index is out of reach" >&2; exit 1; }
STUB
for t in go rustup pnpm; do stub "$t" <<<"[ ! -e '$tmp/hang' ] || exec sleep 60"; done
# With the toolchain missing, cargo is rustup's: it downloads one unless told not to.
stub cargo <<STUB
[ -e "$tmp/hang" ] || exit 0
[ "\${RUSTUP_AUTO_INSTALL:-}" != 0 ] || exit 1
exec sleep 60
STUB
for t in protoc fusermount3 apt-get; do stub "$t" </dev/null; done
printf '#!/bin/sh\necho v22.0.0\n' >"$stubs/node"; chmod +x "$stubs/node"
printf '#!/bin/sh\necho v24.0.0\n' >"$opt/node24/bin/node"; chmod +x "$opt/node24/bin/node"

run() {
  env -i HOME="$home" PATH="$stubs:/usr/local/bin:/usr/bin:/bin" CLAUDE_ENV_FILE="$tmp/env" \
    SCADBUDDY_CLOUD_SETUP_OPT="$opt" "$@" "$repo/.claude/cloud-setup.sh" 2>&1
}
# says <name> <first line, as a pattern> [VAR=value...]: exit 0, and that first line.
says() {
  local name=$1 pattern=$2 rc
  shift 2
  out="$(run CLAUDE_CODE_REMOTE=true "$@")"; rc=$?
  if [ "$rc" = 0 ] && grep -qE "$pattern" <<<"${out%%$'\n'*}"; then ok "$name"; else bad "$name (exit $rc)" "$out"; fi
}

for remote in "" false; do
  out="$(run CLAUDE_CODE_REMOTE="$remote")"; rc=$?
  if [ "$rc" = 0 ] && [ -z "$out" ] && [ ! -e "$tmp/calls" ] && [ -z "$(ls -A "$home")" ]; then
    ok "CLAUDE_CODE_REMOTE='$remote' touches nothing"
  else
    bad "CLAUDE_CODE_REMOTE='$remote' did something (exit $rc)" "$out"
  fi
done

touch "$tmp/hang"
began=$SECONDS
says "downloads that hang are named" \
  'NOT complete\. Failed: agent-durable-packages agent-packages backend-packages frontend-packages go kustomize rust rust-crates temporal\.$' \
  SCADBUDDY_CLOUD_SETUP_LIMIT=1
if [ "$((SECONDS - began))" -lt 40 ]; then ok "they end in time"; else bad "a download went on after the limit"; fi
rm "$tmp/hang"

mv "$serve/temporal.tgz" "$tmp/good.tgz"; echo "not the pinned file" >"$serve/temporal.tgz"
says "a download with a wrong checksum is named" 'NOT complete\. Failed: temporal\.$'
if [ -e "$home/.local/bin/temporal" ]; then bad "a download with a wrong checksum was installed"; fi
if grep -q SCADBUDDY_TEST_TEMPORAL_DEV_SERVER "$tmp/env"; then bad "the environment file names a Temporal CLI that is not there"; fi
mv "$tmp/good.tgz" "$serve/temporal.tgz"

touch "$tmp/no-uv"
says "packages that cannot be fetched are named" 'NOT complete\. Failed: agent-durable-packages backend-packages\.$'
if ! grep -q 'the index is out of reach' <<<"$out"; then bad "the reason of a failure is not shown" "$out"; fi
rm "$tmp/no-uv"

mv "$opt/node24" "$opt/node22"
says "a machine without ci.yml's Node is named" 'NOT complete\. Failed: node\.$'
mv "$opt/node22" "$opt/node24"

: >"$tmp/calls"
says "a run with nothing in the way is ready" '^ScadBuddy cloud setup: ready'
for call in "uv sync --frozen (backend)" "uv sync --frozen (agent-durable)" \
  "pnpm install --frozen-lockfile (frontend)" "pnpm install --frozen-lockfile (agent)"; do
  if ! grep -qxF "$call" "$tmp/calls"; then bad "no call: $call" "$(cat "$tmp/calls")"; fi
done
if grep -q '^curl ' "$tmp/calls"; then bad "a tool that is installed was downloaded again" "$(grep '^curl ' "$tmp/calls")"; fi
if grep -q '^apt-get ' "$tmp/calls"; then bad "Ubuntu packages were installed although they are there"; fi
got="$("$home/.local/bin/kustomize") $("$home/.local/bin/temporal")"
if [ "$got" = "kustomize temporal" ]; then ok "the tools run"; else bad "the tools printed '$got'"; fi

# shellcheck disable=SC2016 # the file holds $PATH, for the shell that reads it
if [ "$(grep -cF "export PATH=\"$opt/node24/bin:$home/.local/bin:\$PATH\"" "$tmp/env")" = 1 ] &&
  [ "$(grep -cF "export SCADBUDDY_TEST_TEMPORAL_DEV_SERVER=\"$home/.local/bin/temporal\"" "$tmp/env")" = 1 ]; then
  ok "the environment file names Node, the tools and the Temporal CLI once"
else
  bad "the environment file" "$(cat "$tmp/env")"
fi

if [ "$fails" -gt 0 ]; then echo "$fails failed"; exit 1; fi
echo "all passed"
